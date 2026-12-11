# Second deliverable — M1 agent and project capability

Planning draft based on [develop at 994a769](https://github.com/bormoley1983/ai-command-center-port/commit/994a7690f433140b10e50cd8c1e962fd221009c2), which contains the [M0 plan](../first-deliverable-pack/README.md). F0 bootstrap is implemented on `feat/f0-bootstrap` at `7495c71`. F1–F6 deliver the rest of M0. M0 acceptance and independent review of this pack are pending.

- [Technical specification](technical-specification.md) defines the M1 outcome, provider contract, clone workflow, board behavior, team scheduling and integration.
- [Development and validation plan](development-plan.md) maps work to A1–A5, identifies what can start while M0 is in progress, and defines the release evidence.
- [Detailed delivery plan](detailed-delivery-plan.md) sequences reviewable increments and acceptance evidence for every M1 step.
- [Alignment review and pack roadmap](alignment-and-roadmap.md) records decisions from the F0 and upstream review and sequences delivery through M3.

The [implementation task specifications](tasks/README.md) define detailed contracts, dependencies, acceptance cases and handoffs for each work item.

The [M1-0 contracts and fixtures record](m1-0/readiness.md) carries the verified seam matrix, fixture inventory, decision records and gating map; it is updated as M0 seams land.

## User outcome

From the authenticated local board, the user clones or opens a project, organizes cards across areas, and uses locally installed Codex or Claude Code for verified read-only roles, or LiteLLM for the existing workflow. A team can carry out two independently scoped tasks, surface pending approvals and conflicts, and deliver one reviewed proposal for human acceptance. A user with only LiteLLM still has the existing single-worker workflow.

Deliver in two checkpoints. **M1a** adds optional read-only CLI roles, clone onboarding, and a richer board. **M1b** adds bounded team execution and reviewed integration. When an OS or provider lacks verified write or process capabilities, M1b can exercise read-only collaboration there. Release acceptance still requires a verified two-worker write and integration path on Windows using M0 tools. CLI-backed writing can follow when its capabilities are verified. LAN access, public installers, automatic push and broader cloud assistance remain in subsequent milestones. [Product scope](../specification.md) · [M1 backlog](../backlog.md#m1--agent-and-project-capability)
