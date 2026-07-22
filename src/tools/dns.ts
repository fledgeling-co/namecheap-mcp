import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import {
  applyOperations,
  DNS_RECORD_TYPES,
  type DnsOperation,
  type DnsRecord,
  DnsOperationError,
  isDestructiveWipe,
  validateRecords,
} from "../dns.js";
import { DESTRUCTIVE, guard, IDEMPOTENT_WRITE, ok, READ_ONLY, requiresConfirmation, type ToolResult } from "./util.js";

const recordTypeSchema = z.enum(DNS_RECORD_TYPES);

const recordSchema = z.object({
  name: z.string().describe('Host/sub-domain. "@" = root, "*" = wildcard, e.g. "www".'),
  type: recordTypeSchema,
  address: z.string().describe("Value: IP for A/AAAA, hostname for CNAME/MX, text for TXT, URL for URL/URL301/FRAME."),
  mxPref: z.number().int().optional().describe("MX preference (MX records only; default 10)."),
  ttl: z.number().int().min(60).max(60000).optional().describe("TTL seconds 60-60000 (default 1800)."),
});

function recordLine(r: DnsRecord): string {
  return `${r.name} ${r.type}${r.type === "MX" ? ` [pref ${r.mxPref ?? 10}]` : ""} -> ${r.address} (TTL ${r.ttl ?? 1800})`;
}

export function registerDnsTools(server: McpServer, client: NamecheapClient): void {
  // --- get_dns_records --------------------------------------------------------
  server.registerTool(
    "get_dns_records",
    {
      title: "Get DNS host records",
      description:
        "List all DNS host records for a domain (A, AAAA, CNAME, MX, TXT, URL redirects, etc.). Also reports whether " +
        "the domain is using Namecheap's DNS — host records can only be edited when it is. `domain` must be the " +
        "registrable domain (example.com or example.co.uk); sub-domains appear in each record's `name`. Read-only.",
      inputSchema: { domain: z.string().min(3).describe("Registrable domain, e.g. example.com") },
      outputSchema: {
        sandbox: z.boolean(),
        domain: z.string(),
        usesNamecheapDns: z.boolean(),
        records: z.array(
          z.object({
            name: z.string(),
            type: z.string(),
            address: z.string(),
            mxPref: z.number().optional(),
            ttl: z.number().optional(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    async ({ domain }): Promise<ToolResult> =>
      guard(async () => {
        const { records, isUsingOurDns } = await client.getHosts(domain);
        const warn = isUsingOurDns
          ? ""
          : "\n\nNOTE: this domain is NOT using Namecheap DNS, so these records are not authoritative and cannot be edited until you switch it to Namecheap BasicDNS (set_nameservers mode=default).";
        return ok(
          `${records.length} record(s) for ${domain}:\n${records.map(recordLine).join("\n") || "(none)"}${warn}`,
          {
            sandbox: client.sandbox,
            domain,
            usesNamecheapDns: isUsingOurDns,
            records: records.map((r) => ({
              name: r.name,
              type: r.type,
              address: r.address,
              ...(r.mxPref !== undefined ? { mxPref: r.mxPref } : {}),
              ...(r.ttl !== undefined ? { ttl: r.ttl } : {}),
            })),
          },
        );
      }),
  );

  // --- modify_dns_records -----------------------------------------------------
  server.registerTool(
    "modify_dns_records",
    {
      title: "Add / update / delete DNS records (safe)",
      description:
        "Safely change DNS records WITHOUT wiping the zone. This is the tool you almost always want. Namecheap's " +
        "underlying setHosts is REPLACE-ALL, so this tool reads the current records, applies your granular " +
        "add/update/delete operations in memory, and writes the full merged set back — untouched records are " +
        "preserved. Operations: add (name+type+address); update (matches name+type, optionally matchAddress to " +
        "disambiguate; only provided fields change); delete (matches name+type, optionally matchAddress). If an " +
        "operation would delete the LAST record, you must pass allowEmptyZone=true. Returns a before/after diff.",
      inputSchema: {
        domain: z.string().min(3).describe("Registrable domain, e.g. example.com"),
        operations: z
          .array(
            z.object({
              action: z.enum(["add", "update", "delete"]),
              name: z.string().describe('Host, "@" for root.'),
              type: recordTypeSchema,
              address: z.string().optional().describe("New/added value (required for add; optional for update)."),
              matchAddress: z.string().optional().describe("For update/delete: disambiguate when several records share name+type."),
              mxPref: z.number().int().optional(),
              ttl: z.number().int().min(60).max(60000).optional(),
            }),
          )
          .min(1)
          .describe("Ordered list of changes to apply to the current zone."),
        allowEmptyZone: z
          .boolean()
          .default(false)
          .describe("Safety switch: required to be true if the result would leave the domain with zero records."),
      },
      outputSchema: {
        sandbox: z.boolean(),
        domain: z.string(),
        success: z.boolean(),
        changes: z.array(z.object({ action: z.string(), before: z.string().optional(), after: z.string().optional() })),
        recordCountBefore: z.number(),
        recordCountAfter: z.number(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ domain, operations, allowEmptyZone }): Promise<ToolResult> =>
      guard(async () => {
        const { records: current, isUsingOurDns } = await client.getHosts(domain);
        if (!isUsingOurDns) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Refused: ${domain} is not using Namecheap DNS, so host records cannot be edited. ` +
                  "Switch it to Namecheap BasicDNS first via set_nameservers with mode=default.",
              },
            ],
            isError: true,
          };
        }

        // Build operations, defaulting add-record addresses.
        const ops: DnsOperation[] = operations.map((o) => {
          if (o.action === "add") {
            if (o.address === undefined) {
              throw new DnsOperationError(`add operation for ${o.name} ${o.type} is missing an address.`);
            }
            return { action: "add", name: o.name, type: o.type, address: o.address, mxPref: o.mxPref, ttl: o.ttl };
          }
          if (o.action === "update") {
            return {
              action: "update",
              name: o.name,
              type: o.type,
              matchAddress: o.matchAddress,
              address: o.address,
              mxPref: o.mxPref,
              ttl: o.ttl,
            };
          }
          return { action: "delete", name: o.name, type: o.type, matchAddress: o.matchAddress };
        });

        const { next, changes } = applyOperations(current, ops);
        if (isDestructiveWipe(current, next) && !allowEmptyZone) {
          return requiresConfirmation(
            `These operations would delete ALL ${current.length} record(s) from ${domain}, leaving an empty zone. ` +
              "If that is truly intended, re-call with allowEmptyZone=true.",
          );
        }
        validateRecords(next);
        const res = await client.setHosts(domain, next);
        const diff = changes.map((c) => ({
          action: c.action,
          ...(c.before ? { before: recordLine(c.before) } : {}),
          ...(c.after ? { after: recordLine(c.after) } : {}),
        }));
        return ok(
          (res.success ? `Applied ${changes.length} change(s) to ${domain}.` : `setHosts reported failure for ${domain}.`) +
            `\n${diff.map((d) => `${d.action}: ${d.before ?? ""}${d.before && d.after ? " => " : ""}${d.after ?? ""}`).join("\n")}`,
          {
            sandbox: client.sandbox,
            domain,
            success: res.success,
            changes: diff,
            recordCountBefore: current.length,
            recordCountAfter: next.length,
          },
        );
      }),
  );

  // --- replace_all_dns_records ------------------------------------------------
  server.registerTool(
    "replace_all_dns_records",
    {
      title: "Replace the ENTIRE DNS zone (destructive)",
      description:
        "DANGER: overwrite the domain's complete DNS host-record set with exactly the records you provide. Every " +
        "existing record NOT in your list is permanently deleted (including MX mail records). This mirrors Namecheap's " +
        "raw setHosts REPLACE-ALL behaviour. Prefer modify_dns_records for everyday edits. Requires confirm=true, and " +
        "an empty record set additionally requires allowEmptyZone=true. Consider calling get_dns_records first to " +
        "capture the current zone for rollback.",
      inputSchema: {
        domain: z.string().min(3),
        records: z.array(recordSchema).describe("The COMPLETE desired record set. Anything omitted is deleted."),
        confirm: z.boolean().default(false).describe("Must be true to perform the destructive replace."),
        allowEmptyZone: z.boolean().default(false).describe("Required true to submit an empty record set."),
      },
      outputSchema: { sandbox: z.boolean(), domain: z.string(), success: z.boolean(), recordCount: z.number() },
      annotations: DESTRUCTIVE,
    },
    async ({ domain, records, confirm, allowEmptyZone }): Promise<ToolResult> =>
      guard(async () => {
        if (!confirm) {
          const { records: current } = await client.getHosts(domain).catch(() => ({ records: [] as DnsRecord[] }));
          return requiresConfirmation(
            `Would REPLACE all DNS records on ${domain} with ${records.length} record(s), deleting the current ` +
              `${current.length} record(s). This is destructive and not automatically reversible.`,
          );
        }
        if (records.length === 0 && !allowEmptyZone) {
          return requiresConfirmation(
            `Refusing to wipe ${domain} to an empty zone. Re-call with allowEmptyZone=true if that is intended.`,
          );
        }
        const normalised: DnsRecord[] = records.map((r) => ({
          name: r.name,
          type: r.type,
          address: r.address,
          ...(r.mxPref !== undefined ? { mxPref: r.mxPref } : {}),
          ...(r.ttl !== undefined ? { ttl: r.ttl } : {}),
        }));
        validateRecords(normalised);
        const res = await client.setHosts(domain, normalised);
        return ok(
          res.success ? `Replaced DNS zone for ${domain} with ${records.length} record(s).` : `setHosts failed for ${domain}.`,
          { sandbox: client.sandbox, domain, success: res.success, recordCount: records.length },
        );
      }),
  );

  // --- get_nameservers --------------------------------------------------------
  server.registerTool(
    "get_nameservers",
    {
      title: "Get domain nameservers",
      description:
        "Show the nameservers configured for a domain and whether it is using Namecheap's default DNS or custom " +
        "nameservers (and whether Namecheap PremiumDNS is active). Read-only.",
      inputSchema: { domain: z.string().min(3) },
      outputSchema: {
        sandbox: z.boolean(),
        domain: z.string(),
        usesNamecheapDns: z.boolean(),
        usesPremiumDns: z.boolean(),
        nameservers: z.array(z.string()),
      },
      annotations: READ_ONLY,
    },
    async ({ domain }): Promise<ToolResult> =>
      guard(async () => {
        const ns = await client.getNameservers(domain);
        return ok(
          `${domain} nameservers (${ns.isUsingOurDns ? "Namecheap default DNS" : "custom"}):\n${ns.nameservers.join("\n") || "(none)"}`,
          {
            sandbox: client.sandbox,
            domain,
            usesNamecheapDns: ns.isUsingOurDns,
            usesPremiumDns: ns.isPremiumDns,
            nameservers: ns.nameservers,
          },
        );
      }),
  );

  // --- set_nameservers --------------------------------------------------------
  server.registerTool(
    "set_nameservers",
    {
      title: "Set custom nameservers or reset to Namecheap DNS",
      description:
        "Point a domain at custom nameservers (mode=custom, provide 2-12 nameservers) OR reset it to Namecheap's " +
        "default BasicDNS (mode=default). IMPORTANT: switching to custom nameservers moves DNS authority away from " +
        "Namecheap, so your Namecheap host records, URL forwarding and email forwarding stop taking effect. Resetting " +
        "to default restores Namecheap DNS.",
      inputSchema: {
        domain: z.string().min(3),
        mode: z.enum(["custom", "default"]).describe("custom = your nameservers; default = Namecheap BasicDNS."),
        nameservers: z.array(z.string()).min(2).max(12).optional().describe("Required for mode=custom: 2-12 nameserver hostnames."),
      },
      outputSchema: { sandbox: z.boolean(), domain: z.string(), mode: z.string(), success: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ domain, mode, nameservers }): Promise<ToolResult> =>
      guard(async () => {
        if (mode === "custom") {
          if (!nameservers || nameservers.length < 2) {
            return { content: [{ type: "text" as const, text: "mode=custom requires at least 2 nameservers." }], isError: true };
          }
          const res = await client.setCustomNameservers(domain, nameservers);
          return ok(
            res.success ? `${domain} now uses custom nameservers: ${nameservers.join(", ")}.` : `Failed to set nameservers for ${domain}.`,
            { sandbox: client.sandbox, domain, mode, success: res.success },
          );
        }
        const res = await client.setDefaultNameservers(domain);
        return ok(
          res.success ? `${domain} reset to Namecheap default DNS.` : `Failed to reset ${domain} to default DNS.`,
          { sandbox: client.sandbox, domain, mode, success: res.success },
        );
      }),
  );
}
