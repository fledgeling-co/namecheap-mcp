import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import type {
  Availability,
  DnsProvider,
  ProviderId,
  ProviderRecord,
  ResolvedAccount,
  WriteReport,
} from "../src/providers/types.js";
import { registerDomainTools } from "../src/tools/domains.js";
import type { NamecheapClient } from "../src/client.js";

interface Registered {
  handler: (args: unknown) => Promise<{
    content: { text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function stub(
  id: ProviderId,
  opts: { availability?: Availability[]; supports?: string[]; onCheck?: (d: readonly string[]) => void } = {},
): DnsProvider {
  const supports = new Set((opts.supports ?? ["dns.read", "domain.availability"]) as never[]);
  const p: DnsProvider = {
    id,
    capabilities: {
      supports,
      recordTypes: new Set(["A"] as never[]),
      ttl: { min: 60, max: 60_000, default: 1800 },
      atomicEdits: true,
    },
    accounts: () => ["default"],
    owns: async (): Promise<ResolvedAccount | undefined> => undefined,
    readRecords: async (): Promise<ProviderRecord[]> => [],
    writeRecords: async (): Promise<WriteReport> => ({ applied: 0, failed: [] }),
  };
  if (opts.availability !== undefined) {
    return {
      ...p,
      checkAvailability: async (domains): Promise<Availability[]> => {
        opts.onCheck?.(domains);
        return opts.availability ?? [];
      },
    };
  }
  return p;
}

function tools(providers: DnsProvider[]): Record<string, Registered> {
  const server = new McpServer({ name: "t", version: "0" });
  // The Namecheap client is only reached by the other tools in this file; the
  // availability path must never touch it.
  const client = new Proxy({} as NamecheapClient, {
    get(_t, prop) {
      throw new Error(`check_domain_availability must not use the Namecheap client (touched ${String(prop)})`);
    },
  });
  registerDomainTools(server, client, new ProviderRegistry({ providers }));
  return (server as unknown as { _registeredTools: Record<string, Registered> })._registeredTools;
}

const AVAIL: Availability[] = [
  { domain: "free.com", available: true },
  { domain: "taken.com", available: false },
];

describe("check_domain_availability", () => {
  it("picks by capability, not by who owns the domain", async () => {
    // An unregistered domain is owned by nobody, which is the whole point of
    // asking. Routing on ownership would refuse every useful query.
    const t = tools([stub("route53", { supports: ["dns.read"] }), stub("namecheap", { availability: AVAIL })]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["free.com", "taken.com"] });
    expect(r?.isError).toBeUndefined();
    expect(r?.structuredContent?.["provider"]).toBe("namecheap");
    expect(r?.content[0]?.text).toContain("free.com: AVAILABLE");
    expect(r?.content[0]?.text).toContain("taken.com: taken");
  });

  it("honours an explicit provider", async () => {
    const t = tools([
      stub("namecheap", { availability: AVAIL }),
      stub("godaddy", { availability: [{ domain: "free.com", available: false }] }),
    ]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["free.com"], provider: "godaddy" });
    expect(r?.structuredContent?.["provider"]).toBe("godaddy");
    expect(r?.content[0]?.text).toContain("taken");
  });

  it("refuses Route 53 by name, saying why", async () => {
    const t = tools([stub("route53", { supports: ["dns.read"] })]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["free.com"], provider: "route53" });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("does not sell domains");
  });

  it("refuses when nothing configured can answer", async () => {
    const t = tools([stub("route53", { supports: ["dns.read"] })]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["free.com"] });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("No configured provider can check availability");
  });

  it("passes the whole batch through in one call", async () => {
    let seen: readonly string[] = [];
    const t = tools([stub("namecheap", { availability: AVAIL, onCheck: (d) => (seen = d) })]);
    await t["check_domain_availability"]?.handler({ domains: ["a.com", "b.com", "c.com"] });
    expect(seen).toEqual(["a.com", "b.com", "c.com"]);
  });

  it("reports provider instead of the old sandbox flag", async () => {
    const t = tools([stub("namecheap", { availability: AVAIL })]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["free.com"] });
    expect(r?.structuredContent).not.toHaveProperty("sandbox");
    expect(r?.structuredContent).toHaveProperty("provider");
  });

  it("marks a premium result with its price", async () => {
    const t = tools([
      stub("namecheap", { availability: [{ domain: "lux.com", available: true, premium: true, price: "4999.00" }] }),
    ]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["lux.com"] });
    expect(r?.content[0]?.text).toContain("PREMIUM");
    expect(r?.content[0]?.text).toContain("4999.00");
  });
});

describe("capability records match their methods", () => {
  it("a provider claiming domain.availability must implement it", async () => {
    // The bug this guards: GODADDY_CAPABILITIES declared domain.register with
    // no method behind it. A claim the tool layer cannot verify is a lie.
    const liar = stub("godaddy", { supports: ["domain.availability"] });
    expect(liar.capabilities.supports.has("domain.availability")).toBe(true);
    expect(liar.checkAvailability).toBeUndefined();

    const t = tools([liar]);
    const r = await t["check_domain_availability"]?.handler({ domains: ["free.com"] });
    expect(r?.isError).toBe(true);
    expect(r?.content[0]?.text).toContain("cannot check availability");
  });
});
