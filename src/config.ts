import { NamecheapConfigError } from "./errors.js";

export interface NamecheapConfig {
  apiUser: string;
  apiKey: string;
  userName: string;
  clientIp: string;
  sandbox: boolean;
  timeoutMs: number;
  baseUrl: string;
}

export const PRODUCTION_BASE_URL = "https://api.namecheap.com/xml.response";
export const SANDBOX_BASE_URL = "https://api.sandbox.namecheap.com/xml.response";

/** Host used to auto-detect the caller's public IPv4 when NAMECHEAP_CLIENT_IP is unset. */
const IP_DETECT_URL = "https://api.ipify.org?format=text";

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isIpv4(value: string): boolean {
  const m = IPV4_RE.exec(value.trim());
  if (!m) return false;
  return m.slice(1).every((oct) => Number(oct) >= 0 && Number(oct) <= 255);
}

export interface LoadConfigOptions {
  /** Injected for testing; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/**
 * Build the runtime config from environment variables, resolving the client IP
 * (explicit value preferred, otherwise auto-detected). Throws
 * {@link NamecheapConfigError} with actionable text when required values are absent.
 */
export async function loadConfig(opts: LoadConfigOptions = {}): Promise<NamecheapConfig> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const apiUser = env.NAMECHEAP_API_USER?.trim() ?? "";
  const apiKey = env.NAMECHEAP_API_KEY?.trim() ?? "";
  const userName = (env.NAMECHEAP_USERNAME?.trim() || apiUser) ?? "";
  const sandbox = /^(true|1|yes)$/i.test(env.NAMECHEAP_SANDBOX?.trim() ?? "");
  const timeoutMs = clampTimeout(env.NAMECHEAP_TIMEOUT_MS);

  const missing: string[] = [];
  if (!apiUser) missing.push("NAMECHEAP_API_USER");
  if (!apiKey) missing.push("NAMECHEAP_API_KEY");
  if (missing.length > 0) {
    throw new NamecheapConfigError(
      `Missing required environment variable(s): ${missing.join(", ")}.\n` +
        "Generate an API key at Namecheap -> Profile -> Tools -> API Access, then set these in your MCP client's " +
        '"env" block. See .env.example for the full list.',
    );
  }

  let clientIp = env.NAMECHEAP_CLIENT_IP?.trim() ?? "";
  if (clientIp && !isIpv4(clientIp)) {
    throw new NamecheapConfigError(
      `NAMECHEAP_CLIENT_IP="${clientIp}" is not a valid IPv4 address. Namecheap only accepts IPv4.`,
    );
  }
  if (!clientIp) {
    clientIp = await detectPublicIp(fetchImpl, timeoutMs);
  }

  return {
    apiUser,
    apiKey,
    userName,
    clientIp,
    sandbox,
    timeoutMs,
    baseUrl: sandbox ? SANDBOX_BASE_URL : PRODUCTION_BASE_URL,
  };
}

function clampTimeout(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 30_000;
  return Math.min(Math.max(n, 1_000), 120_000);
}

async function detectPublicIp(fetchImpl: typeof fetch, timeoutMs: number): Promise<string> {
  try {
    const res = await fetchImpl(IP_DETECT_URL, { signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ip = (await res.text()).trim();
    if (!isIpv4(ip)) throw new Error(`unexpected body "${ip.slice(0, 40)}"`);
    return ip;
  } catch (cause) {
    throw new NamecheapConfigError(
      "Could not auto-detect this machine's public IPv4 (needed for Namecheap's IP whitelist). " +
        "Set NAMECHEAP_CLIENT_IP explicitly to the whitelisted address. " +
        `(detection error: ${cause instanceof Error ? cause.message : String(cause)})`,
    );
  }
}

/** A one-line, secret-free summary for the startup banner (logged to stderr only). */
export function describeConfig(cfg: NamecheapConfig): string {
  return (
    `mode=${cfg.sandbox ? "SANDBOX" : "PRODUCTION"} ` +
    `apiUser=${cfg.apiUser} userName=${cfg.userName} ` +
    `clientIp=${cfg.clientIp} timeout=${cfg.timeoutMs}ms`
  );
}
