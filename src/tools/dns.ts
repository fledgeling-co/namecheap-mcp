import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { ProviderRecord } from "../providers/types.js";
import { ALL_RECORD_TYPES } from "../providers/types.js";
import { applyOperations, type DnsOperation, DnsOperationError, isDestructiveWipe } from "../dns.js";
import { DESTRUCTIVE, guard, ok, READ_ONLY, requiresConfirmation, fail, type ToolResult } from "./util.js";
import { provenance, provenanceOf, providerSchema, refuseIfUnsupported, route } from "./routing.js";

/**
 * The union of every provider's record types.
 *
 * The schema accepts the union so a caller is not told "invalid enum" for a
 * type that is perfectly valid at their provider; the resolved provider's own
 * set is enforced at call time, which produces a message naming the provider.
 */
const recordTypeSchema = z.enum(ALL_RECORD_TYPES);

const recordSchema = z.object({
  name: z.string().describe('Host/sub-domain. "@" = root, "*" = wildcard, e.g. "www".'),
  type: recordTypeSchema,
  address: z.string().describe("Value: IP for A/AAAA, hostname for CNAME/MX, text for TXT, URL for URL/URL301/FRAME."),
  mxPref: z.number().int().optional().describe("MX preference (MX records only; default 10)."),
  ttl: z.number().int().optional().describe("TTL seconds. Clamped to the provider's range, and the clamp is reported."),
});

function recordLine(r: ProviderRecord): string {
  return `${r.name} ${r.type}${r.type === "MX" ? ` [pref ${String(r.mxPref ?? 10)}]` : ""} -> ${r.address} (TTL ${String(r.ttl ?? "default")})`;
}

/** Reject a type the resolved provider does not have, naming both. */
function unsupportedTypes(records: readonly ProviderRecord[], types: ReadonlySet<string>, provider: string): string[] {
  const bad = new Set<string>();
  for (const r of records) if (!types.has(r.type)) bad.add(r.type);
  return [...bad].map((t) => `${t} is not a record type ${provider} supports (it has: ${[...types].join(", ")})`);
}

export function registerDnsTools(server: McpServer, registry: ProviderRegistry): void {
  // --- get_dns_records --------------------------------------------------------
  server.registerTool(
    "get_dns_records",
    {
      title: "Get DNS records",
      description:
        "List every DNS record for a domain. The provider is chosen by which one holds the domain — Namecheap, " +
        "GoDaddy or Route 53 — unless you pass `provider`. `domain` is the registrable domain (example.com or " +
        "example.co.uk); sub-domains appear in each record's `name`. Read-only.\n\n" +
        "On Route 53 a record SET with several values comes back as several rows sharing one `id`; they share a TTL " +
        "and are written back together.",
      inputSchema: {
        domain: z.string().min(3).describe("Registrable domain, e.g. example.com"),
        provider: providerSchema,
      },
      outputSchema: {
        ...provenance,
        domain: z.string(),
        records: z.array(
          z.object({
            name: z.string(),
            type: z.string(),
            address: z.string(),
            mxPref: z.number().optional(),
            ttl: z.number().optional(),
            id: z.string().optional(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    async ({ domain, provider }): Promise<ToolResult> =>
      guard(async () => {
        const r = await route(registry, domain, provider);
        if (!r.ok) return r.result;
        const refusal = refuseIfUnsupported(r.res, "dns.read", domain);
        if (refusal) return refusal;

        const records = await r.res.provider.readRecords(domain, r.res.account.account);
        return ok(
          `${String(records.length)} record(s) for ${domain} at ${r.res.provider.id}:\n` +
            (records.map(recordLine).join("\n") || "(none)"),
          {
            ...provenanceOf(r.res),
            domain,
            records: records.map((rec) => ({
              name: rec.name,
              type: rec.type,
              address: rec.address,
              ...(rec.mxPref === undefined ? {} : { mxPref: rec.mxPref }),
              ...(rec.ttl === undefined ? {} : { ttl: rec.ttl }),
              ...(rec.id === undefined ? {} : { id: rec.id }),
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
        "Change DNS records WITHOUT wiping the zone. This is the tool you almost always want. It reads the current " +
        "records, applies your granular add/update/delete operations in memory, and writes the full merged set back — " +
        "untouched records are preserved. Operations: add (name+type+address); update (matches name+type, optionally " +
        "matchAddress to disambiguate; only provided fields change); delete (matches name+type, optionally " +
        "matchAddress). If an operation would delete the LAST record, pass allowEmptyZone=true. Returns a " +
        "before/after diff.\n\n" +
        "Read `nonAtomicWarning` on the result. On GoDaddy an edit is a delete followed by a create, because its v3 " +
        "API has no record update: if the create fails the record is ABSENT, not stale. Namecheap and Route 53 apply " +
        "an edit as one operation.",
      inputSchema: {
        domain: z.string().min(3).describe("Registrable domain, e.g. example.com"),
        provider: providerSchema,
        operations: z
          .array(
            z.object({
              action: z.enum(["add", "update", "delete"]),
              name: z.string().describe('Host, "@" for root.'),
              type: recordTypeSchema,
              address: z.string().optional().describe("New/added value (required for add; optional for update)."),
              matchAddress: z
                .string()
                .optional()
                .describe("For update/delete: disambiguate when several records share name+type."),
              mxPref: z.number().int().optional(),
              ttl: z.number().int().optional(),
            }),
          )
          .min(1)
          .describe("Ordered list of changes to apply to the current zone."),
        allowEmptyZone: z
          .boolean()
          .default(false)
          .describe("Safety switch: required true if the result would leave the domain with zero records."),
      },
      outputSchema: {
        ...provenance,
        domain: z.string(),
        success: z.boolean(),
        changes: z.array(z.object({ action: z.string(), before: z.string().optional(), after: z.string().optional() })),
        recordCountBefore: z.number(),
        recordCountAfter: z.number(),
        applied: z.number(),
        failed: z.array(z.object({ record: z.string(), reason: z.string() })),
        nonAtomicWarning: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ domain, provider, operations, allowEmptyZone }): Promise<ToolResult> =>
      guard(async () => {
        const r = await route(registry, domain, provider);
        if (!r.ok) return r.result;
        const refusal = refuseIfUnsupported(r.res, "dns.write", domain);
        if (refusal) return refusal;

        const current = await r.res.provider.readRecords(domain, r.res.account.account);

        const ops: DnsOperation[] = operations.map((o) => {
          if (o.action === "add") {
            if (o.address === undefined) {
              throw new DnsOperationError(`add operation for ${o.name} ${o.type} is missing an address.`);
            }
            return { action: "add", name: o.name, type: o.type as never, address: o.address, mxPref: o.mxPref, ttl: o.ttl };
          }
          if (o.action === "update") {
            return {
              action: "update",
              name: o.name,
              type: o.type as never,
              matchAddress: o.matchAddress,
              address: o.address,
              mxPref: o.mxPref,
              ttl: o.ttl,
            };
          }
          return { action: "delete", name: o.name, type: o.type as never, matchAddress: o.matchAddress };
        });

        const { next, changes } = applyOperations(current as never, ops);
        const nextRecords = next as unknown as ProviderRecord[];

        if (isDestructiveWipe(current as never, next) && !allowEmptyZone) {
          return requiresConfirmation(
            `These operations would delete ALL ${String(current.length)} record(s) from ${domain}, leaving an empty ` +
              "zone. If that is truly intended, re-call with allowEmptyZone=true.",
          );
        }

        const badTypes = unsupportedTypes(nextRecords, r.res.provider.capabilities.recordTypes, r.res.provider.id);
        if (badTypes.length > 0) return fail(`Refused, nothing changed:\n${badTypes.join("\n")}`);

        const report = await r.res.provider.writeRecords(domain, nextRecords, r.res.account.account);
        const diff = changes.map((c) => ({
          action: c.action,
          ...(c.before ? { before: recordLine(c.before as unknown as ProviderRecord) } : {}),
          ...(c.after ? { after: recordLine(c.after as unknown as ProviderRecord) } : {}),
        }));

        const failedLines = report.failed.map((f) => `${recordLine(f.record)}: ${f.reason}`);
        const summary =
          `${report.failed.length === 0 ? "Applied" : "Partially applied"} ${String(changes.length)} change(s) to ` +
          `${domain} at ${r.res.provider.id}.\n` +
          diff.map((d) => `${d.action}: ${d.before ?? ""}${d.before && d.after ? " => " : ""}${d.after ?? ""}`).join("\n") +
          (failedLines.length > 0 ? `\n\nFAILED:\n${failedLines.join("\n")}` : "") +
          (report.nonAtomicWarning === undefined ? "" : `\n\n${report.nonAtomicWarning}`);

        return ok(summary, {
          ...provenanceOf(r.res),
          domain,
          success: report.failed.length === 0,
          changes: diff,
          recordCountBefore: current.length,
          recordCountAfter: nextRecords.length,
          applied: report.applied,
          failed: report.failed.map((f) => ({ record: recordLine(f.record), reason: f.reason })),
          ...(report.nonAtomicWarning === undefined ? {} : { nonAtomicWarning: report.nonAtomicWarning }),
        });
      }),
  );

  // --- replace_all_dns_records ------------------------------------------------
  server.registerTool(
    "replace_all_dns_records",
    {
      title: "Replace the ENTIRE DNS zone (destructive)",
      description:
        "DANGER: overwrite the domain's complete record set with exactly the records you provide. Every existing " +
        "record NOT in your list is permanently deleted, MX mail records included. Prefer modify_dns_records for " +
        "everyday edits. Requires confirm=true; an empty record set additionally requires allowEmptyZone=true. " +
        "Consider calling get_dns_records first to capture the current zone for rollback.\n\n" +
        "On Route 53 the zone's own SOA and apex NS are left alone regardless — Route 53 creates both with the hosted " +
        "zone and rejects deleting either.",
      inputSchema: {
        domain: z.string().min(3),
        provider: providerSchema,
        records: z.array(recordSchema).describe("The COMPLETE desired record set. Anything omitted is deleted."),
        confirm: z.boolean().default(false).describe("Must be true to perform the destructive replace."),
        allowEmptyZone: z.boolean().default(false).describe("Required true to submit an empty record set."),
      },
      outputSchema: {
        ...provenance,
        domain: z.string(),
        success: z.boolean(),
        recordCount: z.number(),
        applied: z.number(),
        failed: z.array(z.object({ record: z.string(), reason: z.string() })),
        nonAtomicWarning: z.string().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    async ({ domain, provider, records, confirm, allowEmptyZone }): Promise<ToolResult> =>
      guard(async () => {
        const r = await route(registry, domain, provider);
        if (!r.ok) return r.result;
        const refusal = refuseIfUnsupported(r.res, "dns.write", domain);
        if (refusal) return refusal;

        if (!confirm) {
          const current = await r.res.provider.readRecords(domain, r.res.account.account).catch(() => []);
          return requiresConfirmation(
            `Would REPLACE all DNS records on ${domain} at ${r.res.provider.id} with ${String(records.length)} ` +
              `record(s), deleting the current ${String(current.length)}. Destructive and not automatically reversible.`,
          );
        }
        if (records.length === 0 && !allowEmptyZone) {
          return requiresConfirmation(
            `Refusing to wipe ${domain} to an empty zone. Re-call with allowEmptyZone=true if that is intended.`,
          );
        }

        const normalised: ProviderRecord[] = records.map((rec) => ({
          name: rec.name,
          type: rec.type,
          address: rec.address,
          ...(rec.mxPref === undefined ? {} : { mxPref: rec.mxPref }),
          ...(rec.ttl === undefined ? {} : { ttl: rec.ttl }),
        }));

        const badTypes = unsupportedTypes(normalised, r.res.provider.capabilities.recordTypes, r.res.provider.id);
        if (badTypes.length > 0) return fail(`Refused, nothing changed:\n${badTypes.join("\n")}`);

        const report = await r.res.provider.writeRecords(domain, normalised, r.res.account.account);
        return ok(
          `Replaced the zone for ${domain} at ${r.res.provider.id} with ${String(records.length)} record(s).` +
            (report.failed.length > 0 ? `\n${String(report.failed.length)} failed.` : "") +
            (report.nonAtomicWarning === undefined ? "" : `\n\n${report.nonAtomicWarning}`),
          {
            ...provenanceOf(r.res),
            domain,
            success: report.failed.length === 0,
            recordCount: records.length,
            applied: report.applied,
            failed: report.failed.map((f) => ({ record: recordLine(f.record), reason: f.reason })),
            ...(report.nonAtomicWarning === undefined ? {} : { nonAtomicWarning: report.nonAtomicWarning }),
          },
        );
      }),
  );

  // --- get_nameservers --------------------------------------------------------
  server.registerTool(
    "get_nameservers",
    {
      title: "Get domain nameservers",
      description:
        "Show the nameservers for a domain. On Route 53 this is the hosted zone's apex NS set, which is what you " +
        "give the registrar. GoDaddy's v3 API cannot read nameservers back, only replace them. Read-only.",
      inputSchema: { domain: z.string().min(3), provider: providerSchema },
      outputSchema: { ...provenance, domain: z.string(), nameservers: z.array(z.string()) },
      annotations: READ_ONLY,
    },
    async ({ domain, provider }): Promise<ToolResult> =>
      guard(async () => {
        const r = await route(registry, domain, provider);
        if (!r.ok) return r.result;
        const refusal = refuseIfUnsupported(r.res, "nameservers.read", domain);
        if (refusal) return refusal;

        const read = r.res.provider.readNameservers;
        if (read === undefined) return fail(`${r.res.provider.id} cannot read nameservers.`);
        const nameservers = await read.call(r.res.provider, domain, r.res.account.account);
        return ok(`${domain} nameservers at ${r.res.provider.id}:\n${nameservers.join("\n") || "(none)"}`, {
          ...provenanceOf(r.res),
          domain,
          nameservers,
        });
      }),
  );

  // --- set_nameservers --------------------------------------------------------
  server.registerTool(
    "set_nameservers",
    {
      title: "Set custom nameservers",
      description:
        "Point a domain at nameservers. On Namecheap, mode=default resets it to Namecheap BasicDNS. " +
        "IMPORTANT: moving nameservers moves DNS authority, so records held at the old provider stop taking effect. " +
        "Route 53 cannot do this — a Route 53 zone's nameservers are set wherever the domain is registered.",
      inputSchema: {
        domain: z.string().min(3),
        provider: providerSchema,
        mode: z.enum(["custom", "default"]).describe("custom = your nameservers; default = the provider's own DNS."),
        nameservers: z
          .array(z.string())
          .min(2)
          .max(13)
          .optional()
          .describe("Required for mode=custom. Two minimum; GoDaddy allows up to 13, Namecheap 12."),
      },
      outputSchema: { ...provenance, domain: z.string(), mode: z.string(), success: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ domain, provider, mode, nameservers }): Promise<ToolResult> =>
      guard(async () => {
        const r = await route(registry, domain, provider);
        if (!r.ok) return r.result;
        const refusal = refuseIfUnsupported(r.res, "nameservers.write", domain);
        if (refusal) return refusal;

        if (mode === "default") {
          // Only Namecheap has a "reset to our DNS" notion; elsewhere it is
          // meaningless, so say that rather than guessing at an equivalent.
          if (r.res.provider.id !== "namecheap") {
            return fail(
              `mode=default means "reset to the provider's own DNS", which only Namecheap has. ` +
                `${domain} is at ${r.res.provider.id}; pass mode=custom with explicit nameservers instead.`,
            );
          }
          const nc = r.res.provider as unknown as {
            client: { setDefaultNameservers: (d: string) => Promise<{ success: boolean }> };
          };
          const res = await nc.client.setDefaultNameservers(domain);
          return ok(`${domain} reset to Namecheap default DNS.`, {
            ...provenanceOf(r.res),
            domain,
            mode,
            success: res.success,
          });
        }

        if (nameservers === undefined || nameservers.length < 2) {
          return fail("mode=custom requires at least 2 nameservers.");
        }
        const write = r.res.provider.writeNameservers;
        if (write === undefined) return fail(`${r.res.provider.id} cannot set nameservers.`);
        await write.call(r.res.provider, domain, nameservers, r.res.account.account);
        return ok(`${domain} now uses: ${nameservers.join(", ")}.`, {
          ...provenanceOf(r.res),
          domain,
          mode,
          success: true,
        });
      }),
  );
}
