/**
 * Does the Route 53 path work against a real account?
 *
 * The unit tests drive an injected `aws` runner, which proves the encoding and
 * proves nothing about the CLI, the credentials, or the service. This runs the
 * real thing.
 *
 * Outside the gate. Needs the `aws` binary and working credentials.
 *
 * Usage:
 *   npx tsx scripts/verify-route53.mts                 # every zone, read-only
 *   npx tsx scripts/verify-route53.mts example.com     # one zone, read-only
 *   npx tsx scripts/verify-route53.mts example.com --write
 *
 * The read-only run is the one that matters. It reads each zone, regroups it,
 * diffs it against itself and asserts **zero** changes — which is the property
 * that stops a caller who reads a zone and writes it back from destroying it.
 */

import { Route53Provider } from "../src/providers/route53/index.js";
import { diffToChanges, regroup } from "../src/providers/rrset.js";
import type { ProviderRecord } from "../src/providers/types.js";

const args = process.argv.slice(2);
const write = args.includes("--write");
const only = args.find((a) => !a.startsWith("--"));

const say = (m: string): void => {
  process.stdout.write(`${m}\n`);
};

const provider = new Route53Provider();

if (!(await provider.available())) {
  say("The aws CLI is not on PATH. Install it (brew install awscli) and try again.");
  process.exit(2);
}

const zones = await provider.zones();
say(`${String(zones.length)} hosted zone(s)`);
if (zones.length === 0) process.exit(1);

const targets = only === undefined ? zones : zones.filter((z) => z.name === only.toLowerCase().replace(/\.$/, ""));
if (targets.length === 0) {
  say(`No hosted zone named ${String(only)}. Have: ${zones.map((z) => z.name).join(", ")}`);
  process.exit(1);
}

let bad = 0;

for (const zone of targets) {
  const rows = await provider.readRecords(zone.name);
  const { sets, conflicts } = regroup(rows);

  // The round trip. Anything but zero means reading a zone and writing it back
  // would change it, which is the failure that silently eats records.
  const changes = diffToChanges(sets, sets, zone.name);
  const ok = changes.length === 0 && conflicts.length === 0;
  if (!ok) bad += 1;

  say(
    `${ok ? "ok  " : "BAD "} ${zone.name.padEnd(34)} ${String(rows.length).padStart(4)} rows -> ` +
      `${String(sets.length).padStart(3)} sets, round-trip ${String(changes.length)} change(s)` +
      (conflicts.length > 0 ? `, ${String(conflicts.length)} TTL conflict(s)` : ""),
  );
  for (const c of conflicts) say(`     ${c}`);
  for (const c of changes.slice(0, 3)) say(`     ${c.Action} ${c.ResourceRecordSet.Type} ${c.ResourceRecordSet.Name}`);

  // Dropping one value from a multi-value set must be an UPSERT with the rest.
  // A DELETE would take the whole set, which is the destructive case.
  //
  // The predicate has to reconstruct the wire value: `expand` splits an MX
  // value like "10 smtp.google.com." into mxPref 10 and address
  // "smtp.google.com.", so comparing a row's `address` against the set's raw
  // value never matches an MX row and the check silently passes on nothing.
  const wire = (r: ProviderRecord): string =>
    r.type === "MX" && r.mxPref !== undefined ? `${String(r.mxPref)} ${r.address}` : r.address;

  const multi = sets.find((s) => s.values.length > 1 && s.type !== "NS" && s.type !== "SOA");
  if (multi !== undefined) {
    const target = multi.values[0];
    const dropped = rows.filter((r) => !(r.name === multi.name && r.type === multi.type && wire(r) === target));
    if (dropped.length === rows.length) {
      bad += 1;
      say(`     drop 1 of ${String(multi.values.length)} ${multi.type} -> matched no row; the predicate is wrong`);
    } else {
      const ch = diffToChanges(sets, regroup(dropped).sets, zone.name);
      const shape = ch.map((c) => `${c.Action}x${String(c.ResourceRecordSet.ResourceRecords.length)}`).join(",");
      const correct =
        ch.length === 1 && ch[0]?.Action === "UPSERT" && ch[0].ResourceRecordSet.ResourceRecords.length === multi.values.length - 1;
      if (!correct) bad += 1;
      say(
        `     drop 1 of ${String(multi.values.length)} ${multi.type} -> ${shape}` +
          (correct ? "" : `  <- expected one UPSERT with ${String(multi.values.length - 1)}`),
      );
    }
  }
}

if (!write) {
  say(`\n${bad === 0 ? "All zones round-trip cleanly." : `${String(bad)} problem(s).`}`);
  say("Pass --write with a single zone to exercise a real create and delete.");
  process.exit(bad === 0 ? 0 : 1);
}

if (targets.length !== 1) {
  say("\n--write needs exactly one zone. Name it.");
  process.exit(2);
}

const zone = targets[0];
if (zone === undefined) process.exit(2);

const before = await provider.readRecords(zone.name);
const probe: ProviderRecord = {
  name: `_ncmcp-verify.${zone.name}`,
  type: "TXT",
  address: `"ncmcp verification ${String(Date.now())}"`,
  ttl: 60,
};

say(`\nadding ${probe.name} TXT`);
const added = await provider.writeRecords(zone.name, [...before, probe]);
say(`  applied=${String(added.applied)} failed=${String(added.failed.length)}`);
for (const f of added.failed) say(`  FAIL ${f.record.name}: ${f.reason}`);

const mid = await provider.readRecords(zone.name);
say(`  read back: ${mid.some((r) => r.name === probe.name) ? "found" : "NOT FOUND"}`);

say("removing it again");
const removed = await provider.writeRecords(zone.name, before);
say(`  applied=${String(removed.applied)} failed=${String(removed.failed.length)}`);
for (const f of removed.failed) say(`  FAIL ${f.record.name}: ${f.reason}`);

const after = await provider.readRecords(zone.name);
const leftover = after.some((r) => r.name === probe.name);
say(`  ${leftover ? "STILL PRESENT — remove it by hand" : "gone"}`);
say(`  ${String(before.length)} rows before, ${String(after.length)} after`);

process.exit(!leftover && after.length === before.length && bad === 0 ? 0 : 1);
