# F3 provider & planner evidence (M0-03)

**Status:** F3 (provider integration + plan/run lifecycle + approval & replan UI) is
implemented and pushed on `feat/f3-provider-planner` (HEAD `7c1432e`, 5 commits over the
F2 chain). All automated gates are green. The ONE open M0-03 evidence item is the
**real Windows LiteLLM demonstration** — a manual operator step against a configured
endpoint; the deterministic-fake half is complete and documented below. Tracked in
`docs/backlog.md` (V3) per the development plan's rule ("track incomplete criteria in
the backlog until evidence exists").

This doc maps the F3 exit evidence and M0-03 acceptance criteria to concrete tests and
commands, in the same shape as `docs/dev/done/f2-board-evidence.md`.

## Scope delivered (F3.1–F3.5)

| Step                                         | Commit    | What landed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F3.1 provider settings                       | `1df8699` | migration v5 `provider_settings`; endpoint transport validation (https required except loopback/localhost; no embedded credentials/query/fragment); environment-only credential (`LITELLM_KEY_ENV_NAME`, presence-only exposure); revisioned storage; fail-closed role resolution; local-only policy; `GET/PUT /api/v1/provider/settings`.                                                                                                                                                                                                                                                                                                                                   |
| F3.2 fake + probe + usage                    | `11852d0` | deterministic loopback LiteLLM test double (`src/server/provider/fake.ts`, shipped as production source); read-only capability probe (reachability / authentication / model-availability / tool-calling / structured-output; per-role gates; `supported\|unsupported\|unproven`); pre-recording usage validation (`parseInvocationUsage`); `POST /api/v1/provider/probe`.                                                                                                                                                                                                                                                                                                    |
| F3.3 plan schema + lifecycle + durable state | `cb07457` | migration v6 (`runs`, `plan_revisions`, `run_questions`, `run_decisions`, additive `events.run_id`/`attempts.run_id`); U3-adapted `WritePlan` schema (explicit `PLAN_SCHEMA_VERSION`, provenance recorded in the module header); lifecycle transition table (16 states, dynamic `paused` resume, fail-closed unknown states); durable run store (expected-state-version transitions, per-run plan revision numbering, freezing, once-only questions, command-grant bindings, decision supersession); run-scoped events on the F2 mechanism.                                                                                                                                  |
| F3.4 role-call wiring + decision APIs        | `9d789b8` | `callRole` (explicit role selection, local-only denial BEFORE any HTTP, bounded timeout/payloads, typed 502 provider failures, usage recorded/missing/invalid); planner flow (`planRun`: draft/planning → coordinator JSON-mode call → schema-validated revision → `awaiting_plan_approval`; provider/parse failures fail the run with the reason on the transition event; HTTP outside the writer transaction); `applyDecision` (one transaction: expected-run-version check + record + lifecycle effect); `runIdempotentAsync` claim-then-apply ledger variant; the full `/api/v1/runs` surface (create/list/detail/events/plan/decisions/questions/answer/cancel/resume). |
| F3.5 approval & replan UI                    | `7c1432e` | `GET /api/v1/runs?cardId=`; client `runs-api.ts` + `RunsPanel.tsx` on the card screen (run list + state badges, new-run form, plan revision display, Approve / Reject (replan) / Reject & terminate, local-only flag, question answer field, Resume, Cancel, terminal hints, provider-failure reason inline); Board wiring (event-driven `refreshTick`); E2E story.                                                                                                                                                                                                                                                                                                          |

## M0-03 acceptance criteria → evidence

Development plan line: _"Configure LiteLLM and run plan approval. Unsupported tool
calling, endpoint auth errors and forbidden reviewer routes are actionable. Replayed
mutations and approvals for old revisions do not start extra work."_
Evidence: _"Deterministic fake; one real Windows LiteLLM demonstration."_

### 1. Configure LiteLLM and run plan approval

- Configuration: `tests/integration/provider-settings-routes.test.ts` +
  `tests/unit/provider-settings.test.ts` (transport rules, credential handling,
  revisioned saves, replay/conflict/stale semantics).
- Plan approval flow end-to-end (HTTP): `tests/integration/run-routes.test.ts` —
  `POST /runs` (create) → `POST /runs/:id/plan` (planner flow against the fake;
  `plan-submitted` with a stored revision) → `POST /runs/:id/decisions`
  (`approve` freezes the revision and moves the run to `executing`; `reject` returns
  to `planning`; `reject-terminate` reaches `rejected`).
- Approval UI: `tests/unit/runs-panel.test.tsx` (decision controls per state, frozen
  badge, replan-after-reject with the updated expected version) and
  `tests/e2e/runs.spec.ts` (browser story up to the configured-endpoint precondition).
- Real endpoint: the manual demonstration procedure is recorded under
  "Real Windows LiteLLM demonstration" below (open operator step).

### 2. Unsupported tool calling / endpoint auth errors / forbidden reviewer routes are actionable

- **Unsupported tool calling:** the probe's `tool-calling` check plus the per-role
  gates — `tests/unit/provider-probe.test.ts` (fake `missingCapabilities` scenario:
  the check reports `unsupported`, dependent roles are gated `false` with a reason;
  a full report always contains all five checks). The role-gate vocabulary is
  fail-closed: every check must be `supported` AND the role's alias actually offered
  before a role is permitted.
- **Endpoint auth errors:** probe `authentication` check (fake `requireApiKey` vs
  wrong key → `unsupported` with an HTTP-401 detail); client `callRole` maps the
  upstream 401/403 to a typed 502 _without leaking the credential_
  (`tests/unit/provider-client.test.ts`); planner-level: wrong-key planning returns
  `provider-failed` with the run `failed` and the reason recorded on the transition
  event, credential absent from the response
  (`tests/integration/run-routes.test.ts` — "reports the wrong-key scenario as
  provider-failed"). Provider failures are reported separately from worker/reviewer
  findings (typed 502s vs content).
- **Forbidden reviewer routes:** local-only policy — client denies BEFORE any HTTP
  request (403; `tests/unit/provider-client.test.ts` asserts the endpoint was never
  contacted); route-level denial leaves the run untouched (still `draft`, version 1;
  `tests/integration/run-routes.test.ts` — "denies local-only plans BEFORE any state
  change"); probe role gates mark cloud aliases gated for local-only tasks.

### 3. Replayed mutations and approvals for old revisions do not start extra work

- **Replayed mutations:** `runIdempotent`/`runIdempotentAsync` ledger — identical
  intent + key returns the ORIGINAL result without re-applying
  (`tests/integration/run-idempotency.test.ts`: claim/apply/store, replay, conflicting
  reuse 409, in-progress 409, failed-apply releases the claim, key validation, JSON
  round-trip). Route-level replays: run create, plan, decision, question ask
  (`tests/integration/run-routes.test.ts` — e.g. the approve replay leaves the run
  version and decision count unchanged).
- **Approvals for old revisions:** every decision carries `expectedRunVersion`;
  stale values are typed 409s refused BEFORE anything is recorded (one transaction;
  `tests/integration/run-routes.test.ts` — "a stale decision is refused (409) and
  records nothing"); re-approving an already-frozen revision is a typed 409 conflict
  ("approvals are not repeatable"); plan/question mutations carry
  `expectedStateVersion` with the same stale-409 behavior.
- **Worker remains gated:** no worker-execution path exists before plan approval —
  the lifecycle table has no edge into `executing` except an approved decision (or a
  resolved question/command blocker), and the acceptance/command/worker orchestration
  that USES `executing` lands in F4/F5 (the decision APIs and state effects for those
  flows are implemented and covered at the orchestration level in
  `tests/unit/run-planner.test.ts`).

### F3 exit evidence (development plan line)

_"Fake exercises unavailable, wrong key, bad schema, missing capabilities, local-only
denial and provider-reported or missing usage. Version mismatch and duplicate decision
coverage demonstrates that the worker remains gated."_

| Fake scenario / criterion          | Exercised by                                                                                                                                                                                                                               |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| unavailable                        | probe reachability `unproven` on connection failure (`provider-probe.test.ts`); client typed 502 "endpoint unreachable" (`provider-client.test.ts`); planner fails the run on transport error (`run-planner.test.ts`).                     |
| wrong key                          | probe `authentication` unsupported; client 502 on 401 without credential leak; planner `provider-failed` run (`provider-probe.test.ts`, `provider-client.test.ts`, `run-routes.test.ts`).                                                  |
| bad schema                         | probe `structured-output` unsupported (fake `badSchema`); client 502 on non-JSON and schema-invalid bodies; planner fails the run on malformed/invalid plan JSON (`provider-client.test.ts`, `run-planner.test.ts`, `run-routes.test.ts`). |
| missing capabilities               | probe `tool-calling`/`structured-output` unsupported + role gates fail closed (`provider-probe.test.ts`).                                                                                                                                  |
| local-only denial                  | client 403 before HTTP; route 403 with the run untouched; probe gates (`provider-client.test.ts`, `run-routes.test.ts`).                                                                                                                   |
| usage reported / missing / invalid | client `usageStatus` recorded/missing/invalid — invalid usage is never returned as recordable data (`provider-client.test.ts`, `usage` validation tests).                                                                                  |
| version mismatch                   | stale `expectedStateVersion`/`expectedRunVersion` → typed 409, nothing recorded (`run-routes.test.ts`, `run-store.test.ts`).                                                                                                               |
| duplicate decision                 | ledger replays + frozen re-approval 409 (`run-idempotency.test.ts`, `run-routes.test.ts`).                                                                                                                                                 |

## UI evidence (F3.5)

- **Component tests** (`tests/unit/runs-panel.test.tsx`, 24 tests, jsdom): run list +
  creation; planner flow (submitted + provider-failed inline); local-only flag;
  approve/reject/reject-terminate; replan-after-reject with the updated expected
  version; plan display (steps, commands, frozen badge); question answer; cancel;
  resume (with/without resume reason); terminal states; render gate (detail matches
  selection); K2 busy-disable; K3 stale-list discard (separate generation counters);
  K4 same-key retry on failure; K8 error strip + inline load errors; A7 event-driven
  refetch; unreachable + non-JSON error handling; direct `runs-api` coverage (incl.
  the ask endpoint, which has no panel control yet — questions arrive server-side).
- **Browser E2E** (`tests/e2e/runs.spec.ts`): sign in → ensure the fixture project →
  create a card → create a run → Start planning with NO provider configured → typed
  409 precondition in the K8 strip with the run NOT consumed → cancel to terminal.
  Suite status: **11/11 chromium** (local); Firefox/WebKit run in the CI matrix
  (browsers not installed locally — same delegation as F2).
- **UI spike compliance:** the runs panel follows the recorded decisions
  (`docs/ui-spike-decisions.md`): K1 (board is the composition), K2 (busy-disable),
  K3 (generation guards), K4 (caller-owned idempotency keys), K5/K6 (semantic
  controls, keyboard-operable), K8 (errors in the strip, retry with the same key),
  K11 (card screen hosts the run panel), A1 (same-origin), A7 (event-driven refresh —
  the server stays the source of truth; no optimistic state).

## Gates at F3 HEAD (`7c1432e`)

- Unit + integration: **833/833 passing** (`npm run test:coverage`).
- Coverage: **98.45% statements / 95.86% branches / 100% functions / 98.45% lines**
  overall; the per-module 90/90 gate reports **zero violations** across all
  instrumented first-party production modules (63 source files).
- `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build`: OK.
- E2E (chromium): 11/11 (`npx playwright test --project=chromium`).
- Post-commit hook verification: typecheck/lint/format re-run clean after the
  pre-commit hook's eslint --fix + prettier pass.

## Real Windows LiteLLM demonstration (open — operator step)

The deterministic-fake half of M0-03 is complete (above). The remaining evidence item
is ONE real demonstration against a configured LiteLLM endpoint on Windows:

1. **Endpoint transport:** the settings validation requires https for non-loopback
   endpoints (no embedded credentials/query/fragment). The lab router at
   `http://ai-host1.lab.local:9810` is http and non-loopback, so use either an SSH
   tunnel (`ssh -L 9810:ai-host1.lab.local:9810 …` → `http://localhost:9810`, which
   the loopback rule permits) or an https reverse proxy in front of it.
2. **Credential:** export the LiteLLM key through the environment variable named by
   `LITELLM_KEY_ENV_NAME` (exported from `src/server/provider/settings.ts`; the value
   is never typed into settings, responses, or logs — GET exposes `hasApiKey` only).
3. **Configure:** sign in, then `PUT /api/v1/provider/settings` (session cookie +
   `x-csrf-token` double-submit + `idempotency-key` header, `expectedRevision: 0`
   for the first save) with the endpoint, default model, model list with
   local/cloud classifications and operator-confirmed local flags.
4. **Probe:** `POST /api/v1/provider/probe` (CSRF-gated) — all five checks must be
   `supported` and the dependent roles' gates `true` before permitting roles.
5. **Plan approval:** create a run (`POST /api/v1/runs`), run the planner flow
   (`POST /api/v1/runs/:id/plan` — the coordinator call goes to the real endpoint;
   usage is validated before recording), then approve (`POST /api/v1/runs/:id/decisions`,
   `kind: plan`, `decision: approve`, `expectedRunVersion`, `targetPlanRevision`) or
   drive the same flow through the runs panel UI. Capture: the probe report JSON, the
   stored plan revision, the decision record, and the run state transition.
6. **Failure actionability (same demonstration):** repeat step 5 with a wrong
   credential env value and confirm the run fails with the provider-failure reason
   (and the credential never appears in the response); confirm a local-only plan
   against a cloud-classified default is denied with 403 before any request.

Status: **outstanding** — requires the operator's LiteLLM instance and credential;
tracked in `docs/backlog.md` (V3).

## Known limits and documented deviations

- The probe route carries no idempotency key (stateless, read-only — recorded as a
  deviation in F3.2; repeated probes write nothing).
- The question-ASK endpoint has no panel control yet (questions arrive from the
  server side — planner question steps in F4+); the answer flow is in the UI.
- The planner's coordinator call does not consult a persisted probe gate (the probe
  is an on-demand diagnostic; F4's worker/reviewer role calls must consult the role
  gates before permitting those roles — tracked for F4).
- Provider settings/probe are API-only in F3 (the F3 line requires the approval &
  replan UI, which is delivered; a settings UI is not in the F3 scope).
- No demo-mode E2E (fake inside the E2E server) — the approval flow is covered by
  component + integration tests; the real-endpoint demonstration is the manual step
  above.
- Firefox/WebKit E2E runs in CI only (browsers not installed locally).

## Reproduce

```sh
npm ci
npm run lint && npm run format:check && npm run typecheck
npm run test:coverage        # 833/833, zero per-module coverage violations
npm run build
npx playwright test --project=chromium   # 11/11 (Firefox/WebKit: CI matrix)
```

Environment: Windows 11, Node v26.13.1, npm 11.20.0 (exact-pinned deps), node:sqlite
via `node:sqlite`; E2E against the compiled server (`npm run build && npm start`) with
a throwaway database provisioned by `tests/e2e/global-setup.ts`.
