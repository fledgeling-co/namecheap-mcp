import { describe, expect, it } from "vitest";
import { NamecheapApiError, resolveHint } from "../src/errors.js";

describe("error hint mapping", () => {
  it("maps the IP-whitelist code to actionable whitelist guidance", () => {
    const err = new NamecheapApiError([{ number: "1011150", message: "Invalid request IP: 203.0.113.7" }]);
    expect(err.code).toBe("1011150");
    expect(err.hint).toMatch(/whitelist/i);
    expect(err.toActionableMessage()).toContain("Namecheap error 1011150");
    expect(err.toActionableMessage()).toMatch(/What to do:/);
  });

  it("recognises an IP problem hidden behind the generic 'invalid API key' message", () => {
    const hint = resolveHint([{ number: "9999999", message: "API Key is invalid or API access has not been enabled." }]);
    expect(hint).toBeDefined();
    expect(hint).toMatch(/whitelist|API access/i);
  });

  it("points order failures at the account balance", () => {
    const err = new NamecheapApiError([{ number: "2528166", message: "Order creation failed" }]);
    expect(err.hint).toMatch(/balance/i);
  });

  it("suggests reactivate for expired-domain renewals", () => {
    const err = new NamecheapApiError([{ number: "2020166", message: "Domain does not meet criteria" }]);
    expect(err.hint).toMatch(/reactivate/i);
  });

  it("falls back to the verbatim message for unknown codes", () => {
    const err = new NamecheapApiError([{ number: "7654321", message: "Some novel failure" }]);
    expect(err.hint).toBeUndefined();
    expect(err.toActionableMessage()).toContain("Some novel failure");
  });
});
