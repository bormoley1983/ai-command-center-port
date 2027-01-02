# ADR 0022 — S15 Agent catalogue: server-authoritative contract

**Status: Accepted for this slice (S15, Task 9).** Supersedes no prior ADR; builds on ADR 0021 (server-authoritative projections, revision binding) and the existing CSRF/idempotency conventions.

## Context

No catalogue component, route or test existed (audit S15-1). Templates, project assignments, guidance and effective settings must not be client-owned state.

## Decision

- New server contract under `/api/v1/agent-catalogue/*`, registered in `src/server/index.ts`, backed by migration 106 (`agent_templates`, `agent_assignments`, `catalogue_idempotency`).
- All reads/mutations require a session; all mutations require the double-submit CSRF header and an `idempotency-key` header. Identical replays return the stored response; same key + different payload → 409. Mutations that change an existing record require `expectedRevision`; a stale revision → 409 and no write (never auto-applied).
- Templates: name (unique, case-insensitive), role, model, guidance, free-form `settings` object. Assignments bind a template to a project (unique pair), with optional guidance override and `enabled`. Effective settings (`GET .../effective?templateId=&projectId=`) are derived server-side: template settings, overridden by assignment guidance when present; unassigned template → template defaults, `assigned: false`.
- Transfer (`POST .../assignments/:id/transfer`) requires `confirm: true`, target project, expected revision; moves the assignment, revision increments. Removal of an assignment requires `confirm: true` + expected revision. Template removal requires `confirm: true` + expected revision; with assignments present it requires `cascade: true`, otherwise 409.
- UI (`AgentCataloguePanel`, shell view `catalogue`) is a client of this API only: it never mutates local state as truth; on error it keeps the draft. Switching templates / leaving the panel with unsaved edits offers save / discard / stay (dialog with those three actions; no-recipients empty state links to Add agent).

## Alternatives / cost

Client-side catalogue state rejected: stale tabs would diverge and revision/consent checks could not be enforced. A generic settings table rejected in favour of typed template + assignment tables so effective-settings derivation is auditable.

## Verification

Integration tests for CRUD, revision binding, CSRF, idempotency replay/conflict, transfer, removal/cascade, effective-settings merge; unit tests for the panel (unsaved-edit dialog, no-recipients Add agent, duplicate-submit suppression); browser E2E from sign-in at 1440/768/390/320 with axe and keyboard checks. Coverage ≥90% lines/branches per module via `coverage:check`.
