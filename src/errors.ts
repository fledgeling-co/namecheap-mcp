/**
 * Error taxonomy for namecheap-mcp.
 *
 * Two philosophies combine here:
 *   1. ALWAYS surface Namecheap's own numeric code + message verbatim, so nothing
 *      is ever hidden behind a canned string.
 *   2. LAYER an actionable hint on top for the subset of codes an operator can
 *      actually do something about (whitelist an IP, add funds, fix a phone
 *      number, use reactivate instead of renew, ...).
 *
 * Codes are drawn from https://www.namecheap.com/support/api/error-codes/
 */

/** Thrown when required configuration (credentials, client IP) is missing or invalid. */
export class NamecheapConfigError extends Error {
  override readonly name = "NamecheapConfigError";
}

/** Thrown when Namecheap returns Status="ERROR" (or a non-2xx / malformed transport response). */
export class NamecheapApiError extends Error {
  override readonly name = "NamecheapApiError";
  /** The primary Namecheap error number (e.g. "1011150"), or a synthetic code for transport errors. */
  readonly code: string;
  /** Every error Namecheap reported on the response, in order. */
  readonly errors: ReadonlyArray<{ number: string; message: string }>;
  /** A human-actionable hint, when we recognise the code or message pattern. */
  readonly hint: string | undefined;

  constructor(
    errors: ReadonlyArray<{ number: string; message: string }>,
    opts: { code?: string; message?: string } = {},
  ) {
    const primary = errors[0];
    const code = opts.code ?? primary?.number ?? "unknown";
    const message =
      opts.message ??
      (primary ? `Namecheap API error ${primary.number}: ${primary.message}` : "Unknown Namecheap API error");
    super(message);
    this.code = code;
    this.errors = errors;
    this.hint = resolveHint(errors);
  }

  /** Full multi-line message suitable for returning to an agent (code + message + hint). */
  toActionableMessage(): string {
    const lines: string[] = [];
    for (const e of this.errors) {
      lines.push(`Namecheap error ${e.number}: ${e.message}`);
    }
    if (this.errors.length === 0) lines.push(this.message);
    if (this.hint) lines.push(`\nWhat to do: ${this.hint}`);
    return lines.join("\n");
  }
}

/**
 * Curated, high-value hints keyed by Namecheap error number. Kept intentionally
 * small — every unlisted code still reaches the caller with its verbatim message.
 */
const HINTS: Record<string, string> = {
  // --- Authentication / access (apply to every command) ---
  "1011150":
    "Your calling IP is NOT whitelisted. Add this machine's PUBLIC IPv4 at Namecheap -> Profile -> Tools -> " +
    "API Access -> Manage -> Whitelisted IPs. Only IPv4 works, and it must match the outbound IP of wherever " +
    "this server runs (not a private/NAT address, not 127.0.0.1).",
  "1011105": "The ClientIp parameter was missing. Set NAMECHEAP_CLIENT_IP or let the server auto-detect it.",
  "1010105": "The ClientIp parameter was missing. Set NAMECHEAP_CLIENT_IP or let the server auto-detect it.",
  "1011102":
    "API key invalid or API access not enabled. IMPORTANT: this code very often actually means (a) the calling " +
    "IP is not whitelisted, or (b) you are mixing sandbox and production credentials. Sandbox keys only work with " +
    "NAMECHEAP_SANDBOX=true; production keys only against production. Verify API access is toggled on under " +
    "Profile -> Tools -> API Access.",
  "1010102": "The ApiKey parameter was missing. Set NAMECHEAP_API_KEY.",
  "1010101": "The ApiUser parameter was missing. Set NAMECHEAP_API_USER.",
  "1017150": "The requesting IP has been disabled/locked by Namecheap. Contact Namecheap support.",
  "1017105": "This ClientIp has been disabled/locked by Namecheap. Contact Namecheap support.",
  "1017101": "This ApiUser has been disabled/locked by Namecheap. Contact Namecheap support.",
  "1017410": "Too many declined payments on the account. Resolve billing with Namecheap before retrying.",
  "1016103": "The UserName is not authorised for this ApiUser. Check NAMECHEAP_USERNAME matches your account.",
  "2011166": "The UserName is invalid. Check NAMECHEAP_USERNAME.",

  // --- Domain lookup / ownership ---
  "2019166": "Domain not found. Check the spelling and that it exists in this Namecheap account.",
  "2016166":
    "This domain is not associated with your account, so you cannot manage it. Use list_domains to see domains " +
    "you own.",
  "2030166": "This TLD does not support editing that setting through the API.",
  "2030280": "This TLD is not supported by the Namecheap API for this action.",
  "2011280": "TLD validation failed — this TLD may not be registrable/transferable via the API.",

  // --- Ordering / funds (register, renew, reactivate, transfer) ---
  "2528166":
    "Order creation failed. The most common cause is insufficient account balance. Check get_account_balance " +
    "and top up funds, then retry. It can also indicate the item is temporarily unavailable.",
  "2033409":
    "No chargeable order could be created for this user. Usually a balance/eligibility problem — check " +
    "get_account_balance.",
  "2011170": "The promotion code is invalid or not applicable. Remove it or supply a valid code.",
  "2020166": "This domain does not meet the criteria for that action. If it has EXPIRED, use reactivate_domain instead of renew_domain.",
  "2015182":
    "A contact phone number is in the wrong format. Namecheap requires +CountryCode.Number, e.g. +1.4155551234.",

  // --- Registration specifics ---
  "2011322":
    "Invalid or missing extended attributes. Many ccTLDs (.us, .eu, .ca, .co.uk, .de, .asia, ...) require extra " +
    "registrant fields. Pass them via the extended_attributes parameter — see the Namecheap extended-attributes docs.",
  "2010323": "A required billing/contact field is missing for registration.",
  "2011168": "One or more nameservers are invalid.",
  "3011288": "An invalid nameserver was supplied.",
  "2015167": "The Years value is invalid (must be within the allowed 1-10 range for the TLD).",

  // --- DNS ---
  "2030288":
    "The domain is not using Namecheap's DNS servers, so host records cannot be set. Point the domain at Namecheap " +
    "BasicDNS first (set_nameservers with mode=default), then set records.",
  "3013288": "Too many DNS records for this domain.",
  "4013288": "Too many DNS records for this domain.",
};

/**
 * Resolve the best hint for a set of errors: prefer an exact code match, then
 * fall back to message-pattern detection (Namecheap sometimes reports IP issues
 * under a generic "invalid API key" string).
 */
export function resolveHint(errors: ReadonlyArray<{ number: string; message: string }>): string | undefined {
  for (const e of errors) {
    const byCode = HINTS[e.number];
    if (byCode) return byCode;
  }
  for (const e of errors) {
    const m = e.message.toLowerCase();
    if (m.includes("invalid request ip") || (m.includes("ip") && m.includes("whitelist"))) {
      return HINTS["1011150"];
    }
    if (m.includes("api key is invalid") || m.includes("api access has not been enabled")) {
      return HINTS["1011102"];
    }
    if (m.includes("insufficient") && m.includes("fund")) {
      return HINTS["2528166"];
    }
  }
  return undefined;
}
