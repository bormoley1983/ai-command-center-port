# F0 Acceptance Checklist (single record)

The single F0 acceptance record (second review, item 14). Every F0
acceptance criterion is listed with the exact SHA it was verified at,
the verdict, the test/artifact link, and the owner of anything open.
The older progress documents
([completion report](dev/done/f0-completion-report.md),
[progress log](dev/done/f0-bootstrap-progress.md),
[summary](dev/done/f0-bootstrap-summary.md)) are history; **this checklist is
the acceptance record** and they link here.

Per AGENTS.md ("Independent task review"), this document is authored by
the implementer and is NOT an independent sign-off. V1 stays open until
an independent reviewer verifies the final commit.

## Status

| Field                | Value                                                                                                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code-final SHA       | `aaca10b` (all code criteria below verified at or before this commit)                                                                                                                                           |
| Checklist commit     | the commit containing this record = PR #7 head at handoff (a commit cannot contain its own SHA; verify CI on the PR head)                                                                                       |
| CI at code-final SHA | **28/28 checks green** at `aaca10b` (confirmed 2026-12-06): 3-platform Test + E2E + capability probes, lint/format, coverage-gate verification, and the full backup-interchange chain (linux → windows → linux) |
| Independent review   | **awaiting review** (owner: independent reviewer / maintainer) — PR #7 (`feat/f0-bootstrap` → `develop`)                                                                                                        |
| V1                   | **open** until independent verification at the final commit (second review, item 14)                                                                                                                            |

## A. F0 implementation work (development-plan.md, F0 row)

| #   | Criterion                                                                                           | Verified at                                    | Verdict | Evidence                                                                                                                                                                                                                                                                                                                                              | Open-item owner |
| --- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| A1  | Pin Node, package manager and dependency versions                                                   | `aaca10b`                                      | met     | `.nvmrc` (Node 26.12.1) + CI `node-version-file`; `engines.npm: "11.20.0"` + `.npmrc engine-strict=true` (enforced; `npm ci` verified); all 26 direct dependencies exact-pinned to lockfile-resolved versions; CI "Toolchain evidence" step records node/npm per Test job; `docs/dev/development.md`                                                           | —               |
| A2  | Decide framework, driver, migrations and browser runner in an ADR                                   | `1d9a240` (docs), `aaca10b` (ADR 0003 aligned) | met     | ADR 0003 (`node:sqlite`, Accepted, support-contract aligned), ADR 0004 (Fastify, Accepted), ADR 0005 (Playwright/browser runner, Accepted) in `docs/decisions/`                                                                                                                                                                                       | —               |
| A3  | Build an app/API skeleton and synthetic fixture harness                                             | `7101629` + `b7bdcc4` (sanitized env)          | met     | `src/server/` skeleton (config/loopback/errors/logger/static-assets/version + Fastify entry); `tests/fixtures/harness.ts` (sandbox, deterministic content, sanitized Git env)                                                                                                                                                                         | —               |
| A4  | Exercise `node:sqlite` on all three systems, incl. simultaneous start, rollback and restore         | `71218ea` + `aaca10b`                          | met     | `tests/integration/sqlite-driver.test.ts`, `crash-recovery.test.ts` (real SIGKILL), `db-init-concurrency.test.ts` (cross-process), `backup-drill.test.ts` (measured restore); three-platform CI Test jobs green at `aaca10b`; cross-OS backup interchange jobs green (first run)                                                                      | —               |
| A5  | Prototype same-origin board interactions and record keep/adapt/reject decisions for the upstream UI | `46b8b84`                                      | met     | `docs/ui-spike-decisions.md` (keep/adapt/reject + board+retry prototype section); `src/client/BoardSpike.tsx`; `tests/e2e/board-spike.spec.ts` (E2E: retry → single logical update, same origin); full board deferred to F2 (recorded)                                                                                                                | —               |
| A6  | Create CI matrix, lint/typecheck/build gates, coverage enforcement and artifact upload              | `4a783f2`                                      | met     | `.github/workflows/ci.yml` (3-OS matrix + lint/typecheck/test/coverage/build/smoke/audit gates); `scripts/check-coverage.mjs` (per-module ≥90% + inventory); artifacts: `coverage-<os>`, `dist-<os>`, `capability-report-<os>`, `db-backup-*` (14-day retention)                                                                                      | —               |
| A7  | Establish canonical workspace and process capability probes early                                   | `304f6cc`                                      | met     | `src/server/capabilities/index.ts` (nine fail-closed probes: scoped fs probes, alias-resolution canonical identity, nlink-verified hardlinks, precise case outcomes, junction-named reparse, ordinary vs detached termination with exit verification); `docs/f0-capability-matrix.md` (unproven capabilities documented, dependent features disabled) | —               |

## B. F0 exit evidence (development-plan.md, F0 exit column)

| #   | Criterion                                                                                   | Verified at | Verdict | Evidence                                                                                                                                                                                                                                                                                             | Open-item owner |
| --- | ------------------------------------------------------------------------------------------- | ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| B1  | Fresh `npm ci`, lint, typecheck, builds and CI on Windows, Linux and macOS                  | `aaca10b`   | met     | CI Test jobs (3 OS) green at `aaca10b` — fresh `npm ci` in every job; lint/typecheck/build/smoke:dist gates; E2E (3 OS) green at handoff (revision note)                                                                                                                                             | —               |
| B2  | SQLite driver ADR includes a tested migration/backup story                                  | `aaca10b`   | met     | ADR 0003 aligned with the support contract (forward-only migrations, snapshot recovery, measured latency criteria); tested story: migration runner tests + `backup-drill.test.ts` (measured <5s restore) + CI `backup-*` interchange jobs (linux→windows→linux)                                      | —               |
| B3  | CI proves it fails for uncovered production code and a module below the threshold           | `4a783f2`   | met     | CI job "Coverage gate verification (ubuntu)": deliberate unimported-module + below-threshold fixtures make `coverage:check` fail (gate names both), then fixtures are removed and the gate passes again — green at `aaca10b`                                                                         | —               |
| B4  | Document any unproven filesystem/command capabilities and leave those capabilities disabled | `304f6cc`   | met     | `docs/f0-capability-matrix.md` "Documented unproven capabilities" (Windows symlinks EPERM; POSIX reparse N/A; reparse coverage is junction-only; process-tree containment NOT probed — left to F4); fail-closed policy: `unsupported`/`unproven` ⇒ disabled; no F0 feature consumes a capability yet | —               |

## C. Second-review fixes — red/green records

Red = the failing evidence that motivated the fix; green = the passing
evidence after the fix. Items 1–3 have captured CI red; items 4–13
mostly rely on review findings plus (where noted) mutation checks or
pre-fix probes — see the deviation record (D2).

| Item | Fix                                                                                                                                                                                                 | SHA                             | Red                                                                                                                                                                                                                                                                                                                                 | Green                                                                                                                                                                                                                                                                         |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | SQLite fresh-DB init lock: bounded WAL retry (`execWalWithRetry`), stage/cause/code diagnostics, close-on-failure                                                                                   | `71218ea`                       | 4 CI Test jobs failed at `f10cfaa` ("database is locked", all platforms); synchronized 2-process repro 17/60 failures                                                                                                                                                                                                               | repro 0/40 after fix; `db-init-concurrency.test.ts` + stage-attributed diagnostics; CI green from `71218ea` onward                                                                                                                                                            |
| 2    | Deterministic stale-read race test (fixture barrier; holder commits v1, runner must take the in-transaction skip)                                                                                   | `71218ea`                       | mutation check: test FAILS when the in-transaction recheck is removed (recorded during the fix pass)                                                                                                                                                                                                                                | barrier test passes with the recheck present; holder-applied + runner-skip asserted                                                                                                                                                                                           |
| 3    | Checksum-aware in-transaction recheck (`ChecksumMismatchError` on both paths, cause preserved)                                                                                                      | `71218ea`                       | review finding: locked path checked version existence only — two builds could disagree on schema while one reported success                                                                                                                                                                                                         | conflicting-checksum runner fails; winner's schema/record intact; both paths share the mismatch error                                                                                                                                                                         |
| 4    | Verified restore: stage + read-only validation before touching the target, exclusive-target probe, move-aside + rollback, distinct failure messages                                                 | `ef7b74d`                       | review finding: restore could replace a healthy DB with an invalid backup (old code validated after moving)                                                                                                                                                                                                                         | fault-injection suite (`vi.mock('node:fs')`) green: corrupt backup refused pre-touch, rollback, sidecar handling; drill test at `aaca10b`                                                                                                                                     |
| 5    | Loopback allowlist in ALL modes + explicit bind address                                                                                                                                             | `2a498b8`                       | review finding: guard was production-only; default HOST binding mode-dependent                                                                                                                                                                                                                                                      | per-mode unit tests + `smoke:dist` per-mode `HOST=0.0.0.0` rejection + real `[::1]` bind                                                                                                                                                                                      |
| 6    | Error contract: `sendError` returns the reply, standalone typed 404 (independent of static serving), one request id in envelope + logs                                                              | `52241cc`                       | review finding (FST_ERR_REP_ALREADY_SENT risk); probe on a real socket: NOT reproducible on Fastify 5.12.8 — recorded honestly                                                                                                                                                                                                      | error-contract integration suite + errors unit suite; correlationId = reqId = `x-request-id` canary tests                                                                                                                                                                     |
| 7    | Coverage gate: client + entry instrumentation, production-source inventory, empty-summary rejection, CI negative-verification job, per-OS artifacts                                                 | `f6544b6`, `8aaf6b5`, `4a783f2` | review finding: client/entry uninstrumented; no CI proof the gate fails                                                                                                                                                                                                                                                             | index.ts 98.5/97.9, App/main 100/100; "Coverage gate verification" job green (fixtures fail → removed → pass)                                                                                                                                                                 |
| 8    | Capability probe honesty: scoped `probedIn` + probe-dir option, alias-resolution canonical identity, nlink-verified hardlinks, precise case outcomes (non-ENOENT = unknown), junction-named reparse | `304f6cc`                       | review finding: plain realpath stood in for alias resolution; link count unverified; case errors conflated; reparse claim unnamed                                                                                                                                                                                                   | 55 capability tests incl. platform-faked branches; matrix fact-gating table; CI `capability-report-<os>` published per push                                                                                                                                                   |
| 9    | Process probe: ordinary vs detached termination reported separately (detached on EVERY platform), launch-mode facts, exit-reason verification, timer/reap cleanup on every resolve path             | `304f6cc`                       | review finding: Windows used a non-detached child; exit-after-kill counted without checking why; deadline could leave a live child                                                                                                                                                                                                  | real spontaneous-exit → unproven; confirmed termination → exit-verified facts; timeout-with-cleanup test asserts child reaped                                                                                                                                                 |
| 10   | Static serving: verified-build-output discovery (source tree can never pass), ACC_CLIENT_DIR fails loudly, dev proxy from HOST/PORT env, bare `/api` reserved, fingerprinted-only immutable caching | `d69ca4d`                       | review finding: `findBuiltClient` accepted any index.html (src/client matched); proxy hardcoded 3000; bare /api fell through to the shell; immutable on all /assets/                                                                                                                                                                | static-assets suite (27 tests) + live verification: no-dist two-terminal workflow, custom PORT=4100 proxy follow, compiled same-origin path (shell, bare /api 404, hashed immutable, unhashed max-age=0, missing 404 no-cache), E2E chromium 2/2 through `build && npm start` |
| 11   | UI spike board + retry prototype (K6 interaction, K4 idempotent retry with stable request identity, K2 disabled-in-flight, K8 error strip + recovery)                                               | `46b8b84`                       | review finding: status polling exercised neither board nor retry; additionally the new validation test exposed that plugin-registered routes never used the server error handler (Fastify compiles plugin routes on `await register()`; handler captured at compile time) — FST_ERR_VALIDATION default serialization before the fix | error handler installed before `registerRoutes` (A/B-verified); spike-sync + BoardSpike + board-spike E2E green (retry → one logical update, same requestId, same origin)                                                                                                     |
| 12   | Git fixture sanitized env (allowlisted system vars; no inherited GIT_*/credential overrides; deterministic identity; null'd config; LC_ALL=C) + upstream case triage (U1)                           | `b7bdcc4`                       | review finding: fixture Git inherited repository/worktree/index/config overrides and credentials from the caller; U1 open                                                                                                                                                                                                           | conflicting-variables test: fixture ops stay sandboxed, injected identity/config never reach Git, other repo byte-identical; `docs/upstream-test-triage.md` (45 scenarios triaged)                                                                                            |
| 13   | Exact npm pin + engine-strict; exact dependency pins; ADR 0003 support-contract alignment; measured recovery drill; CI backup interchange                                                           | `aaca10b`                       | review finding: npm range not pinned; caret dep declarations vs plan's pin requirement; ADR criteria overclaimed; no cross-OS restore evidence                                                                                                                                                                                      | `npm ci` passes with engine-strict; 26 exact pins (tree unchanged); ADR aligned; drill asserts <5s measured restore; interchange jobs green on first CI run (linux→windows→linux)                                                                                             |

## D. Process deviations (recorded honestly)

1. **Initial F0 commits (pre-first-review):** no red-phase artifacts for
   the original implementation — the development plan asks each patch to
   include red/green evidence. Recorded since the first review-fix pass;
   the review-fix pass and the second-review pass followed red → green
   where red was capturable (see C).
2. **Second-review items 4–13:** red evidence is predominantly the
   review findings themselves plus, where noted in column C, mutation
   checks (item 2), pre-fix probes (item 6: the reported double-send was
   probed and found NOT reproducible; item 10/11 live/pre-fix behavior)
   and failing-test discovery (item 11's error-handler bug surfaced as a
   failing validation test before the fix). For items 5, 8, 9, 10, 12 no
   pre-fix failing test run was captured before the fix — the post-fix
   tests pin the corrected behavior. Recorded as a deviation from the
   plan's red/green requirement.
3. **FST_ERR_REP_ALREADY_SENT not reproducible** on Fastify 5.12.8 from
   the reviewed hook code (real-socket probe): the return-the-reply
   contract was still adopted (defensive) with canary tests pinning the
   observed behavior — recorded instead of claiming a repro.
4. **Fastify 5 returns 404 (not 405)** for method mismatches even with a
   custom notFoundHandler (probed): tests were adjusted to the observed
   reality (validation-400 test replaced the 405 expectation).
5. **Fastify 5 strips unknown body properties** during schema compilation
   (`additionalProperties: false` does not reject): pinned in
   `spike-sync.test.ts` instead of asserting a rejection Fastify does
   not perform.
6. **V1 inconsistency:** V1 was unchecked while its backlog note said
   "Done" (flagged by the second review). Resolution: V1 stays OPEN
   until an independent reviewer verifies the final commit; this
   checklist is the verification target.
7. **Capability matrix platform captures:** the committed matrix was
   captured on the dev machine (Windows) only at first; per-OS evidence
   is now published unmocked on every push by the CI "Capability
   probes" job (`capability-report-<os>` artifacts + job summaries).

## E. Open items and owners

| Item                                | Owner                             | Note                                                                            |
| ----------------------------------- | --------------------------------- | ------------------------------------------------------------------------------- |
| Independent review + merge of PR #7 | independent reviewer / maintainer | required by AGENTS.md; the implementer has merged nothing                       |
| V1 closure                          | independent reviewer              | after verifying the final commit (this checklist is the record)                 |
| Linux/macOS capability values       | reviewer (no action needed)       | published per push as `capability-report-<os>` artifacts; matrix points to them |
| Remaining backlog (U3–U5, V2–V6)    | later milestones                  | F1–F6 per the development plan; not F0 scope                                    |

## F. Consistency check (second-review verification requirement)

The completion record must agree with the final PR and push checks,
coverage artifacts, capability reports, and the remaining backlog:

- **PR/push checks:** PR #7 head = the final branch commit; CI green at
  the code-final SHA `aaca10b` — 28/28 checks (confirmed 2026-12-06) —
  and green at the checklist revision (docs-only; verified on the PR
  head before handoff).
- **Coverage artifacts:** `coverage-<os>` uploaded per push (14-day
  retention) + the "Coverage gate verification" job (B3).
- **Capability reports:** `capability-report-<os>` per push (B4/A7).
- **Remaining backlog:** U1 done (`b7bdcc4`), U2 done, V1b done, V1 open
  pending independent verification, U3–U5/V2–V6 owned by later
  milestones — consistent with sections A–E above.

---

_Revision note: this is the final revision of the acceptance record for
the second-review pass. It records the code-final SHA (`aaca10b`, CI
28/28 green) and is verified against the PR head at handoff — an
independent reviewer verifies that exact commit before V1 closes._
