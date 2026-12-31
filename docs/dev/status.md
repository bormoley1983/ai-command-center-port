# Development status

[Overall development plan](overall-development-plan.md) tracks merged work, implementation sequence and release gates.

See the [M0-M3 checkpoint and next work](roadmap-checkpoint.md) for the review of develop and PR #33. F0-F6 and the M1-0 contracts have merged. M0 acceptance and M1 release verification remain open.

Compare the [original user workflows](original-app-parity.md) and [planned browser journeys](parity-delivery-plan.md) before scheduling further UI work.

## Open verification

- [F6 operator checks](f6-human-gaps.md#gap-d--m0-03-and-m0-11-windows-manual-demonstrations-f6-6-acceptance) and the [closeout handoff](f6-closeout-handoff.md) track outstanding M0 evidence.
- [M1 release evidence](../test-results/m1-6-release-evidence.md) lists live provider and team checks. Production workspace writes remain disabled pending [platform proof](../decisions/0014-f6-os-primitive-selection-and-proof.md).
- [R3 offline rehearsal](../test-results/r3-offline-rehearsal.md) needs an operator to record a physical network interruption.

## Milestone history

| Milestone | Status | Evidence and remaining work |
| --- | --- | --- |
| F0 Bootstrap | Done (PR #7) | [Acceptance checklist](../acceptance/f0-acceptance-checklist.md) still records independent verification as open. Merge alone does not prove sign-off. |
| F1 Local account | Done (PR #11) | Setup, sessions and reset were delivered. |
| F2 Board and workspace registration | Done (PR #12) | F2 covers workspace registration in M0-02. Snapshot comparison belongs to F4. |
| F3 Provider and planner | Done (PR #13) | [F3 evidence](../test-results/f3-provider-evidence.md) records automated checks at an earlier branch revision. See the [Windows LiteLLM run](../test-results/f6/f6-6-ca-verified-m0-03-evidence.md) for later verification. |
| F4 Workspace and execution | Done (PR #14, `16cd236`) | Reservations, snapshots, path guards, bounded tools, command launch, proposals and the worker loop are on `develop`. The F4 evidence doc records its verification and known limits (patch application open). |
| F5 Review and reports | Done (PR #19, `725c6f1`) | Verified read-only reviewer (F5-1), bounded correction cycles + cap decisions (F5-2), reviewer outage/retry/fallback (F5-3), metrics + flow issues (F5-4), retention/deletion (F5-5), progress log (F5-6) and the integration evidence (F5-7, incl. the full-scope remediation); every slice REVIEW_PASSED and the final full-head independent verdict REVIEW_PASSED (round 3). Four owner-approved deferred follow-ups remain OPEN, tracked in the [backlog](../backlog.md) (V5/P4). Qualification carried: the junction/filesystem-timing explanation and the macOS-cancellation causes remain UNVERIFIED. |
| F6 Integration and recovery | Done (PR #25) | [Closeout handoff](f6-closeout-handoff.md) merged in #31. [Candidate evidence](../test-results/f6/f6-6-candidate-evidence.md) records the remaining acceptance checks. |

The [backlog](../backlog.md) remains authoritative for open acceptance items; the [first deliverable plan](../first-deliverable-pack/development-plan.md) defines milestone criteria. Historical results apply only to their stated revisions and environments.

## Documentation and logs

See [development setup](development.md), [acceptance criteria](../acceptance/), [test results](../test-results/) and [F6 verification](../test-results/f6/).

The [F5 development plan](../first-deliverable-pack/f5-development-plan.md) defines the review and reporting contract. The [F0 acceptance checklist](../acceptance/f0-acceptance-checklist.md) remains active evidence because V1 independent verification is still open, and [upstream test triage](../source-analysis/upstream-test-triage.md) remains source-reuse evidence and a scenario-owner map for later milestones.

The sequencing plan for closing pending backlog work is in [board cleanup](board-cleanup.md).

The immediate UI modernization plan is in [stylish UI](stylish-ui-plan.md). It is presentation-only work and must preserve existing state, security and approval behavior.

Keep durable acceptance evidence, decisions, specifications and review records tracked. Store temporary machine-local development logs in `.agent-work/`, which is already Git-ignored; `*.log` is also ignored. Task worktrees live in the Git-ignored `workflows/` directory in the project root (one subdirectory per task, e.g. `workflows/f5`). Do not broadly ignore `docs/dev/` or its Markdown records: that would hide reviewable project history and outstanding evidence. Never put secrets or private data in logs.
