/**
 * Which provider serves this domain?
 *
 * Auto-routing, because a caller should not have to know where a domain
 * lives. The order is cheapest-first:
 *
 *  1. **Route 53** — one `list-hosted-zones` gives every zone.
 *  2. **Namecheap** — one paginated `domains.getList`.
 *  3. **GoDaddy** — no list endpoint exists, so it probes per account.
 *
 * A domain none of them claims is reported unresolved with what was searched.
 * **Never defaulted to a provider.** A default here writes DNS somewhere the
 * user did not mean, and the failure would be silent.
 */

import type { DnsProvider, ProviderId, ResolvedAccount } from "./types.js";

export interface Resolution {
  readonly provider: DnsProvider;
  readonly account: ResolvedAccount;
}

export class UnresolvedDomainError extends Error {
  constructor(
    readonly domain: string,
    readonly searched: readonly ProviderId[],
  ) {
    super(
      `No configured provider holds ${domain}. Searched: ${searched.join(", ") || "(none configured)"}. ` +
        `If the domain is new, or is at a registrar this server does not speak to, pass \`provider\` explicitly.`,
    );
    this.name = "UnresolvedDomainError";
  }
}

export interface RegistryOptions {
  /** In the order they should be asked. */
  readonly providers: readonly DnsProvider[];
  /** How long a resolution stays good. Domains move between registrars rarely; 15 minutes is generous. */
  readonly cacheTtlMs?: number;
  readonly nowMs?: () => number;
}

export class ProviderRegistry {
  readonly #providers: readonly DnsProvider[];
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, { at: number; res: Resolution | null }>();

  constructor(opts: RegistryOptions) {
    this.#providers = opts.providers;
    this.#ttlMs = opts.cacheTtlMs ?? 15 * 60_000;
    this.#now = opts.nowMs ?? Date.now;
  }

  get providers(): readonly DnsProvider[] {
    return this.#providers;
  }

  byId(id: ProviderId): DnsProvider | undefined {
    return this.#providers.find((p) => p.id === id);
  }

  /**
   * Resolve, or throw `UnresolvedDomainError`.
   *
   * A provider that throws while being asked does NOT stop the search — one
   * registrar's outage should not make a domain at another unreachable — but
   * the failure is remembered and reported if nothing else claims the domain,
   * so "not found" is never confused with "could not look".
   */
  async resolve(domain: string, override?: ProviderId): Promise<Resolution> {
    if (override !== undefined) {
      const p = this.byId(override);
      if (p === undefined) throw new UnresolvedDomainError(domain, this.#providers.map((x) => x.id));
      const owned = await p.owns(domain).catch(() => undefined);
      return { provider: p, account: owned ?? { provider: p.id, account: p.accounts()[0] ?? "default" } };
    }

    const key = domain.trim().toLowerCase();
    const hit = this.#cache.get(key);
    if (hit !== undefined && this.#now() - hit.at < this.#ttlMs) {
      if (hit.res === null) throw new UnresolvedDomainError(domain, this.#providers.map((p) => p.id));
      return hit.res;
    }

    const failures: string[] = [];
    for (const p of this.#providers) {
      let owned: ResolvedAccount | undefined;
      try {
        owned = await p.owns(key);
      } catch (err) {
        failures.push(`${p.id}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (owned === undefined) continue;
      const res: Resolution = { provider: p, account: owned };
      this.#cache.set(key, { at: this.#now(), res });
      return res;
    }

    // Only cache a clean miss. A miss caused by an error is not a fact about
    // where the domain lives, and caching it would make an outage sticky.
    if (failures.length === 0) this.#cache.set(key, { at: this.#now(), res: null });

    const e = new UnresolvedDomainError(domain, this.#providers.map((p) => p.id));
    if (failures.length > 0) {
      e.message += ` Some providers could not be reached: ${failures.join("; ")}.`;
    }
    throw e;
  }

  /** Drop a cached answer, for when a domain has just been registered or transferred. */
  forget(domain: string): void {
    this.#cache.delete(domain.trim().toLowerCase());
  }
}
