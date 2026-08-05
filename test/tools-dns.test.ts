import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type { DnsProvider, ProviderId, ProviderRecord, ResolvedAccount, WriteReport } from "../src/providers/types.js";
import { registerDnsTools } from "../src/tools/dns.js";

interface Registered {
  handler: (args: unknown) => Promise<{ content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }>;
  description?: string;
}

/** A provider with an arbitrary capability set, so refusals can be driven. */
function stub(
  id: ProviderId,
  opts: {
    owns?: string[];
    supports?: string[];
    types?: string[];
    records?: ProviderRecord[];
    report?: WriteReport;
    onWrite?: (next: readonly ProviderRecord[]) => void;
    nameservers?: string[];
  } = {},
): DnsProvider {
  return {
    id,
    capabilities: {
      supports: new Set((opts.supports ?? ["dns.read", "dns.write", "nameservers.read"]) as never[]),
      recordTypes: new Set((opts.types ?? ["A", "AAAA", "CNAME", "MX", "TXT"]) as never[]),
      ttl: { min: 60, max: 60_000, default: 1800 },
      atomicEdits: true,
    },
    accounts: () => ["default"],
    owns: async (d): Promise<ResolvedAccount | undefined> =>
      (opts.owns ?? []).includes(d.toLowerCase()) ? { provider: id, account: "default", environment: "prod" } : undefined,
    readRecords: async (): Promise<ProviderRecord[]> => opts.records ?? [],
    writeRecords: async (_d, next): Promise<WriteReport> => {
      opts.onWrite?.(next);
      return opts.report ?? { applied: next.length, failed: [] };
    },
    ...(opts.nameservers === undefined ? {} : { readNameservers: async (): Promise<string[]> => opts.nameservers ?? [] }),
  };
}

function tools(providers: DnsProvider[]): Record<string, Registered> {
  const server = new McpServer({ name: "t", version: "0" });
  registerDnsTools(server, new ProviderRegistry({ providers }));
  return (server as unknown as { _registeredTools: Record<string, Registered> })._registeredTools;
}

const A = (name: string, address: string): ProviderRecord => ({ name, type: "A", address, ttl: 1800 });

describe("registration", () => {
  it("registers the five DNS tools", () => {
    expect(Object.keys(tools([stub("namecheap")])).sort()).toEqual([
      "get_dns_records",
      "get_nameservers",
      "modify_dns_records",
      "replace_all_dns_records",
      "set_nameservers",
    ]);
  });
});

describe("routing", () => {
  it("reads from whichever provider holds the domain", async () => {
    const t = tools([
      stub("route53", { owns: ["example.com"], records: [A("www", "1.1.1.1")] }),
      stub("namecheap", { owns: ["other.com"], records: [A("www", "9.9.9.9")] }),
    ]);
    const r = await t["get_dns_records"]?.handler({ domain: "example.com" });
    expect(r?.structuredContent?.["provider"]).toBe("route53");
    expect(r?.content[0]?.text).toContain("1.1.1.1");
  });

  it("reports provider and account instead of the old sandbox flag", async () => {
    const t = tools([stub("namecheap", { owns: ["example.com"], records: [] })]);
    const r = await t["get_dns_records"]?.handler({ domain: "example.com" });
    expect(r?.structuredContent).toMatchObject({ provider: "namecheap", account: "default", environment: "prod" });
    expect(r?.structuredContent).not.toHaveProperty("sandbox");
  });

  it("honours an explicit provider override", async () => {
    const t = tools([
      stub("route53", { owns: ["example.com"], records: [A("www", "1.1.1.1")] }),
      stub("godaddy", { owns: [], records: [A("www", "8.8.8.8")] }),
    ]);
    const r = await t["get_dns_records"]?.handler({ domain: "example.com", provider: "godaddy" });
    expect(r?.structuredContent?.["provider"]).toBe("godaddy");
  });

  it("refuses a domain no provider holds, rather than guessing", async () => {
    const t = tools([stub("namecheap", { owns: [] })]);
    const r = await t["get_dns_records"]?.handler({ domain: "nobody.com" });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("No configured provider holds nobody.com");
  });
});

describe("capability refusals", () => {
  it("refuses a write to a read-only provider, naming it and what to do", async () => {
    const t = tools([stub("route53", { owns: ["example.com"], supports: ["dns.read"] })]);
    const r = await t["modify_dns_records"]?.handler({
      domain: "example.com",
      operations: [{ action: "add", name: "www", type: "A", address: "1.1.1.1" }],
    });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("route53");
    expect(r?.content[0]?.text).toContain("Nothing was changed.");
  });

  it("refuses set_nameservers on Route 53, explaining where they are set", async () => {
    const t = tools([stub("route53", { owns: ["example.com"], supports: ["dns.read", "dns.write"] })]);
    const r = await t["set_nameservers"]?.handler({
      domain: "example.com",
      mode: "custom",
      nameservers: ["a.example.net", "b.example.net"],
    });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("set at the registrar");
  });

  it("refuses mode=default anywhere but Namecheap", async () => {
    const t = tools([
      stub("godaddy", { owns: ["example.com"], supports: ["dns.read", "dns.write", "nameservers.write"] }),
    ]);
    const r = await t["set_nameservers"]?.handler({ domain: "example.com", mode: "default" });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("only Namecheap has");
  });
});

describe("record types are enforced per provider", () => {
  it("refuses a type the resolved provider lacks, and writes nothing", async () => {
    // URL is a Namecheap pseudo-type. Accepting it in the schema and refusing
    // here is deliberate: the caller gets a message naming the provider rather
    // than "invalid enum" for a type that is valid elsewhere.
    let wrote = false;
    const t = tools([
      stub("godaddy", { owns: ["example.com"], types: ["A", "TXT"], onWrite: () => (wrote = true) }),
    ]);
    const r = await t["modify_dns_records"]?.handler({
      domain: "example.com",
      operations: [{ action: "add", name: "@", type: "URL", address: "https://example.org" }],
    });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("URL is not a record type godaddy supports");
    expect(wrote).toBe(false);
  });
});

describe("modify_dns_records", () => {
  it("preserves untouched records", async () => {
    let seen: readonly ProviderRecord[] = [];
    const t = tools([
      stub("namecheap", {
        owns: ["example.com"],
        records: [A("www", "1.1.1.1"), A("api", "2.2.2.2")],
        onWrite: (n) => (seen = n),
      }),
    ]);
    await t["modify_dns_records"]?.handler({
      domain: "example.com",
      operations: [{ action: "add", name: "new", type: "A", address: "3.3.3.3" }],
    });
    expect(seen.map((r) => r.name).sort()).toEqual(["api", "new", "www"]);
  });

  it("refuses to empty the zone without allowEmptyZone", async () => {
    let wrote = false;
    const t = tools([
      stub("namecheap", { owns: ["example.com"], records: [A("www", "1.1.1.1")], onWrite: () => (wrote = true) }),
    ]);
    const r = await t["modify_dns_records"]?.handler({
      domain: "example.com",
      operations: [{ action: "delete", name: "www", type: "A" }],
    });
    expect(r?.isError).toBe(true);
    expect(wrote).toBe(false);
  });

  it("surfaces a non-atomic warning verbatim", async () => {
    const t = tools([
      stub("godaddy", {
        owns: ["example.com"],
        records: [A("www", "1.1.1.1")],
        report: { applied: 2, failed: [], nonAtomicWarning: "no record update, so this was a delete then a create" },
      }),
    ]);
    const r = await t["modify_dns_records"]?.handler({
      domain: "example.com",
      operations: [{ action: "update", name: "www", type: "A", address: "5.5.5.5" }],
    });
    expect(r?.structuredContent?.["nonAtomicWarning"]).toContain("delete then a create");
    expect(r?.content[0]?.text).toContain("delete then a create");
  });

  it("reports a partial failure rather than claiming success", async () => {
    const rec = A("www", "5.5.5.5");
    const t = tools([
      stub("godaddy", {
        owns: ["example.com"],
        records: [A("www", "1.1.1.1")],
        report: { applied: 1, failed: [{ record: rec, reason: "422 bad data" }] },
      }),
    ]);
    const r = await t["modify_dns_records"]?.handler({
      domain: "example.com",
      operations: [{ action: "update", name: "www", type: "A", address: "5.5.5.5" }],
    });
    expect(r?.structuredContent?.["success"]).toBe(false);
    expect(r?.content[0]?.text).toContain("Partially applied");
    expect(r?.content[0]?.text).toContain("422 bad data");
  });
});

describe("replace_all_dns_records", () => {
  it("does nothing without confirm", async () => {
    let wrote = false;
    const t = tools([
      stub("namecheap", { owns: ["example.com"], records: [A("www", "1.1.1.1")], onWrite: () => (wrote = true) }),
    ]);
    const r = await t["replace_all_dns_records"]?.handler({
      domain: "example.com",
      records: [{ name: "only", type: "A", address: "9.9.9.9" }],
    });
    expect(r?.isError).toBe(true);
    expect(wrote).toBe(false);
  });

  it("refuses an empty set without allowEmptyZone even with confirm", async () => {
    let wrote = false;
    const t = tools([
      stub("namecheap", { owns: ["example.com"], records: [A("www", "1.1.1.1")], onWrite: () => (wrote = true) }),
    ]);
    const r = await t["replace_all_dns_records"]?.handler({ domain: "example.com", records: [], confirm: true });
    expect(r?.isError).toBe(true);
    expect(wrote).toBe(false);
  });
});
