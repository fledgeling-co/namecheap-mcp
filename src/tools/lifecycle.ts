import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { namecheapProvenance, provenance, refuseIfNotNamecheap } from "./routing.js";
import { DESTRUCTIVE, guard, IDEMPOTENT_WRITE, ok, requiresConfirmation, type ToolResult } from "./util.js";

const contactSchema = z.object({
  firstName: z.string(),
  lastName: z.string(),
  address1: z.string(),
  address2: z.string().optional(),
  city: z.string(),
  stateProvince: z.string().describe("State/province/region."),
  postalCode: z.string(),
  country: z.string().length(2).describe("ISO 3166-1 alpha-2 country code, e.g. US, GB."),
  phone: z.string().describe("Format +CountryCode.Number, e.g. +1.4155551234"),
  emailAddress: z.string().email(),
  organizationName: z.string().optional(),
});

export function registerLifecycleTools(server: McpServer, client: NamecheapClient, registry: ProviderRegistry): void {
  // --- register_domain --------------------------------------------------------
  server.registerTool(
    "register_domain",
    {
      title: "Register a new domain (PAID)",
      description:
        "Register (buy) a new domain. THIS SPENDS MONEY from the Namecheap account balance and is not reversible. " +
        "You MUST pass confirm=true to proceed; without it the tool returns a dry-run describing the charge. " +
        "Requires a full registrant contact (used for all contact roles unless overridden). " +
        "ccTLDs frequently need extended attributes (e.g. .us needs RegistrantNexus + RegistrantPurpose; .eu, .ca, " +
        ".co.uk, .de, .asia have their own) — pass them via extendedAttributes as raw Namecheap field names. " +
        "Check availability/pricing first with check_domain_availability and confirm funds with get_account_balance.",
      inputSchema: {
        domain: z.string().min(3).describe("The domain to register, e.g. example.com"),
        years: z.number().int().min(1).max(10).default(1).describe("Registration length in years (1-10)."),
        contact: contactSchema.describe("Registrant contact, applied to all roles unless overridden."),
        contacts: z
          .object({
            registrant: contactSchema.optional(),
            tech: contactSchema.optional(),
            admin: contactSchema.optional(),
            auxBilling: contactSchema.optional(),
          })
          .optional()
          .describe("Optional per-role contact overrides."),
        nameservers: z.array(z.string()).max(12).optional().describe("Custom nameservers; omit for Namecheap BasicDNS."),
        enablePrivacy: z.boolean().default(true).describe("Add free WhoisGuard/domain privacy where supported."),
        promotionCode: z.string().optional(),
        extendedAttributes: z
          .record(z.string(), z.string())
          .optional()
          .describe("ccTLD-specific extended attributes as raw Namecheap field names -> values."),
        confirm: z.boolean().default(false).describe("Must be true to actually place the paid order."),
      },
      outputSchema: {
        ...provenance,
        registered: z.boolean(),
        domain: z.string().optional(),
        chargedAmount: z.string().optional(),
        orderId: z.string().optional(),
        transactionId: z.string().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    async (input): Promise<ToolResult> =>
      guard(async () => {
        if (!input.confirm) {
          return requiresConfirmation(
            `Would register ${input.domain} for ${input.years} year(s)` +
              `${input.enablePrivacy ? " with free privacy" : ""} in ` +
              `${client.sandbox ? "SANDBOX" : "PRODUCTION"}. This charges your Namecheap balance.`,
          );
        }
        const res = await client.registerDomain({
          domain: input.domain,
          years: input.years,
          contact: input.contact,
          contacts: input.contacts,
          nameservers: input.nameservers,
          enablePrivacy: input.enablePrivacy,
          promotionCode: input.promotionCode,
          extendedAttributes: input.extendedAttributes,
        });
        const registered = res.registered === "true";
        return ok(
          registered
            ? `Registered ${res.domain} (order ${res.orderId ?? "?"}, charged ${res.chargedAmount ?? "?"}).`
            : `Registration for ${input.domain} did not complete (Registered=${res.registered}).`,
          {
            ...namecheapProvenance(client),
            registered,
            ...(res.domain ? { domain: res.domain } : {}),
            ...(res.chargedAmount ? { chargedAmount: res.chargedAmount } : {}),
            ...(res.orderId ? { orderId: res.orderId } : {}),
            ...(res.transactionId ? { transactionId: res.transactionId } : {}),
          },
        );
      }),
  );

  // --- renew_domain -----------------------------------------------------------
  server.registerTool(
    "renew_domain",
    {
      title: "Renew a domain (PAID)",
      description:
        "Renew an existing, non-expired domain, extending its expiry. THIS SPENDS MONEY and needs confirm=true. " +
        "If the domain has already EXPIRED, use reactivate_domain instead.",
      inputSchema: {
        domain: z.string().min(3),
        years: z.number().int().min(1).max(10).default(1),
        promotionCode: z.string().optional(),
        confirm: z.boolean().default(false).describe("Must be true to place the paid renewal."),
      },
      outputSchema: {
        ...provenance,
        renewed: z.boolean(),
        domain: z.string().optional(),
        chargedAmount: z.string().optional(),
        expiredDate: z.string().optional(),
        orderId: z.string().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    async ({ domain, years, promotionCode, confirm }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "domain.renew");
        if (elsewhere) return elsewhere;

        if (!confirm) {
          return requiresConfirmation(
            `Would renew ${domain} for ${years} year(s) in ${client.sandbox ? "SANDBOX" : "PRODUCTION"}, charging your balance.`,
          );
        }
        const res = await client.renewDomain(domain, years, promotionCode);
        const renewed = res.renewed === "true";
        return ok(
          renewed
            ? `Renewed ${res.domainName} — new expiry ${res.expiredDate ?? "?"} (charged ${res.chargedAmount ?? "?"}).`
            : `Renewal for ${domain} did not complete (Renew=${res.renewed}).`,
          {
            ...namecheapProvenance(client),
            renewed,
            ...(res.domainName ? { domain: res.domainName } : {}),
            ...(res.chargedAmount ? { chargedAmount: res.chargedAmount } : {}),
            ...(res.expiredDate ? { expiredDate: res.expiredDate } : {}),
            ...(res.orderId ? { orderId: res.orderId } : {}),
          },
        );
      }),
  );

  // --- reactivate_domain ------------------------------------------------------
  server.registerTool(
    "reactivate_domain",
    {
      title: "Reactivate an expired domain (PAID)",
      description:
        "Reactivate a domain that has EXPIRED but is still within Namecheap's redemption/grace window. THIS SPENDS " +
        "MONEY (reactivation can cost more than a normal renewal) and needs confirm=true. For domains that have not " +
        "yet expired, use renew_domain.",
      inputSchema: {
        domain: z.string().min(3),
        promotionCode: z.string().optional(),
        confirm: z.boolean().default(false).describe("Must be true to place the paid reactivation."),
      },
      outputSchema: {
        ...provenance,
        reactivated: z.boolean(),
        domain: z.string().optional(),
        chargedAmount: z.string().optional(),
        orderId: z.string().optional(),
      },
      annotations: DESTRUCTIVE,
    },
    async ({ domain, promotionCode, confirm }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "domain.reactivate");
        if (elsewhere) return elsewhere;

        if (!confirm) {
          return requiresConfirmation(
            `Would reactivate expired domain ${domain} in ${client.sandbox ? "SANDBOX" : "PRODUCTION"}, charging your balance.`,
          );
        }
        const res = await client.reactivateDomain(domain, promotionCode);
        const reactivated = res.success === "true";
        return ok(
          reactivated
            ? `Reactivated ${res.domain} (order ${res.orderId ?? "?"}, charged ${res.chargedAmount ?? "?"}).`
            : `Reactivation for ${domain} did not complete (IsSuccess=${res.success}).`,
          {
            ...namecheapProvenance(client),
            reactivated,
            ...(res.domain ? { domain: res.domain } : {}),
            ...(res.chargedAmount ? { chargedAmount: res.chargedAmount } : {}),
            ...(res.orderId ? { orderId: res.orderId } : {}),
          },
        );
      }),
  );

  // --- set_domain_lock --------------------------------------------------------
  server.registerTool(
    "set_domain_lock",
    {
      title: "Lock or unlock a domain",
      description:
        "Set the registrar lock on a domain. Locking protects against unauthorised transfers; you must UNLOCK before " +
        "transferring a domain away. Idempotent — setting the state it is already in is a no-op.",
      inputSchema: {
        domain: z.string().min(3),
        locked: z.boolean().describe("true = LOCK (protect), false = UNLOCK (allow transfer out)."),
      },
      outputSchema: { ...provenance, domain: z.string(), locked: z.boolean(), success: z.boolean() },
      annotations: IDEMPOTENT_WRITE,
    },
    async ({ domain, locked }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "domain.lock");
        if (elsewhere) return elsewhere;

        const res = await client.setRegistrarLock(domain, locked ? "LOCK" : "UNLOCK");
        return ok(
          res.success
            ? `${domain} is now ${locked ? "LOCKED" : "UNLOCKED"}.`
            : `Failed to ${locked ? "lock" : "unlock"} ${domain}.`,
          { ...namecheapProvenance(client), domain, locked, success: res.success },
        );
      }),
  );
}
