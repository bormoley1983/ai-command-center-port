# Implementation backlog

The agreed scope is in the [specification](specification.md); the [port map](source-analysis/port-map.md) links responsibilities to upstream source. Items below are local planning items, not GitHub issues. Record implementation decisions and link issues as work begins. Follow the [source reuse plan](source-analysis/source-reuse.md) to select and attribute source material.

See the [implementation inventory and next work](dev/roadmap-checkpoint.md) for merged features, separate branches, release blockers and remaining MVP work. Checkboxes below track acceptance.

## Original app workflows

See the [29-workflow review](dev/original-app-parity.md) for user-visible gaps. The [delivery plan](dev/parity-delivery-plan.md) proposes these follow-ups against the existing milestones.

- [ ] **D1-D3** Connect provider setup, launch, review and verified outcome. Restore board triage, conversations and attachments. Start with D1a-D1c and track the D1d write gate separately. _S09 Providers / S10 Workspace / S12 Task: components and routes exist with unit/integration tests but no S09–S17 browser evidence at `f225da4` — see [audit](../acceptance/s09-s17-audit.md). Do not close on component/route presence alone._
- [ ] **D4-D5** Plan reusable agents, project handoffs, team choices and quota handling alongside S1, S2, S4 and S5.
- [ ] **D6-D7** Schedule archive and restore, usage drill-down, host recovery, input and preferences. _S09–S17 audit at `f225da4` (PR #61): S16 archive/restore has signed-in browser proof (tests/e2e/archive-restore.spec.ts: restore returns to same result page, retention-hold route, axe/keyboard at 1440/768/390/320) with coverage gate passing; S17 preferences now has signed-in browser proof (tests/e2e/preferences.spec.ts: persistence across reload/sign-in, duplicate-submit suppression, axe/keyboard at 1440/768/390/320) with coverage gate passing; S17 host controls + release history now has signed-in browser proof (tests/e2e/host-controls.spec.ts: R1-gated loopback/LAN-disabled status, disabled host actions with reasons, browser-only refresh, dated read-only releases, axe/keyboard at 1440/768/390/320) with coverage gate passing (all 300 modules >=90%), S09 provider browser proof was submitted in PR #66 but its independent review FAILED (empty-string override rejection, stale role-only probe, non-stateful E2E stub) — keep S09 open until remediation is re-reviewed, S15 agent catalogue is missing entirely, and no S09–S17 workflow is browser-verified from sign-in. See [S09–S17 audit](../acceptance/s09-s17-audit.md) and [implementation plan](dev/s09-s17-implementation-plan.md); first slice is the S11 Attention journey. Keep open until the browser gates in the plan pass._
- [ ] **D8** Record decisions on support records, project tools, device access, relay and legacy data before adding optional integrations. R1 covers authenticated LAN.

## Source reuse gates

- [x] **U1 Test assets:** adapt relevant upstream Modes, Approvals, CommandCenter and Routing cases into platform-independent tests with sanitized fixtures and source attribution; do not reuse the macOS-only verification script as CI. _(Done for F0: full 45-scenario triage recorded in docs/source-analysis/upstream-test-triage.md — the F0-portable upstream behavior (temp-dir fixture isolation) is hardened by the sanitized Git env (sanitizedGitEnv: allowlisted system vars, no inherited GIT_*/credential overrides, deterministic identity, null'd config, LC_ALL=C) and verified by the conflicting-variables test in tests/integration/fixture-harness.test.ts (fixture ops stay sandboxed; injected config/identity never reach Git; the other repo is untouched). The remaining 44 scenarios all require later features (F2–F6) and are moved to their owning milestones with explicit acceptance tests in the triage doc; the macOS-only microphone scenario stays rejected per U1. No upstream code is copied — behavioral adaptation only, Apache-2.0 reference at revision 91cad1c8f82579df35cc81f33a08ed49f6217dbd.)_
- [x] **U2 UI spike:** validate upstream board and retry interaction patterns during F0. Reuse suitable behavior and fixtures through the new same-origin UI, and document evidence and attribution. _(Decisions recorded in docs/ui-design/ui-spike-decisions.md against upstream Resources/Mobile @ 91cad1c; same-origin serving proven by src/server/static-assets.ts and the client shell prototype. Code-level board reuse lands with F2 under the recorded keep/adapt/reject decisions.)_
- [ ] **U3 Protocol and plan:** adapt source WritePlan schema, reviewer prompts and CLI event cases with explicit versioning; verify current CLI capabilities and retain provenance.
- [ ] **U4 Integration:** use installed Git worktrees and merge-file, and port source staged-merge and reservation test cases; test platform paths and rollback behavior.
- [ ] **U5 Attribution:** record source URL, revision and modifications for every copied or translated file, and retain applicable license notices.

## Optional local container flow

- [ ] **Docker Compose:** build and operate the current local app with persistent storage and loopback host publishing. Complete the [container acceptance checks](acceptance/container-acceptance.md), interactive account setup/reset, real provider connectivity, and independent review before claiming support. Containerized workspace execution remains outside this flow.

## M0 — First usable vertical slice

Use the [first deliverable pack](first-deliverable-pack/README.md) for the technical design, F0–F6 patch sequence and acceptance criteria. V1 maps to F0, V2 to F1/F2, V3 to F3, V4 to F3/F4, V5 to F5/F6 and V6 to F6, with command ownership beginning in F4.

- [ ] **UI1 Stylish usable interface:** replace the baseline/browser-styled presentation with a coherent responsive React design system covering sign-in, board, runs, command approvals, metrics and retention. Preserve server-authoritative behavior, accessibility and existing test contracts. Track implementation in [the stylish UI plan](dev/stylish-ui-plan.md); proposed design sheets and phased delivery are in [UI design specifications](ui-design/README.md). [UI-0](ui-design/ui-0-evidence.md) and [styling of existing screens](ui-design/first-run-evidence.md) landed. [UI-5 evidence](ui-design/ui-5-evidence.md) maps S01–S08 and embedded decisions to tests, measured browser zoom, sanitized captures and outstanding operator checks. The [combined verification](ui-design/ui-5-combined.md) covers focus recovery, retention sequencing, plan reflow and review fixes. Independent review passed on the follow-up. Keep UI1 open for hands-on keyboard and speech checks, slice merges and combined verification.
- [ ] **V1 Bootstrap:** select and document Node version, package manager, web/server frameworks and storage; create a reproducible developer setup and CI on Windows, Linux and macOS. _(Implementation done in F0 — Node pinned via .nvmrc + CI node-version-file, npm 11.20.0 exact-pinned + engine-strict, all direct dependencies exact-pinned, Fastify + React/Vite + node:sqlite decided in ADRs 0003/0004/0005, docs/dev/development.md setup, 3-platform CI with lint/typecheck/test/coverage/build/smoke/audit gates. Per the second review (item 14), V1 stays OPEN until an independent reviewer verifies the final commit against the single acceptance record: docs/acceptance/f0-acceptance-checklist.md.)_
- [x] **V1b Browser coverage instrumentation:** `src/client` is exercised by the Playwright E2E smoke suite and — since the F0 review-fix pass — instrumented for coverage: jsdom component tests (`tests/unit/client-app.test.tsx`) cover the App status polling and the main.tsx bootstrap (both files at 100% lines/branches), and vitest coverage includes `.tsx` with no `src/client` exclusion. Vitest browser mode turned out to be unnecessary for this. The built-client delivery path (proxy, SPA fallback, caching) stays with the Playwright E2E suite and `smoke:dist`.
- [ ] **V2 Core project and board:** provision and reset the local account; register Git and non-Git folders; persist the default area, cards, lifecycle and history; deliver an authenticated, responsive loopback UI.
- [ ] **V3 LiteLLM integration:** configure one separately managed endpoint and model with environment/external secrets; capability and availability reporting; deterministic test double. _(Implementation done in F3 — provider settings with transport validation + environment-only credential (`1df8699`); deterministic loopback LiteLLM fake + read-only capability probe (reachability/authentication/model-availability/tool-calling/structured-output, per-role gates) + pre-recording usage validation (`11852d0`); U3-adapted WritePlan plan schema + run lifecycle + durable run state (`cb07457`); role-call wiring (`callRole`, local-only denial before any HTTP) + planner flow + decision APIs with idempotency/expected-version gating (`9d789b8`); approval & replan UI (runs panel) (`7c1432e`). M0-03 exit evidence mapped test-by-test in docs/test-results/f3-provider-evidence.md — 833/833 tests, zero per-module coverage violations, E2E 11/11 chromium. [Real Windows LiteLLM planning evidence](test-results/f6/f6-6-ca-verified-m0-03-evidence.md) was added in F6-6. Verify the full V3 criteria on the release candidate.)_
- [ ] **V4 Plan and run:** coordinator proposes a plan and assignments; user approves; run one local worker with bounded tools, observable events and explicit access policy. _(Implementation merged in F4 (PR #14, `16cd236`) — branch `feat/f4-workspace-execution`: durable workspace foundation + run-bound reservations, live baseline snapshots (capture/materialize/compare), the path-identity guard (M0-05), bounded file tools + the process-start command gate (M0-04), immutable proposals + observed checks, and the command approval/execution orchestration (F4.6a) + routes (F4.6d). M0-04/M0-05 acceptance evidence mapped test-by-test in docs/f4-workspace-evidence.md. **Still OPEN:** the `applying → accepted` completion (patch application through the journal) — that is F6, NOT F4. The explicit command UI (F4.7a: `CommandApprovals` + `PendingExecution`) and the worker/review loop (F4.6b/c: the command-approval worker step, proposal submission, review and analysis-only acceptance, plus the worker + proposal-detail routes) are BUILT — evidence in docs/f4-workspace-evidence.md. (UI-initiated recovery is a recorded limitation — recovery is worker-driver-initiated — not an F4 deliverable.)_
- [ ] **V5 Review and outcome:** independently review each candidate proposal, preserve history, implement bounded correction and permitted fallback, and bind user acceptance to the reviewed revision. Provide task/project/global metrics, flow issues, retention/deletion and the local progress log. _(Implementation done in F5 — merged via PR #19 (`725c6f1`): service-owned verified read-only reviewer (F5-1), bounded correction cycles with cap decisions (F5-2), reviewer outage/retry/fallback (F5-3), metrics + flow issues (F5-4), retention/deletion (F5-5), progress log (F5-6) and integration evidence (F5-7); every slice REVIEW_PASSED and the final full-head independent verdict REVIEW_PASSED (round 3). **Still OPEN — four owner-approved deferred follow-ups (TechLead "proceed" 2026-12-17):** (1) provider-backed full-lifecycle browser evidence for correction/outage/fallback/cancellation/restart (the e2e environment is deliberately provider-less; a fake-provider e2e environment is a deferred scope expansion); (2) the M0-06 browser/usable-UI triggering path (requires (1)); (3) the M0-10 inclusive usage projection — the projection remains reviewer-invocation-centric for F5 (explicit accepted gap; worker usage persistence landed, migration v32); (4) keyboard-only cycle-cap consent now has [browser coverage](../tests/e2e/review-acceptance.spec.ts) from sign-in through persisted acceptance, pending independent review. Qualification carried: the junction/filesystem-timing explanation and the macOS-cancellation causes remain UNVERIFIED. V5 stays open until these are dispositioned and the acceptance criteria are verified.)_
- [ ] **V6 Recovery and verification:** checkpoint and safely resume; pause ambiguous side effects. Add end-to-end vertical-slice tests and document known limits. Do not expose unrestricted or LAN execution until its security work is complete.
  - F6 implementation merged in PR #25. See the [open acceptance evidence](test-results/f6/f6-6-candidate-evidence.md).

## Source-informed acceptance tasks

The [current-surface styling pass](ui-design/first-run-evidence.md) covers the existing app, including narrow stacked Metrics records. The 84-test Windows browser run passed. The styling acceptance matrix and independent review remain open.

These refine the milestones below; see [source comparison](source-analysis/source-comparison.md) for evidence, constraints and tests.

- [ ] **P1 Write planning and reservations (V4 initially conservative; A4/S2 before parallel writes):** structured paths, operations, dependencies and shared verification resources; canonical validation, overlap/queue/replan and stale-plan handling. Test conflicting and disjoint work and dependency cycles.
- [ ] **P2 Integration safety (V5/V6 then A5):** capture eligible live files, compare base/current/proposed, validate path identity and journal application and guarded rollback. Re-review and reapprove resolved proposals. Test concurrent edits and incomplete rollback.
- [ ] **P3 Effective access (V4/S1):** separate scope, approvals and actual containment; enforce non-escalation across delegation, handoff, retry and recovery. Test unsupported capabilities and unrestricted labeling.
- [ ] **P4 Review and waiting states (V5):** independent read-only reviewer by default, evidence/checks/limitations, durable questions and approvals, bounded review cycles and user acceptance. _(F5 acceptance criterion — F4 review remediation: F5 must verify the REVIEWER INVOCATION and its INDEPENDENCE from the worker before a review can advance a run toward acceptance. The current F4 review endpoint (`POST /api/v1/runs/:id/review`, the F4.6b worker-loop review step) accepts caller-supplied reviewer name/outcome/findings and does NOT verify a reviewer invocation or independence from the worker — an authenticated caller can submit an unverified "approved" review and reach acceptance. F4's endpoint is the worker-loop review-cycle mechanism, NOT the independent review, and must not be treated as fulfilling the independent-review requirement; F5 ownership does not remove that current limitation. Recorded in docs/f4-workspace-evidence.md (Known limits). F5 shipped the service-owned verified reviewer (F5-1; PR #19 merged) — the F4 worker-loop endpoint limitation stands as recorded there until a later milestone re-scores it.)_
- [ ] **P5 Process ownership and recovery (V6/S5):** durable intent and gated child launch, platform-specific identity and orphan reconciliation, no replay when outcome is ambiguous. Fault-inject each crash boundary.
- [ ] **P6 Provider environment (V3/A1):** minimal per-adapter environment and credential isolation, independently optional providers, explicit capability/auth failures. Test that secrets do not leak to unrelated children or logs.

## M1 — Agent and project capability

See the [second deliverable pack](second-deliverable-pack/README.md) for M1 scope, M0 dependency gates, patch order and acceptance evidence.

- [ ] **A1 CLI adapters:** optional Codex and Claude integrations with availability, version, existing auth, event handling, cancellation and error tests.
- [ ] **A2 Project onboarding:** clone repositories using local Git credentials; handle failures and avoid leaking secrets.
- [ ] **A3 Source-style board:** complete projects, areas, stages, cards, agent status and run history; inventory source behavior.
- [ ] **A4 Team orchestration:** parallel/delegated agents with coordinator autonomy within limits; per-agent Git worktrees or staged copies, locks and shared progress.
- [ ] **A5 Review and merge:** agent conflict resolution with user review, configurable cycles, and user final acceptance.

## Proposed work after M1-6

See the [overall development plan](dev/overall-development-plan.md) for current status, implementation order and acceptance references.

The [post-M1 design](post-m1-design/README.md) and [ordered PR queue](post-m1-design/delivery.md) describe the work below. Check a row when the linked user tests pass on the integrated revision. The release requirements below still apply.

- [ ] **H0-H4** Reconcile the actual candidate and the M0, M1a and M1b decisions, including each disabled mode and unresolved independent finding.
- [ ] **P02/P03 modes** Add the [Manual/YOLO switch](post-m1-design/start-mode.md) with Start and Proceed on eligible cards and a deliberate queue-entry trigger in YOLO. Run the ten mode cases before enabling automatic starts.
- [ ] **P01-P04** Deliver browser setup and probe, one launch per intent, service-owned execution and ordinary review through analysis acceptance. Test with both CLIs disabled.
- [ ] **P05-P06** Prove production workspace operations on each supported target, then close the reviewed-write, conflict and restart journeys. Keep production writes disabled pending proof.
- [ ] **P07-P09** Deliver cross-project attention, task history, drafts, pending questions and coordinator recovery. Reconcile M1-3 state with the proposed board.
- [ ] **D3-D7** Schedule remaining document, agent, team, history, settings and input gaps by dependency. Apply M2 and M3 gates to each affected screen.
- [ ] **D8** Record decisions for W09, W23 and W27-W29 separately. Keep authenticated HTTPS LAN and offline verification in the release matrix.

## M2 — Safety and routing

- [ ] **S1 Access policies:** inventory upstream access and approvals; implement project defaults and task overrides with effective protections displayed.
- [ ] **S2 OS isolation:** select and test platform containment and process cleanup. No silent downgrade; explicitly enabled unrestricted mode is labeled.
- [ ] **S3 Git permissions:** configure branch, commit and push per project/task; approve each push by default, with explicit automatic option.
- [ ] **S4 Routing and assistance:** local worker, cloud reviewer and assisted presets; project/task configuration, opt-in fallback, stuck detection and bounded cloud-to-local handoff.
- [ ] **S5 Limits and recovery:** enforce applicable runtime and agent count, with local model runtime/usage unlimited by default; pause on applicable limits, reconcile interrupted side effects, and track usage when available.

## M3 — Connectivity, data and release

- [ ] **R1 LAN:** explicit enablement, authentication, HTTPS with user-supplied and app-generated certificates, origin/host protections and documented trust setup.
- [ ] **R2 Privacy:** extend and verify M0 retention, deletion and redaction across the later CLI, LAN and integration surfaces.
- [ ] **R3 Offline:** local tasks operate without internet when local LiteLLM/model are available; no silent cloud fallback.
- [ ] **R4 Release:** platform packaging and launcher before public release; complete platform, security, interoperability and recovery test matrix and known limitations.

## Later

Workspace import; existing PWA/relay compatibility; headless deployment; external plugins/integrations; in-app credentials and OS secret-store UI; richer routing rules; configurable tracked progress log; desktop/external notifications; additional languages; optional direct llama.cpp integration. Reprioritize based on use and record scope changes.

**Tooling follow-up (F0):** Vitest 5 is in [package.json](../package.json). Verify the full three-platform suite and coverage reports before closing the migration.

**Migration downgrades (from the F0 review):** the original ADR 0003 criteria listed "forward and backward migrations"; F0 implemented forward-only immutable versions (every change is a new migration). Add downgrade support only if F1+ needs it — revisit when the first schema change beyond the baseline arrives.

## Development status and documentation organization

F0?F6 merged through [#31](https://github.com/bormoley1983/ai-command-center-port/pull/31). M1-0 merged in #32. The provider contract and Codex adapter are on develop. See [development status](dev/status.md) for the checkpoint, evidence and archive policy. The [board cleanup plan](dev/board-cleanup.md) records the earlier sequence.

- [ ] **H0-H4 (2027-01-02):** Integrated-acceptance evidence started on branch feat/h0h4-integrated-acceptance — automated H0 migration-order/offline-gating test + report-only live-operator probe + R3 offline software gate PASS (see docs/test-results/h0h4-integrated-acceptance.md). Live SSH/HTTPS clone, installed-auth CLI smoke, physical offline rehearsal and live team conflict correction remain PENDING (no authorized remote / pinned Codex mismatch) — do not close H0-H4 or M1-A03/A09 until operator evidence lands.
