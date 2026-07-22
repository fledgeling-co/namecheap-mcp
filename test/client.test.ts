import { describe, expect, it } from "vitest";
import { NamecheapClient } from "../src/client.js";
import { NamecheapApiError } from "../src/errors.js";
import { extractPrices } from "../src/tools/domains.js";
import { fixture, stubFetch, testConfig, type CapturedRequest } from "./helpers.js";

function clientWith(body: string, captured?: CapturedRequest[]): NamecheapClient {
  return new NamecheapClient(testConfig(), stubFetch(body, { captured }));
}

describe("NamecheapClient.checkDomains", () => {
  it("parses availability and premium pricing", async () => {
    const client = clientWith(fixture("check.xml"));
    const results = await client.checkDomains(["example.com", "rare.io"]);
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ domain: "example.com", available: false, isPremium: false });
    expect(results[1]).toMatchObject({
      domain: "rare.io",
      available: true,
      isPremium: true,
      premiumRegistrationPrice: "500.0000",
    });
  });

  it("sends the five global params plus the command params", async () => {
    const captured: CapturedRequest[] = [];
    await clientWith(fixture("check.xml"), captured).checkDomains(["example.com"]);
    const body = captured[0]!.body;
    expect(body.get("ApiUser")).toBe("tester");
    expect(body.get("ApiKey")).toBe("secret-key");
    expect(body.get("ClientIp")).toBe("203.0.113.7");
    expect(body.get("Command")).toBe("namecheap.domains.check");
    expect(body.get("DomainList")).toBe("example.com");
  });
});

describe("NamecheapClient.getHosts", () => {
  it("reads a multi-record zone", async () => {
    const { records, isUsingOurDns } = await clientWith(fixture("gethosts_multi.xml")).getHosts("example.com");
    expect(isUsingOurDns).toBe(true);
    expect(records).toHaveLength(3);
    expect(records.map((r) => r.type)).toEqual(["A", "CNAME", "MX"]);
    expect(records[0]).toMatchObject({ name: "@", type: "A", address: "1.2.3.4", ttl: 1800 });
  });

  it("normalises a single-host response into a one-element array", async () => {
    const { records } = await clientWith(fixture("gethosts_single.xml")).getHosts("solo.dev");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ name: "@", type: "A", address: "8.8.8.8" });
  });

  it("reads the LIVE api shape: lowercase <host> elements (docs say <Host>)", async () => {
    // Regression for a production incident: the real API emits <host>, the docs
    // show <Host>. Parsing only <Host> reads a populated zone as empty, which
    // poisons modify_dns_records' read-modify-write into a zone wipe.
    const { records, isUsingOurDns } = await clientWith(fixture("gethosts_live_lowercase.xml")).getHosts("example.app");
    expect(isUsingOurDns).toBe(true);
    expect(records).toHaveLength(3);
    expect(records[1]).toMatchObject({ name: "app", type: "CNAME", address: "abc123.vercel-dns-016.com." });
  });

  it("splits the domain into SLD/TLD params", async () => {
    const captured: CapturedRequest[] = [];
    await clientWith(fixture("gethosts_multi.xml"), captured).getHosts("example.co.uk");
    expect(captured[0]!.body.get("SLD")).toBe("example");
    expect(captured[0]!.body.get("TLD")).toBe("co.uk");
  });
});

describe("NamecheapClient.setHosts", () => {
  it("maps records to the indexed HostName/RecordType/Address params and infers EmailType", async () => {
    const captured: CapturedRequest[] = [];
    const client = clientWith(fixture("sethosts_ok.xml"), captured);
    const res = await client.setHosts("example.com", [
      { name: "@", type: "A", address: "1.2.3.4", ttl: 1800 },
      { name: "@", type: "MX", address: "mail.example.com.", mxPref: 10, ttl: 1800 },
    ]);
    expect(res.success).toBe(true);
    const body = captured[0]!.body;
    expect(body.get("HostName1")).toBe("@");
    expect(body.get("RecordType1")).toBe("A");
    expect(body.get("Address1")).toBe("1.2.3.4");
    expect(body.get("RecordType2")).toBe("MX");
    expect(body.get("MXPref2")).toBe("10");
    expect(body.get("EmailType")).toBe("MX");
  });
});

describe("NamecheapClient error handling", () => {
  it("throws NamecheapApiError carrying the error number on Status=ERROR", async () => {
    const client = clientWith(fixture("error_invalid_ip.xml"));
    await expect(client.getDomainList({})).rejects.toBeInstanceOf(NamecheapApiError);
    await client.getDomainList({}).catch((err: unknown) => {
      expect(err).toBeInstanceOf(NamecheapApiError);
      expect((err as NamecheapApiError).code).toBe("1011150");
      expect((err as NamecheapApiError).toActionableMessage()).toMatch(/whitelist/i);
    });
  });

  it("throws NamecheapApiError on a non-2xx transport response", async () => {
    const client = new NamecheapClient(testConfig(), stubFetch("upstream boom", { status: 503 }));
    await expect(client.getBalances()).rejects.toBeInstanceOf(NamecheapApiError);
  });
});

describe("NamecheapClient.getBalances", () => {
  it("reads the account balances", async () => {
    const bal = await clientWith(fixture("getbalances.xml")).getBalances();
    expect(bal.currency).toBe("USD");
    expect(bal.availableBalance).toBe("4932.96");
  });
});

describe("pricing extraction", () => {
  it("extractPrices walks the getPricing tree down to the TLD's price rows", async () => {
    const raw = await clientWith(fixture("getpricing.xml")).getPricingRaw({
      productType: "DOMAIN",
      productCategory: "REGISTER",
      productName: "com",
    });
    const rows = extractPrices(raw, "com");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ duration: "1", durationType: "YEAR", yourPrice: "10.98", currency: "USD" });
  });
});
