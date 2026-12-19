# 0019 — F6-4 approval expiry: revocation/supersession as the supported alternative

**Status: accepted** — Tech Lead preliminary technical approval received (request 6a4b2d41-22bc-45ec-a3b7-2e80e1901cb5, commit 09943a3cc51a1551af3749b431ec68848204f18f). Final maintainer acceptance recorded 2026-12-19 (maintainer, via session instruction following review of HEAD `830cb7c3c7f32a5dc45357982e0adaa13d0d980b`); the F6-4 expiry finding is closed on this acceptance.

## Context

The F6-4 fault matrix (docs/first-deliverable-pack/f6-development-plan.md:73)
calls for "approval expiry" evidence across real restarts. The product has no
`expires_at` column on `command_approvals` and no time-based expiry rule in
the command gate (`src/server/commands/gate.ts`). A fresh review of the
restart harness (request 3fa55de5-89df-4d59-976d-0f6bf0bafb4a, commit
beec3569a6e10794f1aad5c61a30c7a4153724bd) requires either an expiry rule or an
accepted scope decision defining revocation/supersession as the supported
alternative.

## Decision (accepted)

F6-4 does not implement time-based approval expiry. The durable binding
(`command_approvals` + `run_decisions` + `plan_revisions`) is preserved
untouched across restart, and execute-time refusal is enforced by revocation
and supersession: a later exact-payload denial invalidates the grant
("invalidated by a later denial"), and a new frozen revision supersedes the
old one ("not in the CURRENT approved (frozen) plan revision"). Both paths
are evidenced in `tests/integration/f6-4-startup-reconciliation.test.ts`
(Cases B/C/D). Time-based expiry remains a candidate for a future M0 item
if the product requires it.

## Final acceptance note (Tech Lead, preliminary)

On final maintainer acceptance, align the F6-4 fault matrix line
(docs/first-deliverable-pack/f6-development-plan.md:73) with these explicit
semantics and retain the restart binding assertions. Final maintainer
acceptance was recorded 2026-12-19; the fault-matrix line now states the
accepted revocation/supersession semantics (no TTL exists) and the restart
binding assertions are retained.

Approval-process note (maintainer, 2026-12-19): approvals for subsequent
ADRs require the Tech Lead.

## Consequences

- The F6-4 fault-matrix line "approval expiry" is satisfied as
  revocation/supersession, not as a TTL. If maintainers require TTL semantics,
  this ADR must be superseded and the gate extended.
- The independent review request 3fa55de5's expiry finding closes on this
  final maintainer acceptance; no time-based expiry rule is implemented.
