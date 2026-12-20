# Changelog

This is a maintained fork of [varthe/Defaulterr](https://github.com/varthe/Defaulterr),
focused on dependency currency, CVE hygiene, and runtime hardening. Images are published
to [`ghcr.io/swshong/defaulterr`](https://github.com/swshong/Defaulterr/pkgs/container/defaulterr).

All notable changes to this fork (relative to upstream) are documented here.
Upstream history prior to the fork lives in the [original project](https://github.com/varthe/Defaulterr).

## 2026-12-20

### Reviewed & patched by Claude Opus 5.5

CodeQL code scanning and private vulnerability reporting enabled. CodeQL's first scan raised
three `js/request-forgery` alerts on the Plex metadata requests.

### Security

- **Every id placed in a Plex request path is now checked to be numeric**, whether it came from the
  webhook (already validated) or from a Plex response (previously trusted as-is). An invalid id is
  skipped with a warning instead of being requested. The axios client also sets
  `allowAbsoluteUrls: false`, so a request path can never replace the configured Plex server URL.
- Exposure before this change was low: all requests still went to the configured Plex server, and
  only a compromised Plex server could supply a non-numeric id. A new test feeds such ids from the
  fake Plex and fails on the previous code, which requested `/library/metadata/http://…`.
  The suite is now 32 tests.

## 2026-12-19

### Reviewed & patched by Claude Opus 5.5

Dependency and CVE pass by **Claude Opus 5.5** (Anthropic) on 2026-12-19. Production
dependencies had no known advisories; this pass clears the dev-only ones and takes in-range updates.

### Security

- **`cross-spawn` 7.0.6 → 7.1.2** (dev-only, via ESLint): clears GHSA-ghv9-86vm-4v8m (critical),
  GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f (high). All three are Windows-only command or
  argument injection in the linter's toolchain; none of it ships in the image, which installs
  production dependencies only.

### Changed

- `axios` 1.21.1 → 1.22.0 and `js-yaml` 4.3.2 → 4.3.3 (in-range, no advisories).
- Lockfile only; `package.json` is unchanged. `npm audit` reports 0 vulnerabilities; lint and
  the 31-test suite pass.
- The base image already carries Node 24.24.0 (the 2026-12-07 security release) via the weekly
  scheduled rebuild.

### Dependabot

- **Version updates were never running.** `.github/dependabot.yml` had been in place since
  2026-11-10, but GitHub leaves version updates off on forks until the owner enables them, so no
  update PRs were ever opened. Now enabled in repository settings.
- **Major versions are ignored** for npm and the Node base image (#15). Majors such as Express 5,
  ESLint 10, js-yaml 5 and Node 25/26 need code changes or a deliberate LTS move, so they are taken
  in maintenance passes instead. Dependabot still proposes minor and patch bumps (grouped) and
  GitHub Actions upgrades, and security alerts are unaffected.

## 2026-11-10

### Reviewed & patched by Claude Fable 5.2

Four-pass review (security, dependencies and supply chain, reliability, enhancements) by
**Claude Fable 5.2** (Anthropic) on 2026-11-10. Every fix below has a test that fails on the
previous release and passes on this one; the suite (31 tests, `npm test`) runs the real
application against a fake Plex and now gates image publishing.

### Fixed

- **Scheduled runs never saw changed episodes.** Plex does not update a show's `updatedAt` when
  one of its episodes is replaced, and partial runs compared show-level timestamps. Rewritten
  episodes kept whatever tracks Plex re-selected. Measured on a live server: 722 changed episodes
  had gone unnoticed, 21 of them with a wrong audio or subtitle track for the owner, against 0 of
  592 in an untouched control sample. Runs now request changed episodes directly, with the filter
  applied by the server and the result paged.
- **A permanent failure ended in `process.exit`.** The scheduled-run path retried every failed
  write, including 403 and 404, nine times and then exited, which with a restart policy is a
  restart loop on the same item. Writes now go through one function: network errors, 429 and 5xx
  are retried with backoff, other 4xx are logged once and skipped, and nothing exits.
- A retry that succeeded was logged as an error (`Cannot read properties of undefined`).
- `dry_run` did not stop webhook-triggered writes.
- One library missing from Plex silently left every library listed after it unmapped.
- A filter naming a group not defined under `groups` threw in the middle of a run; it is now a
  startup error. `on_match.audio: disabled`, which validated but selected the first audio track,
  is rejected with an explanation.
- The user list was read once at startup, so users added later got no defaults until a restart.
  It is refreshed every 15 minutes and survives plex.tv being unreachable.
- A webhook and a scheduled run could interleave their per-group passes on the same item;
  overlapping scheduled runs could run concurrently.
- The timestamps file was parsed without a guard and written in place.
- No SIGTERM handler: every `docker stop` waited 10 seconds and ended in SIGKILL.

### Security

- **Webhook input is validated.** `mediaId` and `libraryId` were taken from an unauthenticated
  request and interpolated into requests made with the owner token. Both must now be numeric and
  `type` must be a known value; anything else is refused before any outbound request.
- **Optional `webhook_secret`.** When set, `POST /webhook` requires it in an
  `X-Defaulterr-Secret` header, compared in constant time.
- Webhook bodies are capped at 10 kb, compressed bodies are refused, and requests are queued
  (bounded) and answered with `202` instead of each starting work immediately.
- **Plex tokens no longer follow redirects.** `X-Plex-Token` is a custom header and was carried to
  the target of a cross-host redirect. Redirects are now refused on every outbound call.
- Every outbound request has a timeout.
- Control characters in logged values (for example a title containing a newline) can no longer
  forge log lines.
- `body-parser` (high, reachable through the webhook), `follow-redirects` (high) and `fast-uri`
  (moderate) advisories cleared. `npm audit`: **0 known vulnerabilities**.

### Changed

- A successful webhook returns `202 Queued` immediately rather than `200` when the work is done.
- Per-user `SUCCESS` log lines move to debug. Each part and group now logs one info line:
  `Part ID 212531: group english updated for 25/25 users`.
- The first run after upgrading processes the backlog of episodes changed since each show
  library's last watermark.

### Build & CI

- New `test` job (lint, tests, `npm audit` at high) that gates publishing and runs on pull requests.
- Weekly scheduled rebuild, and Dependabot for npm, the base image and the actions.
- `cron-validator` removed in favour of `node-cron`'s own `validate()`.
- The image no longer ships tests, the Unraid template or the lint config.

## 2026-10-16

### Reviewed & patched by Claude Opus 5

Maintenance pass by **Claude Opus 5** (Anthropic) on 2026-10-16. This was the largest advisory
batch since the fork began — **9 advisories (1 critical, 4 high, 4 moderate)** had accumulated,
8 of them in the production tree. All were resolved by an in-range `npm update`, with no
`package.json` changes.

### Security

- **`proxy-addr` `2.0.7` → `2.0.8` (CRITICAL)** — IP spoofing via IPv4-mapped IPv6 trust subnet
  ([GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h)). Reached via Express.
  Defaulterr does not enable `trust proxy` or make decisions on `req.ip`, so practical exposure here
  is minimal — patched regardless.
- **`axios` `1.19.0` → `1.20.0`** — clears **12** advisories at once, including redirect-based SSRF
  with `maxRedirects: 0` ([GHSA-r4gj-5m52-g5wh](https://github.com/advisories/GHSA-r4gj-5m52-g5wh)),
  an HTTP/2 adapter bypassing configured DNS and proxy controls
  ([GHSA-3pq3-5fj3-cg6v](https://github.com/advisories/GHSA-3pq3-5fj3-cg6v)), two prototype-pollution
  gadgets reachable through adapter options
  ([GHSA-m8m8-qj5v-23w3](https://github.com/advisories/GHSA-m8m8-qj5v-23w3),
  [GHSA-x97p-jq2g-jp4f](https://github.com/advisories/GHSA-x97p-jq2g-jp4f)), and two ReDoS paths that
  can freeze the Node event loop
  ([GHSA-c29m-xwm3-cm6r](https://github.com/advisories/GHSA-c29m-xwm3-cm6r),
  [GHSA-mghh-pgcx-3jjj](https://github.com/advisories/GHSA-mghh-pgcx-3jjj)).
- **`fast-uri` `3.1.5` → `3.1.8`** — six advisories covering SSRF via malformed IPv6 normalization
  and repeated percent-decoding, plus host-confusion and authority-injection variants. Reached via
  `ajv`'s schema-URI parsing.
- **`js-yaml` `4.3.1` → `4.3.2`** — unbounded CPU use for empty merge sources
  ([GHSA-2883-xcg3-v3hh](https://github.com/advisories/GHSA-2883-xcg3-v3hh)).
- **`qs` → `6.16.1`** — array-limit bypass and attacker-controlled `isBuffer` DoS. Via Express.
- **`moment` → `2.31.0`** — path traversal via crafted non-string locale name. Via
  `winston-daily-rotate-file`.
- **`brace-expansion` → `1.1.21`** — three recursion/quadratic-expansion DoS advisories. Dev-only
  tree, via `minimatch`.
- **`express` `4.22.2` → `4.22.3`** — carries the `proxy-addr` and `qs` fixes.
- `npm audit`: **0 known vulnerabilities**, production tree and full tree.

### Dependencies

- Rebuilding the image also picks up Node **24.22.0** (released 2026-10-14) and current Alpine
  package patches. Node 24 "Krypton" remains the active LTS line.

### Checked, no change required

- **Upstream drift** — `varthe/Defaulterr` still has no commits since the fork point.
- **CI actions** — `checkout@v7`, `setup-buildx@v4`, `login@v4`, `metadata@v6`, `build-push@v7` are
  all on their current majors.
- **Deferred majors**, unchanged from previous passes: Express 5, js-yaml 5, ESLint 10, globals 17 —
  breaking changes with no security benefit for this app, now that 4.x/9.x carry the fixes.

## 2026-08-05

### Reviewed & patched by Claude Opus 5

Routine maintenance pass by **Claude Opus 5** (Anthropic) on 2026-08-05, covering the
dependency tree, base image, CI actions, upstream drift, and the deployed container.

### Security

- `ajv` `8.17.1` → `8.20.0`, pulling `fast-uri` `3.1.3` → `3.1.5` — fixes two **high**-severity
  host-confusion advisories, [GHSA-v2hh-gcrm-f6hx](https://github.com/advisories/GHSA-v2hh-gcrm-f6hx)
  (literal backslash authority delimiter) and
  [GHSA-7p8r-x3mc-p8w7](https://github.com/advisories/GHSA-7p8r-x3mc-p8w7) (backslash authority
  introducer). Production dependency, reached via `ajv`'s schema-URI parsing.
- `brace-expansion` `1.1.16` → `1.1.18` — fixes
  [GHSA-mh99-v99m-4gvg](https://github.com/advisories/GHSA-mh99-v99m-4gvg) (**high** — DoS via
  unbounded expansion causing an OOM crash). Dev-only, reached via `minimatch` in the ESLint tree.
- `npm audit`: **0 known vulnerabilities**, production tree and full tree.

### Dependencies

- `axios` `1.18.1` → `1.19.0`
- `js-yaml` `4.3.0` → `4.3.1`
- `eslint` / `@eslint/js` `9.39.4` → `9.39.5`
- Rebuilding the image also picks up Node `24.19.0` (released 2026-08-03) and current Alpine
  package patches. Node 24 "Krypton" remains the active LTS line; Node 25/26 are non-LTS and
  deliberately not adopted.

### Build & CI

- `actions/checkout` `v6` → `v7`. All other pinned actions (`setup-buildx@v4`, `login@v4`,
  `metadata@v6`, `build-push@v7`) are already on their current major.

### Deferred

Major upgrades remain deliberately unadopted — breaking changes with no security benefit for
this app: Express 5, js-yaml 5, ESLint 10, globals 17.

## 2026-07-10

### Reviewed & patched by Claude Fable 5

This fork was re-reviewed and patched by **Claude Fable 5** (Anthropic) on 2026-07-10.
The pass covered:

- **Dependency / CVE audit** — two advisories published since the June review were patched
  (see Security below); `npm audit` against the production tree is back to **0 known vulnerabilities**.
- **Upstream drift check** — upstream `varthe/Defaulterr` has no new commits since the fork
  point; nothing to merge.
- **Source review** of `main.js`, `configBuilder.js`, and `logger.js` — found and fixed three
  upstream-inherited runtime bugs (see Fixed below). Each was reproduced or verified with live
  smoke runs before and after the fix.
- **Build currency** — `node:24-alpine` base image (current LTS) and CI action versions
  confirmed up to date. Major upgrades deliberately deferred (Express 5, js-yaml 5, ESLint 10):
  breaking changes with no security payoff for this app.

Shipped as [PR #5](https://github.com/swshong/Defaulterr/pull/5) (dependencies) and
[PR #6](https://github.com/swshong/Defaulterr/pull/6) (bug fixes). Published image tags:
`v2.4.11-fork.1` (dependency patches only) and **`v2.4.11-fork.2`** (dependency patches + bug fixes).

### Security

- Bumped `axios` `1.16.1` → `1.18.1`, pulling in `form-data` `4.0.6` — fixes
  [GHSA-hmw2-7cc7-3qxx](https://github.com/advisories/GHSA-hmw2-7cc7-3qxx)
  (high — CRLF injection via unescaped multipart field names).
- Bumped `js-yaml` `4.1.1` → `4.3.0` — fixes
  [GHSA-h67p-54hq-rp68](https://github.com/advisories/GHSA-h67p-54hq-rp68)
  (moderate — quadratic-complexity DoS in merge-key handling).
- `npm audit`: 0 known vulnerabilities.

### Dependencies

- `node-cron` `4.2.1` → `4.6.0`
- Lockfile-only refresh of remaining transitive dependencies within existing semver ranges.

### Fixed

- **Plex-unreachable retry loop never ran** (`fetchAllLibraries`): when Plex returned no HTTP
  response at all (connection refused / timeout — e.g. Plex still starting up), `error.response`
  was `undefined` and the retry loop crashed with
  `Cannot read properties of undefined (reading 'status')` after the first 30-second wait,
  leaving the library map empty. The retry loop now genuinely attempts 10 retries at
  30-second intervals regardless of failure mode. Note this makes the designed
  exit-after-all-retries path reachable — pair with a container restart policy.
- **`on_match` sub-filter with no matching stream aborted the whole batch**
  (`identifyStreamsToUpdate`): the `on_match` reassignments of `audio`/`subtitles` lacked the
  `|| {}` fallback the initial assignments have, so a non-matching sub-filter threw on `.id`
  access and every part in the batch was dropped.
- **`managed_users` were silently skipped when the plex.tv shared-servers call failed**
  (`fetchAllUsersListedInFilters`): managed-user tokens come from the config and don't depend
  on plex.tv, but they were registered inside the same `try` block after the plex.tv fetch. They
  are now registered unconditionally; if that call failing left zero users, the app exited at startup.

## 2026-06-06

### Reviewed & patched by Claude Opus 4.8

This fork was reviewed and verified by **Claude Opus 4.8** (Anthropic) on 2026-06-06.
The review covered:

- **Dependency / CVE audit** — `npm audit` against the production dependency tree: **0 known vulnerabilities**.
- **Source review** of `main.js` and `configBuilder.js` for correctness and error handling.
- **Secret / PII scan** of the working tree and full git history — no tokens, credentials, IPs,
  or personal information found; commits are authored under a GitHub privacy `noreply` address.
- **Documentation** — authored this changelog and the README "Fork Notes" section.

The fork's divergence from upstream, as it stands at this review, is catalogued below.

### Security

- Removed the bogus `fs` dependency (`fs@0.0.1-security`, a placeholder/squat package) — Node
  provides `fs` natively, so the third-party package was unnecessary and a supply-chain risk.
- Container image runs as the non-root `node` user.
- `npm audit`: 0 known vulnerabilities.

### Dependencies

- `node-cron` `3.0.3` → `4.2.1`
- `winston` `3.17.0` → `3.19.0`
- `cron-validator` `1.3.1` → `1.4.0`

### Fixed

- Runtime crash in `identifyStreamsToUpdate`: corrected `subtitles.filter.onMatch.audio` →
  `subtitles.onMatch.audio` (the original referenced an undefined property and would throw
  when an `on_match` audio rule was evaluated from a subtitle filter).

### Added

- **`- disabled` subtitle fallback** — a subtitle filter array may end with `- disabled` to
  explicitly turn subtitles off in Plex when no earlier subtitle filter matches. This prevents a
  stale or non-preferred subtitle track from remaining selected when the preferred language is
  absent. Both the schema (`configBuilder.js`) and the runtime (`main.js`) were updated to support it.
- **`/health` endpoint** and a Docker `HEALTHCHECK` for container orchestration / readiness checks.

### Build & CI

- Dockerfile rebased on `node:24-alpine`: `npm ci --omit=dev`, `EXPOSE 3184`,
  `VOLUME ["/config", "/logs"]`, non-root `node` user, and a `HEALTHCHECK`.
- GitHub Actions workflow publishes **multi-arch (linux/amd64, linux/arm64)** images to
  `ghcr.io/swshong/defaulterr` on push to `main`, on tags, and via manual dispatch.
- Added `package.json` metadata (`name`, `version`, `scripts`) and an ESLint flat config
  (`eslint.config.js`).

---

_Reviewed and documented with assistance from Claude Opus 4.8 (2026-06-06), Claude Fable 5 (2026-07-10), Claude Opus 5 (2026-08-05, 2026-08-20, 2026-10-16), Claude Fable 5.2 (2026-11-10), and Claude Opus 5.5 (2026-12-19, 2026-12-20)._
