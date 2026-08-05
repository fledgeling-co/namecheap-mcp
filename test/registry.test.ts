import { describe, expect, it } from "vitest";
import { ProviderRegistry, UnresolvedDomainError } from "../src/providers/registry.js";
import type { DnsProvider, ProviderId, ProviderRecord, ResolvedAccount, WriteReport } from "../src/providers/types.js";

/** A provider that owns a fixed set of domains, or throws. */
function stub(id: ProviderId, owned: string[], opts: { throws?: string; onOwns?: () => void } = {}): DnsProvider {
  return {
    id,
    capabilities: {
      supports: new Set(["dns.read"]),
      recordTypes: new Set(["A"]),
      ttl: { min: 0, max: 100, default: 10 },
      atomicEdits: true,
    },
    accounts: () => ["default"],
    owns: async (d): Promise<ResolvedAccount | undefined> => {
      opts.onOwns?.();
      if (opts.throws !== undefined) throw new Error(opts.throws);
      return owned.includes(d.toLowerCase()) ? { provider: id, account: "default" } : undefined;
    },
    readRecords: async (): Promise<ProviderRecord[]> => [],
    writeRecords: async (): Promise<WriteReport> => ({ applied: 0, failed: [] }),
  };
}

describe("resolution order", () => {
  it("asks providers in order and stops at the first that owns the domain", async () => {
    let r53 = 0;
    let nc = 0;
    const reg = new ProviderRegistry({
      providers: [
        stub("route53", ["example.com"], { onOwns: () => (r53 += 1) }),
        stub("namecheap", ["example.com"], { onOwns: () => (nc += 1) }),
      ],
    });
    expect((await reg.resolve("example.com")).provider.id).toBe("route53");
    expect(r53).toBe(1);
    expect(nc).toBe(0);
  });

  it("falls through to a later provider", async () => {
    const reg = new ProviderRegistry({ providers: [stub("route53", []), stub("godaddy", ["example.com"])] });
    expect((await reg.resolve("example.com")).provider.id).toBe("godaddy");
  });

  it("matches case-insensitively", async () => {
    const reg = new ProviderRegistry({ providers: [stub("namecheap", ["example.com"])] });
    expect((await reg.resolve("EXAMPLE.com")).provider.id).toBe("namecheap");
  });
});

describe("unresolved", () => {
  it("throws rather than defaulting to a provider", async () => {
    // A default here writes DNS somewhere the user did not mean.
    const reg = new ProviderRegistry({ providers: [stub("route53", []), stub("namecheap", [])] });
    await expect(reg.resolve("nope.com")).rejects.toThrow(UnresolvedDomainError);
  });

  it("names what it searched, so the answer is actionable", async () => {
    const reg = new ProviderRegistry({ providers: [stub("route53", []), stub("namecheap", [])] });
    await expect(reg.resolve("nope.com")).rejects.toThrow(/route53, namecheap/);
  });

  it("suggests the explicit override for a domain that does not exist yet", async () => {
    const reg = new ProviderRegistry({ providers: [stub("namecheap", [])] });
    await expect(reg.resolve("brand-new.com")).rejects.toThrow(/pass `provider` explicitly/);
  });
});

describe("failures during the search", () => {
  it("keeps searching when one provider throws", async () => {
    // One registrar's outage must not make a domain at another unreachable.
    const reg = new ProviderRegistry({
      providers: [stub("route53", [], { throws: "credentials expired" }), stub("namecheap", ["example.com"])],
    });
    expect((await reg.resolve("example.com")).provider.id).toBe("namecheap");
  });

  it("distinguishes 'not found' from 'could not look'", async () => {
    const reg = new ProviderRegistry({ providers: [stub("route53", [], { throws: "credentials expired" })] });
    await expect(reg.resolve("example.com")).rejects.toThrow(/could not be reached: route53: credentials expired/);
  });

  it("does not cache a miss caused by an error", async () => {
    // Caching it would make an outage sticky for the cache lifetime.
    let asked = 0;
    const reg = new ProviderRegistry({
      providers: [stub("route53", [], { throws: "boom", onOwns: () => (asked += 1) })],
    });
    await expect(reg.resolve("example.com")).rejects.toThrow();
    await expect(reg.resolve("example.com")).rejects.toThrow();
    expect(asked).toBe(2);
  });
});

describe("caching", () => {
  it("caches a hit", async () => {
    let asked = 0;
    const reg = new ProviderRegistry({ providers: [stub("namecheap", ["example.com"], { onOwns: () => (asked += 1) })] });
    await reg.resolve("example.com");
    await reg.resolve("example.com");
    expect(asked).toBe(1);
  });

  it("caches a clean miss", async () => {
    let asked = 0;
    const reg = new ProviderRegistry({ providers: [stub("namecheap", [], { onOwns: () => (asked += 1) })] });
    await expect(reg.resolve("nope.com")).rejects.toThrow();
    await expect(reg.resolve("nope.com")).rejects.toThrow();
    expect(asked).toBe(1);
  });

  it("expires", async () => {
    let now = 0;
    let asked = 0;
    const reg = new ProviderRegistry({
      providers: [stub("namecheap", ["example.com"], { onOwns: () => (asked += 1) })],
      cacheTtlMs: 1000,
      nowMs: () => now,
    });
    await reg.resolve("example.com");
    now = 1001;
    await reg.resolve("example.com");
    expect(asked).toBe(2);
  });

  it("forget() drops an entry, for a domain just registered or transferred", async () => {
    let asked = 0;
    const reg = new ProviderRegistry({ providers: [stub("namecheap", ["example.com"], { onOwns: () => (asked += 1) })] });
    await reg.resolve("example.com");
    reg.forget("example.com");
    await reg.resolve("example.com");
    expect(asked).toBe(2);
  });
});

describe("explicit override", () => {
  it("uses the named provider even when another owns the domain", async () => {
    const reg = new ProviderRegistry({ providers: [stub("route53", ["example.com"]), stub("godaddy", [])] });
    expect((await reg.resolve("example.com", "godaddy")).provider.id).toBe("godaddy");
  });

  it("works for a domain nobody owns yet, which is the registration case", async () => {
    const reg = new ProviderRegistry({ providers: [stub("namecheap", [])] });
    const r = await reg.resolve("brand-new.com", "namecheap");
    expect(r.account).toEqual({ provider: "namecheap", account: "default" });
  });

  it("throws when the named provider is not configured", async () => {
    const reg = new ProviderRegistry({ providers: [stub("namecheap", [])] });
    await expect(reg.resolve("example.com", "godaddy")).rejects.toThrow(UnresolvedDomainError);
  });
});
