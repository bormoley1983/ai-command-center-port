# Operator runbook: recovery and safe resume

This runbook covers recovery after crashes, restarts, conflicts and
partial work. It is written against the actual entry points in
`docs/running.md` and `package.json`; if a command below is absent from
your checkout, treat the corresponding procedure as unavailable, not
improvised.

**Safety rules that apply throughout**

- The server listens on loopback only. Never expose it on a LAN or the
  internet.
- Never commit real workspace databases, `.env`, backups, pairing
  secrets or private keys. Diagnostics and logs must never contain
  secrets; redact before sharing.
- There is no force-success or overwrite action. Recovery actions go
  through their guarded endpoints, which re-check expected versions,
  idempotency keys, CSRF and policy. A refused action means: re-read
  the current state and decide again — do not retry blindly.
- Unresolved evidence is preserved. A paused/uncertain operation keeps
  its reservation, recorded evidence and pending approval until it is
  reconciled. Do not delete the database, backups or project files to
  "clear" a stuck state.

## Installation

1. Install the Node.js version in `.nvmrc` and npm 11.20.0
   (`node --version`, `npm --version`; installation is strict about the
   npm version).
2. In the repository root run `npm ci`. If `npm ci` warns about
   dependency install scripts, inspect them with
   `npm install-scripts ls` and approve only scripts you trust (see
   `docs/running.md`).
3. Optionally copy `.env.example` to `.env`. Defaults work without a
   file. Keep `.env` private.
4. Run `npm run account:setup` in an interactive terminal (hidden
   password entry). Use `npm run account:reset` to change the password
   later; it invalidates existing sessions without deleting project
   data. Account commands and the server must use the same `DB_PATH`
   and configuration.
5. Start with `npm run launch` (builds, then starts) or `npm start`
   (last build). Sign in at http://127.0.0.1:3000. Restart the server
   after any `.env` change.

## Startup and crash recovery

On every startup the server reconciles durable state before allowing
conflicting work:

- in-flight operations are classified per path against live file
  state (confirmed preimage, confirmed postimage, partial,
  uncertain, unverifiable);
- recorded child-process identities are classified (absent,
  live-owned, live-unowned/reused PID, unknown). A stale PID alone
  never proves ownership, and a live PID without a held handle is
  never terminated;
- stale reservations and pending approvals are reconciled
  conservatively: uncertain work pauses with evidence retained;
  only safe work (intent-only / preimage-verified) is marked
  resumable, exactly once.

To inspect the result, sign in and open the board: the **Recovery
status** panel shows in-flight/reconciled operations with per-path
recorded evidence, held reservations and pending approvals. The same
data is available at `GET /api/v1/recovery[?projectId=<number>]`
(session-guarded, read-only).

**Supported recovery paths**

Verified against `src/server/routes/runs.ts` (generic resume) and
`src/server/workspace/reconciliation.ts` (startup). Be precise about
what each action does:

- _Resumable (intent-only / preimage-verified, no unsafe ownership,
  in-flight status only):_ the generic Run Resume endpoint moves a
  **paused run** to its recorded resume state — it does not itself
  re-apply the operation, and it does not clear held conflicts or
  unresolved evidence. To continue the work, raise a **fresh
  immutable proposal** through the normal plan flow: re-submitting
  the existing run/proposal digest is rejected (duplicate-intent
  guard — `recovery_required` when the prior operation carries
  unresolved evidence, operation-exists otherwise). A fresh proposal
  by itself does not resolve or clear a held conflict: overlapping
  work stays blocked while evidence is unresolved. If the run is not
  paused, Run Resume is refused — use the normal plan flow, not a
  force action.
- _Paused (partial-application / uncertain / unverifiable, or unsafe
  process ownership such as `live-unowned-reused-pid` / `unknown` for
  child-capable operations):_ **no supported resolution path exists in
  this build.** Startup reconciliation only _records_ the
  classification and pauses; it does not repair, roll back or replay.
  The generic Run Resume does not resolve the operation either (and
  the cycle-cap pause exits only through its digest-bound decision).
  Do not replay file, model, command or external effects, do not
  terminate by raw PID, and do not edit state directly. Inspect the
  per-path classifications and evidence in the Recovery status panel
  and leave the reservation and evidence held. Operator
  _investigation_ (reading the per-path evidence, recording findings
  off-system) is the only supported action for this class in this
  build; it is not a _resolution_: no supported path clears the
  pause, releases the reservation or admits overlapping work, and a
  fresh proposal through the normal flow does not by itself resolve
  the held conflict. Do not resume this operation. Repeated restarts
  are idempotent — they re-record the same classification and
  duplicate nothing.
- _Applied (postimage-verified):_ the paths are fully applied. Do not
  re-apply. A known file state alone does not establish completion:
  complete the operation only after operation-level verification, then
  the reservation can be released by the normal terminal path.
- _Pending approvals:_ approvals stay bound to their exact payload,
  policy and plan revision across restarts. A later exact-payload
  denial invalidates the grant; a new frozen revision supersedes the
  old one (ADR 0019 — revocation/supersession, no time-based TTL).
  Re-approve only after re-reading the current revision.

## Held reservations

A held reservation blocks overlapping writes to the same project
root. Reservations are released only when the operation reaches a
safe terminal or reconciled state — never while an operation is
uncertain. If the Recovery status panel shows a held reservation for
work you believe is finished, first confirm the operation is
terminal/reconciled in the same panel; if it is still in-flight or
uncertain, leave the reservation held and resolve the operation
instead. Do not edit the database directly to release a reservation.

## Conflict handling

Three-way conflicts are surfaced without modifying originals. Any
changed base or bytes require a fresh immutable proposal, verified
review and acceptance before anything is applied. Stale actions
(wrong expected version) are refused with a conflict response —
re-read the current state and submit a fresh action. See the F6-3
section of `docs/first-deliverable-pack/f6-development-plan.md`.

## Backups and restores

The database is a single SQLite file (`DB_PATH`, default
`./data/dev.sqlite`). A live WAL can contain committed data; never
copy the main file alone while writers are running.

- _Snapshot:_ stop writers, checkpoint, or use the SQLite online
  backup API (`VACUUM INTO`) via
  `npx tsx scripts/backup-interchange.mjs export --db=<path> --backup=<path>`.
- _Restore:_ `npx tsx scripts/backup-interchange.mjs import --backup=<path> --target=<path>`
  restores through the verified-restore path (stage + read-only
  validation before touching the target; a corrupt backup is refused
  before any move). Preserve the original database and exercise a
  rollback drill before relying on a restore in production.
- Backups contain local application data — protect them like the
  database itself and never commit them.

## Retention

Retention controls live in the board's retention panel: deletion is
an explicit, previewed action. In-progress history is never touched,
and unresolved operations and recovery evidence survive until
reconciled. A stale confirmation (409) means the previewed scope
changed — re-preview before confirming.

## Capability status

Run `npm run capabilities:report` to see which platform protections
are proven on this machine. Where a capability is unavailable the
product says so and uses the safe (pausing) path instead of claiming
protection it does not have. Do not treat a missing capability as a
bug to work around by editing state directly.

## Unrestricted execution

Unrestricted command execution is an escape hatch available only
where containment is unavailable, and only with an explicit,
persisted risk acknowledgment made separately from the command
approval. It is never the default and never implied by a plan
approval. If you have not deliberately acknowledged the risk, treat
unrestricted execution as unavailable.

## Limitations

- Loopback-only, single local account; no multi-user or remote access.
- Process-ownership proof relies on in-memory handles for live
  children; after a restart, ownership is re-derived conservatively
  and may pause work that a human must confirm.
- Approval expiry is revocation/supersession (ADR 0019), not a
  time-based TTL; there is no `expires_at` on approvals.
- Provider/model and external effects whose outcome is unknown are
  never automatically replayed.
- Platform-specific ownership and descendant-cleanup behavior is
  unavailable where not proven; see the capability report.
