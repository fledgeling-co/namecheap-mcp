import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { namecheapProvenance, provenance, refuseIfNotNamecheap } from "./routing.js";
import { guard, ok, READ_ONLY, requiresConfirmation, type ToolResult } from "./util.js";

export function registerEmailTools(server: McpServer, client: NamecheapClient, registry: ProviderRegistry): void {
  // --- get_email_forwarding ---------------------------------------------------
  server.registerTool(
    "get_email_forwarding",
    {
      title: "Get email forwarding",
      description:
        "List the email-forwarding rules for a domain (mailbox -> destination). Email forwarding only works while the " +
        "domain uses Namecheap DNS. Read-only.",
      inputSchema: { domain: z.string().min(3) },
      outputSchema: {
        ...provenance,
        domain: z.string(),
        forwards: z.array(z.object({ mailbox: z.string(), forwardTo: z.string() })),
      },
      annotations: READ_ONLY,
    },
    async ({ domain }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "email.forwarding");
        if (elsewhere) return elsewhere;

        const { forwards } = await client.getEmailForwarding(domain);
        return ok(
          `${forwards.length} forwarding rule(s) for ${domain}:\n${
            forwards.map((f) => `${f.mailbox}@${domain} -> ${f.forwardTo}`).join("\n") || "(none)"
          }`,
          { ...namecheapProvenance(client), domain, forwards },
        );
      }),
  );

  // --- set_email_forwarding ---------------------------------------------------
  server.registerTool(
    "set_email_forwarding",
    {
      title: "Set email forwarding (safe merge or replace-all)",
      description:
        "Configure email forwarding. Like DNS setHosts, Namecheap's setEmailForwarding is REPLACE-ALL, so this tool " +
        "defaults to a safe merge: it reads existing rules, upserts the ones you provide (matched by mailbox), removes " +
        "any you list in `remove`, and writes the full set back — untouched rules are preserved. Use mode=replace_all " +
        "(with confirm=true) to overwrite every rule with exactly `forwards`.",
      inputSchema: {
        domain: z.string().min(3),
        forwards: z
          .array(z.object({ mailbox: z.string().describe('Local part, e.g. "hello" for hello@domain, or "@" for catch-all.'), forwardTo: z.string().email() }))
          .default([])
          .describe("Rules to add or update."),
        remove: z.array(z.string()).default([]).describe("Mailboxes (local parts) to remove (merge mode only)."),
        mode: z.enum(["merge", "replace_all"]).default("merge"),
        confirm: z.boolean().default(false).describe("Required true for mode=replace_all."),
      },
      outputSchema: {
        ...provenance,
        domain: z.string(),
        success: z.boolean(),
        forwards: z.array(z.object({ mailbox: z.string(), forwardTo: z.string() })),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ domain, forwards, remove, mode, confirm }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "email.forwarding");
        if (elsewhere) return elsewhere;

        let desired: Array<{ mailbox: string; forwardTo: string }>;
        if (mode === "replace_all") {
          if (!confirm) {
            return requiresConfirmation(
              `Would REPLACE all email forwarding on ${domain} with ${forwards.length} rule(s), deleting any others.`,
            );
          }
          desired = forwards;
        } else {
          const { forwards: current } = await client.getEmailForwarding(domain);
          const byMailbox = new Map(current.map((f) => [f.mailbox.toLowerCase(), f]));
          for (const f of forwards) byMailbox.set(f.mailbox.toLowerCase(), f);
          for (const m of remove) byMailbox.delete(m.toLowerCase());
          desired = [...byMailbox.values()];
        }
        const res = await client.setEmailForwarding(domain, desired);
        return ok(
          res.success ? `Email forwarding for ${domain} now has ${desired.length} rule(s).` : `Failed to update email forwarding for ${domain}.`,
          { ...namecheapProvenance(client), domain, success: res.success, forwards: desired },
        );
      }),
  );
}
