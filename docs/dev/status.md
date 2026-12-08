# Development status

Status reviewed 2026-12-07 against `origin/develop` at `a052248` and the F4 worktree at `ea557d8`. F4 also has uncommitted workspace changes; their final behavior and verification remain in progress.

| Milestone | Status | Evidence and remaining work |
| --- | --- | --- |
| F0 Bootstrap | Implemented and merged (PR #7) | [Acceptance checklist](../f0-acceptance-checklist.md) still records independent verification as open. Merge alone does not prove sign-off. |
| F1 Local account | Implemented and merged (PR #11) | Setup, sessions and reset were delivered; the [bootstrap transcript](done/f1-bootstrap-transcript.md) is historical evidence. |
| F2 Board and workspace registration | Implemented and merged (PR #12) | [F2 evidence](done/f2-board-evidence.md) covers its part of M0-02. Snapshot comparison belongs to F4. |
| F3 Provider and planner | Implemented and merged (PR #13) | [F3 evidence](../f3-provider-evidence.md) records automated checks at an earlier branch revision; the real Windows LiteLLM demonstration remains open under V3. |
| F4 Workspace and execution | In progress on `feat/f4-workspace-execution` | Committed work includes reservations, snapshots, path guards, bounded tools, command launch and proposals. The active worktree also has uncommitted changes. F4 acceptance, platform verification and independent review are not established here. |
| F5–F6 | Planned | Review, reporting, integration and recovery remain subject to their acceptance criteria. |

The [backlog](../backlog.md) remains authoritative for open acceptance items; the [first deliverable plan](../first-deliverable-pack/development-plan.md) defines milestone criteria. Historical results apply only to their stated revisions and environments.

## Documentation and logs

Development setup lives in [development.md](development.md). Completed milestone logs and historical evidence live in [done](done/); active acceptance records, the backlog and shared F4 planning materials remain in their current locations while F4 is in progress. Move the remaining development-process material after F4 completion, updating references as part of that work.

Keep durable acceptance evidence, decisions, specifications and review records tracked. Store temporary machine-local development logs in `.agent-work/`, which is already Git-ignored; `*.log` is also ignored. Do not broadly ignore `docs/dev/` or its Markdown records: that would hide reviewable project history and outstanding evidence. Never put secrets or private data in logs.
