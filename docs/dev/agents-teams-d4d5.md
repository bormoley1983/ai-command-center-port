# D4/D5 — Agents, handoff and team controls (first slice)

Domain logic in `src/server/agents-teams/domain.ts` (pure, fully unit-tested):
guidance preview with placeholders/defaults and unsaved-edit detection,
guidance promotion/undo without authority grant, handoff eligibility and
transitions (clarification/decline keep the source intact), sanitized
agent-export validation (malformed/oversized/legacy/sensitive fields
rejected), team previews with worker/reviewer/access/stop condition and
unsupported-combination rejection, quota-exhaustion decisions (pause,
propose-transfer with destination/budget/return conditions, refuse
local-only, unavailable backup), and integration accounting/stale-acceptance
guards.

Persistence/API in migration 108 (`src/server/db/migrations-agents-teams.ts`)
and `src/server/routes/agents-teams.ts`: session-guarded, CSRF-checked,
idempotency-keyed handoff creation with revision binding; validation failures
persist the failure reason with the originating card. Guidance/team/
interchange/quota endpoints expose the domain logic.

## Limitations (gate not yet fully met)

- No client UI panel yet; the E2E spec signs in through the UI and then
  exercises the API. Viewport/axe/keyboard coverage for a panel is pending.
- Global/per-module 90% coverage (`coverage:check`) was not run for this
  slice; the new domain module is unit-tested, but full-gate evidence is
  outstanding, so `docs/backlog.md` D4-D5 stays open.
- One pre-existing SIGKILL multi-process integration test failed in the
  full-suite run and was not re-verified as related.
