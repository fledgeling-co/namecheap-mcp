/**
 * GoDaddy, v3 only.
 *
 * Two auth schemes exist in GoDaddy's docs and they belong to different APIs.
 * `Authorization: sso-key {KEY}:{SECRET}` is v1. This client speaks v3, whose
 * OpenAPI declares `bearerAuth`: `Authorization: Bearer {PAT}`.
 *
 * What v3 has, from its own spec (Domain Lifecycle Management API 3.1.0), is
 * ten paths. What it lacks is most of what a registrar API usually has: no
 * renew, no reactivate, no transfer, no registrar lock, no privacy control, no
 * email forwarding. Those are absent from `supports` and the tool layer turns
 * them into a stated refusal rather than a failure.
 *
 * Two shapes here are consequences of the spec rather than choices:
 *
 *  - **There is no list-domains endpoint.** Routing cannot enumerate an
 *    account, so it probes `GET /domain-names/{domain}` per account and caches
 *    the answer.
 *  - **There is no record update.** `POST` creates, `DELETE /{recordId}`
 *    removes, and nothing edits. An edit is delete-then-create, which is not
 *    atomic, and a create that fails after its delete leaves the record simply
 *    gone. Every write says so.
 */

import {
  clampTtl,
  type Availability,
  type Capability,
  type DnsProvider,
  type ProviderCapabilities,
  type ProviderRecord,
  type RecordType,
  type ResolvedAccount,
  type WriteReport,
} from "../types.js";

const SUPPORTS: ReadonlySet<Capability> = new Set<Capability>([
  "dns.read",
  "dns.write",
  "nameservers.write",
  "domain.info",
  "domain.availability",
  // NOT "domain.register". v3 has POST /registrations, but using it means
  // modelling contacts, consent records and agreement acceptance, and every
  // test spends real money. Claiming a capability with no method behind it is
  // a lie the tool layer cannot detect, so the claim is withdrawn until the
  // method exists.
]);

/** From the v3 spec: TTL 600–86400, and a type set that has ALIAS/SOA but none of Namecheap's pseudo-types. */
export const GODADDY_CAPABILITIES: ProviderCapabilities = {
  supports: SUPPORTS,
  recordTypes: new Set<RecordType>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "SOA", "CAA", "ALIAS"]),
  ttl: { min: 600, max: 86_400, default: 3600 },
  atomicEdits: false,
};

/** The environments the spec's server-URL variable allows. */
export const GODADDY_ENVIRONMENTS = ["godaddy", "ote-godaddy", "test-godaddy", "dev-godaddy"] as const;
export type GodaddyEnvironment = (typeof GODADDY_ENVIRONMENTS)[number];

export interface GodaddyAccount {
  readonly label: string;
  readonly pat: string;
  readonly environment: GodaddyEnvironment;
}

export function baseUrl(environment: GodaddyEnvironment): string {
  return `https://api.${environment}.com/v3/domains`;
}

interface WireRecord {
  recordId?: string;
  name: string;
  type: string;
  data: string;
  ttl: number;
  priority?: number;
  port?: number;
  weight?: number;
  service?: string;
  protocol?: string;
}

export class GodaddyApiError extends Error {
  constructor(
    readonly status: number,
    readonly account: string,
    readonly body: string,
  ) {
    super(`GoDaddy ${String(status)} on account "${account}": ${body.slice(0, 300)}`);
    this.name = "GodaddyApiError";
  }
}

export interface GodaddyOptions {
  readonly accounts: readonly GodaddyAccount[];
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class GodaddyProvider implements DnsProvider {
  readonly id = "godaddy" as const;
  readonly capabilities = GODADDY_CAPABILITIES;

  readonly #accounts: readonly GodaddyAccount[];
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  /** domain -> label that answered, or null for "asked everyone, nobody has it". */
  readonly #owner = new Map<string, string | null>();

  constructor(opts: GodaddyOptions) {
    this.#accounts = opts.accounts;
    this.#fetch = opts.fetchImpl ?? fetch;
    this.#timeoutMs = opts.timeoutMs ?? 30_000;
  }

  accounts(): readonly string[] {
    return this.#accounts.map((a) => a.label);
  }

  #account(label?: string): GodaddyAccount {
    if (label === undefined) {
      const first = this.#accounts[0];
      if (first === undefined) throw new Error("No GoDaddy accounts are configured");
      return first;
    }
    const hit = this.#accounts.find((a) => a.label === label);
    if (hit === undefined) throw new Error(`No GoDaddy account labelled "${label}"`);
    return hit;
  }

  async #call(acct: GodaddyAccount, method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await this.#fetch(`${baseUrl(acct.environment)}${path}`, {
      method,
      headers: {
        // Bearer, not sso-key. sso-key is the v1 scheme and v3 rejects it.
        Authorization: `Bearer ${acct.pat}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });

    if (res.status === 204) return undefined;
    const text = await res.text();
    if (!res.ok) throw new GodaddyApiError(res.status, acct.label, text);
    if (text.trim() === "") return undefined;
    return JSON.parse(text);
  }

  /**
   * Which account holds this domain?
   *
   * v3 has no list endpoint, so this asks each account for the specific
   * domain and takes the first that answers 200. N calls on a cold miss,
   * cached after — including the miss, so a domain nobody owns is not
   * re-probed on every tool call.
   *
   * A 403 is treated as "not this account" rather than as an error: the
   * quickstart says a 403 can mean the account is not eligible for the API at
   * all, and either way that account cannot serve the domain. Anything else
   * propagates, because a 500 from one account is not evidence about the
   * others.
   */
  async owns(domain: string): Promise<ResolvedAccount | undefined> {
    const key = domain.trim().toLowerCase();
    const cached = this.#owner.get(key);
    if (cached === null) return undefined;
    if (cached !== undefined) {
      const acct = this.#account(cached);
      return { provider: "godaddy", account: acct.label, environment: acct.environment };
    }

    for (const acct of this.#accounts) {
      try {
        await this.#call(acct, "GET", `/domain-names/${encodeURIComponent(key)}`);
        this.#owner.set(key, acct.label);
        return { provider: "godaddy", account: acct.label, environment: acct.environment };
      } catch (err) {
        if (err instanceof GodaddyApiError && (err.status === 404 || err.status === 403)) continue;
        throw err;
      }
    }

    this.#owner.set(key, null);
    return undefined;
  }

  async readRecords(domain: string, account?: string): Promise<ProviderRecord[]> {
    const acct = this.#account(account ?? (await this.owns(domain))?.account);
    const raw = (await this.#call(acct, "GET", `/zones/${encodeURIComponent(domain)}/dns-records`)) as
      | { records?: WireRecord[] }
      | WireRecord[]
      | undefined;

    // The spec's DNSRecords schema is a wrapper in some responses and a bare
    // array in others. Accept both rather than guessing which.
    const list: WireRecord[] = Array.isArray(raw) ? raw : (raw?.records ?? []);

    return list.map((r) => {
      const rec: ProviderRecord = {
        name: r.name,
        type: r.type as RecordType,
        address: r.data,
        ttl: r.ttl,
      };
      if (r.recordId !== undefined) rec.id = r.recordId;
      if (r.priority !== undefined) rec.mxPref = r.priority;
      return rec;
    });
  }

  /**
   * Apply `next` as the whole desired set.
   *
   * Diff, delete what left, create what arrived. A record present in both and
   * unchanged is not touched — v3 charges against a monthly quota and a
   * needless delete/create pair is two calls and a window where the record
   * does not exist.
   *
   * **Not atomic, and it says so.** Every changed record is a DELETE then a
   * POST. If the POST fails, the record is gone rather than wrong, and the
   * caller is told which ones are in that state.
   */
  async writeRecords(domain: string, next: readonly ProviderRecord[], account?: string): Promise<WriteReport> {
    const acct = this.#account(account ?? (await this.owns(domain))?.account);
    const current = await this.readRecords(domain, acct.label);

    const notes: string[] = [];
    const wanted: ProviderRecord[] = next.map((r) => {
      const { ttl, adjusted } = clampTtl(r.ttl, this.capabilities);
      if (adjusted !== undefined) notes.push(`${r.name} ${r.type}: ${adjusted}`);
      return { ...r, ttl };
    });

    const key = (r: ProviderRecord): string =>
      `${r.name.toLowerCase()} ${r.type.toUpperCase()} ${r.address.trim()} ${String(r.ttl ?? "")} ${String(r.mxPref ?? "")}`;

    const currentKeys = new Set(current.map(key));
    const wantedKeys = new Set(wanted.map(key));

    const toDelete = current.filter((r) => !wantedKeys.has(key(r)));
    const toCreate = wanted.filter((r) => !currentKeys.has(key(r)));

    const failed: { record: ProviderRecord; reason: string }[] = [];
    let applied = 0;

    for (const r of toDelete) {
      if (r.id === undefined) {
        failed.push({ record: r, reason: "GoDaddy returned no recordId for this record, so it cannot be deleted" });
        continue;
      }
      try {
        await this.#call(acct, "DELETE", `/zones/${encodeURIComponent(domain)}/dns-records/${encodeURIComponent(r.id)}`);
        applied += 1;
      } catch (err) {
        failed.push({ record: r, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    for (const r of toCreate) {
      const body: WireRecord = {
        name: r.name,
        type: r.type,
        data: r.address,
        ttl: r.ttl ?? this.capabilities.ttl.default,
      };
      if (r.mxPref !== undefined) body.priority = r.mxPref;
      try {
        await this.#call(acct, "POST", `/zones/${encodeURIComponent(domain)}/dns-records`, body);
        applied += 1;
      } catch (err) {
        failed.push({ record: r, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    const warning =
      toDelete.length > 0 && toCreate.length > 0
        ? "GoDaddy's v3 API has no record update, so each edit was a delete followed by a create. " +
          "These are separate calls: a create that failed after its delete leaves the record absent, not stale. " +
          "Check `failed` before assuming the zone is what you asked for."
        : undefined;

    const all = [...notes, ...(warning === undefined ? [] : [warning])];
    return {
      applied,
      failed,
      ...(all.length > 0 ? { nonAtomicWarning: all.join(" ") } : {}),
    };
  }

  /**
   * Availability, one call per batch.
   *
   * `GET /check-availability` takes a single `domain` per the v3 spec, so a
   * batch is N requests. Kept sequential: the announcement puts the rate limit
   * at 60 requests a second and the monthly quota at 20,000, and a burst is
   * the shape that trips the first while a loop wastes the second.
   *
   * A domain that errors is reported as unavailable ONLY if GoDaddy said so.
   * Anything else propagates, because "we could not check" and "you cannot
   * have it" are different answers and collapsing them would have a caller
   * abandon a domain that is free.
   */
  async checkAvailability(domains: readonly string[], account?: string): Promise<Availability[]> {
    const acct = this.#account(account);
    const out: Availability[] = [];
    for (const d of domains) {
      const raw = (await this.#call(acct, "GET", `/check-availability?domain=${encodeURIComponent(d)}`)) as
        | { domain?: string; available?: boolean; price?: number; currency?: string; premium?: boolean }
        | undefined;
      out.push({
        domain: raw?.domain ?? d,
        available: raw?.available === true,
        ...(raw?.premium === undefined ? {} : { premium: raw.premium }),
        // The spec returns price as a number in micro-units of the currency;
        // it is passed through as text because the three providers disagree
        // about scale and this is not the place to guess.
        ...(raw?.price === undefined ? {} : { price: String(raw.price) }),
        ...(raw?.currency === undefined ? {} : { currency: raw.currency }),
      });
    }
    return out;
  }

  async writeNameservers(domain: string, nameservers: readonly string[], account?: string): Promise<void> {
    const acct = this.#account(account ?? (await this.owns(domain))?.account);
    // The spec requires at least two and at most thirteen.
    await this.#call(acct, "PUT", `/domain-names/${encodeURIComponent(domain)}/nameservers`, [...nameservers]);
  }
}
