import { describe, expect, it } from "vitest";
import { attr, parseEnvelope, toArray, toBool, XmlParseError } from "../src/xml.js";
import { fixture } from "./helpers.js";

describe("parseEnvelope", () => {
  it("parses a successful multi-result response", () => {
    const env = parseEnvelope(fixture("check.xml"));
    expect(env.status).toBe("OK");
    expect(env.errors).toHaveLength(0);
    expect(env.requestedCommand).toBe("namecheap.domains.check");
    const results = toArray(env.commandResponse?.["DomainCheckResult"]);
    expect(results).toHaveLength(2);
    expect(attr(results[0], "Domain")).toBe("example.com");
    expect(toBool(attr(results[0], "Available"))).toBe(false);
    expect(toBool(attr(results[1], "IsPremiumName"))).toBe(true);
  });

  it("extracts error number and message from an ERROR response", () => {
    const env = parseEnvelope(fixture("error_invalid_ip.xml"));
    expect(env.status).toBe("ERROR");
    expect(env.errors).toEqual([{ number: "1011150", message: "Invalid request IP: 203.0.113.7" }]);
  });

  it("throws XmlParseError on a non-XML body (e.g. an HTML challenge page)", () => {
    expect(() => parseEnvelope("<html><body>Just a moment...</body></html>")).toThrow(XmlParseError);
  });

  it("throws XmlParseError when the ApiResponse root is missing", () => {
    expect(() => parseEnvelope("<?xml version='1.0'?><Other/>")).toThrow(XmlParseError);
  });
});

describe("toArray", () => {
  it("normalises single, many, and empty into arrays", () => {
    expect(toArray(undefined)).toEqual([]);
    expect(toArray("x")).toEqual(["x"]);
    expect(toArray(["a", "b"])).toEqual(["a", "b"]);
  });
});

describe("toBool", () => {
  it("reads Namecheap's stringly booleans", () => {
    expect(toBool("true")).toBe(true);
    expect(toBool("TRUE")).toBe(true);
    expect(toBool("enabled")).toBe(true);
    expect(toBool("false")).toBe(false);
    expect(toBool(undefined)).toBe(false);
  });
});
