# F1 bootstrap transcript — M0-01 local account story

Evidence for the M0-01 acceptance row of the development plan:

> Fresh local Windows install boots with no existing account. Create
> account, log in, reset from host, verify all sessions are revoked and
> projects preserved. Invalid cookie, origin or host is refused.
> — Evidence: bootstrap transcript, API tests, browser E2E

This transcript records the **host-command + live-server** half of the
story on a real Windows install. The other two evidence kinds live in
the repository:

- API tests: `tests/integration/m0-01-acceptance.test.ts` (full story
  through the production `createServer` wiring).
- Browser E2E: `tests/e2e/auth.spec.ts` (sign in / generic error /
  session persistence / sign out against the compiled build), plus the
  session-gated F0 specs.

## Environment

| Item     | Value                                                                               |
| -------- | ----------------------------------------------------------------------------------- |
| Date     | 2026-12-06 (UTC)                                                                    |
| OS       | Windows 11 (local install)                                                          |
| Node.js  | v26.13.1 (npm 11.20.0)                                                              |
| Branch   | `feat/f1-local-account` @ `3562193`                                                 |
| Database | throwaway file under the OS temp dir (`DB_PATH`), never the repo `./data`           |
| Server   | compiled build: `npm run build` output run via `npm start` (`dist/server/index.js`) |

CLI runs used the real interactive commands (`npm run account:setup` /
`npm run account:reset`) in a Windows pseudo-terminal, so the hidden
input path (TTY raw mode, no echo) is the production one. The HTTP
checks ran through a small throwaway evidence script (not committed);
its output is reproduced below verbatim except that CSRF token values
are redacted (`<redacted>`) — logs stay redacted per AGENTS.md.

**Hygiene note:** the sign-in values are test-only placeholders for this
transcript. Hidden input never echoed them (that is the product
contract), and no credential value appears anywhere in this document.

## 1. Fresh install — first-run state

The database file did not exist; the server had never run against it.
Starting the API on this database reports the fresh state (verified in
the API acceptance test): `GET /api/v1/session` -> `no_account`, and
the client renders the first-run panel pointing at `npm run
account:setup`.

## 2. Host setup — account creation (exit code 0)

```
> npm run account:setup
> tsx --env-file-if-exists=.env src/server/cli/host-auth.ts setup

Local account username: transcript-owner
New password (hidden input):            <- value typed, never echoed
Repeat password (hidden input):         <- confirmation, never echoed

Account "transcript-owner" created. You can sign in from the app now.
```

Exit code 0. The command ran its idempotent migrations, calibrated
scrypt on this host, hashed the sign-in value with the calibrated
parameters and stored the single account.

## 3. Second setup — rejected (exit code 1)

```
> npm run account:setup
> tsx --env-file-if-exists=.env src/server/cli/host-auth.ts setup

Local account username: intruder
New password (hidden input):
Repeat password (hidden input):

An account already exists. Use the host password-reset command to change credentials.
```

Exit code 1. The single-account rule holds; nothing was written.

## 4. Live-server checks before the reset

The compiled server was started against the same database
(`DB_PATH=... npm start`, listening on `http://127.0.0.1:3000`).
Evidence-script output (verbatim, CSRF values redacted):

```text
[transcript 2026-12-06T12:52:13.895Z] PASS probe reports anonymous on a fresh account — HTTP 200 {"status":"anonymous","csrfToken":"<redacted>"}
[transcript 2026-12-06T12:52:13.896Z] PASS CSRF cookie issued with the probe — name=acc_csrf
[transcript 2026-12-06T12:52:14.091Z] PASS wrong sign-in value refused with the generic 401 — HTTP 401 {"code":"unauthorized","message":"Invalid username or password","correlationId":"req-2","retryable":false}
[transcript 2026-12-06T12:52:14.283Z] PASS correct sign-in issues a session cookie — HTTP 200
[transcript 2026-12-06T12:52:14.287Z] PASS probe reports authenticated for the session holder — HTTP 200 {"status":"authenticated","username":"transcript-owner","csrfToken":"<redacted>"}
[transcript 2026-12-06T12:52:14.288Z] PASS invalid session cookie refused with 401 — HTTP 401
[transcript 2026-12-06T12:52:14.289Z] PASS cross-origin Origin refused with 403 — HTTP 403
[transcript 2026-12-06T12:52:14.292Z] PASS spoofed Host refused with 403 — HTTP 403 {"code":"invalid_host","message":"Only loopback connections are allowed","correlationId":"req-7","retryable":false}
[transcript 2026-12-06T12:52:14.311Z] PASS marker row planted (project-data stand-in) — app_meta['m0-01-marker']
[transcript 2026-12-06T12:52:14.311Z] PASS session cookie handed to phase 2 — session-cookie.txt
[transcript 2026-12-06T12:52:14.311Z] PHASE 1 COMPLETE — all checks passed
```

Notes:

- The wrong sign-in value answer is the **generic** 401 (one fixed
  message for every credential failure, in the F0 error envelope).
- The invalid-cookie request carried a valid CSRF pair so the 401
  trips on the invalid SESSION, not on CSRF.
- The spoofed-Host check used a raw `node:http` request with an
  explicit `Host: evil.example` header (undici's `fetch` rewrites
  Host from the URL). The loopback guard answers before auth.
- The marker row (`app_meta['m0-01-marker']`) stands in for the
  project data F2 will add ("without deleting project data").

## 5. Host reset — credential rotation (exit code 0)

```
> npm run account:reset
> tsx --env-file-if-exists=.env src/server/cli/host-auth.ts reset

New password (hidden input):            <- new value, never echoed
Repeat password (hidden input):         <- confirmation, never echoed

Password reset (credential generation 2). All existing sessions were signed out.
```

Exit code 0. The generation bump and the session deletion happened in
one transaction against the LIVE service database (the SQLite writer
lock serialises it with the running server).

## 6. Live-server checks after the reset

```text
[transcript 2026-12-06T12:53:58.924Z] PASS pre-reset session no longer recognized (probe reports anonymous) — HTTP 200 {"status":"anonymous","csrfToken":"<redacted>"}
[transcript 2026-12-06T12:53:58.931Z] PASS sign-out with the revoked session is refused with 401 — HTTP 401
[transcript 2026-12-06T12:53:59.092Z] PASS the pre-reset sign-in value is rejected — HTTP 401
[transcript 2026-12-06T12:53:59.251Z] PASS the new sign-in value issues a fresh session — HTTP 200
[transcript 2026-12-06T12:53:59.257Z] PASS account preserved by the reset — {"username":"transcript-owner"}
[transcript 2026-12-06T12:53:59.257Z] PASS credential generation bumped 1 -> 2 — generation=2
[transcript 2026-12-06T12:53:59.257Z] PASS marker row preserved — {"value":"preserve-me"}
[transcript 2026-12-06T12:53:59.257Z] PASS schema version intact — schema_version=2
[transcript 2026-12-06T12:53:59.257Z] PHASE 2 COMPLETE — all checks passed
```

Notes:

- The probe's contract is that a revoked/unknown session reads as
  `anonymous` (200), never an error; the MUTATION endpoint
  (sign-out) refuses the revoked session with 401 — both behaviours
  are asserted here and in the API acceptance test.
- The database checks ran read-only against the live service
  database: the account row, the generation bump (1 -> 2), the marker
  row and `schema_version` all survived the reset.

## 7. M0-01 criteria -> evidence map

| M0-01 criterion                              | Evidence                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------ |
| Fresh install boots with no existing account | API acceptance test (`no_account` probe); first-run panel unit test; section 1 |
| Create account                               | Sections 2 (host CLI, hidden input) + API acceptance test                      |
| Second setup rejected                        | Section 3 (exit 1, single-account rule) + API acceptance test                  |
| Log in                                       | Section 4 (live HTTP) + `tests/e2e/auth.spec.ts` (browser)                     |
| Reset from host                              | Section 5 (host CLI against the live service DB)                               |
| All sessions revoked                         | Section 6 (probe anonymous, sign-out 401, generation 2) + API acceptance test  |
| Projects preserved                           | Section 6 (account + marker rows survive) + API acceptance test                |
| Invalid cookie refused                       | Section 4 (401 on invalid session cookie)                                      |
| Invalid origin refused                       | Section 4 (403 cross-origin Origin)                                            |
| Invalid host refused                         | Section 4 (403 `invalid_host` on spoofed Host)                                 |

## 8. Reproducing

1. `npm ci`, then point `DB_PATH` at a fresh file path.
2. `npm run account:setup` in a terminal (hidden input requires a TTY;
   non-TTY stdin is refused by design).
3. `npm start` (build first if `dist/` is stale).
4. Sign in from the browser (login form) or via the API.
5. `npm run account:reset` to rotate the credential; the previous
   sign-in value and every existing session stop working immediately.

The automated equivalents: `npm run test` (API + unit + component),
`npm run test:e2e` (browser, all three projects in CI), and
`npm run test:coverage` (per-module 90% gate).
