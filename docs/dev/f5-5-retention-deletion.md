# F5-5 — Retention and deletion: task record

Milestone: F5-5 (retention and deletion execution plan; the local queue at
`C:\Users\localadmin\AppData\Local\HerdrFlows\f5-5-queue.md` is the driver
input — this tracked record is authoritative for implementation decisions,
record ownership, acceptance evidence and the resume point, per the queue).

Contract: [ADR 0010 — F5-5 retention contract](../decisions/0010-f5-5-retention-contract.md)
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
5. **Reconcile artifact cleanup and metrics after deletion** — PENDING.
   Bounded cleanup of file-backed artifacts incl. shared-content references
   (reference-counted per ADR 0010 §3/§8) + retry after interruption;
   restart behavior; metrics/flow-issue reconciliation against retained
   state; partial failure, replay, unsafe paths, isolation. F6-owned
   categories stay protected.
6. **Connect project controls to settings, preview, confirmation, status** —
   PENDING. User-facing surface; browser coverage (normal flow,
   cancellation, stale confirmation, protected active/unresolved history).
7. **Close the F5-5 acceptance and review record** — PENDING. Requirements→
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

Slices 1–4 complete (slices 1–2 REVIEWER-APPROVED at 26b9415/aed6877;
slice 3 REVIEWER-APPROVED at f0e6cb4; slice 4 implemented with tests and
under Tech Lead review). Next: slice 5 (reconcile artifact cleanup +
metrics after deletion) once slice 4 is approved.
