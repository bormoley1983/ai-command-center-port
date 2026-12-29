# P06 — Application: D1d verified single-worker application

Base: `3f12f09` (P04 #44, P05 #40 merged). Branch: `feat/post-m1-p06-application`.
Single-worker proposals only. Team writes (H3), P08 D3b/D3c, scheduler
changes and push authorization are out of scope.

## What was built

- `src/server/runs/application.ts` — the P06 application service binding
  the existing F6-1 intent writer (`src/server/runs/apply-intent.ts`) and
  F6-2 guarded engine (`src/server/workspace/apply.ts`) to the ADR 0014
  enablement gate:
  - `assessApplicationSupport` consults only `getApplyBackend()` (null in
    production, P05 proved `enabled: false`). Capability probes are
    accepted as input solely to prove they are ignored — a stale or
    fresh positive probe never authorizes application.
  - `requestApplicationIntent` refuses with the typed 409
    `applyBackendUnavailableError` **before** `applyIntent` runs, so no
    decision, intent or journal row is created when writes are disabled.
    When a backend is (test-)injected, `applyIntent` still re-validates
    reviewer invocation, digest, actor, plan, reservation/ownership,
    workspace identity and expected originals (preflight) in one
    transaction.
  - `executeApplication` re-checks support at the mutation boundary and
    enforces one writer per operation (in-process lock plus the engine's
    durable status checks). `applyOperation` re-verifies preconditions
    and identity at each boundary and verifies the exact postimage.
  - `recoverApplication` reconciles before retry (only
    `started`/`recovery_required` reach rollback) and delegates to
    `rollbackOperation`, which restores only paths still proven to
    contain owned postimages and holds ambiguous paths `uncertain`.
  - `journalSummary` exposes per-path pending/applied/completed/
    restored/unchanged/uncertain evidence from the operation journal.
  - `applicationOutcome` presents exactly one of _Analysis accepted_ /
    _Changes verified_ / _Rejected_ / _No write support_ / _Recovery
    needed_; `presentOutcome` keeps original Git state separate from
    proposal verification.
- Routes (`src/server/routes/runs.ts`): `GET /api/v1/runs/application-support`
  (authenticated capability block), `POST /api/v1/operations/:id/apply`
  and `POST /api/v1/operations/:id/rollback` (session + CSRF guarded);
  `POST /api/v1/runs/:id/apply-intent` now goes through
  `requestApplicationIntent`. Production registers no injected backend,
  so every disabled path fails closed without mutation.
- UI (`src/client/ReviewSurface.tsx`, `src/client/runs-api.ts`): loads
  application support and shows a “No write support” banner when writes
  are disabled; analysis acceptance/rejection remain available.
- Conflict recovery beyond the existing F6-3/F6-4 preflight, conflict
  report and startup reconciliation is reused, not re-implemented:
  baseline changes surface as preflight conflicts, require a fresh
  immutable proposal and fresh consent through `applyIntent`.

## Tests

`tests/integration/p06-application.test.ts` (6 tests): production
unavailable + stale positive probe ignored; injected fixture backend
available; execution/rollback refused before DB access without a
backend; all five outcome mappings with Git state kept separate;
two-file verified execution preserving an unrelated edit; rollback of
the first file when the second write fails.

## Gates / limitations

Full CI gate (clean install, lint, typecheck, format, build, coverage
90% lines/branches globally and per module, distribution smoke) and
browser jobs are recorded in the review request for the final SHA.
Production writes remain disabled until the ADR 0014 §3 proof obligations
(missing macOS proof; syscall-boundary windows) are met — P06 wires the
gate and service; it does not enable writes.

## Remediation (attempt 2)

- Execution re-authorization at the mutation boundary: run/project existence,
  consent decision, reviewed proposal digest, plan presence, and held
  ownership reservation are re-checked before any write; stale digests and
  released reservations refuse with zero writes.
- Reconcile-before-retry/rollback: pending paths whose live bytes already
  equal the expected postimage are held ambiguous (recovery_required) on
  retry; on recovery they are promoted only when preimage evidence is
  journaled, otherwise held uncertain. Apply and recovery share the
  one-writer lock. Final aggregate postimage/absence verification runs
  after every apply.
- Outcome mapping prioritizes unresolved evidence (pending/uncertain/
  recovery_required) over support state, and `Changes verified` requires a
  non-empty journal matching the expected path count.
- Production surface: `GET /api/v1/operations/:id/journal` returns durable
  journal evidence and the outcome with Git state reported separately;
  `getOperationJournal` client helper added; ReviewSurface banner asserted
  by component test.
