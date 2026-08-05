# Changelog

What changed per release, and what it cannot do yet.

Facts here are measured or read from a published spec; where something is
unverified it says so. This project follows [semantic
versioning](https://semver.org/). Until 1.0 the minor number carries breaking
changes.

## [Unreleased]

Multi-provider groundwork. **Nothing is wired into the tool surface yet** — the
sixteen tools still speak only to Namecheap and behave exactly as they did in
0.1.0. What landed is the layer underneath.

### Added

- **A provider seam.** `DnsProvider` plus a capability record, in
  `src/providers/types.ts`. A capability a provider genuinely lacks is data,
  not an exception: the tool layer will check the set and return a sentence
  naming where the thing can be done instead.

- **Route 53, through the `aws` CLI.** `execFile`, never a shell — a record
  value is caller-supplied and a shell string would make `; rm -rf ~` a legal
  one. The change batch goes in on stdin rather than a temp file, so nothing
  can swap it between write and execute. Pagination is followed; a zone read
  short and written back deletes everything past the first page.

- **GoDaddy v3.** `Authorization: Bearer {PAT}`. The `sso-key {KEY}:{SECRET}`
  scheme in GoDaddy's DNS announcement belongs to v1; v3's OpenAPI declares
  `bearerAuth`, and a test asserts the header is never the other one.

- **Multiple GoDaddy accounts.** `GODADDY_ACCOUNTS` as a JSON object keyed by
  label, or `GODADDY_PAT` for one. Routing probes each account, because v3 has
  no list-domains endpoint to enumerate.

- **A registry** that routes a domain to whichever provider holds it,
  cheapest-first: Route 53 (one `list-hosted-zones`), Namecheap (one paginated
  `getList`), GoDaddy last. A domain nobody claims **throws** rather than
  defaulting — a default writes DNS somewhere the user did not mean, silently.

### Fixed

- **The GoDaddy config error could print the token.** `JSON.parse` reports a
  bare position for a truncated document, but echoes a slice of the input for
  an unquoted value: `JSON.parse('{"pat": gd_pat_secret}')` gives
  `Unexpected token 'g', "{"pat": gd_pat_sup"... is not valid JSON`. Eighteen
  characters of the raw variable, in a message that goes to stderr at startup.
  The parse error is now dropped entirely — the position is useless without
  the input, and the input is the secret.

  Found by review, not by the test that was meant to catch it: that test used
  a truncated document, which does not echo.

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
  **absent, not stale**. Every write that does one says so in the result.

- **Route 53's unit is a record set.** Three A records at `www` are three rows
  here and one set there. Deleting one of three by emitting a `DELETE` takes
  all three; the correct encoding is an `UPSERT` carrying the survivors, and
  that is the first test in `test/rrset.test.ts`. The zone's own `SOA` and apex
  `NS` are never emitted, because Route 53 creates both with the hosted zone
  and rejects a DELETE of either.

### Verified against real infrastructure

Read-only, against the configured AWS account: 8 hosted zones; `diolog.app`
9 rows to 6 sets and `diolog.dev` 41 rows to 11 sets, both round-tripping to
**zero** changes; a 4-value NS set expanding and regrouping intact.

GoDaddy is **unverified against a live account** — no PAT has been supplied, so
the client is exercised only against fixtures built from the published v3
OpenAPI. The 403 case in particular is uncharacterised: the quickstart says it
can mean the account is ineligible for the API and does not say what
eligibility is.

### Not done

- The tool layer is untouched. No tool routes, none takes a `provider`
  argument, and every output schema still reports `sandbox`, which is a
  Namecheap concept with no meaning for the other two.
- No tool-layer tests exist. The only seam is `fetch` injection into
  `NamecheapClient`.
- `tsconfig.json` still excludes `test`, so `npm run typecheck` does not check
  the suite.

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
