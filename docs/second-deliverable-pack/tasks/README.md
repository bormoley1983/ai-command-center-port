# M1 implementation task specifications

For the current cross-step sequence, incremental deliverables and refreshed baseline, use the [detailed delivery plan](../detailed-delivery-plan.md). The baseline paragraph below is historical; revalidate each M0 seam before implementation.

Baseline: [develop at 7880cac](https://github.com/bormoley1983/ai-command-center-port/commit/7880cac13e4c9a669cadfb9e3898dede845b1ca5), which merged [PR #6](https://github.com/bormoley1983/ai-command-center-port/pull/6). This set expands the [M1 delivery plan](../development-plan.md) and [technical specification](../technical-specification.md). F0 is on its implementation branch at this baseline. F1–F6 remain implementation prerequisites by task. These are proposed implementation contracts awaiting independent review. Verify each named seam against merged code before using it. Record changes to these contracts in the owning task and update dependent fixtures.

| Work item | Checkpoint  | Spec and immediate dependency                                                                                                                    |
| --------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1-0      | Preparation | [Contracts and fixtures](m1-0-contracts.md) starts now. Start repo implementation on merged prerequisites.                                       |
| M1-1a     | M1a         | [Shared CLI provider contract](m1-1a-provider-contract.md) depends on the M0 auth, routing, events and supervised process surfaces.              |
| M1-1b     | M1a         | [Codex adapter](m1-1b-codex.md) depends on M1-1a.                                                                                                |
| M1-1c     | M1a         | [Claude adapter](m1-1c-claude.md) depends on M1-1a. It can proceed independently of M1-1b.                                                       |
| M1-2      | M1a         | [Git clone onboarding](m1-2-clone.md) depends on M0 auth, project registration and recoverable process operations.                               |
| M1-3      | M1a         | [Multi-area board](m1-3-board.md) depends on M0 auth and board storage. Wire live run projections as F3–F5 land.                                 |
| M1-4      | M1b         | [Team execution](m1-4-team-execution.md) depends on F4–F6 and the required portions of S1/S2/S5. It uses LiteLLM with the M0 bounded file tools. |
| M1-5      | M1b         | [Combined review and apply](m1-5-team-integration.md) depends on M1-4 and the M0 review and apply pipeline.                                      |
| M1-6      | Both        | [Release verification](m1-6-release-evidence.md) runs separately at M1a and M1b. Both checkpoints require M0 acceptance.                         |

M1-0's deliverables — the seam matrix, fixture inventory, decision records and the readiness/gating map — live in [m1-0/](../m1-0/) and are updated as M0 seams land (verify each named seam against merged code before use).

Use task IDs for branches, acceptance checks and evidence. The suffixes in M1-1a/b/c identify the three A1 implementation tasks. M1-4 and M1-5 share an integration checkpoint contract. Land that contract with scheduler tests against a fake integration port, then wire real integration before enabling dependent workers.

## Shared implementation rules

- Implement through the existing service boundaries. Use append-only SQLite migrations, short transactions, scoped idempotency and version checks for domain mutations. Reuse existing M0 records for approval, run events, policy, review and apply. Contract names below describe domain behavior. Confirm concrete routes, fields and migration versions in M1-0.
- Test new behavior red/green. Enforce at least 90% lines and branches globally and per first-party module. Use sanitized synthetic fixtures with provenance, including when translating upstream tests. Publish affected CI evidence on Windows, Linux and macOS.
- Capability checks distinguish supported, unsupported and unproven. Only supported modes can run. Recheck policy and effective capabilities before a side effect and at recovery. Provider output, repository content and subprocess output remain untrusted.
- Branch from current `origin/develop`, commit only task changes, push and open a PR to `develop`. Include acceptance case IDs, migration and recovery evidence where relevant, and independent review status. Resolve findings before completion. [Project guidance](../../../AGENTS.md)
