/**
 * What every provider must be able to do, and what it will admit it cannot.
 *
 * Three registrars/DNS hosts sit behind one tool surface: Namecheap's XML API,
 * GoDaddy's v3 JSON API, and Route 53 through the `aws` CLI. They disagree
 * about almost everything, and the point of this file is to make the
 * disagreements explicit rather than let a tool discover them at runtime.
 *
 * The rule that shapes the design: **a missing capability is an answer, not an
 * error.** GoDaddy's v3 API exposes no privacy control at all. Asking for one
 * should return a sentence saying so and naming where it can be done, exactly
 * the way an absent extractor returns a reason rather than an empty string. A
 * thrown error reads as "something broke"; a stated refusal reads as "this is
 * not a thing here".
 */

/** Every DNS record type any provider here understands. Per-provider subsets live in `ProviderCapabilities`. */
export const ALL_RECORD_TYPES = [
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
  "SRV",
  "SOA",
  "ALIAS",
] as const;

export type RecordType = (typeof ALL_RECORD_TYPES)[number];

export const PROVIDER_IDS = ["namecheap", "godaddy", "route53"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/**
 * Every operation a tool might ask for.
 *
 * Named after intent rather than after any one provider's endpoint, so that
 * `dns.write` covers Namecheap's replace-all `setHosts`, Route 53's
 * `ChangeResourceRecordSets` and GoDaddy's create/delete pair.
 */
export const CAPABILITIES = [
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
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export interface ProviderCapabilities {
  readonly supports: ReadonlySet<Capability>;
  /** The record types this provider will accept. A type outside it is refused, never silently dropped. */
  readonly recordTypes: ReadonlySet<RecordType>;
  /** Inclusive TTL bounds. Namecheap 60–60000, GoDaddy 600–86400, Route 53 0–2147483647. */
  readonly ttl: { readonly min: number; readonly max: number; readonly default: number };
  /**
   * True when one edit is applied as a single atomic operation.
   *
   * False for GoDaddy, whose v3 API has no record update: an edit is a DELETE
   * followed by a POST, and a POST that fails after its DELETE leaves the
   * record simply gone. Callers are told this per record rather than finding
   * out from the zone.
   */
  readonly atomicEdits: boolean;
}

/** One DNS record, flat. See `rrset.ts` for why Route 53 needs expanding into this shape. */
export interface ProviderRecord {
  name: string;
  type: RecordType;
  address: string;
  ttl?: number;
  mxPref?: number;
  /** Provider-assigned handle. Namecheap HostId, GoDaddy recordId, or a synthetic `name/type` for Route 53. */
  id?: string;
}

export interface WriteReport {
  readonly applied: number;
  readonly failed: readonly { readonly record: ProviderRecord; readonly reason: string }[];
  /** Set when the provider could not apply the change as one operation. */
  readonly nonAtomicWarning?: string;
}

/** One availability answer. Premium pricing is provider-shaped and stays a string. */
export interface Availability {
  readonly domain: string;
  readonly available: boolean;
  readonly premium?: boolean;
  readonly price?: string;
  readonly currency?: string;
}

export interface ResolvedAccount {
  readonly provider: ProviderId;
  /** Which set of credentials answered. `default` for single-account providers. */
  readonly account: string;
  /** GoDaddy's environment, Namecheap's sandbox flag as a word, or undefined for Route 53. */
  readonly environment?: string;
}

/**
 * The seam every tool talks to.
 *
 * Deliberately narrow. Anything a provider cannot do is absent from
 * `capabilities.supports` and the method throws `UnsupportedCapabilityError`
 * if called anyway — the tool layer is expected to check first and return a
 * refusal, so reaching the throw means a tool forgot.
 */
export interface DnsProvider {
  readonly id: ProviderId;
  readonly capabilities: ProviderCapabilities;

  /** Which accounts this provider holds credentials for. */
  accounts(): readonly string[];

  /** Can this provider serve this domain right now? Used by the registry to route. */
  owns(domain: string): Promise<ResolvedAccount | undefined>;

  readRecords(domain: string, account?: string): Promise<ProviderRecord[]>;

  /**
   * Apply `next` as the complete desired record set for the domain.
   *
   * Every provider takes the whole set, whatever its wire API does with it:
   * Namecheap submits it verbatim, Route 53 diffs it into a change batch, and
   * GoDaddy diffs it into deletes and creates. Passing the full set keeps the
   * read-modify-write in one place — `applyOperations` in `src/dns.ts` — and
   * out of three providers.
   */
  writeRecords(domain: string, next: readonly ProviderRecord[], account?: string): Promise<WriteReport>;

  readNameservers?(domain: string, account?: string): Promise<string[]>;
  writeNameservers?(domain: string, nameservers: readonly string[], account?: string): Promise<void>;

  /**
   * Is this domain registrable?
   *
   * Optional on the interface because Route 53 has no answer at all — it hosts
   * DNS and does not sell domains. Present only where `domain.availability` is
   * in `supports`, and the two must agree: a capability claimed without the
   * method behind it is a lie the tool layer cannot detect.
   */
  checkAvailability?(domains: readonly string[], account?: string): Promise<Availability[]>;
}

export class UnsupportedCapabilityError extends Error {
  constructor(
    readonly provider: ProviderId,
    readonly capability: Capability,
    readonly advice: string,
  ) {
    super(`${provider} does not support ${capability}. ${advice}`);
    this.name = "UnsupportedCapabilityError";
  }
}

export function supports(p: DnsProvider, c: Capability): boolean {
  return p.capabilities.supports.has(c);
}

/**
 * Clamp a TTL into a provider's range, reporting when it moved.
 *
 * Reporting rather than silently clamping: a caller who asked for 60 on
 * GoDaddy and got 600 should be told, because their intent (a fast cutover)
 * is not what happened.
 */
export function clampTtl(ttl: number | undefined, caps: ProviderCapabilities): { ttl: number; adjusted?: string } {
  const wanted = ttl ?? caps.ttl.default;
  if (wanted < caps.ttl.min) {
    return { ttl: caps.ttl.min, adjusted: `TTL ${wanted} raised to this provider's minimum of ${caps.ttl.min}` };
  }
  if (wanted > caps.ttl.max) {
    return { ttl: caps.ttl.max, adjusted: `TTL ${wanted} lowered to this provider's maximum of ${caps.ttl.max}` };
  }
  return { ttl: wanted };
}
