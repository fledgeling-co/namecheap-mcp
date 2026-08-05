import { describe, expect, it } from "vitest";
import { GodaddyProvider, baseUrl, type GodaddyAccount } from "../src/providers/godaddy/index.js";
import type { ProviderRecord } from "../src/providers/types.js";

const acct = (label: string): GodaddyAccount => ({ label, pat: `pat_${label}`, environment: "godaddy" });

interface Call {
  url: string;
  method: string;
  auth: string;
  body?: unknown;
}

/** Replies from a table keyed on `METHOD /path`; anything unlisted is a 404. */
function fake(table: Record<string, { status?: number; json?: unknown; text?: string }>): {
  fetchImpl: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const path = url.replace(/^https:\/\/api\.[a-z-]+\.com\/v3\/domains/, "");
    calls.push({
      url,
      method,
      auth: headers["Authorization"] ?? "",
      ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) }),
    });
    const hit = table[`${method} ${path}`];
    if (hit === undefined) return new Response("not found", { status: 404 });
    const status = hit.status ?? 200;
    if (status === 204) return new Response(null, { status });
    return new Response(hit.text ?? JSON.stringify(hit.json ?? {}), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("auth and base URL", () => {
  it("uses Bearer, not sso-key", async () => {
    // sso-key is the v1 scheme. v3 declares bearerAuth and rejects the other.
    const { fetchImpl, calls } = fake({ "GET /domain-names/example.com": { json: {} } });
    await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).owns("example.com");
    expect(calls[0]?.auth).toBe("Bearer pat_a");
    expect(calls[0]?.auth).not.toContain("sso-key");
  });

  it("builds every environment's host from the spec's server template", () => {
    expect(baseUrl("godaddy")).toBe("https://api.godaddy.com/v3/domains");
    expect(baseUrl("ote-godaddy")).toBe("https://api.ote-godaddy.com/v3/domains");
  });
});

describe("routing across accounts", () => {
  it("probes each account and returns the one that answers", async () => {
    // v3 has no list-domains endpoint, so routing cannot enumerate.
    const { fetchImpl, calls } = fake({ "GET /domain-names/example.com": { json: {} } });
    const p = new GodaddyProvider({ accounts: [acct("work"), acct("personal")], fetchImpl });
    // The first account answers 200, so only it is asked.
    expect(await p.owns("example.com")).toEqual({ provider: "godaddy", account: "work", environment: "godaddy" });
    expect(calls).toHaveLength(1);
  });

  it("treats 404 as not-this-account and moves on", async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n += 1;
      return n === 1 ? new Response("no", { status: 404 }) : new Response("{}", { status: 200 });
    }) as typeof fetch;
    const p = new GodaddyProvider({ accounts: [acct("work"), acct("personal")], fetchImpl });
    expect((await p.owns("example.com"))?.account).toBe("personal");
  });

  it("treats 403 as not-this-account, since it can mean the account is ineligible", async () => {
    let n = 0;
    const fetchImpl = (async () => {
      n += 1;
      return n === 1 ? new Response("forbidden", { status: 403 }) : new Response("{}", { status: 200 });
    }) as typeof fetch;
    const p = new GodaddyProvider({ accounts: [acct("work"), acct("personal")], fetchImpl });
    expect((await p.owns("example.com"))?.account).toBe("personal");
  });

  it("propagates a 500 rather than treating it as evidence about other accounts", async () => {
    const fetchImpl = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const p = new GodaddyProvider({ accounts: [acct("work"), acct("personal")], fetchImpl });
    await expect(p.owns("example.com")).rejects.toThrow(/500/);
  });

  it("caches the miss, so an unowned domain is not re-probed every call", async () => {
    const { fetchImpl, calls } = fake({});
    const p = new GodaddyProvider({ accounts: [acct("a"), acct("b")], fetchImpl });
    expect(await p.owns("nope.com")).toBeUndefined();
    expect(await p.owns("nope.com")).toBeUndefined();
    expect(calls).toHaveLength(2);
  });
});

describe("reading records", () => {
  const wire = [
    { recordId: "rec_1", name: "www", type: "A", data: "1.1.1.1", ttl: 3600 },
    { recordId: "rec_2", name: "@", type: "MX", data: "mail.example.com", ttl: 3600, priority: 10 },
  ];

  it("accepts both the wrapped and bare array shapes", async () => {
    for (const json of [wire, { records: wire }]) {
      const { fetchImpl } = fake({
        "GET /domain-names/example.com": { json: {} },
        "GET /zones/example.com/dns-records": { json },
      });
      const rows = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).readRecords("example.com");
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ name: "www", type: "A", address: "1.1.1.1", id: "rec_1" });
      expect(rows[1]?.mxPref).toBe(10);
    }
  });
});

describe("writing records", () => {
  const existing = [
    { recordId: "rec_1", name: "www", type: "A", data: "1.1.1.1", ttl: 3600 },
    { recordId: "rec_2", name: "keep", type: "A", data: "2.2.2.2", ttl: 3600 },
  ];

  const table = {
    "GET /domain-names/example.com": { json: {} },
    "GET /zones/example.com/dns-records": { json: existing },
    "POST /zones/example.com/dns-records": { status: 201, json: {} },
    "DELETE /zones/example.com/dns-records/rec_1": { status: 204 },
    "DELETE /zones/example.com/dns-records/rec_2": { status: 204 },
  };

  const rows = (over: Partial<ProviderRecord>[] = []): ProviderRecord[] => [
    { name: "www", type: "A", address: "1.1.1.1", ttl: 3600 },
    { name: "keep", type: "A", address: "2.2.2.2", ttl: 3600 },
    ...(over as ProviderRecord[]),
  ];

  it("touches nothing when the zone already matches", async () => {
    // v3 charges against a monthly quota, and a needless delete/create is two
    // calls plus a window where the record does not exist.
    const { fetchImpl, calls } = fake(table);
    const r = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).writeRecords("example.com", rows());
    expect(r.applied).toBe(0);
    expect(calls.filter((c) => c.method === "DELETE" || c.method === "POST")).toHaveLength(0);
  });

  it("creates only what is new", async () => {
    const { fetchImpl, calls } = fake(table);
    const r = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).writeRecords(
      "example.com",
      rows([{ name: "new", type: "A", address: "3.3.3.3", ttl: 3600 }]),
    );
    expect(r.applied).toBe(1);
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("an edit is a delete then a create, and the report says it was not atomic", async () => {
    const { fetchImpl, calls } = fake(table);
    const r = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).writeRecords("example.com", [
      { name: "www", type: "A", address: "9.9.9.9", ttl: 3600 },
      { name: "keep", type: "A", address: "2.2.2.2", ttl: 3600 },
    ]);
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "https://api.godaddy.com/v3/domains/zones/example.com/dns-records/rec_1",
    ]);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(r.nonAtomicWarning).toContain("no record update");
    expect(r.nonAtomicWarning).toContain("absent, not stale");
  });

  it("names a record it cannot delete for want of a recordId", async () => {
    const { fetchImpl } = fake({
      ...table,
      "GET /zones/example.com/dns-records": { json: [{ name: "orphan", type: "A", data: "5.5.5.5", ttl: 3600 }] },
    });
    const r = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).writeRecords("example.com", []);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.reason).toContain("no recordId");
  });

  it("raises a TTL below GoDaddy's floor and reports it", async () => {
    // 60 is legal on Namecheap and illegal here; the caller asked for a fast
    // cutover and did not get one.
    const { fetchImpl, calls } = fake(table);
    const r = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).writeRecords("example.com", [
      ...rows(),
      { name: "fast", type: "A", address: "4.4.4.4", ttl: 60 },
    ]);
    expect(r.nonAtomicWarning).toContain("raised to this provider's minimum of 600");
    const post = calls.find((c) => c.method === "POST");
    expect((post?.body as { ttl: number }).ttl).toBe(600);
  });

  it("keeps going when one create fails, and reports which", async () => {
    const { fetchImpl } = fake({ ...table, "POST /zones/example.com/dns-records": { status: 422, text: "bad data" } });
    const r = await new GodaddyProvider({ accounts: [acct("a")], fetchImpl }).writeRecords(
      "example.com",
      rows([{ name: "new", type: "A", address: "3.3.3.3", ttl: 3600 }]),
    );
    expect(r.applied).toBe(0);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]?.record.name).toBe("new");
    expect(r.failed[0]?.reason).toContain("422");
  });
});

describe("capabilities", () => {
  it("declares what v3 genuinely lacks", async () => {
    const p = new GodaddyProvider({ accounts: [acct("a")], fetchImpl: fetch });
    for (const c of ["domain.renew", "domain.transfer", "domain.lock", "domain.privacy", "email.forwarding"] as const) {
      expect(p.capabilities.supports.has(c)).toBe(false);
    }
    expect(p.capabilities.atomicEdits).toBe(false);
  });

  it("rejects Namecheap's pseudo-types", () => {
    const p = new GodaddyProvider({ accounts: [acct("a")], fetchImpl: fetch });
    for (const t of ["MXE", "URL", "URL301", "FRAME"] as const) {
      expect(p.capabilities.recordTypes.has(t)).toBe(false);
    }
    expect(p.capabilities.recordTypes.has("ALIAS")).toBe(true);
  });
});
