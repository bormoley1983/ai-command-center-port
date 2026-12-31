# F6-6 M0-09 — record-only evidence (ADR 0020)

Date: 2026-12-21. HEAD at verification: `4d400e2d0469fe5794100bdc60c30c2372ae322a`.
This is a record-only slice: no production code was changed, and no
new feature was added.

## Accepted scope (ADR 0020, Accepted)

ADR 0020 (approved by Tech Lead, decision receipt
`7e71aa14-5b4d-4892-9560-f66ba39fd9cb`) keeps paused
partial/uncertain/unverifiable operations read-only evidence with no
supported resolution path in this build; investigation is the only
supported operator action for that class. M0-09 is therefore recorded
as PARTIAL, not complete.

## What IS verified (classification, idempotency, durable reopen)

`npm test -- --run tests/integration/f6-4-startup-reconciliation.test.ts
tests/integration/crash-recovery.test.ts
tests/integration/f6-5-recovery-routes.test.ts` — **88 passed**,
re-verified at this HEAD (not merely inherited from earlier slices).

- Classification: preimage/postimage/uncertain per path from live
  digests vs recorded identities (including absent paths, no-op,
  malformed identity documents); partial (mixed pre/post) and
  uncertain operations PAUSE; intent-only operations are resumable;
  postimage-verified is not auto-completed. Process ownership:
  ESRCH/EPERM/other kill errors, live-owned vs live-unowned-reused-pid
  (never terminate by raw PID), absent, unknown.
- Crash-boundary fault matrix: kill before launch, after intent,
  after ownership recording, before mutation, after mutation but
  before checkpoint, after checkpoint, during rollback, during
  startup reconciliation — each classified and resumed/held as
  evidence dictates, without killing or mutating anything.
- Idempotency: repeated restarts yield the same classification and
  stable evidence; no duplicate operations or path rows; reconciles
  across an actual DB close/reopen idempotently; held reservations
  and pending approvals reported without alteration.
- Reopen / durability: committed rows preserved and uncommitted
  rows rolled back after SIGKILL; repeated crash cycles; two
  processes serialize writers; stale WAL/SHM sidecars do not block
  reopening.
- Recovery surface: `GET /api/v1/recovery` is authenticated
  (401 anonymous), read-only, and surfaces a paused
  unknown-ownership operation after restart reconciliation,
  idempotently.

## What is explicitly NOT claimed (out of scope / unsupported)

- Executing a supported continuation exactly once after a real
  crash — including after child release and after file mutation —
  is NOT verified. The fault matrix simulates crash boundaries in
  -process; it does not SIGKILL a real server mid-apply and resume
  it exactly once.
- Paused partial/uncertain/unverifiable operations have no
  supported resolution path (investigation-only, ADR 0020).
- Linux/macOS restart behavior is not verified (Windows only).

These gaps stay open and tracked in
`docs/test-results/f6/f6-6-closeout-followups.md` (M0-09 real crash continuation).
No claim of exactly-once crash recovery is made anywhere on the
basis of this record.
