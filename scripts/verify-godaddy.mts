/**
 * Does the GoDaddy client work against a real account?
 *
 * Nothing in `npm test` has ever spoken to GoDaddy: the suite drives the
 * client against fixtures shaped from the published v3 OpenAPI. That proves
 * the encoding and proves nothing about the service. This script is the other
 * half.
 *
 * Not in the gate — it needs a real PAT. Read-only unless `--write` is passed,
 * and even then it creates and removes one TXT record under a name nothing
 * else uses.
 *
 * Usage:
 *   GODADDY_PAT=... npx tsx scripts/verify-godaddy.mts example.com
 *   GODADDY_PAT=... npx tsx scripts/verify-godaddy.mts example.com --write
 *
 * The 403 case is the one worth watching. GoDaddy's quickstart says a 403 can
 * mean the account is not eligible for the API and does not say what
 * eligibility is, so this reports the status and body rather than guessing.
 */

import { loadGodaddyAccounts, describeGodaddy } from "../src/config-godaddy.js";
import { GodaddyProvider, GodaddyApiError } from "../src/providers/godaddy/index.js";
import type { ProviderRecord } from "../src/providers/types.js";

const domain = process.argv[2];
const write = process.argv.includes("--write");

if (domain === undefined || domain.startsWith("--")) {
  process.stderr.write("usage: verify-godaddy.mts <domain> [--write]\n");
  process.exit(2);
}

const accounts = loadGodaddyAccounts();
if (accounts.length === 0) {
  process.stderr.write("No GoDaddy accounts configured. Set GODADDY_PAT or GODADDY_ACCOUNTS.\n");
  process.exit(2);
}

const say = (m: string): void => {
  process.stdout.write(`${m}\n`);
};
say(`accounts: ${describeGodaddy(accounts)}`);

const provider = new GodaddyProvider({ accounts });

// --- 1. Routing, which is the part with no list endpoint to lean on ---------

say(`\n1. probing ${String(accounts.length)} account(s) for ${domain}`);
const started = Date.now();
let owner;
try {
  owner = await provider.owns(domain);
} catch (err) {
  if (err instanceof GodaddyApiError) {
    say(`   HTTP ${String(err.status)} on "${err.account}"`);
    say(`   body: ${err.body.slice(0, 400)}`);
    say("\n   A 403 here may mean the account is not eligible for the v3 API. GoDaddy does not");
    say("   document the eligibility rule, so this is reported rather than interpreted.");
    process.exit(1);
  }
  throw err;
}
say(`   ${String(Date.now() - started)} ms -> ${owner === undefined ? "no account holds it" : JSON.stringify(owner)}`);
if (owner === undefined) {
  say("\n   Nothing to read. Either the domain is elsewhere, or every account answered 404/403.");
  process.exit(1);
}

// --- 2. Read -----------------------------------------------------------------

say("\n2. reading DNS records");
const before = await provider.readRecords(domain, owner.account);
say(`   ${String(before.length)} record(s)`);
for (const r of before.slice(0, 12)) {
  say(
    `   ${r.type.padEnd(6)} ${r.name.padEnd(24)} ttl=${String(r.ttl ?? "").padStart(6)}  ` +
      `${r.address.slice(0, 50)}${r.id === undefined ? "  (NO recordId)" : ""}`,
  );
}
if (before.length > 12) say(`   ... ${String(before.length - 12)} more`);

// Whether every record carries a recordId decides whether deletes can work at
// all — the client refuses to delete one without it.
const missingIds = before.filter((r) => r.id === undefined).length;
say(`   records without a recordId: ${String(missingIds)}${missingIds > 0 ? "  <- these cannot be deleted" : ""}`);

// --- 3. A write that changes nothing ----------------------------------------

say("\n3. writing back exactly what is there (should apply 0)");
const noop = await provider.writeRecords(domain, before, owner.account);
say(`   applied=${String(noop.applied)} failed=${String(noop.failed.length)}`);
if (noop.applied !== 0) {
  say("   ! a no-op write applied changes. The record equality check is wrong for this zone.");
  for (const f of noop.failed.slice(0, 5)) say(`     ${f.record.name} ${f.record.type}: ${f.reason}`);
}

if (!write) {
  say("\nRead-only run finished. Pass --write to exercise create and delete.");
  process.exit(noop.applied === 0 ? 0 : 1);
}

// --- 4. Create, then remove -------------------------------------------------

const probe: ProviderRecord = {
  name: "_ncmcp-verify",
  type: "TXT",
  address: `ncmcp verification ${String(Date.now())}`,
  ttl: 600,
};

say(`\n4. adding ${probe.name} TXT`);
const added = await provider.writeRecords(domain, [...before, probe], owner.account);
say(`   applied=${String(added.applied)} failed=${String(added.failed.length)}`);
for (const f of added.failed) say(`   FAIL ${f.record.name}: ${f.reason}`);
if (added.nonAtomicWarning !== undefined) say(`   note: ${added.nonAtomicWarning}`);

const mid = await provider.readRecords(domain, owner.account);
const found = mid.find((r) => r.name === probe.name && r.type === "TXT");
say(`   read back: ${found === undefined ? "NOT FOUND" : `found, recordId=${found.id ?? "(none)"}`}`);

say("\n5. removing it again");
const removed = await provider.writeRecords(domain, before, owner.account);
say(`   applied=${String(removed.applied)} failed=${String(removed.failed.length)}`);
for (const f of removed.failed) say(`   FAIL ${f.record.name}: ${f.reason}`);

const after = await provider.readRecords(domain, owner.account);
const leftover = after.find((r) => r.name === probe.name && r.type === "TXT");
say(`   ${leftover === undefined ? "gone" : "STILL PRESENT — remove it by hand"}`);
say(`   record count: ${String(before.length)} before, ${String(after.length)} after`);

process.exit(leftover === undefined && after.length === before.length ? 0 : 1);
