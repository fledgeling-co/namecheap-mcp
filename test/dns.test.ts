import { describe, expect, it } from "vitest";
import {
  applyOperations,
  type DnsRecord,
  DnsOperationError,
  inferEmailType,
  isDestructiveWipe,
  splitDomain,
  validateRecords,
} from "../src/dns.js";

const zone = (): DnsRecord[] => [
  { name: "@", type: "A", address: "1.2.3.4", ttl: 1800 },
  { name: "www", type: "CNAME", address: "@", ttl: 1800 },
  { name: "@", type: "MX", address: "mail.example.com.", mxPref: 10, ttl: 1800 },
];

describe("splitDomain", () => {
  it("splits a simple domain", () => {
    expect(splitDomain("example.com")).toEqual({ sld: "example", tld: "com" });
  });
  it("keeps multi-label TLDs intact", () => {
    expect(splitDomain("example.co.uk")).toEqual({ sld: "example", tld: "co.uk" });
  });
  it("lowercases and trims a trailing dot", () => {
    expect(splitDomain("Example.COM.")).toEqual({ sld: "example", tld: "com" });
  });
  it("rejects a bare label", () => {
    expect(() => splitDomain("localhost")).toThrow();
  });
});

describe("applyOperations", () => {
  it("adds a record while preserving the rest (no wipe)", () => {
    const { next, changes } = applyOperations(zone(), [
      { action: "add", name: "@", type: "TXT", address: "v=spf1 -all" },
    ]);
    expect(next).toHaveLength(4);
    expect(changes[0]?.action).toBe("add");
    // Original records still present.
    expect(next.filter((r) => r.type === "MX")).toHaveLength(1);
  });

  it("applies a default TTL to added records", () => {
    const { next } = applyOperations([], [{ action: "add", name: "@", type: "A", address: "9.9.9.9" }]);
    expect(next[0]?.ttl).toBe(1800);
  });

  it("updates only the provided field of a matched record", () => {
    const { next } = applyOperations(zone(), [{ action: "update", name: "@", type: "A", address: "5.6.7.8" }]);
    const a = next.find((r) => r.type === "A");
    expect(a?.address).toBe("5.6.7.8");
    expect(a?.ttl).toBe(1800);
  });

  it("deletes a matched record", () => {
    const { next } = applyOperations(zone(), [{ action: "delete", name: "www", type: "CNAME" }]);
    expect(next.find((r) => r.name === "www")).toBeUndefined();
    expect(next).toHaveLength(2);
  });

  it("throws when an update matches nothing", () => {
    expect(() => applyOperations(zone(), [{ action: "update", name: "absent", type: "A", address: "1.1.1.1" }])).toThrow(
      DnsOperationError,
    );
  });

  it("throws (rather than guessing) when several records share name+type", () => {
    const dup: DnsRecord[] = [
      { name: "@", type: "A", address: "1.1.1.1" },
      { name: "@", type: "A", address: "2.2.2.2" },
    ];
    expect(() => applyOperations(dup, [{ action: "update", name: "@", type: "A", address: "3.3.3.3" }])).toThrow(
      /match/,
    );
  });

  it("disambiguates duplicates via matchAddress", () => {
    const dup: DnsRecord[] = [
      { name: "@", type: "A", address: "1.1.1.1" },
      { name: "@", type: "A", address: "2.2.2.2" },
    ];
    const { next } = applyOperations(dup, [
      { action: "delete", name: "@", type: "A", matchAddress: "1.1.1.1" },
    ]);
    expect(next).toEqual([{ name: "@", type: "A", address: "2.2.2.2" }]);
  });
});

describe("isDestructiveWipe", () => {
  it("flags deleting every record from a non-empty zone", () => {
    const start = zone();
    const { next } = applyOperations(start, [
      { action: "delete", name: "@", type: "A" },
      { action: "delete", name: "www", type: "CNAME" },
      { action: "delete", name: "@", type: "MX" },
    ]);
    expect(isDestructiveWipe(start, next)).toBe(true);
  });
  it("does not flag a non-empty result", () => {
    expect(isDestructiveWipe(zone(), zone())).toBe(false);
  });
});

describe("inferEmailType", () => {
  it("returns MX when MX records are present", () => {
    expect(inferEmailType(zone())).toBe("MX");
  });
  it("returns undefined for a plain A/CNAME zone", () => {
    expect(inferEmailType([{ name: "@", type: "A", address: "1.2.3.4" }])).toBeUndefined();
  });
});

describe("validateRecords", () => {
  it("rejects an out-of-range TTL", () => {
    expect(() => validateRecords([{ name: "@", type: "A", address: "1.2.3.4", ttl: 5 }])).toThrow(DnsOperationError);
  });
  it("rejects an empty address", () => {
    expect(() => validateRecords([{ name: "@", type: "A", address: "" }])).toThrow(DnsOperationError);
  });
});
