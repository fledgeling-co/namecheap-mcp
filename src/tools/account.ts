import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { namecheapProvenance, provenance, refuseIfNotNamecheap } from "./routing.js";
import { guard, IDEMPOTENT_WRITE, ok, READ_ONLY, type ToolResult } from "./util.js";

export function registerAccountTools(server: McpServer, client: NamecheapClient, registry: ProviderRegistry): void {
  // --- get_account_balance ----------------------------------------------------
  server.registerTool(
    "get_account_balance",
    {
      title: "Get account balance",
      description:
        "Get the Namecheap account's funds: available balance (spendable now), account balance, and the funds required " +
        "for upcoming auto-renewals within 90 days. Check this before register/renew/transfer — an empty balance is the " +
        "usual cause of 'order creation failed'. Read-only.",
      inputSchema: {},
      outputSchema: {
        ...provenance,
        currency: z.string().optional(),
        availableBalance: z.string().optional(),
        accountBalance: z.string().optional(),
        earnedAmount: z.string().optional(),
        withdrawableAmount: z.string().optional(),
        fundsRequiredForAutoRenew: z.string().optional(),
      },
      annotations: READ_ONLY,
    },
    async (): Promise<ToolResult> =>
      guard(async () => {
        const b = await client.getBalances();
        return ok(
          `Available: ${b.availableBalance ?? "?"} ${b.currency ?? ""} | Account: ${b.accountBalance ?? "?"} | ` +
            `Needed for auto-renew (90d): ${b.fundsRequiredForAutoRenew ?? "?"}`,
          {
            ...namecheapProvenance(client),
            ...(b.currency ? { currency: b.currency } : {}),
            ...(b.availableBalance ? { availableBalance: b.availableBalance } : {}),
            ...(b.accountBalance ? { accountBalance: b.accountBalance } : {}),
            ...(b.earnedAmount ? { earnedAmount: b.earnedAmount } : {}),
            ...(b.withdrawableAmount ? { withdrawableAmount: b.withdrawableAmount } : {}),
            ...(b.fundsRequiredForAutoRenew ? { fundsRequiredForAutoRenew: b.fundsRequiredForAutoRenew } : {}),
          },
        );
      }),
  );

  // --- get_domain_privacy -----------------------------------------------------
  server.registerTool(
    "get_domain_privacy",
    {
      title: "List domain privacy (WhoisGuard) subscriptions",
      description:
        "List the WhoisGuard/domain-privacy subscriptions on the account, including which domain each is allotted to, " +
        "its status (ENABLED/DISABLED) and expiry. Use set_domain_privacy to toggle a domain's privacy. Read-only.",
      inputSchema: {
        listType: z.enum(["ALL", "ALLOTTED", "FREE", "DISCARD"]).optional().describe("Filter subscriptions."),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(10).max(100).default(20),
      },
      outputSchema: {
        ...provenance,
        subscriptions: z.array(
          z.object({
            id: z.string().optional(),
            domainName: z.string().optional(),
            status: z.string().optional(),
            created: z.string().optional(),
            expires: z.string().optional(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    async ({ listType, page, pageSize }): Promise<ToolResult> =>
      guard(async () => {
        const subs = await client.getWhoisguardList({ listType, page, pageSize });
        return ok(
          `${subs.length} WhoisGuard subscription(s):\n${
            subs.map((s) => `${s.domainName ?? "(unallotted)"} — ${s.status ?? "?"} (id ${s.id ?? "?"}, expires ${s.expires ?? "?"})`).join("\n") ||
            "(none)"
          }`,
          {
            ...namecheapProvenance(client),
            subscriptions: subs.map((s) => ({
              ...(s.id ? { id: s.id } : {}),
              ...(s.domainName ? { domainName: s.domainName } : {}),
              ...(s.status ? { status: s.status } : {}),
              ...(s.created ? { created: s.created } : {}),
              ...(s.expires ? { expires: s.expires } : {}),
            })),
          },
        );
      }),
  );

  // --- set_domain_privacy -----------------------------------------------------
  server.registerTool(
    "set_domain_privacy",
    {
      title: "Enable or disable domain privacy (WhoisGuard)",
      description:
        "Turn WhoisGuard/domain privacy on or off for a domain. The tool resolves the domain's WhoisGuard subscription " +
        "ID automatically. Enabling requires a forwardedToEmail (where WHOIS contact mail is relayed). Idempotent.",
      inputSchema: {
        domain: z.string().min(3),
        enabled: z.boolean().describe("true = enable privacy, false = disable."),
        forwardedToEmail: z.string().email().optional().describe("Required when enabling: relay address for WHOIS contact mail."),
      },
      outputSchema: { ...provenance, domain: z.string(), enabled: z.boolean(), success: z.boolean() },
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ domain, enabled, forwardedToEmail }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "domain.privacy");
        if (elsewhere) return elsewhere;

        const subs = await client.getWhoisguardList({ listType: "ALLOTTED" });
        const match = subs.find((s) => (s.domainName ?? "").toLowerCase() === domain.toLowerCase());
        if (!match?.id) {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `No WhoisGuard subscription is allotted to ${domain}. It may not have privacy provisioned. ` +
                  "Use get_domain_privacy to see available subscriptions.",
              },
            ],
            isError: true,
          };
        }
        if (enabled) {
          if (!forwardedToEmail) {
            return { content: [{ type: "text" as const, text: "Enabling privacy requires forwardedToEmail." }], isError: true };
          }
          const res = await client.enableWhoisguard(match.id, forwardedToEmail);
          return ok(res.success ? `Privacy ENABLED for ${domain}.` : `Failed to enable privacy for ${domain}.`, {
            ...namecheapProvenance(client),
            domain,
            enabled: true,
            success: res.success,
          });
        }
        const res = await client.disableWhoisguard(match.id);
        return ok(res.success ? `Privacy DISABLED for ${domain}.` : `Failed to disable privacy for ${domain}.`, {
          ...namecheapProvenance(client),
          domain,
          enabled: false,
          success: res.success,
        });
      }),
  );
}
