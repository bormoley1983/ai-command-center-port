> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-5 acceptance and review record

Milestone: F5-5 (retention and deletion execution) — closing slice 7.
Branch: `feat/f5-0-baseline-contracts` (PR #19, worktree
`D:\DEV\ai-command-center-port\workflows\f5`). Reviewer: Codex (`hc t20`,
F5 mailbox). Sources: the F5-5 queue (slices 1–7), the F5 development plan
(F5-5 section), ADR 0010 (`docs/decisions/0010-f5-5-retention-contract.md`),
and the tracked task record `docs/dev/done/f5-5-retention-deletion.md`.

F5-5 acceptance criterion (development plan): _"Previewed scoped deletion
preserves unresolved recovery evidence; reports reconcile after deletion."_

## 1. Requirements → observed tests → reviewed commits

| Slice | Requirement (queue)                                                                                                                                                                                   | Implementation                                                                                                                                                                                                  | Observed tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Review verdict                                                                                            |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 1     | Inventory persisted history; retention contract; task record + exit criteria                                                                                                                          | ADR 0010; `docs/dev/done/f5-5-retention-deletion.md`                                                                                                                                                                 | `tests/unit/retention-inventory.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | APPROVED at `26b9415`                                                                                     |
| 2     | Authenticated project retention settings; histories indefinite by default; defaults/persistence/isolation/validation                                                                                  | `src/server/retention/settings.ts`; retention routes in `src/server/routes/board.ts` (v28 migration)                                                                                                            | `tests/unit/project-retention.test.ts` (6: new-project default; the PRE-V28 UPGRADE fixture "a pre-v28 row defaults to retain with no backfill"; mode domain; validation; persistence + revision; 404s) + `tests/integration/project-retention-routes.test.ts` (settings API: isolation, persistence across restart, 401/403)                                                                                                                                                                                                                                         | APPROVED at `aed6877`                                                                                     |
| 3     | Read-only scope preview; affected/excluded categories; confirmation bound to previewed scope + current evidence                                                                                       | `src/server/retention/preview.ts` (fingerprint token)                                                                                                                                                           | `tests/unit/retention-preview.test.ts` (17: scope, exclusions with reasons, no mutation, stale, concurrent activity, eligibility changes) + route tests                                                                                                                                                                                                                                                                                                                                                                                                               | APPROVED at `f0e6cb4`                                                                                     |
| 4     | Confirmed scoped deletion; revalidation at the destructive boundary; durable cleanup intent; transactional failure/idempotency/retries                                                                | `src/server/retention/deletion.ts` (v29 `retention_cleanup_intents`)                                                                                                                                            | `tests/unit/retention-deletion.test.ts` (11: atomic commit + intent, review-FK protection, stale/expired/future/cross-project/malformed rejection, concurrent confirmation, lock failure + retry, real clock) + route tests (23 incl. end-to-end preview→delete→replay)                                                                                                                                                                                                                                                                                               | APPROVED at `3d99c5c`                                                                                     |
| 5     | Bounded artifact cleanup + shared-content references + retry after interruption; incomplete cleanup surfaced; restart behavior; metrics/flow-issues reconcile after deletion; F6 categories protected | `src/server/retention/cleanup.ts` (v30 `retention_content_claims`; lifecycle wiring in `src/server/index.ts`); `src/server/workspace/content-store.ts` + `operations.ts` + `tools.ts` (claims/fence/provenance) | `tests/unit/retention-cleanup.test.ts` (18: completion+event, shared-content preservation, unsafe digest, junction-redirect containment, publication grace, reuse race, registration fence, collision, retry, bounded failure, stop-at-first-failure, competing-pass skip, restart durability, F6 protection, listing, legacy scope); `tests/unit/retention-metrics.test.ts` (3); `tests/integration/retention-lifecycle.test.ts` (1 e2e restart through the real `createServer` factory); `tests/integration/project-retention-routes.test.ts` (cleanup-intents API) | APPROVED at `9a45a54` after 7 review rounds (lifecycle/identity/race/claims/fence/provenance)             |
| 6     | Project controls connected to settings/preview/confirmation/status; browser coverage (normal flow, cancellation, stale, protected history); access controls + history defaults preserved              | `src/client/RetentionPanel.tsx`; `src/client/Board.tsx` mount; `src/client/board-api.ts` wrappers                                                                                                               | `tests/unit/retention-panel.test.tsx` (23 incl. A→B→A generation guard + project-scoped status); `tests/unit/board-api.test.ts` (5 wrapper tests); `tests/e2e/retention.spec.ts` (5 scenarios × 3 browsers, DB-level verification)                                                                                                                                                                                                                                                                                                                                    | APPROVED at `8c135dd` after 4 review rounds (confirmation accuracy, stale-response guard, status scoping) |
| 7     | Close the acceptance and review record (this document)                                                                                                                                                | this file + task-record update                                                                                                                                                                                  | project gates (section 3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | exact-HEAD review pending                                                                                 |

## 2. Dispatch verification areas (slice-7 list → evidence)

- **Scoped deletion** — `retention-deletion.test.ts` (preview-token-bound,
  project-scoped, protection fragments) + route end-to-end tests + e2e
  normal workflow (DB-level: deletable run gone, protected/in-progress
  runs survive).
- **Concurrent new activity** — preview fingerprint invalidation
  (`retention-preview.test.ts` stale/concurrent-activity tests) + e2e
  stale-confirmation scenario (event inserted after preview → 409,
  nothing deleted) + deletion revalidation at the destructive boundary.
- **Restart and partial recovery** — `retention-lifecycle.test.ts` (real
  factory restart completes a pending intent automatically) + cleanup
  retry-after-interruption + bounded-failure surfacing + competing-pass
  skip (completion never twice) + the durable intent surviving a partial
  failure (`retention-deletion.test.ts`).
- **Unresolved operation protection** — preview exclusions with ADR
  reasons (`in_progress_runs`, `protected_runs`, `unresolved_invocations`,
  `pending_retry_schedules`, `open_flow_issues`, `outage_chain_records`,
  `reservations`, `operations`, `dispatch_bridge`) + review-FK protection
  (`reviews` NO ACTION chain) + e2e protected-history scenario (the
  protected run's row + preservation source survive; its deletable child
  records are removed and reported accurately).
- **Authorization** — session guard + double-submit CSRF on every
  mutation (route tests 401/403) + e2e denied outcome (403 visible in
  the UI) + project access controls preserved (the panel renders inside
  the session-gated board; no new access path).
- **Stale confirmation** — 409 path end-to-end (deletion tests, e2e
  stale scenario, panel stale outcome + re-preview requirement).
- **Metrics after deletion** — `retention-metrics.test.ts` (task/project/
  global projections reconcile against retained state; PARTIAL retained;
  flow-issue views; no invented zeros; replay-stable) + the F5-4 metrics
  e2e flow unaffected (`tests/e2e/metrics.spec.ts` in the full suite).

## 3. Project gates — actual results at this head

Run on Windows 11 (host), Node 26, at commit `8c135dd` (the code head of
this slice — this slice's commit adds only this acceptance record, so the
gate results apply to the reviewed code):

- `npm run typecheck` — PASS (0 errors).
- `npm run lint` (`eslint . --max-warnings 0`) — PASS (0 errors/warnings).
- `npm run format:check` — PASS ("All matched files use Prettier code style").
- `npm run build` — PASS (server tsc + client vite build).
- `npm run test:coverage` — PASS: **1998 passed | 1 skipped (1999)** across
  95/95 test files; coverage:check: **all 128 production modules meet the
  90% line AND branch thresholds** (inventory complete, metrics valid) —
  the global and per-module gates both hold; no exclusions were added in
  F5-5.
- `npm run test:e2e` (Playwright, live service, 3 browser engines) —
  PASS: **60 passed** (all specs × chromium/firefox/webkit, incl. the
  retention flow 5 scenarios × 3 engines).
- Platform limitations: verified on the Windows 11 host only (Node 26;
  npm via `cmd.exe /c`); e2e ran on chromium/firefox/webkit on Windows.
  Linux reproduction is available via Docker Desktop (node:26 image
  cached) but no Linux/macOS CI job evidence exists for this branch —
  recorded as a limitation; the multi-platform matrix is F5-7 scope.
  Coverage instrumentation is Vitest/istanbul on the TypeScript source
  (the e2e browser runs are not instrumented into the coverage gate).

## 4. SQLite WAL, backup, and deletion behavior (verified evidence)

**WAL** — `openDatabase` switches file databases to `PRAGMA journal_mode =
WAL` (persistent; bounded retry while another process holds the lock —
`src/server/db/database.ts`). Verified by
`tests/integration/sqlite-driver.test.ts` ("enables WAL journal mode on
file databases") and the crash-recovery suite ("two processes open the
same database and writers serialize"; "openDatabase does not fail while
another process holds the write lock"). WAL gives concurrent readers
during the short writer transactions used by deletion/cleanup/registration
(the cleanup reconciler and the registration fence take the writer lock).

**Backup/restore** — `backupDatabase` uses `VACUUM INTO` (a consistent
snapshot); `restoreDatabase` validates before replacing. Verified by
`tests/integration/backup-drill.test.ts` ("backup -> loss -> verified
restore completes under the criterion with data intact" — ADR 0003
recovery-time criterion, MEASURED; "verified restore replaces an existing
live database"; "refuses a corrupt backup BEFORE touching the target")
and `tests/integration/crash-recovery.test.ts` (SIGKILL preserves
committed rows and rolls back uncommitted ones; repeated crash cycles).

**Deletion behavior and explicit erasure limits** — retention deletion
removes live database rows transactionally (scoped, token-bound,
protected-record-aware) and removes content-store objects BY REFERENCE
ONLY (unlink when no retained record references the digest; containment +
identity guards). Database backups and private file copies must be
described SEPARATELY, and the live-visibility guarantee is bounded:

1. **Database backups** (`VACUUM INTO` copies the SQLite database file —
   it does NOT copy the private content-store files). A pre-deletion
   database backup therefore still contains the deleted ROWS until that
   backup is rotated or destroyed; a post-deletion database backup does
   not. Deleted pages may also persist in the WAL until a
   checkpoint/truncate.
2. **Private file copies.** The content-store objects
   (`<privateDataDir>/proposal-content/<sha256>`) live OUTSIDE the
   database file — a database backup never contained them. Backup tooling
   that copies `privateDataDir` captures whichever files exist at copy
   time; retention deletion unlinks unreferenced objects, so a pre-
   deletion copy of the store can still contain objects a later deletion
   removed. Deletion never reaches into existing backup copies.
3. **Bounded live visibility.** Deletion guarantees that the deleted rows
   no longer surface in the live application — rows and views over
   RETAINED state. It does NOT guarantee total absence, because:
   - **Idempotency replay exception** — the live idempotency ledger
     deliberately preserves and replays original mutation results
     (`src/server/board/idempotency.ts`: "Same key, same intent: return
     the ORIGINAL result"); a retention DELETE's stored result references
     the deleted scope (run ids, counts). This is an intentional durable
     record that survives the deletion.
   - **Cleanup residue** — cleanup can leave content objects PENDING
     (the intent is not yet processed), FAILED (bounded attempts exhausted
     — surfaced with attempts + last_error), or RETAINED BY REFERENCE
     (referenced by retained records — intentionally not deleted).
4. **Filesystem residue.** Content-object removal is an unlink, not a
   zero-fill — object bytes may persist on the physical medium until
   overwritten.
5. **Workspace-root files are user data**, never in deletion scope (ADR
   0010 §3).

Per the development plan, NO secure erasure of prior backups (database or
private-file copies) is claimed: deletion guarantees non-visibility of
the deleted rows in live rows/views over retained state and removal of
unreferenced live artifacts — not media-level erasure, and subject to the
replay exception and cleanup residue above.

## 5. F6 dependency boundaries (recorded)

Per ADR 0010 §3/§4 and the queue's slice-5 boundary:

- **F6-owned recovery categories** (patch-bytes application, changed-base
  re-review, rollback postimages) — the F6 contract is NOT yet available;
  retention keeps these categories PROTECTED (excluded from preview and
  deletion; recorded BLOCKED in ADR 0010 until the F6 contract exists).
- **Proposal-content objects with retained digests** — deleted by
  reference only; the final release is decided by F6 application state.
- **`reservations`, `operations`, `operation_paths`, `command_approvals`,
  `command_grant_claims`** — command safety (F5-1/2) + F6 application:
  NEVER deleted by retention.
- **Conversations/attachments** — NOT IMPLEMENTED (no storage exists,
  verified by search); recorded as absent categories. If a conversation
  store is ever added, ADR 0010 MUST be extended before deletion touches
  it (the same protection pattern as the F6 categories).
- F5 completion additionally requires the documented handoff of apply,
  conflict, crash-boundary and recovery work to F6 (development plan,
  F5-7) — the boundaries above are that handoff's retention-side record;
  the F6 apply/conflict/recovery contract itself remains F6-owned and open.

## 6. Handoff to F5-6 (project progress log)

F5-6 scope (development plan): publish a concise app-managed project-root
log as a PROJECTION of authoritative database state; serialize replacement
per project; validate path identity and prevent link-based writes; use
Git-local exclude without modifying tracked ignore files; keep
service-generated log/bookkeeping distinct from patch effects; exclude
secrets, full transcripts, and model-controlled text.

F5-5 handoff notes for F5-6:

- **Event-contract additions (recorded)** — F5-5 registered and emits
  TWO new event types in the shared vocabulary
  (`src/server/board/events.ts`, the ADR 0010 §8.6 reserved vocabulary):
  `retention.deletion_started` (emitted by the committed scoped deletion
  in the SAME transaction — `src/server/retention/deletion.ts`) and
  `retention.deletion_completed` (emitted by the cleanup reconciler when
  the file-artifact cleanup finishes; the intent row tracks the
  transition — `src/server/retention/cleanup.ts`). Handoff implication:
  the F5-6 progress log projects the authoritative event/state stream, so
  these events are part of that stream — the log MAY surface retention
  lifecycle events (open question for F5-6 planning, NOT a dependency),
  and any consumer must treat them as durable history events like any
  other. Beyond these two event types, F5-5 added retention tables
  (v28–v30) and routes only; no other event/state contract changes.
- **The log projects RETAINED state** — retention deletion removes
  terminal history (scoped, previewed); the progress log must reflect
  post-deletion state. The reconciled metrics/flow-issue projections
  (`src/server/metrics/`) are the verified model for projecting over
  retained state after deletion (`tests/unit/retention-metrics.test.ts`).
- **Cleanup status surface** — `GET /api/v1/retention/cleanup-intents`
  exposes pending/failed cleanup work (attempts + last error); F5-6 may
  surface it in the log if desired (open question for F5-6 planning — not
  a dependency).
- **Deletion limits carry over** — the log is a projection, not a backup;
  the erasure limits in section 4 apply to anything derived from deleted
  history.

## 7. Review record

All F5-5 slice reviews ran through the F5 mailbox (reviewer `hc t20`,
verdict files + `developer-review-journal.jsonl`). Slice verdicts: 1–4
APPROVED at `26b9415`/`aed6877`/`f0e6cb4`/`3d99c5c`; slice 5 APPROVED at
`9a45a54` after 7 rounds; slice 6 APPROVED at `8c135dd` after 4 rounds;
slice 7 (this record) — **AWAITING REVIEW**: the exact-HEAD
review was requested at `f64894a` (round 1 returned 2×P2 + 1×P3
documentation-accuracy findings — remediated in the follow-up commit;
the record is NOT labeled complete until the reviewer approves it). Every failed round's
findings carry dispositions in the slice result records
(`f5-5-milestone-state/000N/attempt-M/result.json`).
