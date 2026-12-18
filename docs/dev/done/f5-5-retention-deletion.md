> **DONE — archived 2026-12-18.** F5 was delivered and merged via PR #19 (`725c6f1`);
> every slice and the final full-head independent verdict are REVIEW_PASSED. Completed
> task record — kept in the `done/` folder per the development-log policy.

# F5-5 — Retention and deletion: task record

Milestone: F5-5 (retention and deletion execution plan; the local queue at
`C:\Users\localadmin\AppData\Local\HerdrFlows\f5-5-queue.md` is the driver
input — this tracked record is authoritative for implementation decisions,
record ownership, acceptance evidence and the resume point, per the queue).

Contract: [ADR 0010 — F5-5 retention contract](../../decisions/0010-f5-5-retention-contract.md)
(verified at head `50c2505b762dc2ce60db782ea1b6b2786bd793e9`). Requirements:
specification §9 (persistence, retention and recovery) and the technical
specification "Metrics and retention" section.

**Record ownership:** the F5 developer (this record) owns implementation
decisions and acceptance evidence for F5-5; the reviewer (t20 via the F5
mailbox) owns exact-HEAD review; the operator owns merge approval. F6-owned
recovery categories stay protected until the F6 contract exists.

## Slices

1. **Inventory persisted history and define the retention contract** — DONE
   (this record + ADR 0010 + the pinning test
   `tests/unit/retention-inventory.test.ts`). Verified the actual schema
   (32 tables, 27 versioned migrations, WAL, FKs), migrations, storage
   adapters (content-addressed proposal objects in the private data dir;
   workspace baseline snapshots) and the F5-4 read models (metrics
   projection + flow-issues view — computed per request, never stored).
   Mapped terminal histories to events, conversations (ABSENT — no storage
   exists; pinned by test), proposal data, attachments (ABSENT — pinned),
   invocations, derived views and shared resources. Identified unresolved
   operations and recovery artifacts with the ownership map (ADR 0010 §4):
   a missing recovery ownership contract BLOCKS deletion of that category;
   F6-owned categories are protected until their contract exists.
   Reconciled the F5-0 baseline (G6/G7 implemented; G9 open — this
   milestone; `retention.deletion_started`/`retention.deletion_completed`
   event vocabulary RESERVED for slice 4). Recorded checked fixtures,
   transaction/retry requirements and scope/concurrency constraints. NO
   deletion behavior is available from this slice.
2. **Persist and expose authenticated project retention settings** — DONE.
   Migration v28 adds `projects.retention_mode TEXT NOT NULL DEFAULT
'retain'` (the DEFAULT covers EXISTING projects — no backfill, proven
   by a v27→v28 upgrade test); store `src/server/retention/settings.ts`
   (domain `['retain']`, typed 400/404, revision bump in a write
   transaction); routes `GET/PUT /api/v1/projects/:id/retention` (session
   guard; PUT = CSRF + idempotency `project.retention.update`). Tests:
   defaults (new + pre-existing projects), validation (mode domain,
   missing field, unknown-field stripping per the fastify-5 platform
   posture), persistence across restart (file-backed close+reopen),
   project isolation, authenticated access (401/403), idempotent replay.
   Delete execution remains gated (no deletion behavior reachable).
   Material choices recorded in ADR 0010 §7a.
3. **Preview terminal-history scope and bind confirmation** — DONE.
   `GET /api/v1/projects/:id/retention/preview` (session guard, strictly
   read-only — one read transaction, whole-DB row-count proof): eligible
   TERMINAL scope + affected categories + excluded unresolved operations/
   recovery artifacts with ADR 0010 §4 reasons. Confirmation token
   `${issuedAt}:${sha256Hex}` bound to the scope + current evidence
   (project-wide event count + max seq in the fingerprint — concurrent
   activity, eligibility changes and state changes all invalidate;
   900s TTL; verify = typed 409 stale/expired, 400 malformed, 404
   unknown project). Slice 4 consumes the verification at the destructive
   boundary — delete execution stays gated. Tests: 15 unit + 5 API, all
   disposable fixtures. Material choices in ADR 0010 §7b.
4. **Commit scoped deletion and record pending cleanup durably** — DONE.
   Migration v29 `retention_cleanup_intents` + `src/server/retention/deletion.ts`
   (route `POST /api/v1/projects/:id/retention/delete`, CSRF + idempotency):
   one write transaction — boundary revalidation (scope recompute + token
   rebinding INSIDE the transaction; 404/400/409-stale/409-expired),
   FK-safe child→parent deletion of the affected categories with run-row /
   proposal / plan-revision protection (the preview's NOT EXISTS fragments,
   one source of truth), the durable cleanup intent + `retention.deletion_started`
   event committed atomically (vocabulary reserved in ADR 0010 §8.6; the
   completed event is slice 5's). Clock discipline fixed (preview + delete
   share the server clock). Tests: 9 unit + 5 API — transactional failure
   (lock-induced) deletes nothing / records no intent / unchanged-state
   retry succeeds; stale/concurrent/malformed/unknown rejection; out-of-scope
   retention (other projects, idempotency surface, app-level tables).
   Material choices in ADR 0010 §7c.
5. **Reconcile artifact cleanup and metrics after deletion** — DONE.
   Bounded cleanup sweeper (`src/server/retention/cleanup.ts`) consumes
   the slice-4 intents (20/pass, 5 attempts, 'failed' surfaced with
   attempts + last_error): reference-counted unlink of the recorded
   content digests (retained proposals/reviews/invocations preserve the
   bytes), unsafe non-digest values fail the intent (nothing outside the
   store touched), idempotent retry after interruption, restart-safe
   (intents are durable rows), `retention.deletion_completed` event per
   completed intent (same transaction). F6-owned categories untouched.
   Read-only status surface `GET /api/v1/retention/cleanup-intents`.
   Metrics + flow-issue views verified against retained state after
   deletion (task/project/global; PARTIAL retained; no invented zeros;
   replay-stable). Review-evidence protection fix (reviews FK chain:
   reviewed proposals + plan revisions + run rows survive; the deletion
   that previously would have failed on the constraint now commits).
   Tests: 12 cleanup + 3 metrics + 1 review-protection + 2 API.
   Material choices in ADR 0010 §7d.
   ROUND-1 REMEDIATION (request 509cc046, 3xP1 + 1xP2 — all resolved,
   ADR 0010 §7e): lifecycle-wired cleanup (startup pass in createServer +
   60s interval, e2e restart test without a direct reconciler call);
   production content identities (operation path identities, not binding
   hashes; references include operation paths incl. other projects);
   transaction-bound per-intent processing (status revalidation inside
   the write lock + reference re-check at unlink time + 60s publication
   grace window); containment/identity guards (junction redirect fails
   the intent, sentinel survives). Tests now: 14 cleanup + 11 deletion +
   3 metrics + 1 e2e lifecycle + 2 API.
   ROUND-2 REMEDIATION (request b559a31e, 1 P1 — resolved, ADR 0010
   §7e addendum): the reuse race — protection claims (migration v30
   `retention_content_claims`): storeProposedContent persists/refreshes
   the claim before write/reuse; recordOperationPaths releases it in the
   same transaction as the reference inserts; cleanup defers actively-
   claimed digests (grace-bounded). The deterministic two-connection
   reuse-race test verifies the committed reference still resolves.
   Tests now: 15 cleanup (incl. the reuse race) + 11 deletion +
   3 metrics + 1 e2e lifecycle + 2 API; migration suites + pin track
   v30 / 34 tables.
   ROUND-3 REMEDIATION (request 3b4cc3e0, 1 P1 — resolved, ADR 0010
   §7e addendum): the registration fence — recordOperationPaths verifies
   every registered identity digest resolves to present bytes under the
   SAME write lock cleanup uses; missing bytes reject the registration
   (typed error; republish + retry succeeds). The required
   expire-claim/let-cleanup-run/resume test verifies no dangling
   reference can commit.
   ROUND-4 REMEDIATION (request a070e2b1, 1 P1 — resolved, ADR 0010
   §7e addendum): the fence + claim release scoped to proposal-content
   identities only (the claim table is the content registry; snapshot
   identities — no claim row — register normally); release marks
   'registered' (the row is the permanent content marker). The required
   file-backed test (ordinary project file + empty proposal-content
   store) passes; the expired-claim regression is kept.
   ROUND-5 REMEDIATION (request 0fc379b5, 1 P1 — resolved, ADR 0010
   §7e addendum): identity-level provenance — store identities carry
   `contentStore: true`; the fence + claim release scope to MARKED
   identities only (a workspace file whose hash collides with a published
   object is never fenced). The required collision regression passes
   (registered object removed by cleanup; unmarked same-hash snapshot
   identity registers normally).
   ROUND-6 REMEDIATION (request 1c3a7921, 1 P1 — resolved, ADR 0010
   §7e addendum): base-identity provenance — the before-identity builder
   marks the identity when the base bytes are published (edits/deletes/
   moves); recordOperationPaths takes ContentStoreOptions (the write flow
   passes its publication privateDataDir). The required production-path
   regression passes (proposeWriteTool edit -> base claim expired +
   object removed -> re-registration rejects 'missing', commits nothing).
   Tests now: 18 cleanup + 11 deletion + 3 metrics + 1 e2e lifecycle +
   2 API + 1 workspace-proposals base-provenance.
6. **Connect project controls to settings, preview, confirmation, status** —
   DONE. RetentionPanel (src/client/RetentionPanel.tsx) in the
   project-scoped board view: setting + retain-by-default contract
   (defaults preserved), explicit preview (scope + affected + exclusions
   with reasons), confirmation showing the previewed scope (Cancel = no
   request; Confirm = preview-bound token + CSRF + caller-owned
   idempotency key, K4 same-key retry), outcome visibility (success
   summary, stale 409 -> re-preview, denied 401/403, partial cleanup =
   pending/failed intents with attempts + last error). board-api typed
   wrappers (mutate widened for PUT) + defensive payload validation.
   Access controls preserved (panel inside the session-gated board; no
   new routes). Tests: 17 component + 5 wrapper + 15 e2e (5 scenarios x
   3 browsers). Material choices in ADR 0010 §7f.
   ROUND-1 REMEDIATION (request 065f6cf5, 1 P1 + 1 P2 — resolved, ADR
   0010 §7f addendum): (P1) the confirmation now states accurately that
   protected run ROWS + required evidence survive while their eligible
   child records are removed; the success message reports the actual
   deleted-record effects (not just run rows); component + e2e coverage
   (DB-level: the protected run's events gone, row + source survive).
   (P2) K3 stale-response guard — every async response is stamped with
   its project and discarded when the selection moved on; two
   delayed-response tests.
   ROUND-2 REMEDIATION (request abfcdc4a, 1 P2 — resolved, ADR 0010
   §7f addendum): the ID guard accepted obsolete responses after A -> B
   -> A — replaced with a selection GENERATION guard (every project
   change bumps it; every request stamps it; responses discarded unless
   current). Two A -> B -> A delayed-response regressions.
   ROUND-3 REMEDIATION (request df541d6f, 1 P2 — resolved, ADR 0010
   §7f addendum): the selection change clears BOTH cleanup-status fields
   (intents/intentsError) — the status is project-scoped; the required
   pending/failed-switch test verifies A's status stays absent on B.
   Tests now: 23 component + 5 wrapper + 15 e2e.
7. **Close the F5-5 acceptance and review record** — AWAITING REVIEW
   (the acceptance record is committed and under exact-HEAD review; it is
   not complete until the reviewer approves it). Acceptance
   record: docs/dev/done/f5-5-acceptance.md (requirements → tests → reviewed
   commits mapping; the seven verification areas with evidence; actual
   gate results at 8c135dd — typecheck/lint/format/build clean, 1998
   passed | 1 skipped over 95/95 files, all 128 production modules ≥90%
   line+branch, e2e 60/60 across 3 engines; platform limitations
   recorded). SQLite WAL/backup/deletion behavior documented from
   verified evidence (sqlite-driver/backup-drill/crash-recovery suites)
   with explicit erasure limits for prior backups (no secure-erasure
   claim). F6 dependency boundaries recorded (recovery categories
   protected until the F6 contract; content objects released by reference
   only; command-safety records never deleted; conversations recorded as
   absent). F5-6 handoff prepared (no event/state contract changes; the
   log projects retained state; cleanup-intents status surface available). Requirements→
   tests/commits mapping; all gates; SQLite WAL/backup/deletion behavior
   from verified evidence with bounded erasure claims; F6 dependency
   boundaries; F5-6 handoff.

## Exit criteria (milestone)

- Scoped, previewed, authenticated deletion of TERMINAL histories per
  ADR 0010; unresolved operations and recovery artifacts preserved;
  shared references and workspace-root user data never deleted.
- Durable cleanup intent; bounded retry; restart and partial-failure
  recovery verified; metrics reconcile after deletion (UNKNOWN/PARTIAL
  contract).
- Default indefinite retention verified for existing and new projects.
- Full project gates green (typecheck, lint, format, per-module ≥90%
  coverage, build, e2e) with actual results recorded per slice.
- Independent exact-HEAD review recorded per slice; F6 boundaries
  documented; handoff prepared.

## Resume point

F5-5 slices 1–6 REVIEWER-APPROVED (26b9415/aed6877/f0e6cb4/3d99c5c/
9a45a54/8c135dd); slice 7 (the acceptance record) is COMMITTED and
AWAITING REVIEW at exact HEAD — not complete until the reviewer approves
it. The F5-5 acceptance record is
docs/dev/done/f5-5-acceptance.md. Next: F5-6 (project progress log) per the
F5 development plan — or PR #19 merge approval by the operator, whichever
the driver schedules. Leave later milestones and merge approval to their
own workflow.
