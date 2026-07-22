/**
 * Pure DNS record model + the read-modify-write engine that makes
 * `namecheap.domains.dns.setHosts` safe to expose to an autonomous agent.
 *
 * WHY THIS EXISTS
 * ---------------
 * Namecheap's setHosts is REPLACE-ALL: it overwrites every host record on the
 * domain with exactly the set you submit. Omit a record and it is deleted. A
 * naive "add a TXT record" tool that just forwards to setHosts would silently
 * wipe the domain's entire zone (MX mail records included). That is a
 * catastrophic, hard-to-undo footgun.
 *
 * So the mutating path here is: GET current hosts -> apply granular
 * add/update/delete operations in memory -> submit the FULL resulting set. The
 * agent expresses intent ("delete the old A record", "add this TXT") and never
 * has to hand-assemble the whole zone. A separate, explicitly-named
 * `replace_all` path exists for the rare deliberate full-zone rewrite.
 *
 * All functions in this file are network-free and unit-tested.
 */

export const DNS_RECORD_TYPES = [
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "MXE",
  "TXT",
  "URL",
  "URL301",
  "FRAME",
  "NS",
  "CAA",
] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

export interface DnsRecord {
  /** Host / sub-domain. "@" is the domain root, "*" a wildcard. */
  name: string;
  type: DnsRecordType;
  /** IP, hostname, URL or text value — meaning depends on `type`. */
  address: string;
  /** MX preference. Only meaningful for MX records. */
  mxPref?: number;
  /** Time-to-live in seconds (60–60000). Namecheap default is 1800. */
  ttl?: number;
  /** Namecheap's opaque HostId, present on records read back from getHosts. */
  id?: string;
}

export const DEFAULT_TTL = 1800;
export const DEFAULT_MX_PREF = 10;

export interface SplitDomain {
  sld: string;
  tld: string;
}

/**
 * Split a registrable domain into the SLD + TLD parts Namecheap's DNS/NS
 * commands expect. The FIRST label is the SLD; everything after is the TLD,
 * which correctly handles multi-label TLDs (example.co.uk -> sld=example,
 * tld=co.uk) exactly as Namecheap's own examples do.
 *
 * `domain` MUST be the registrable domain (example.com or example.co.uk), not a
 * sub-domain — a hostname/sub-domain belongs in a record's `name` field.
 */
export function splitDomain(domain: string): SplitDomain {
  const clean = domain.trim().toLowerCase().replace(/\.$/, "");
  const labels = clean.split(".").filter(Boolean);
  if (labels.length < 2) {
    throw new Error(`"${domain}" is not a valid domain — expected something like "example.com".`);
  }
  return { sld: labels[0]!, tld: labels.slice(1).join(".") };
}

export type DnsOperation =
  | {
      action: "add";
      name: string;
      type: DnsRecordType;
      address: string;
      mxPref?: number;
      ttl?: number;
    }
  | {
      action: "update";
      /** Match target by host name. */
      name: string;
      /** Match target by record type. */
      type: DnsRecordType;
      /** Optional: disambiguate when several records share name+type. */
      matchAddress?: string;
      /** New values (only provided fields change). */
      address?: string;
      mxPref?: number;
      ttl?: number;
    }
  | {
      action: "delete";
      name: string;
      type: DnsRecordType;
      /** Optional: only delete the record whose address also matches. */
      matchAddress?: string;
    };

export interface DnsChange {
  action: "add" | "update" | "delete";
  before?: DnsRecord;
  after?: DnsRecord;
}

export interface ApplyResult {
  next: DnsRecord[];
  changes: DnsChange[];
}

function normaliseName(name: string): string {
  const n = name.trim();
  return n === "" ? "@" : n;
}

function sameTarget(r: DnsRecord, name: string, type: string, matchAddress?: string): boolean {
  if (r.name.toLowerCase() !== normaliseName(name).toLowerCase()) return false;
  if (r.type.toUpperCase() !== type.toUpperCase()) return false;
  if (matchAddress !== undefined && r.address.trim() !== matchAddress.trim()) return false;
  return true;
}

export class DnsOperationError extends Error {
  override readonly name = "DnsOperationError";
}

/**
 * Apply a sequence of add/update/delete operations to the current record set,
 * returning the new set plus a per-operation change log. Throws
 * {@link DnsOperationError} on ambiguous or impossible operations (e.g. updating
 * a record that does not exist) rather than silently doing nothing.
 */
export function applyOperations(current: readonly DnsRecord[], operations: readonly DnsOperation[]): ApplyResult {
  const next: DnsRecord[] = current.map((r) => ({ ...r }));
  const changes: DnsChange[] = [];

  for (const op of operations) {
    if (op.action === "add") {
      const rec: DnsRecord = {
        name: normaliseName(op.name),
        type: op.type,
        address: op.address,
        ttl: op.ttl ?? DEFAULT_TTL,
        ...(op.type === "MX" ? { mxPref: op.mxPref ?? DEFAULT_MX_PREF } : {}),
        ...(op.mxPref !== undefined && op.type !== "MX" ? { mxPref: op.mxPref } : {}),
      };
      next.push(rec);
      changes.push({ action: "add", after: { ...rec } });
      continue;
    }

    const matches = next.filter((r) => sameTarget(r, op.name, op.type, op.matchAddress));
    if (matches.length === 0) {
      throw new DnsOperationError(
        `No existing ${op.type} record matches name="${normaliseName(op.name)}"` +
          (op.matchAddress ? ` address="${op.matchAddress}"` : "") +
          `. Use get_dns_records to see the current zone.`,
      );
    }
    if (matches.length > 1) {
      throw new DnsOperationError(
        `${matches.length} ${op.type} records match name="${normaliseName(op.name)}". ` +
          `Add matchAddress to target exactly one (current addresses: ${matches.map((m) => m.address).join(", ")}).`,
      );
    }
    const target = matches[0]!;

    if (op.action === "delete") {
      const idx = next.indexOf(target);
      next.splice(idx, 1);
      changes.push({ action: "delete", before: { ...target } });
      continue;
    }

    // update
    const before = { ...target };
    if (op.address !== undefined) target.address = op.address;
    if (op.ttl !== undefined) target.ttl = op.ttl;
    if (op.mxPref !== undefined) target.mxPref = op.mxPref;
    changes.push({ action: "update", before, after: { ...target } });
  }

  return { next, changes };
}

/** True when the operation set would delete every record from a previously non-empty zone. */
export function isDestructiveWipe(current: readonly DnsRecord[], next: readonly DnsRecord[]): boolean {
  return current.length > 0 && next.length === 0;
}

/**
 * Namecheap's setHosts wants a single EmailType covering the zone's mail setup.
 * We infer it from the record types present so callers never have to set it.
 */
export function inferEmailType(records: readonly DnsRecord[]): "MX" | "MXE" | "FWD" | undefined {
  if (records.some((r) => r.type === "MX")) return "MX";
  if (records.some((r) => r.type === "MXE")) return "MXE";
  return undefined;
}

const TTL_MIN = 60;
const TTL_MAX = 60000;

/** Validate a record set before it is sent to Namecheap; throws on the first problem. */
export function validateRecords(records: readonly DnsRecord[]): void {
  for (const r of records) {
    if (!DNS_RECORD_TYPES.includes(r.type)) {
      throw new DnsOperationError(`Unsupported record type "${r.type}".`);
    }
    if (r.address.trim() === "") {
      throw new DnsOperationError(`Record ${r.name} ${r.type} has an empty address.`);
    }
    if (r.ttl !== undefined && (r.ttl < TTL_MIN || r.ttl > TTL_MAX)) {
      throw new DnsOperationError(`TTL ${r.ttl} for ${r.name} ${r.type} is out of range (${TTL_MIN}-${TTL_MAX}).`);
    }
  }
}
