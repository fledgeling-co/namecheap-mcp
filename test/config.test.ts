import { describe, expect, it } from "vitest";
import { isIpv4, loadConfig, PRODUCTION_BASE_URL, SANDBOX_BASE_URL } from "../src/config.js";
import { NamecheapConfigError } from "../src/errors.js";

const baseEnv = {
  NAMECHEAP_API_USER: "cooluser",
  NAMECHEAP_API_KEY: "abc123",
  NAMECHEAP_CLIENT_IP: "203.0.113.7",
} as NodeJS.ProcessEnv;

describe("isIpv4", () => {
  it("accepts a valid IPv4", () => {
    expect(isIpv4("8.8.8.8")).toBe(true);
    expect(isIpv4("203.0.113.7")).toBe(true);
  });
  it("rejects out-of-range and malformed values", () => {
    expect(isIpv4("999.1.1.1")).toBe(false);
    expect(isIpv4("not-an-ip")).toBe(false);
    expect(isIpv4("::1")).toBe(false);
  });
});

describe("loadConfig", () => {
  it("throws NamecheapConfigError when credentials are missing", async () => {
    await expect(loadConfig({ env: {} as NodeJS.ProcessEnv })).rejects.toThrow(NamecheapConfigError);
  });

  it("defaults UserName to the API user and picks the production URL", async () => {
    const cfg = await loadConfig({ env: baseEnv });
    expect(cfg.apiUser).toBe("cooluser");
    expect(cfg.userName).toBe("cooluser");
    expect(cfg.sandbox).toBe(false);
    expect(cfg.baseUrl).toBe(PRODUCTION_BASE_URL);
  });

  it("selects the sandbox URL when NAMECHEAP_SANDBOX is truthy", async () => {
    const cfg = await loadConfig({ env: { ...baseEnv, NAMECHEAP_SANDBOX: "true" } });
    expect(cfg.sandbox).toBe(true);
    expect(cfg.baseUrl).toBe(SANDBOX_BASE_URL);
  });

  it("rejects an explicit but malformed client IP without calling the network", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("");
    }) as unknown as typeof fetch;
    await expect(
      loadConfig({ env: { ...baseEnv, NAMECHEAP_CLIENT_IP: "10.0.0.999" }, fetchImpl }),
    ).rejects.toThrow(/IPv4/);
    expect(called).toBe(false);
  });

  it("auto-detects the public IP when NAMECHEAP_CLIENT_IP is unset", async () => {
    const fetchImpl = (async () => new Response("198.51.100.42", { status: 200 })) as unknown as typeof fetch;
    const cfg = await loadConfig({
      env: { NAMECHEAP_API_USER: "u", NAMECHEAP_API_KEY: "k" } as NodeJS.ProcessEnv,
      fetchImpl,
    });
    expect(cfg.clientIp).toBe("198.51.100.42");
  });

  it("surfaces an actionable error when auto-detection returns junk", async () => {
    const fetchImpl = (async () => new Response("<html>nope</html>", { status: 200 })) as unknown as typeof fetch;
    await expect(
      loadConfig({ env: { NAMECHEAP_API_USER: "u", NAMECHEAP_API_KEY: "k" } as NodeJS.ProcessEnv, fetchImpl }),
    ).rejects.toThrow(NamecheapConfigError);
  });
});
