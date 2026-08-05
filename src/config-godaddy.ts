/**
 * GoDaddy credentials, one entry per account.
 *
 * Two forms, because most people have one account and some have several:
 *
 *   GODADDY_PAT=gd_pat_...                       one account, labelled "default"
 *   GODADDY_ACCOUNTS={"work":{"pat":"..."},...}  several, labelled
 *
 * Parsed rather than trusted. A malformed entry is reported by its **label**
 * and never by its contents: the contents are a personal access token, and an
 * error message is the easiest way to get one into a log file.
 */

import { NamecheapConfigError } from "./errors.js";
import { GODADDY_ENVIRONMENTS, type GodaddyAccount, type GodaddyEnvironment } from "./providers/godaddy/index.js";

const DEFAULT_ENVIRONMENT: GodaddyEnvironment = "godaddy";

function isEnvironment(v: unknown): v is GodaddyEnvironment {
  return typeof v === "string" && (GODADDY_ENVIRONMENTS as readonly string[]).includes(v);
}

/**
 * Read the GoDaddy accounts from the environment.
 *
 * Returns an empty array when nothing is configured — that is a server without
 * GoDaddy, not an error. Only a *malformed* configuration throws, because the
 * user clearly meant to set it up and should be told what is wrong.
 */
export function loadGodaddyAccounts(env: NodeJS.ProcessEnv = process.env): GodaddyAccount[] {
  const single = env.GODADDY_PAT?.trim() ?? "";
  const many = env.GODADDY_ACCOUNTS?.trim() ?? "";

  if (many === "") {
    if (single === "") return [];
    const environment = env.GODADDY_ENVIRONMENT?.trim() ?? DEFAULT_ENVIRONMENT;
    if (!isEnvironment(environment)) {
      throw new NamecheapConfigError(
        `GODADDY_ENVIRONMENT="${environment}" is not one of: ${GODADDY_ENVIRONMENTS.join(", ")}.`,
      );
    }
    return [{ label: "default", pat: single, environment }];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(many);
  } catch {
    // The parse error is deliberately NOT included. V8 echoes a slice of the
    // input for some malformed shapes — `JSON.parse('{"pat": gd_pat_secret}')`
    // reports: Unexpected token 'g', "{"pat": gd_pat_sup"... — which puts the
    // token in the message, and this message goes to stderr on startup.
    throw new NamecheapConfigError(
      "GODADDY_ACCOUNTS is not valid JSON. Expected " +
        '{"label":{"pat":"...","environment":"godaddy"}}. ' +
        "The parse error is withheld because it can quote the raw value, which is a token.",
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new NamecheapConfigError('GODADDY_ACCOUNTS must be a JSON object keyed by account label.');
  }

  const accounts: GodaddyAccount[] = [];
  for (const [label, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new NamecheapConfigError(`GODADDY_ACCOUNTS entry "${label}" must be an object with a "pat".`);
    }
    const entry = raw as Record<string, unknown>;
    const pat = typeof entry["pat"] === "string" ? entry["pat"].trim() : "";
    if (pat === "") {
      // The label, never the value.
      throw new NamecheapConfigError(`GODADDY_ACCOUNTS entry "${label}" has no "pat".`);
    }
    const environment = entry["environment"] ?? DEFAULT_ENVIRONMENT;
    if (!isEnvironment(environment)) {
      throw new NamecheapConfigError(
        `GODADDY_ACCOUNTS entry "${label}" has environment "${String(environment)}", ` +
          `which is not one of: ${GODADDY_ENVIRONMENTS.join(", ")}.`,
      );
    }
    accounts.push({ label, pat, environment });
  }

  if (accounts.length === 0) {
    throw new NamecheapConfigError("GODADDY_ACCOUNTS parsed to an empty object; remove it or add an account.");
  }
  return accounts;
}

/** Secret-free summary for the startup banner. */
export function describeGodaddy(accounts: readonly GodaddyAccount[]): string {
  if (accounts.length === 0) return "godaddy=off";
  return `godaddy=${accounts.map((a) => `${a.label}@${a.environment}`).join(",")}`;
}
