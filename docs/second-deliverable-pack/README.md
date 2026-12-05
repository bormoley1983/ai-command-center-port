# Second deliverable — M1 agent and project capability

Planning draft based on [develop at 994a769](https://github.com/bormoley1983/ai-command-center-port/commit/994a7690f433140b10e50cd8c1e962fd221009c2), which contains the [M0 plan](../first-deliverable-pack/README.md). A local F0 bootstrap commit, `1a88dd6`, was visible during planning. Its implementation and test results are outside the merged baseline. M0 acceptance and independent review of this pack are pending.

- [Technical specification](technical-specification.md) defines the M1 outcome, provider contract, clone workflow, board behavior, team scheduling and integration.
- [Development and validation plan](development-plan.md) maps work to A1–A5, identifies what can start while M0 is in progress, and defines the release evidence.

## User outcome

From the authenticated local board, the user clones or opens a project, organizes cards across areas, and runs an approved plan with locally installed Codex or Claude Code where available, or with the existing LiteLLM integration. A team can carry out two independently scoped tasks, surface pending approvals and conflicts, and deliver one reviewed proposal for human acceptance. A user with only LiteLLM still has the existing single-worker workflow.

Deliver in two checkpoints. **M1a** adds optional CLI adapters, clone onboarding, and a richer board. **M1b** adds bounded team execution and reviewed integration. When an OS or provider lacks verified write or process capabilities, M1b can exercise read-only collaboration there. Release acceptance still requires a verified two-worker write and integration path on Windows. LAN access, public installers, automatic push and broader cloud assistance remain in subsequent milestones. [Product scope](../specification.md) · [M1 backlog](../backlog.md#m1--agent-and-project-capability)
