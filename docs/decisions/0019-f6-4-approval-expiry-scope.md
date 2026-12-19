# 0019 — F6-4 approval expiry: revocation/supersession as the supported alternative

**Status: proposed — pending maintainer acceptance.**

## Context

The F6-4 fault matrix (docs/first-deliverable-pack/f6-development-plan.md:73)
calls for "approval expiry" evidence across real restarts. The product has no
`expires_at` column on `command_approvals` and no time-based expiry rule in
the command gate (`src/server/commands/gate.ts`). A fresh review of the
restart harness (request 3fa55de5-89df-4d59-976d-0f6bf0bafb4a, commit
beec3569a6e10794f1aad5c61a30c7a4153724bd) requires either an expiry rule or an
accepted scope decision defining revocation/supersession as the supported
alternative.

## Decision (proposed)

F6-4 does not implement time-based approval expiry. The durable binding
(`command_approvals` + `run_decisions` + `plan_revisions`) is preserved
untouched across restart, and execute-time refusal is enforced by revocation
and supersession: a later exact-payload denial invalidates the grant
("invalidated by a later denial"), and a new frozen revision supersedes the
old one ("not in the CURRENT approved (frozen) plan revision"). Both paths
are evidenced in `tests/integration/f6-4-startup-reconciliation.test.ts`
(Cases B/C/D). Time-based expiry remains a candidate for a future M0 item
if the product requires it.

## Consequences

- The F6-4 fault-matrix line "approval expiry" is satisfied as
  revocation/supersession, not as a TTL. If maintainers require TTL semantics,
  this ADR must be superseded and the gate extended.
- The independent review request 3fa55de5 stays open until this ADR is
  accepted (or expiry is implemented).
