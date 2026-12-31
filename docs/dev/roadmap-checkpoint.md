# Development checkpoint and next work

Reviewed 26 December 2026 against [develop at de8f29a](https://github.com/bormoley1983/ai-command-center-port/tree/de8f29a77776998f7d4117a49ff228f59adb447e) and [open PR #33 at 1c04c0d](https://github.com/bormoley1983/ai-command-center-port/pull/33). The PR includes **M1-6 evidence** for candidate [08cfdf4](https://github.com/bormoley1983/ai-command-center-port/blob/08cfdf46e34d06d4907b0b8978bc2c41ed92c1f4/docs/second-deliverable-pack/tasks/m1-5-two-worker-demo.md). The [first](../first-deliverable-pack/README.md) and [second](../second-deliverable-pack/README.md) packs cover M0 and M1 respectively. This snapshot supplements the [backlog](../backlog.md) and [M1 readiness map](../second-deliverable-pack/m1-0/readiness.md).

**Update at [#33 9a76f93](https://github.com/bormoley1983/ai-command-center-port/blob/9a76f9397bc8218b6e3cd6cffc9a8c28b760973d/docs/dev/m1-6-release-evidence.md).** The revised evidence records a no-go for M1a and for production M1b. The installed Codex probe reported an incompatible version. The smoke script now isolates its database per child. Windows Test passed on the follow-up run while other platform checks were pending at inspection. The browser tree and production apply selector are unchanged. Earlier check results below refer to their pinned revisions. See the [original app comparison](original-app-parity.md) and [workflow delivery plan](parity-delivery-plan.md).

**M0, M1a and M1b all have open release gates.** The largest risk to the first usable Windows workflow is applying an accepted edit to the original workspace. The two-worker demonstration applied the reviewed edits through a test path. The [production selector](https://github.com/bormoley1983/ai-command-center-port/blob/1c04c0d6e96920c0d0266681345426b382a47341/src/server/workspace/apply.ts#L143) returns null. This affects single-worker and combined proposals. Keep production mutation disabled until [ADR 0014](../decisions/0014-f6-os-primitive-selection-and-proof.md) is satisfied.

**After merge.** [PR #33](https://github.com/bormoley1983/ai-command-center-port/pull/33) landed on develop as 1d60f11. The [current delivery queue](../post-m1-design/delivery.md) covers the remaining prerequisites and supersedes the sequencing below. The tables preserve the original review snapshots.

## Implementation inventory

Checked rows mean the named implementation landed on develop. Backlog checkboxes track acceptance, including evidence and independent review. Branch-only work can still change or be lost during integration.

- [x] F0 / V1, V1b — service, browser, storage, migrations, tooling and CI. Verify the [bootstrap checklist](../acceptance/f0-acceptance-checklist.md) independently before closing V1.
- [x] F1–F2 / V2 — local account and reset, project registration, default board, cards, lifecycle and history.
- [x] F3–F4 / V3–V4 — LiteLLM configuration, planning, approval, single-worker execution, reservations, bounded tools and proposals. [Real Windows plan approval](../test-results/f6/f6-6-ca-verified-m0-03-evidence.md) supersedes the old V3 demo reminder.
- [x] F5 / V5 — reviewer, correction limits, fallback, metrics, retention and progress log. Reconcile the four [V5 follow-ups](../backlog.md#m0--first-usable-vertical-slice) covering provider lifecycle, browser triggering, usage across roles and keyboard consent.
- [x] F6 / V6 — intent, preflight, guarded apply and rollback implementation, conflict proposals, reconciliation, recovery UI and evidence. [#25](https://github.com/bormoley1983/ai-command-center-port/pull/25) and [#31](https://github.com/bormoley1983/ai-command-center-port/pull/31) merged. Production apply and recovery acceptance remain open.
- [x] M1-0 contracts and handoff ([#32](https://github.com/bormoley1983/ai-command-center-port/pull/32)), M1-1a shared provider contract and M1-1b Codex adapter code on develop. The [Codex task](../second-deliverable-pack/tasks/m1-1b-codex.md) still records the M1-1b.3 workspace-read limitation.
- [x] U1 F0 test triage, U2 UI spike, UI baseline and restyling of existing screens ([#29](https://github.com/bormoley1983/ai-command-center-port/pull/29), [#30](https://github.com/bormoley1983/ai-command-center-port/pull/30)). Verify remaining state fixtures, responsive keyboard flows and [UI-5 review](../ui-design/delivery.md) for UI1.
- [x] Optional Compose build, loopback and database persistence smoke on Windows with Linux containers. [Interactive reset, real provider and review](../acceptance/container-acceptance.md) remain open.

## Second pack and PR #33

| Item | Evidence at the checkpoint | Remaining work |
| --- | --- | --- |
| A1 / M1-1a–c | Contract and Codex present. [Claude at 4e79fdd](https://github.com/bormoley1983/ai-command-center-port/tree/4e79fddbf5b00a36ae79643416cb19dac8c378ec/src/server/provider/cli) is fixture-only with live transport gated, absent from #33. | Integrate the adapter and prove permitted reads and lifecycle behavior for each enabled CLI using installed authentication. Test missing/incompatible providers and local-only refusal. |
| A2 / M1-2 | Clone service at ba21f1a in a local worktree, absent from #33. | Bring the reviewed work onto develop. Verify UI through registration, credential handling, cancellation, restart and live SSH/HTTPS. |
| A3 / M1-3 | Area migration, routes and board UI at bb3252e in a local worktree, absent from #33. | Verify seeded M0 upgrade, movement during approval, history after restart, keyboard focus and reconnect. |
| A4 / M1-4 | [Team scheduler and store](https://github.com/bormoley1983/ai-command-center-port/tree/1c04c0d6e96920c0d0266681345426b382a47341/src/server/team) in #33. Local M1-4 tip 6993fdb differs. | Reconcile the two versions. Prove real contention with a separate M0 writer, dependency ordering, limits, cancellation and restart under uncertain ownership. |
| A5 / M1-5 | [Combined proposal and review](https://github.com/bormoley1983/ai-command-center-port/tree/1c04c0d6e96920c0d0266681345426b382a47341/src/server/integration) in #33. Windows live demo recorded interruption, conflict, separate review and stale digest refusal. | Exercise production apply, intervening edits, rollback and child attribution through the app. Verify the browser exposes the team workflow. |
| M1-6 | [Evidence draft](https://github.com/bormoley1983/ai-command-center-port/blob/1c04c0d6e96920c0d0266681345426b382a47341/docs/dev/m1-6-release-evidence.md) on #33. | Rebuild the evidence on one integrated revision and obtain independent review. M1a requires full M0 acceptance and all onboarding features. M1b also requires M1a and the supported two-worker workflow. |

Local clone and board hashes identify inspected worktrees. Publish those revisions or their reviewed successors before relying on them for handoff.

### Corrections needed before sign-off

- **M1-A01–A04.** The [acceptance matrix](../second-deliverable-pack/development-plan.md#acceptance-cases) requires provider failures, broken CLI streams and duplicate decisions, real clone and an in-flight board upgrade. Generic probe, retry, migration and board persistence checks do not cover those cases. The PR tree lacks the Claude implementation, clone service and board-area migration. Recheck all three on the combined tree.
- **M1-A05–A09.** Separate team scheduler evidence from F6 reconciliation tests. Repeat the Windows demonstration using the [recorded script](https://github.com/bormoley1983/ai-command-center-port/blob/1c04c0d6e96920c0d0266681345426b382a47341/docs/second-deliverable-pack/tasks/m1-5-two-worker-demo.md) at `scripts/live-two-worker-demo/run-live-demo.ts`. The exact-byte result used `legacyOnly`. Run the complete local-only single-worker regression with both CLI adapters disabled, including rejection, restart, audit and retention.
- **Candidate checks.** At 08cfdf4 the developer recorded 3,642 passes, 32 skips, 97.13% lines and 93.42% branches on Windows, with 202 modules passing the gate. At 1c04c0d [Windows Test failed](https://github.com/bormoley1983/ai-command-center-port/actions/runs/51896728513/job/160450558708) and macOS was pending at inspection. Verify the final matrix and reconcile the macOS tests-only job with global and per-module coverage requirements. Prior review receipts cover earlier revisions.

## Remaining first-pack acceptance

Use the [M0 matrix](../first-deliverable-pack/development-plan.md#acceptance-matrix), [candidate record](../test-results/f6/f6-6-candidate-evidence.md) and [later evidence](../test-results/f6/f6-6-closeout-followups.md) together. PR #31 merged after that record.

| Cases | What remains to show or decide |
| --- | --- |
| M0-01–05 | Preserve bootstrap/reset, Git and plain-folder, real planning, command consent and path-identity results. Pin the fresh install and OS-specific capability cases to the release candidate, including explicit pauses for unavailable modes. |
| M0-06–08 | Finish live correction through acceptance. Compare browser-approved bytes on Git and plain folders using the production backend. Retain the [rollback report](../test-results/f6/f6-6-m0-08-recovered-path-report.json) and show seeded per-path recovery in the browser. |
| M0-09–10 | Crash classification and journal reopen are recorded. Real crash continuation remains unproven. Dashboard and file-level restore/deletion evidence exists. Record the disposition of product restore and usage across roles under [ADR 0020](../decisions/0020-f6-5-acceptance-scope-decision.md) and the agreed scope. |
| M0-11 | Run the [offline Windows checklist](../test-results/f6/f6-6-m0-11-checklist.md) with internet disconnected and a genuinely local model, including restart, acceptance and deferred keyboard checks. Operator attestation is outstanding. |

## Remaining MVP after the two packs

The [specification](../specification.md) and [pack roadmap](../second-deliverable-pack/alignment-and-roadmap.md) extend through M3. All nine M2/M3 backlog items are open. “Unstarted” below refers to the remaining user workflow for which this review found no implementation in develop or #33.

| Item | Existing work | Next implementation or verification |
| --- | --- | --- |
| S1 Access | Scope checks and explicit approvals | Selectable access modes, project defaults, task overrides and display of effective authority through delegation. |
| S2 Isolation | Capability probes, process guards and disabled unsupported modes | Prove containment and descendant cleanup per OS. Test consent for any supported unrestricted mode and refusal on capability loss. |
| S3 Git permissions | Workspace and proposal handling | **Unstarted** project/task branch, commit and push controls, with approval by default and explicit automatic push. |
| S4 Routing | Local-only checks, role selection and reviewer fallback | **Unstarted** assisted workflow with configurable stuck detection, disclosure, opt-in cloud handoff and bounded return to the local worker. |
| S5 Limits | Recovery, retries and team scheduling | Project/task runtime and concurrency limits, pause/extend, usage and restart accounting. Keep local usage unlimited by default. |
| R1 LAN | Authenticated loopback app | **Unstarted** opt-in HTTPS LAN listener, supplied/generated certificates, trust lifecycle and host/origin tests. |
| R2 Privacy | Redaction and retention/deletion infrastructure | Extend deletion, redaction and retention tests across CLI, child, combined proposal and LAN data. Verify project controls and conversation history. |
| R3 Offline | Local routing and deterministic fixtures | Verify local operation without internet, visible network-dependent failures and zero silent fallback. Reuse M0-11, then repeat across M1. |
| R4 Release | Build, CI, container smoke and backup interchange | **Unstarted** public packages and launcher. Validate install, upgrade, recovery, interoperability and published limitations across supported platforms. |

Keep U3–U5 and P1–P6 with their feature owners. Check protocol fixtures, Git composition scenarios and attribution against [upstream triage](../source-analysis/upstream-test-triage.md) and the [reuse plan](../source-analysis/source-reuse.md). Browser coverage instrumentation and Vitest 5 are present. Verify the tooling upgrade against the CI matrix. Downgrades remain a separate decision.

[Later scope](../backlog.md#later) includes import, phone PWA/relay, headless deployment, plugins, credential management UI, richer routing, configurable progress-log tracking, notifications, languages and possible direct model integration. These are outside the MVP release gates.

## Recommended order

1. **Assemble one candidate.** Account for changes unique to each branch before closing #33. Preserve clone migrations 38–45, board 46 and team/integration 47–69 in the shared [registry](https://github.com/bormoley1983/ai-command-center-port/blob/1c04c0d6e96920c0d0266681345426b382a47341/src/server/db/migrations-baseline.ts). The clone and board registrations are missing from #33. Test fresh install and upgrades from develop and each intermediate schema. Verify each feature through the browser and API.
2. **Prioritize Windows production apply.** Prove ADR 0014 obligations with failure and recovery tests before enabling writes. Run M0-06/07/11 and M1-A07/08 on that path. If proof remains unavailable, keep the release blocked and document the demo limitation.
3. **Close M1a, then M1b.** Repair CI, regenerate M0 and M1 evidence on the same candidate, verify enabled provider versions, and obtain independent review. Record distinct decisions for single-worker and team operation.
4. **Prepare the third pack around S1/S2/S5.** Define testable policy, containment and budget decisions first. Build S3 and S4 against those limits. Start R2/R3 regression cases as each surface lands, then deliver R1 and complete R4. This is proposed sequencing subject to owner prioritization.
