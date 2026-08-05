import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { NamecheapClient } from "../client.js";
import type { ProviderRegistry } from "../providers/registry.js";
import { refuseIfNotNamecheap } from "./routing.js";
import { attr, toArray, type XmlNode } from "../xml.js";
import { guard, ok, READ_ONLY, type ToolResult } from "./util.js";

export function registerDomainTools(server: McpServer, client: NamecheapClient, registry: ProviderRegistry): void {
  // --- check_domain_availability ---------------------------------------------
  server.registerTool(
    "check_domain_availability",
    {
      title: "Check domain availability",
      description:
        "Check whether one or more domains are available to register, in a single batch call. Returns availability " +
        "plus premium-domain pricing (registration/renewal/transfer) and any ICANN/EAP fees for premium names. " +
        "Pass fully-qualified domains including the TLD, e.g. [\"example.com\", \"example.io\"]. Read-only.",
      inputSchema: {
        domains: z
          .array(z.string().min(3).describe("A domain including its TLD, e.g. example.com"))
          .min(1)
          .max(50)
          .describe("1-50 domains to check in one batch (one API credit total)."),
      },
      outputSchema: {
        sandbox: z.boolean(),
        results: z.array(
          z.object({
            domain: z.string(),
            available: z.boolean(),
            isPremium: z.boolean(),
            premiumRegistrationPrice: z.string().optional(),
            premiumRenewalPrice: z.string().optional(),
            premiumTransferPrice: z.string().optional(),
            icannFee: z.string().optional(),
            eapFee: z.string().optional(),
            note: z.string().optional(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    async ({ domains }): Promise<ToolResult> =>
      guard(async () => {
        const results = await client.checkDomains(domains);
        const structured = {
          sandbox: client.sandbox,
          results: results.map((r) => ({
            domain: r.domain,
            available: r.available,
            isPremium: r.isPremium,
            ...(r.premiumRegistrationPrice ? { premiumRegistrationPrice: r.premiumRegistrationPrice } : {}),
            ...(r.premiumRenewalPrice ? { premiumRenewalPrice: r.premiumRenewalPrice } : {}),
            ...(r.premiumTransferPrice ? { premiumTransferPrice: r.premiumTransferPrice } : {}),
            ...(r.icannFee && r.icannFee !== "0" ? { icannFee: r.icannFee } : {}),
            ...(r.eapFee && r.eapFee !== "0" ? { eapFee: r.eapFee } : {}),
            ...(r.description ? { note: r.description } : {}),
          })),
        };
        const summary = results
          .map((r) => {
            const tag = r.available ? "AVAILABLE" : "taken";
            const prem = r.isPremium
              ? ` (PREMIUM — register ${r.premiumRegistrationPrice ?? "?"}, renew ${r.premiumRenewalPrice ?? "?"})`
              : "";
            return `${r.domain}: ${tag}${prem}`;
          })
          .join("\n");
        return ok(summary || "No results returned.", structured);
      }),
  );

  // --- get_domain_pricing -----------------------------------------------------
  server.registerTool(
    "get_domain_pricing",
    {
      title: "Get domain pricing",
      description:
        "Get Namecheap's list price for one or more TLDs and an action (register / renew / transfer / reactivate). " +
        "Distils users.getPricing: returns the per-year price tiers for each requested TLD. Note these are standard " +
        "(non-premium) TLD prices — for premium domains use check_domain_availability, which returns premium pricing. " +
        "Read-only.",
      inputSchema: {
        tlds: z
          .array(z.string().min(2).describe("A TLD without the leading dot, e.g. com, io, co.uk"))
          .min(1)
          .max(20)
          .describe("TLDs to price (each is one API call, so mind the rate limit)."),
        action: z
          .enum(["register", "renew", "transfer", "reactivate"])
          .default("register")
          .describe("Which price to look up."),
        promotionCode: z.string().optional().describe("Optional Namecheap promotion/coupon code."),
      },
      outputSchema: {
        sandbox: z.boolean(),
        action: z.string(),
        pricing: z.array(
          z.object({
            tld: z.string(),
            prices: z.array(
              z.object({
                duration: z.string().optional(),
                durationType: z.string().optional(),
                price: z.string().optional(),
                regularPrice: z.string().optional(),
                yourPrice: z.string().optional(),
                currency: z.string().optional(),
              }),
            ),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    async ({ tlds, action, promotionCode }): Promise<ToolResult> =>
      guard(async () => {
        const category = { register: "REGISTER", renew: "RENEW", transfer: "TRANSFER", reactivate: "REACTIVATE" }[
          action
        ];
        const pricing: Array<{ tld: string; prices: PriceRow[] }> = [];
        for (const tld of tlds) {
          const raw = await client.getPricingRaw({
            productType: "DOMAIN",
            productCategory: category,
            actionName: category,
            productName: tld.replace(/^\./, ""),
            promotionCode,
          });
          pricing.push({ tld, prices: extractPrices(raw, tld) });
        }
        const summary = pricing
          .map((p) => {
            if (p.prices.length === 0) return `${p.tld}: no ${action} pricing returned`;
            const first = p.prices[0]!;
            return `${p.tld}: ${first.yourPrice ?? first.price ?? "?"} ${first.currency ?? ""}/yr (${action})`;
          })
          .join("\n");
        return ok(summary || "No pricing returned.", { sandbox: client.sandbox, action, pricing });
      }),
  );

  // --- list_domains -----------------------------------------------------------
  server.registerTool(
    "list_domains",
    {
      title: "List domains in account",
      description:
        "List the domains in your Namecheap account with paging and filtering. Each entry summarises expiry, lock, " +
        "auto-renew, WhoisGuard and whether the domain uses Namecheap DNS. Use get_domain_info for a full single-domain " +
        "view. Read-only.",
      inputSchema: {
        listType: z
          .enum(["ALL", "EXPIRING", "EXPIRED"])
          .default("ALL")
          .describe("Filter by lifecycle state."),
        searchTerm: z.string().optional().describe("Substring to filter domain names by."),
        page: z.number().int().min(1).default(1).describe("1-based page number."),
        pageSize: z.number().int().min(10).max(100).default(20).describe("Results per page (10-100)."),
        sortBy: z
          .enum(["NAME", "NAME_DESC", "EXPIREDATE", "EXPIREDATE_DESC", "CREATEDATE", "CREATEDATE_DESC"])
          .optional()
          .describe("Sort order."),
      },
      outputSchema: {
        sandbox: z.boolean(),
        paging: z.object({
          totalItems: z.number().optional(),
          currentPage: z.number().optional(),
          pageSize: z.number().optional(),
        }),
        domains: z.array(
          z.object({
            name: z.string(),
            expires: z.string().optional(),
            isExpired: z.boolean(),
            isLocked: z.boolean(),
            autoRenew: z.boolean(),
            isPremium: z.boolean(),
            usesNamecheapDns: z.boolean(),
            whoisGuard: z.string().optional(),
          }),
        ),
      },
      annotations: READ_ONLY,
    },
    async ({ listType, searchTerm, page, pageSize, sortBy }): Promise<ToolResult> =>
      guard(async () => {
        const { domains, paging } = await client.getDomainList({ listType, searchTerm, page, pageSize, sortBy });
        const structured = {
          sandbox: client.sandbox,
          paging,
          domains: domains.map((d) => ({
            name: d.name,
            ...(d.expires ? { expires: d.expires } : {}),
            isExpired: d.isExpired,
            isLocked: d.isLocked,
            autoRenew: d.autoRenew,
            isPremium: d.isPremium,
            usesNamecheapDns: d.isOurDns,
            ...(d.whoisGuard ? { whoisGuard: d.whoisGuard } : {}),
          })),
        };
        const header = `${domains.length} domain(s)${
          paging.totalItems ? ` of ${paging.totalItems} total (page ${paging.currentPage})` : ""
        }:`;
        const body = domains
          .map((d) => `${d.name} — expires ${d.expires ?? "?"}${d.isLocked ? ", locked" : ""}${d.autoRenew ? ", auto-renew" : ""}`)
          .join("\n");
        return ok(`${header}\n${body}`, structured);
      }),
  );

  // --- get_domain_info --------------------------------------------------------
  server.registerTool(
    "get_domain_info",
    {
      title: "Get domain details",
      description:
        "Get a coherent single view of one domain: registration + expiry dates, registrar-lock status, WhoisGuard/privacy " +
        "state, and DNS provider / nameservers. Combines domains.getInfo with the registrar-lock lookup so you see " +
        "everything in one call. Read-only.",
      inputSchema: {
        domain: z.string().min(3).describe("The domain to inspect, e.g. example.com"),
      },
      outputSchema: {
        sandbox: z.boolean(),
        domain: z.string(),
        status: z.string().optional(),
        isPremium: z.boolean(),
        createdDate: z.string().optional(),
        expiredDate: z.string().optional(),
        locked: z.boolean().optional(),
        privacyEnabled: z.boolean().optional(),
        dnsProvider: z.string().optional(),
        usesNamecheapDns: z.boolean(),
        nameservers: z.array(z.string()),
      },
      annotations: READ_ONLY,
    },
    async ({ domain }): Promise<ToolResult> =>
      guard(async () => {
        const elsewhere = await refuseIfNotNamecheap(registry, domain, "domain.info");
        if (elsewhere) return elsewhere;

        const info = await client.getDomainInfo(domain);
        // Lock status lives in a separate command; fetch it too but don't fail
        // the whole call if only the lock lookup errors.
        let locked: boolean | undefined;
        try {
          locked = (await client.getRegistrarLock(domain)).locked;
        } catch {
          locked = undefined;
        }
        const structured = {
          sandbox: client.sandbox,
          domain: info.domainName,
          ...(info.status ? { status: info.status } : {}),
          isPremium: info.isPremium,
          ...(info.createdDate ? { createdDate: info.createdDate } : {}),
          ...(info.expiredDate ? { expiredDate: info.expiredDate } : {}),
          ...(locked !== undefined ? { locked } : {}),
          ...(info.whoisguardEnabled !== undefined ? { privacyEnabled: info.whoisguardEnabled } : {}),
          ...(info.dnsProvider ? { dnsProvider: info.dnsProvider } : {}),
          usesNamecheapDns: info.isUsingOurDns,
          nameservers: info.nameservers,
        };
        const summary =
          `${info.domainName}\n` +
          `  status: ${info.status ?? "?"}${info.isPremium ? " (premium)" : ""}\n` +
          `  created: ${info.createdDate ?? "?"}, expires: ${info.expiredDate ?? "?"}\n` +
          `  registrar lock: ${locked === undefined ? "unknown" : locked ? "LOCKED" : "unlocked"}\n` +
          `  privacy: ${info.whoisguardEnabled === undefined ? "unknown" : info.whoisguardEnabled ? "on" : "off"}\n` +
          `  DNS: ${info.dnsProvider ?? "?"} (Namecheap DNS: ${info.isUsingOurDns ? "yes" : "no"})\n` +
          `  nameservers: ${info.nameservers.join(", ") || "(none)"}`;
        return ok(summary, structured);
      }),
  );
}

interface PriceRow {
  duration?: string;
  durationType?: string;
  price?: string;
  regularPrice?: string;
  yourPrice?: string;
  currency?: string;
}

/**
 * Walk a UserGetPricingResult node down to the Price rows for a given TLD.
 * Traversal is defensive about nesting/case so it tolerates Namecheap's
 * inconsistent category naming across product types.
 */
export function extractPrices(raw: XmlNode | undefined, tld: string): PriceRow[] {
  if (!raw) return [];
  const want = tld.replace(/^\./, "").toLowerCase();
  const rows: PriceRow[] = [];
  for (const pt of toArray<XmlNode>(raw["ProductType"])) {
    for (const cat of toArray<XmlNode>(pt["ProductCategory"])) {
      for (const product of toArray<XmlNode>(cat["Product"])) {
        const name = (attr(product, "Name") ?? "").toLowerCase();
        if (name && name !== want) continue;
        for (const price of toArray<XmlNode>(product["Price"])) {
          rows.push({
            duration: attr(price, "Duration"),
            durationType: attr(price, "DurationType"),
            price: attr(price, "Price"),
            regularPrice: attr(price, "RegularPrice"),
            yourPrice: attr(price, "YourPrice"),
            currency: attr(price, "Currency"),
          });
        }
      }
    }
  }
  return rows;
}
