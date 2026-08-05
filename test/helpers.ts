import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { NamecheapConfig } from "../src/config.js";

const here = dirname(fileURLToPath(import.meta.url));

export function fixture(name: string): string {
  return readFileSync(join(here, "fixtures", name), "utf8");
}

export function testConfig(overrides: Partial<NamecheapConfig> = {}): NamecheapConfig {
  return {
    apiUser: "tester",
    apiKey: "secret-key",
    userName: "tester",
    clientIp: "203.0.113.7",
    sandbox: true,
    timeoutMs: 30_000,
    baseUrl: "https://api.sandbox.namecheap.com/xml.response",
    ...overrides,
  };
}

export interface CapturedRequest {
  url: string;
  body: URLSearchParams;
}

/**
 * Build a fetch stub that returns `body` with the given status, recording the
 * request so tests can assert on the params the client sent.
 */
export function stubFetch(
  body: string,
  opts: { status?: number; captured?: CapturedRequest[] } = {},
): typeof fetch {
  const status = opts.status ?? 200;
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const raw = typeof init?.body === "string" ? init.body : "";
    opts.captured?.push({ url, body: new URLSearchParams(raw) });
    return new Response(body, { status, headers: { "content-type": "text/xml" } });
  }) as unknown as typeof fetch;
}
