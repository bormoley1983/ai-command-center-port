# Board cleanup plan

Status: proposed execution plan for closing pending backlog work.
Snapshot: 2026-12-18.

This plan closes every unchecked item in [the implementation backlog](../backlog.md).
It does not convert existing implementation, a passing branch, or an open PR into a
completion claim. Each item is complete only when its own acceptance evidence,
independent review and merged-commit gate are satisfied.

## Board state at the December 18 snapshot

The board is already past the implementation baseline for F0-F5:

- F0-F5 are implemented and merged.
- **Done.** PR #25 merged F6 integration and recovery, including the baseline and fixtures.
- PR #27 contains documentation cleanup, including the active-versus-archived
  document rules.
- V1 independent verification, the F3 real Windows LiteLLM demonstration,
  the four V5 deferred follow-ups, and F6/M0 recovery evidence remain open.

The backlog is not one implementation queue. It contains:

- M0 acceptance gates.
- F6 implementation gates.
- Deferred source-reuse and container work.
- M1-M3 feature milestones.
- Later roadmap work.
- Tooling and migration follow-ups.
- Immediate UI modernization work.

## Closure rules

1. Start each implementation patch from the current `origin/develop`.
2. Update the applicable specification or ADR before changing a material contract.
3. Begin behavior changes with acceptance-derived red tests.
4. Use one implementation branch/PR per independently reviewable milestone slice.
5. Record exact SHAs, commands, platform reports, coverage and capability limits.
6. Never mark a backlog checkbox until the implementation and evidence are merged.
7. Move only completed task logs and delivery handoffs to `docs/dev/done/`.
8. Keep plans, specifications, open acceptance records and source-reuse evidence
   in their durable active locations.
9. If independent review is unavailable, mark the task awaiting review and leave
   its backlog checkbox open.

## Work packages

### BC-0: Deliver the stylish UI as an immediate quality track

Follow [the stylish UI plan](stylish-ui-plan.md) as a separate delivery track:

| Slice | Scope                                                             | Evidence                                                                               |
| ----- | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| UI-0  | Baseline captures, token system and visual contract               | 1440/768/390 inventories and accessibility contract                                    |
| UI-1  | App shell, login and shared CSS foundations                       | Existing session tests plus visual and keyboard evidence                               |
| UI-2  | Board/project/card experience                                     | Existing board E2E/jsdom behavior remains green                                        |
| UI-3  | Existing F4/F5 run, plan, command and cycle-cap approval surfaces | Existing run/command/cycle tests remain green; F6-only recovery surfaces wait for F6-0 |
| UI-4  | Metrics/retention experience                                      | Existing dashboard/retention tests remain green                                        |
| UI-5  | Visual/accessibility QA                                           | Viewport, keyboard, screenshot and build evidence                                      |

The UI work can start and merge before F6/M1 work if shared CSS boundaries
are owned and no server behavior is changed. It must not hide an unresolved
security or approval state. Close each UI slice through its own PR; close
backlog item UI1 only after UI-0 through UI-5 are merged and independently
reviewed.

### BC-1: Close M0 and F6

PR prerequisites:

- **Done.** PR #27 merged the documentation rules and PR #25 merged the F6 implementation. See the [task records](status.md#completed-implementation-tasks).

Deliver separately reviewable F6 slices:

| Backlog scope | Work package                              | Evidence                                                                                           |
| ------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------- |
| V6, P2, P5    | F6-1 journal, authorization and preflight | Durable intent, exact revision/decision binding, reservation and preflight with no original writes |
| V6, P1, P2    | F6-2 guarded application and rollback     | Exact bytes/modes, per-path checkpoints, reverse rollback and uncertain-path reporting             |
| V6, P2        | F6-3 conflict and resolution proposals    | New immutable proposal, re-review and re-acceptance for changed base or bytes                      |
| V6, P3, P5    | F6-4 process and operation reconciliation | Real restart/crash boundaries, ownership proof and no duplicate replay                             |
| V6            | F6-5 recovery UI and runbook              | Authenticated recovery views, runbook and safe reservation release                                 |
| V1-V6, P1-P6  | F6-6 M0 integration and release evidence  | M0-01 through M0-11 matrix, three-platform CI, Windows offline demo and independent review         |

Required closing outputs:

- F6-0 is merged and recorded on `develop`.
- F6-1 through F6-6 close with separate PRs and review receipts.
- M0-01 through M0-11 each have a revision-pinned evidence entry.
- V4 and V6 are marked complete only after F6 application/recovery evidence exists.
- P2 and P5 are marked complete only after F6 evidence is merged.
- P3 is re-scored against F6 and remains open if any required containment mode is unproved.

### BC-2: Close remaining M0 evidence

| Backlog scope     | Work package                                      | Evidence                                                                                                                                               |
| ----------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V1                | Independent F0 verification                       | Independent reviewer verifies the pinned final commit against `docs/f0-acceptance-checklist.md`                                                        |
| V3, P6            | Real Windows LiteLLM demonstration                | Genuine configured endpoint/model, credential isolation, capability evidence and operator transcript                                                   |
| V5/P4 follow-up 1 | Provider-backed review lifecycle browser evidence | Correction, outage, fallback, cancellation and restart using a provider-faking browser environment                                                     |
| V5/P4 follow-up 2 | M0-06 usable browser triggering path              | Browser can exercise the complete M0-06 review/correction flow                                                                                         |
| V5/P4 follow-up 3 | Inclusive usage projection                        | Task/project/global totals include worker and reviewer usage without double counting                                                                   |
| V5/P4 follow-up 4 | Cycle-cap consent keyboard browser test           | Keyboard-operable consent flow verified in Playwright                                                                                                  |
| V2                | Core project and board closeout                   | Pin F1/F2 merged evidence for account setup/reset, Git/non-Git registration, persisted area/cards/history and responsive loopback UI; close M0-02 gaps |

These entries do not alter F5's implementation verdict. They close deferred
acceptance follow-ups and should update V5/P4 only after the evidence is merged.

The F4/F5 qualification items also require disposition:

- Junction and filesystem-timing behavior.
- macOS cancellation causes.
- The F4 caller-supplied review limitation remains separated from F5's
  service-owned review and must not be silently treated as verified evidence.

### BC-3: Close source reuse gates

| Backlog scope | Work package                    | Evidence                                                                                              |
| ------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| U3            | Reconcile protocol and plan     | Versioned WritePlan schema, reviewer prompts and CLI event fixtures with pinned provenance            |
| U4            | Complete integration provenance | Git worktree, merge-file, staged-change, reservation and rollback fixtures; platform results          |
| U5            | Complete attribution inventory  | Source URL, revision and modifications for every adapted file; applicable Apache-2.0 notices retained |

U3 should be completed before M1 CLI adapters. U4 should close through F6 and M1
integration evidence rather than by maintaining a duplicate open test backlog.
U5 is a release gate, not a one-time prose edit.

### BC-4: Close Docker Compose

Deliver Docker work as a separate optional-flow PR.

Acceptance work:

- Persistent storage and loopback-only host publishing.
- Interactive account setup/reset.
- Real provider connectivity plus deterministic fake coverage.
- Containerized workspace execution remains explicitly out of scope.
- Backup/restore, startup, credentials reset and retention entry points.
- Independent review and documented support/limitations.

Mark the Docker checkbox only after `docs/container-acceptance.md` is fully
satisfied and the independent verdict is recorded.

### BC-5: Close M1

Complete M1 through the existing task sequence:

1. M1-0 contract and fixture refresh.
2. M1-1a shared CLI/provider contract.
3. M1-1b Codex and M1-1c Claude independently.
4. M1-2 clone onboarding.
5. M1-3 source-style board/storage.
6. M1-4 team scheduling and bounded execution.
7. M1-5 combined review and guarded apply.
8. M1-6 M1a/M1b release evidence.

Backlog mapping:

- A1 is complete after M1-1b and M1-1c pass their own independent reviews.
- A2 closes with M1-2.
- A3 closes with M1-3.
- A4 closes with M1-4, no dependent writer before M1-5 and required S1/S2/S5
  safeguards are available.
- A5 closes with M1-5 exact aggregate digest, review and apply evidence.

M1-4 and M1-5 are not complete from fake-only or read-only modes. Windows
two-worker behavior remains required for the M1b write claim.

### BC-6: Close M2

Deliver the safety milestones through the existing S IDs:

| Backlog scope | Work package                     | Evidence                                                                                |
| ------------- | -------------------------------- | --------------------------------------------------------------------------------------- |
| S1            | Effective access policies        | Project defaults, task overrides, no escalation, displayed effective protections        |
| S2            | OS isolation and process cleanup | Platform-proof matrix, no silent downgrade, explicit unrestricted opt-in                |
| S3            | Git permissions                  | Branch/commit/push policy and default user approval                                     |
| S4            | Routing and assistance           | Local/cloud route policy, fallback, stuck detection and bounded handoff                 |
| S5            | Runtime limits and recovery      | Agent/runtime limits, local-model defaults, interrupted-effect reconciliation and usage |

S1/S2/S5 are prerequisites for M1 team execution and must not remain deferred
behind later M2 work.

### BC-7: Close M3

| Backlog scope | Work package | Evidence                                                                               |
| ------------- | ------------ | -------------------------------------------------------------------------------------- |
| R1            | LAN          | Explicit enablement, authentication, HTTPS, origin/host protections and trust setup    |
| R2            | Privacy      | Retention/deletion/redaction verified across CLI, LAN and integrations                 |
| R3            | Offline      | Local LiteLLM/model workflow with no silent cloud fallback                             |
| R4            | Release      | Platform packages, launchers and complete OS/security/interoperability/recovery matrix |

R4 is the final release gate and must consume merged M0, M1 and applicable M2
evidence rather than introduce a parallel acceptance definition.

### BC-8: Close roadmap and tooling follow-ups

The roadmap items need separate disposition before they become backlog entries:

- Workspace import.
- Existing PWA/relay compatibility.
- Headless deployment.
- External plugins/integrations.
- In-app credentials and OS secret-store UI.
- Richer routing rules.
- Configurable tracked progress log.
- Desktop/external notifications.
- Additional languages.
- Optional direct llama.cpp integration.

For each item, the cleanup board must choose one of:

1. Accepted and implementable in a named M0-M3 or later task.
2. Explicitly deferred with owner, prerequisite and replacement scope.
3. Rejected with rationale and updated scope documentation.

Do not leave an open-ended roadmap item as an implicit acceptance gate.

Complete the Vitest major migration separately from feature work. It requires
the full suite green on Windows, Linux and macOS plus the documented migration
and dependency results.

Revisit migration downgrade support only if a future schema change requires
backward migrations. Do not implement speculative rollback support as a cleanup
task.

## Proposed sequence and merge updates

1. **Done.** PR #27 merged the documentation cleanup.
2. **Done.** UI-0 baseline merged in #29. PR #30 applied the UI design across existing surfaces.
3. UI-2 through UI-4 - board, existing F4/F5 run/approval and metrics/retention surfaces.
4. **Done.** PR #25 merged F6 integration and recovery.
5. UI-3 follow-up - freeze and style F6 recovery surfaces.
6. UI-5 - visual/accessibility QA and independent review.
7. **Done.** PR #25 delivered F6-1 and F6-2 intent, preflight and guarded mutation.
8. **Done.** PR #25 delivered F6-3 and F6-4 conflict handling and process reconciliation.
9. F6-5 - recovery UI/runbook.
10. F6-6 - M0 release matrix and independent review.
11. M0 independent/evidence follow-ups - V1, V2/V3 evidence and V5 deferred items.
12. U3/U4/U5 closeout, Docker optional-flow closeout.
13. **Done.** M1-0 through M1-6 implementation and handoff merged in #32 and #33. [Release verification](m1-6-release-evidence.md) remains open.
14. M2 and M3 as dependencies permit.
15. Roadmap/tooling dispositions.
16. Final release and board cleanup.

Each merge must update:

- The relevant backlog checkboxes.
- `docs/dev/status.md`.
- The applicable evidence/ADR/specification document.
- `docs/dev/done/` references for completed task logs.
- The release handoff with exact SHAs and CI links.

## Final board exit criteria

No pending backlog item remains for an implementation or evidence reason. This
means one of the following, per item:

- `x`: merged implementation, evidence and independent review complete.
- Explicitly deferred: owner, reason, prerequisite and replacement scope recorded.
- Rejected: rationale and superseding scope recorded.

Before declaring the board clean:

- No active work remains in `docs/dev/status.md`.
- No active F5/F6 task record remains outside `docs/dev/done/` without a reason.
- Open acceptance records cite exact commits and environment limitations.
- All PRs target `develop`.
- M0 and M1 acceptance matrices are revision-pinned.
- Coverage reports satisfy global and per-module thresholds.
- Three-platform required tests and OS-specific capability gates are published.
- Known limitations are either closed or explicitly accepted by the maintainer.
- No PR is marked ready using only a passing status transition or a synthetic
  substitute where real evidence is required.
