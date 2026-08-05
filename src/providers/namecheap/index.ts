/**
 * Namecheap behind the provider seam.
 *
 * A thin wrapper. `NamecheapClient` already returns normalised shapes, so this
 * adapts naming and adds the capability record; the XML, the rate limiter and
 * the error taxonomy stay where they are.
 *
 * One thing this does NOT do: change `setHosts`'s replace-all semantics. The
 * read-modify-write that makes it safe lives in `src/dns.ts` and is shared by
 * every provider — passing the full desired set to `writeRecords` is the
 * contract, and Namecheap is the provider for which that contract is literal.
 */

import type { NamecheapClient } from "../../client.js";
import { DEFAULT_TTL } from "../../dns.js";
import type {
  Availability,
  Capability,
  DnsProvider,
  ProviderCapabilities,
  ProviderRecord,
  RecordType,
  ResolvedAccount,
  WriteReport,
} from "../types.js";

const SUPPORTS: ReadonlySet<Capability> = new Set<Capability>([
  "dns.read",
  "dns.write",
  "nameservers.read",
  "nameservers.write",
  "domain.list",
  "domain.info",
  "domain.availability",
  "domain.register",
  "domain.renew",
  "domain.reactivate",
  "domain.transfer",
  "domain.lock",
  "domain.privacy",
  "email.forwarding",
  "account.balance",
]);

/** TTL 60–60000 per the API; the pseudo-types are Namecheap's own and exist nowhere else. */
export const NAMECHEAP_CAPABILITIES: ProviderCapabilities = {
  supports: SUPPORTS,
  recordTypes: new Set<RecordType>([
    "A",
    "AAAA",
    "CNAME",
    "MX",
    "MXE",
    "TXT",
    "URL",
    "URL301",
    "FRAME",
    "NS",
    "CAA",
  ]),
  ttl: { min: 60, max: 60_000, default: DEFAULT_TTL },
  atomicEdits: true,
};

export class NamecheapProvider implements DnsProvider {
  readonly id = "namecheap" as const;
  readonly capabilities = NAMECHEAP_CAPABILITIES;

  /** Every domain on the account, lowercased. Cached; one paginated call fills it. */
  #domains: Set<string> | undefined;

  constructor(readonly client: NamecheapClient) {}

  accounts(): readonly string[] {
    return ["default"];
  }

  async #list(): Promise<Set<string>> {
    if (this.#domains !== undefined) return this.#domains;
    const found = new Set<string>();
    // Paginated: a caller with more than one page of domains would otherwise
    // have the tail of their account look like it belongs to nobody.
    for (let page = 1; page <= 50; page++) {
      const res = await this.client.getDomainList({ listType: "ALL", page, pageSize: 100 });
      for (const d of res.domains) found.add(d.name.toLowerCase());
      if (res.paging === undefined) break;
      // Every field on Paging is optional. Absent means the API did not say,
      // and guessing "one page" there would silently truncate the account.
      const { pageSize, totalItems } = res.paging;
      if (pageSize === undefined || totalItems === undefined) break;
      if (page * pageSize >= totalItems) break;
    }
    this.#domains = found;
    return found;
  }

  async owns(domain: string): Promise<ResolvedAccount | undefined> {
    const want = domain.trim().toLowerCase();
    const list = await this.#list();
    if (!list.has(want)) return undefined;
    return {
      provider: "namecheap",
      account: "default",
      environment: this.client.sandbox ? "sandbox" : "production",
    };
  }

  async readRecords(domain: string): Promise<ProviderRecord[]> {
    const { records } = await this.client.getHosts(domain);
    return records.map((r) => {
      const out: ProviderRecord = { name: r.name, type: r.type as RecordType, address: r.address };
      if (r.ttl !== undefined) out.ttl = r.ttl;
      if (r.mxPref !== undefined) out.mxPref = r.mxPref;
      if (r.id !== undefined) out.id = r.id;
      return out;
    });
  }

  /**
   * The whole set, verbatim.
   *
   * Namecheap's `setHosts` is replace-all, which is exactly what the seam's
   * contract asks for, so there is no diffing here. The safety comes from the
   * caller having built `next` with `applyOperations`.
   */
  async writeRecords(domain: string, next: readonly ProviderRecord[]): Promise<WriteReport> {
    await this.client.setHosts(
      domain,
      next.map((r) => ({
        name: r.name,
        type: r.type as never,
        address: r.address,
        ...(r.ttl === undefined ? {} : { ttl: r.ttl }),
        ...(r.mxPref === undefined ? {} : { mxPref: r.mxPref }),
      })),
    );
    return { applied: next.length, failed: [] };
  }

  /**
   * Availability, one call for the whole batch.
   *
   * `namecheap.domains.check` takes a comma-separated list, so unlike GoDaddy
   * this is a single request however many domains are asked about.
   *
   * Premium registration price is the one carried across. Namecheap returns
   * four separate premium prices (registration, renewal, transfer, restore)
   * and the seam has room for one; the tool still has the full shape from
   * `get_domain_pricing`.
   */
  async checkAvailability(domains: readonly string[]): Promise<Availability[]> {
    const res = await this.client.checkDomains([...domains]);
    return res.map((r) => ({
      domain: r.domain,
      available: r.available,
      premium: r.isPremium,
      ...(r.premiumRegistrationPrice === undefined ? {} : { price: r.premiumRegistrationPrice }),
    }));
  }

  async readNameservers(domain: string): Promise<string[]> {
    return (await this.client.getNameservers(domain)).nameservers;
  }

  async writeNameservers(domain: string, nameservers: readonly string[]): Promise<void> {
    await this.client.setCustomNameservers(domain, [...nameservers]);
  }
}
