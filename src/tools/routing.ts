/**
 * Turning "which provider" into a tool-shaped answer.
 *
 * Two things every provider-aware tool needs: resolve the domain, and refuse
 * cleanly when the provider that holds it cannot do the thing.
 *
 * The refusal is the interesting half. GoDaddy's v3 API has no privacy
 * control, no renewal, no transfer; Route 53 is DNS only. A tool that throws
 * on those reads as "broken". A tool that returns a sentence naming the
 * provider, the gap, and where the user can do it themselves reads as
 * "not a thing here", which is the truth.
 */

import type { ProviderRegistry, Resolution } from "../providers/registry.js";
import { PROVIDER_IDS, type Capability, type ProviderId } from "../providers/types.js";
import { fail, type ToolResult } from "./util.js";
import { z } from "zod";

/** The optional `provider` argument every provider-aware tool accepts. */
export const providerSchema = z
  .enum(PROVIDER_IDS)
  .optional()
  .describe(
    "Force a provider instead of routing by domain. Needed when the domain does not exist yet " +
      "(registration), and useful when a domain is at two providers and you mean a specific one.",
  );

/** Where an unsupported capability can actually be done. Named, not hand-waved. */
const ELSEWHERE: Record<ProviderId, string> = {
  namecheap: "Do it in the Namecheap dashboard.",
  godaddy: "Do it in the GoDaddy dashboard at dcc.godaddy.com.",
  route53: "Route 53 hosts DNS only; do this wherever the domain is registered.",
};

/** Why a capability is missing, where that is worth more than "unsupported". */
const WHY: Partial<Record<`${ProviderId}:${Capability}`, string>> = {
  "godaddy:domain.renew": "GoDaddy's v3 API has no renewal endpoint.",
  "godaddy:domain.reactivate": "GoDaddy's v3 API has no reactivation endpoint.",
  "godaddy:domain.transfer": "GoDaddy's v3 API has no transfer endpoint.",
  "godaddy:domain.lock": "GoDaddy's v3 API exposes no registrar-lock control.",
  "godaddy:domain.privacy": "GoDaddy's v3 API exposes no privacy control.",
  "godaddy:email.forwarding": "GoDaddy's v3 API has no email-forwarding endpoint.",
  "godaddy:domain.list": "GoDaddy's v3 API has no list-domains endpoint, which is also why routing probes per account.",
  "godaddy:account.balance": "GoDaddy's v3 API exposes no account balance.",
  "godaddy:nameservers.read":
    "GoDaddy's v3 API can replace nameservers but not read them back; use get_domain_info, or the dashboard.",
  "route53:domain.availability": "Route 53 hosts DNS. Registration and availability live in Route 53 Domains, a separate API this server does not speak.",
  "route53:domain.register": "Route 53 hosts DNS and does not register domains.",
  "route53:domain.renew": "Route 53 hosts DNS and does not renew registrations.",
  "route53:domain.transfer": "Route 53 hosts DNS and does not transfer registrations.",
  "route53:domain.lock": "Route 53 hosts DNS and holds no registrar lock.",
  "route53:domain.privacy": "Route 53 hosts DNS and holds no WHOIS privacy setting.",
  "route53:email.forwarding": "Route 53 hosts DNS and forwards no mail. Point MX records at a mail provider instead.",
  "route53:nameservers.write":
    "The nameservers for a Route 53 zone are set at the registrar, not in Route 53. Read them with get_nameservers and set them wherever the domain is registered.",
  "route53:account.balance": "Route 53 has no account balance; billing is AWS-wide.",
  "route53:domain.list": "Route 53 lists hosted zones, not registered domains.",
  "route53:domain.info": "Route 53 holds no registration details — no expiry, no lock, no contacts.",
};

/**
 * Resolve a domain, or return the refusal to hand back verbatim.
 *
 * Returns a discriminated result rather than throwing, because a tool wants to
 * put the message in `isError` rather than have `guard` translate an exception
 * into something less specific.
 */
export async function route(
  registry: ProviderRegistry,
  domain: string,
  override?: ProviderId,
): Promise<{ ok: true; res: Resolution } | { ok: false; result: ToolResult }> {
  try {
    return { ok: true, res: await registry.resolve(domain, override) };
  } catch (err) {
    return { ok: false, result: fail(err instanceof Error ? err.message : String(err)) };
  }
}

/**
 * Check a capability, or return the refusal.
 *
 * `undefined` means go ahead — the caller reads it as "no objection".
 */
export function refuseIfUnsupported(res: Resolution, capability: Capability, domain: string): ToolResult | undefined {
  if (res.provider.capabilities.supports.has(capability)) return undefined;
  const id = res.provider.id;
  const why = WHY[`${id}:${capability}`] ?? `${id} does not support ${capability}.`;
  return fail(
    `${domain} is at ${id}${res.account.environment === undefined ? "" : ` (${res.account.environment})`}, ` +
      `and this is not something ${id} can do.\n\n${why}\n\n${ELSEWHERE[id]} Nothing was changed.`,
  );
}

/** The provider/environment pair that replaced `sandbox` on every output schema. */
export const provenance = {
  provider: z.enum(PROVIDER_IDS),
  account: z.string(),
  environment: z.string().optional(),
} as const;

export function provenanceOf(res: Resolution): { provider: ProviderId; account: string; environment?: string } {
  return {
    provider: res.provider.id,
    account: res.account.account,
    ...(res.account.environment === undefined ? {} : { environment: res.account.environment }),
  };
}

/**
 * For a tool that only Namecheap can serve.
 *
 * Renewal, transfer, registrar lock, privacy and email forwarding exist in
 * neither GoDaddy's v3 API nor Route 53. These tools still talk to the
 * Namecheap client directly — there is nothing to route between — but they
 * must not fire a Namecheap call for a domain Namecheap does not hold, because
 * the API's own error for that is unhelpful and the real answer is "your
 * domain is somewhere else".
 *
 * Returns `undefined` to proceed. **A domain that resolves nowhere also
 * proceeds**: `resolve` fails for a domain being registered or transferred in
 * for the first time, and those are exactly the cases these tools serve.
 */
export async function refuseIfNotNamecheap(
  registry: ProviderRegistry,
  domain: string,
  capability: Capability,
): Promise<ToolResult | undefined> {
  let res: Resolution;
  try {
    res = await registry.resolve(domain);
  } catch {
    return undefined;
  }
  if (res.provider.id === "namecheap") return undefined;
  return refuseIfUnsupported(res, capability, domain);
}

/**
 * Provenance for a tool that only Namecheap can serve.
 *
 * These tools refuse elsewhere, so the provider is always `namecheap`; it is
 * reported anyway because every other tool reports it and a caller should not
 * have to know which ones are special. `environment` carries what `sandbox`
 * used to say, as a word rather than a boolean, since GoDaddy has four
 * environments and Route 53 has none.
 */
export function namecheapProvenance(client: { sandbox: boolean }): {
  provider: "namecheap";
  account: string;
  environment: string;
} {
  return { provider: "namecheap", account: "default", environment: client.sandbox ? "sandbox" : "production" };
}
