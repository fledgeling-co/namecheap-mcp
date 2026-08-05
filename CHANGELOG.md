# Changelog

What changed per release, and what it cannot do yet.

Facts here are measured or read from a published spec; where something is
unverified it says so. This project follows [semantic
versioning](https://semver.org/). Until 1.0 the minor number carries breaking
changes.

## [0.2.0]

Three providers behind one tool surface: Namecheap, GoDaddy v3, AWS Route 53.
A domain routes to whichever provider holds it.

### Added

- **A provider seam.** `DnsProvider` plus a capability record, in
  `src/providers/types.ts`. A capability a provider genuinely lacks is data,
  not an exception: the tool checks the set and returns a sentence naming the
  provider, the gap, and where to do it instead.

- **Route 53, through the `aws` CLI.** `execFile`, never a shell — a record
  value is caller-supplied and a shell string would make `; rm -rf ~` a legal
  one. The change batch goes in on stdin rather than a temp file, so nothing
  can swap it between write and execute. Pagination is followed; a zone read
  short and written back deletes everything past the first page. An absent
  binary is reported at startup, not discovered as a routing miss.

- **GoDaddy v3.** `Authorization: Bearer {PAT}`. The `sso-key {KEY}:{SECRET}`
  scheme in GoDaddy's DNS announcement belongs to v1; v3's OpenAPI declares
  `bearerAuth`, and a test asserts the header is never the other one.

- **Multiple GoDaddy accounts.** `GODADDY_ACCOUNTS` as a JSON object keyed by
  label, or `GODADDY_PAT` for one. Routing probes each account, because v3 has
  no list-domains endpoint to enumerate.

- **`provider` on every domain tool**, to override routing. Required for a
  domain that does not exist yet, which is the case routing cannot serve.

- **`check_domain_availability` routes by capability, not ownership.** An
  unregistered domain is owned by nobody, which is the whole point of asking,
  so routing on ownership would refuse every useful query. It picks the first
  configured provider that can answer, or the one named in `provider`. Route 53
  refuses by name: it hosts DNS and does not sell domains.

- **Tool-layer tests**, the first in this repo. 23 of them, driving registered
  handlers against fake providers — routing, overrides, capability refusals,
  per-provider type enforcement, and a guard that a provider claiming
  `domain.availability` actually implements it.

- **`npm run typecheck` now checks the test suite.** `tsconfig.json` has
  `rootDir: "src"`, so including `test` there would break the emit layout;
  `tsconfig.test.json` extends it with `noEmit` and a wider include instead.
  `typecheck:build` keeps the old narrow check.

- **`scripts/verify-godaddy.mts`** and **`scripts/verify-route53.mts`**, both
  outside the gate. The GoDaddy one probes each account, reads the zone, writes
  it back unchanged expecting zero applied. The Route 53 one reads every hosted
  zone, diffs it against itself asserting **zero** changes, and drops one value
  from a multi-value set asserting the result is one UPSERT with the rest.
  Both take `--write` to add and remove one `_ncmcp-verify` TXT record.

### Changed

- **`sandbox` is gone from every output schema; `provider`, `account` and
  `environment` replace it.** Breaking. `sandbox` is a Namecheap concept —
  GoDaddy has four environments and Route 53 has none — and a caller that
  cannot tell which provider answered cannot check the answer.

- **DNS tools route.** `get_dns_records`, `modify_dns_records`,
  `replace_all_dns_records`, `get_nameservers`, `set_nameservers` all resolve
  the provider first. The read-modify-write that makes `modify_dns_records`
  safe is unchanged and still shared: `applyOperations` in `src/dns.ts`.

- **Record types are checked against the resolved provider.** The schema
  accepts the union of all three, so a caller is never told "invalid enum" for
  a type valid at their provider; the refusal names the provider and lists
  what it does have.

- **TTLs are clamped to the provider's range and the clamp is reported.** 60 is
  legal on Namecheap and illegal on GoDaddy, and a caller who asked for a fast
  cutover should know they did not get one.

- **The six Namecheap-only tools refuse cleanly elsewhere.** Renew, reactivate,
  registrar lock, privacy, email forwarding and `get_domain_info` check where
  the domain lives first. A domain that resolves nowhere still proceeds — that
  is the registration and transfer-in case.

### Fixed

- **GoDaddy claimed two capabilities it did not implement.**
  `GODADDY_CAPABILITIES` listed `domain.availability` and `domain.register`
  while the provider had neither method. A capability claimed with nothing
  behind it is a lie the tool layer cannot detect — it checks `supports` and
  proceeds. `checkAvailability` is now implemented for both GoDaddy and
  Namecheap; `domain.register` is withdrawn from the claim, with the reason in
  the source.

- **The GoDaddy config error could print the token.** `JSON.parse` reports a
  bare position for a truncated document, but echoes a slice of the input for
  an unquoted value: `JSON.parse('{"pat": gd_pat_secret}')` gives
  `Unexpected token 'g', "{"pat": gd_pat_sup"... is not valid JSON`. Eighteen
  characters of the raw variable, in a message that goes to stderr at startup.
  The parse error is now dropped entirely — the position is useless without
  the input, and the input is the secret.

  Found by review, not by the test meant to catch it: that test used a
  truncated document, which does not echo.

### The three providers do not agree, and this is what differs

| | Namecheap | GoDaddy v3 | Route 53 |
|---|---|---|---|
| Update one record | merge, then replace all | delete + create | UPSERT |
| Atomic edit | yes | **no** | yes |
| TTL range | 60–60000 | 600–86400 | 0–2147483647 |
| Record unit | one row | one row | a **set**: name+type, many values, one TTL |
| List domains | yes | **no endpoint** | zones only |
| Renew / transfer / lock / privacy / email forwarding | yes | no | no |
| Extra types | `MXE` `URL` `URL301` `FRAME` | `ALIAS` `SOA` | `ALIAS` `SOA` |

Two of those have teeth:

- **GoDaddy edits are not atomic.** v3 has no record update. An edit is a
  DELETE then a POST, and a POST that fails after its DELETE leaves the record
  **absent, not stale**. Every write that does one says so in
  `nonAtomicWarning`.

- **Route 53's unit is a record set.** Three A records at `www` are three rows
  here and one set there. Deleting one of three by emitting a `DELETE` takes
  all three; the correct encoding is an `UPSERT` carrying the survivors, and
  that is the first test in `test/rrset.test.ts`. The zone's own `SOA` and apex
  `NS` are never emitted, because Route 53 creates both with the hosted zone
  and rejects a DELETE of either.

### Verified against real infrastructure

Read-only, against the configured AWS account. `scripts/verify-route53.mts`
over all **8 hosted zones** — 6 to 76 rows each, 190 rows and 95 sets in total
— every one round-tripping to **zero** changes. Dropping one value from a
two-value MX set produces exactly one `UPSERT` carrying the survivor, which is
the destructive case the rrset model exists to prevent.

Then end-to-end through the registered tool handlers: `get_dns_records` and
`get_nameservers` on `diolog.app`, the `set_nameservers` refusal, and an
unresolvable domain.

GoDaddy reaches the service but is **unverified against a real account**. With
a deliberately wrong PAT, `scripts/verify-godaddy.mts` gets a genuine 401 from
`api.godaddy.com`, so the URL, the Bearer header and the error path are real.
Everything past authentication — reading a zone, the recordId round trip, the
delete-then-create edit — is exercised only against fixtures shaped from the
published v3 OpenAPI.

The 403 case stays uncharacterised: the quickstart says it can mean the account
is ineligible for the API and does not say what eligibility is.

### Still not done

- **Registration and transfer are Namecheap-only, and take no `provider`.**
  GoDaddy v3 has `POST /registrations` and `/registration-quotes`, but using
  them means modelling contacts, consent records and agreement acceptance, and
  every test run spends real money. Not attempted rather than half-built.
- **GoDaddy past authentication is unproven.** See above: the 401 is real, the
  rest is fixtures. Run `scripts/verify-godaddy.mts <domain>` with a working
  PAT to close that. Note a 401 arrives with an empty body, so there is nothing
  to quote back — only the status.

## [0.1.0]


Initial release. Sixteen tools against Namecheap's XML API: domains, DNS,
transfers, email forwarding, privacy and account balance.

The one guardrail worth naming: `namecheap.domains.dns.setHosts` is
REPLACE-ALL, so a naive "add a TXT record" tool would silently wipe the zone,
MX records included. `modify_dns_records` reads the current hosts, applies
granular operations in memory and submits the full resulting set;
`replace_all_dns_records` is the separate, explicitly-named path for a
deliberate full rewrite.

### Fixed

- Parse lowercase `<host>` elements from the live `getHosts` API. The
  documented casing is `<Host>`; production returns both.
