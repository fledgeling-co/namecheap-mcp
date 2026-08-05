import { describe, expect, it } from "vitest";
import { Route53Provider, type AwsRunner } from "../src/providers/route53/index.js";

const ZONES = JSON.stringify({
  HostedZones: [
    { Id: "/hostedzone/Z123", Name: "example.com." },
    { Id: "/hostedzone/Z456", Name: "other.org." },
  ],
});

const RECORDS = JSON.stringify({
  ResourceRecordSets: [
    { Name: "example.com.", Type: "SOA", TTL: 900, ResourceRecords: [{ Value: "ns-1.awsdns-00.org. a.b. 1 2 3 4 5" }] },
    { Name: "example.com.", Type: "NS", TTL: 172800, ResourceRecords: [{ Value: "ns-1.awsdns-00.org." }] },
    {
      Name: "www.example.com.",
      Type: "A",
      TTL: 300,
      ResourceRecords: [{ Value: "1.1.1.1" }, { Value: "2.2.2.2" }],
    },
  ],
  IsTruncated: false,
});

/** Records every invocation and replies from a table keyed on the subcommand. */
function fakeAws(table: Record<string, { stdout?: string; code?: number; stderr?: string }>): {
  run: AwsRunner;
  calls: { args: string[]; stdin?: string }[];
} {
  const calls: { args: string[]; stdin?: string }[] = [];
  const run: AwsRunner = async (args, stdin) => {
    calls.push({ args: [...args], ...(stdin === undefined ? {} : { stdin }) });
    const sub = args.find((a) => table[a] !== undefined);
    const hit = sub === undefined ? undefined : table[sub];
    return { stdout: hit?.stdout ?? "", stderr: hit?.stderr ?? "", code: hit?.code ?? 0 };
  };
  return { run, calls };
}

const OK = { "--version": { stdout: "aws-cli/2.34.15" }, "list-hosted-zones": { stdout: ZONES } };

describe("availability", () => {
  it("reports unavailable rather than throwing when the binary is missing", async () => {
    // The other two providers must keep working when `aws` is not installed.
    const { run } = fakeAws({ "--version": { code: 127, stderr: "command not found" } });
    const p = new Route53Provider({ run });
    expect(await p.available()).toBe(false);
    expect(await p.owns("example.com")).toBeUndefined();
  });

  it("probes the binary once", async () => {
    const { run, calls } = fakeAws(OK);
    const p = new Route53Provider({ run });
    await p.available();
    await p.available();
    expect(calls.filter((c) => c.args.includes("--version"))).toHaveLength(1);
  });
});

describe("routing", () => {
  it("matches a hosted zone regardless of the trailing dot or case", async () => {
    const { run } = fakeAws(OK);
    const p = new Route53Provider({ run });
    expect(await p.owns("EXAMPLE.com.")).toEqual({ provider: "route53", account: "default" });
  });

  it("does not claim a domain it has no zone for", async () => {
    const { run } = fakeAws(OK);
    expect(await new Route53Provider({ run }).owns("nope.com")).toBeUndefined();
  });

  it("lists zones once and caches", async () => {
    const { run, calls } = fakeAws(OK);
    const p = new Route53Provider({ run });
    await p.owns("example.com");
    await p.owns("other.org");
    expect(calls.filter((c) => c.args.includes("list-hosted-zones"))).toHaveLength(1);
  });
});

describe("reading", () => {
  it("expands a two-value rrset into two rows", async () => {
    const { run } = fakeAws({ ...OK, "list-resource-record-sets": { stdout: RECORDS } });
    const rows = await new Route53Provider({ run }).readRecords("example.com");
    const a = rows.filter((r) => r.type === "A");
    expect(a).toHaveLength(2);
    expect(a.map((r) => r.address)).toEqual(["1.1.1.1", "2.2.2.2"]);
  });

  it("strips the /hostedzone/ prefix from the id it passes back", async () => {
    const { run, calls } = fakeAws({ ...OK, "list-resource-record-sets": { stdout: RECORDS } });
    await new Route53Provider({ run }).readRecords("example.com");
    const call = calls.find((c) => c.args.includes("list-resource-record-sets"));
    expect(call?.args).toContain("Z123");
    expect(call?.args.some((a) => a.includes("/hostedzone/"))).toBe(false);
  });

  it("follows pagination rather than truncating the zone at 100 sets", async () => {
    // A zone read short and written back would delete every set past the first
    // page.
    let n = 0;
    const run: AwsRunner = async (args) => {
      if (args.includes("--version")) return { stdout: "aws-cli/2", stderr: "", code: 0 };
      if (args.includes("list-hosted-zones")) return { stdout: ZONES, stderr: "", code: 0 };
      n += 1;
      if (n === 1) {
        return {
          stdout: JSON.stringify({
            ResourceRecordSets: [{ Name: "a.example.com.", Type: "A", TTL: 300, ResourceRecords: [{ Value: "1.1.1.1" }] }],
            IsTruncated: true,
            NextRecordName: "b.example.com.",
            NextRecordType: "A",
          }),
          stderr: "",
          code: 0,
        };
      }
      return {
        stdout: JSON.stringify({
          ResourceRecordSets: [{ Name: "b.example.com.", Type: "A", TTL: 300, ResourceRecords: [{ Value: "2.2.2.2" }] }],
          IsTruncated: false,
        }),
        stderr: "",
        code: 0,
      };
    };
    const rows = await new Route53Provider({ run }).readRecords("example.com");
    expect(rows.map((r) => r.name)).toEqual(["a.example.com", "b.example.com"]);
  });

  it("surfaces an alias target as an ALIAS row", async () => {
    const { run } = fakeAws({
      ...OK,
      "list-resource-record-sets": {
        stdout: JSON.stringify({
          ResourceRecordSets: [
            { Name: "example.com.", Type: "A", AliasTarget: { DNSName: "d123.cloudfront.net." } },
          ],
          IsTruncated: false,
        }),
      },
    });
    const rows = await new Route53Provider({ run }).readRecords("example.com");
    expect(rows[0]).toMatchObject({ type: "ALIAS", address: "d123.cloudfront.net." });
  });
});

describe("writing", () => {
  it("sends the change batch on stdin, never in argv", async () => {
    // Record values are caller-supplied. In argv they would be visible in
    // `ps`; in a temp file another process could swap them.
    const { run, calls } = fakeAws({
      ...OK,
      "list-resource-record-sets": { stdout: RECORDS },
      "change-resource-record-sets": { stdout: "{}" },
    });
    const p = new Route53Provider({ run });
    await p.writeRecords("example.com", [
      { name: "www.example.com", type: "A", address: "9.9.9.9", ttl: 300 },
    ]);
    const call = calls.find((c) => c.args.includes("change-resource-record-sets"));
    expect(call?.args).toContain("file:///dev/stdin");
    expect(call?.stdin).toContain("9.9.9.9");
    expect(call?.args.some((a) => a.includes("9.9.9.9"))).toBe(false);
  });

  it("passes arguments as an array, so a hostile value is data", async () => {
    const { run, calls } = fakeAws({ ...OK, "list-resource-record-sets": { stdout: RECORDS }, "change-resource-record-sets": { stdout: "{}" } });
    const nasty = "1.1.1.1; rm -rf ~";
    await new Route53Provider({ run }).writeRecords("example.com", [
      { name: "evil.example.com", type: "TXT", address: nasty, ttl: 300 },
    ]);
    const call = calls.find((c) => c.args.includes("change-resource-record-sets"));
    expect(Array.isArray(call?.args)).toBe(true);
    expect(call?.stdin).toContain(nasty);
  });

  it("issues nothing when the zone is already what was asked for", async () => {
    const { run, calls } = fakeAws({ ...OK, "list-resource-record-sets": { stdout: RECORDS } });
    const p = new Route53Provider({ run });
    const current = await p.readRecords("example.com");
    const report = await p.writeRecords("example.com", current);
    expect(report.applied).toBe(0);
    expect(calls.some((c) => c.args.includes("change-resource-record-sets"))).toBe(false);
  });

  it("clamps a TTL out of range and says so", async () => {
    const { run } = fakeAws({ ...OK, "list-resource-record-sets": { stdout: RECORDS }, "change-resource-record-sets": { stdout: "{}" } });
    const report = await new Route53Provider({ run }).writeRecords("example.com", [
      { name: "www.example.com", type: "A", address: "1.1.1.1", ttl: 99_999_999_999 },
    ]);
    expect(report.nonAtomicWarning).toContain("lowered");
  });

  it("reports every record as failed when the batch is rejected", async () => {
    const { run } = fakeAws({
      ...OK,
      "list-resource-record-sets": { stdout: RECORDS },
      "change-resource-record-sets": { code: 254, stderr: "InvalidChangeBatch: bad" },
    });
    const report = await new Route53Provider({ run }).writeRecords("example.com", [
      { name: "www.example.com", type: "A", address: "9.9.9.9", ttl: 300 },
    ]);
    expect(report.applied).toBe(0);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.reason).toContain("InvalidChangeBatch");
  });
});
