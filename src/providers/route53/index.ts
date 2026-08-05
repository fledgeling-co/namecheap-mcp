/**
 * Route 53, through the `aws` CLI.
 *
 * The CLI rather than the SDK, deliberately: it already resolves profiles,
 * SSO sessions, assumed roles and every other credential path the user has
 * configured, and reimplementing that resolution to save a subprocess is a bad
 * trade. The cost is one process per call and a hard dependency on the binary.
 *
 * **Arguments go through `execFile`, never a shell.** A zone name and a record
 * value both come from the caller, and a shell string would make
 * `; rm -rf ~` a legal record value. The change batch goes in on **stdin**
 * rather than a temp file, so no other process can swap it between write and
 * execute.
 */

import { execFile } from "node:child_process";
import {
  clampTtl,
  type Capability,
  type DnsProvider,
  type ProviderCapabilities,
  type ProviderRecord,
  type RecordType,
  type ResolvedAccount,
  type WriteReport,
} from "../types.js";
import { diffToChanges, expand, regroup, type Rrset } from "../rrset.js";

/** Route 53 does DNS and nothing else. Registration lives in a separate API, out of scope here. */
const SUPPORTS: ReadonlySet<Capability> = new Set<Capability>([
  "dns.read",
  "dns.write",
  "nameservers.read",
]);

/**
 * Route 53's TTL range.
 *
 * 0 is legal and means "do not cache", which neither other provider allows.
 * The upper bound is the protocol's own 32-bit signed maximum.
 */
export const ROUTE53_CAPABILITIES: ProviderCapabilities = {
  supports: SUPPORTS,
  recordTypes: new Set<RecordType>(["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SRV", "SOA", "CAA", "ALIAS"]),
  ttl: { min: 0, max: 2_147_483_647, default: 300 },
  atomicEdits: true,
};

export interface AwsRunner {
  (args: readonly string[], stdin?: string): Promise<{ stdout: string; stderr: string; code: number }>;
}

/** The real runner. Injected in tests so nothing in the suite needs an AWS account. */
export const runAws: AwsRunner = (args, stdin) =>
  new Promise((resolve) => {
    const child = execFile("aws", [...args], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : ((err as NodeJS.ErrnoException & { code?: number }).code ?? 1);
      resolve({ stdout, stderr, code: typeof code === "number" ? code : 1 });
    });
    if (stdin !== undefined) {
      child.stdin?.on("error", () => {
        // A child that died before reading stdin. The exit path reports it.
      });
      child.stdin?.end(stdin);
    }
  });

interface HostedZone {
  readonly id: string;
  readonly name: string;
}

export interface Route53Options {
  readonly run?: AwsRunner;
  readonly profile?: string | undefined;
}

export class Route53Provider implements DnsProvider {
  readonly id = "route53" as const;
  readonly capabilities = ROUTE53_CAPABILITIES;

  readonly #run: AwsRunner;
  readonly #profile: string | undefined;
  #zones: HostedZone[] | undefined;
  #available: boolean | undefined;

  constructor(opts: Route53Options = {}) {
    this.#run = opts.run ?? runAws;
    this.#profile = opts.profile;
  }

  accounts(): readonly string[] {
    return [this.#profile ?? "default"];
  }

  /** Global args every invocation carries. `--output json` because the text format is not parseable. */
  #base(): string[] {
    const a = ["route53", "--output", "json"];
    if (this.#profile !== undefined) a.push("--profile", this.#profile);
    return a;
  }

  /**
   * Is the CLI even here?
   *
   * Probed once. An absent binary is reported as an unavailable provider with
   * an install hint, not as a crash — the other two providers still work.
   */
  async available(): Promise<boolean> {
    if (this.#available !== undefined) return this.#available;
    const r = await this.#run(["--version"]);
    this.#available = r.code === 0;
    return this.#available;
  }

  /**
   * Every hosted zone, cached for the process lifetime.
   *
   * One call, and it is what makes Route 53 the cheapest provider to route
   * against — unlike GoDaddy, which has no list endpoint at all.
   */
  async zones(): Promise<HostedZone[]> {
    if (this.#zones !== undefined) return this.#zones;
    if (!(await this.available())) {
      this.#zones = [];
      return this.#zones;
    }
    const r = await this.#run([...this.#base(), "list-hosted-zones"]);
    if (r.code !== 0) {
      this.#zones = [];
      return this.#zones;
    }
    const parsed = JSON.parse(r.stdout) as { HostedZones?: { Id: string; Name: string }[] };
    this.#zones = (parsed.HostedZones ?? []).map((z) => ({
      // The API returns `/hostedzone/Z123`; every other call wants the bare id.
      id: z.Id.replace(/^\/hostedzone\//, ""),
      name: z.Name.replace(/\.$/, "").toLowerCase(),
    }));
    return this.#zones;
  }

  async owns(domain: string): Promise<ResolvedAccount | undefined> {
    const want = domain.trim().toLowerCase().replace(/\.$/, "");
    const hit = (await this.zones()).find((z) => z.name === want);
    if (hit === undefined) return undefined;
    return { provider: "route53", account: this.#profile ?? "default" };
  }

  async #zoneId(domain: string): Promise<string> {
    const want = domain.trim().toLowerCase().replace(/\.$/, "");
    const hit = (await this.zones()).find((z) => z.name === want);
    if (hit === undefined) throw new Error(`No Route 53 hosted zone for ${domain}`);
    return hit.id;
  }

  /**
   * Read the zone, expanded to flat rows.
   *
   * Paginated: `list-resource-record-sets` returns at most 100 sets and a
   * `NextRecordName`/`NextRecordType` pair. A zone with 300 sets read without
   * following that is a zone silently truncated to its first hundred, and
   * writing the result back would delete the rest.
   */
  async readRecords(domain: string): Promise<ProviderRecord[]> {
    const zoneId = await this.#zoneId(domain);
    const sets: Rrset[] = [];
    let startName: string | undefined;
    let startType: string | undefined;

    for (;;) {
      const args = [...this.#base(), "list-resource-record-sets", "--hosted-zone-id", zoneId];
      if (startName !== undefined) args.push("--start-record-name", startName);
      if (startType !== undefined) args.push("--start-record-type", startType);
      const r = await this.#run(args);
      if (r.code !== 0) throw new Error(`aws route53 list-resource-record-sets failed: ${r.stderr.trim()}`);

      const page = JSON.parse(r.stdout) as {
        ResourceRecordSets?: {
          Name: string;
          Type: string;
          TTL?: number;
          ResourceRecords?: { Value: string }[];
          AliasTarget?: { DNSName: string };
        }[];
        IsTruncated?: boolean;
        NextRecordName?: string;
        NextRecordType?: string;
      };

      for (const s of page.ResourceRecordSets ?? []) {
        // An alias has no ResourceRecords and no TTL — it points at an AWS
        // resource. Surfaced as an ALIAS row so it is visible, and it round
        // trips through the diff untouched because its values match.
        const values =
          s.AliasTarget !== undefined
            ? [s.AliasTarget.DNSName]
            : (s.ResourceRecords ?? []).map((v) => v.Value);
        if (values.length === 0) continue;
        sets.push({
          name: s.Name.replace(/\.$/, ""),
          type: (s.AliasTarget !== undefined ? "ALIAS" : s.Type) as RecordType,
          ttl: s.TTL ?? 0,
          values,
        });
      }

      if (page.IsTruncated !== true) break;
      startName = page.NextRecordName;
      startType = page.NextRecordType;
    }

    return expand(sets);
  }

  async writeRecords(domain: string, next: readonly ProviderRecord[]): Promise<WriteReport> {
    const zoneId = await this.#zoneId(domain);
    const current = regroup(await this.readRecords(domain)).sets;

    const clamped: ProviderRecord[] = [];
    const notes: string[] = [];
    for (const r of next) {
      const { ttl, adjusted } = clampTtl(r.ttl, this.capabilities);
      if (adjusted !== undefined) notes.push(`${r.name} ${r.type}: ${adjusted}`);
      clamped.push({ ...r, ttl });
    }

    const { sets, conflicts } = regroup(clamped);
    notes.push(...conflicts);

    const changes = diffToChanges(current, sets, domain);
    if (changes.length === 0) {
      return {
        applied: 0,
        failed: [],
        ...(notes.length > 0 ? { nonAtomicWarning: notes.join("; ") } : {}),
      };
    }

    // The batch goes in on stdin. Record values are caller-supplied and must
    // never reach argv or a file another process could swap.
    const batch = JSON.stringify({ Changes: changes });
    const r = await this.#run(
      [
        ...this.#base(),
        "change-resource-record-sets",
        "--hosted-zone-id",
        zoneId,
        "--change-batch",
        "file:///dev/stdin",
      ],
      batch,
    );

    if (r.code !== 0) {
      return {
        applied: 0,
        failed: next.map((record) => ({ record, reason: r.stderr.trim().slice(0, 300) })),
      };
    }

    return {
      applied: changes.length,
      failed: [],
      ...(notes.length > 0 ? { nonAtomicWarning: notes.join("; ") } : {}),
    };
  }

  /** The zone's apex NS set, which is what Route 53 tells you to give the registrar. */
  async readNameservers(domain: string): Promise<string[]> {
    const rows = await this.readRecords(domain);
    const apex = domain.trim().toLowerCase().replace(/\.$/, "");
    return rows
      .filter((r) => r.type === "NS" && r.name.toLowerCase().replace(/\.$/, "") === apex)
      .map((r) => r.address.replace(/\.$/, ""));
  }
}
