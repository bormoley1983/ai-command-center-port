# M1-6 — Release verification and handoff

**Depends on.** Full M0 acceptance. M1a requires M1-1a/b/c, M1-2 and M1-3. M1b requires M1a evidence and M1-4/M1-5, including the operational safeguards required by their mode.

## Evidence to collect

1. Record candidate commit, lockfile, tool and provider versions, migration path, CI links, and a feature/mode matrix for Windows, Linux and macOS. Describe what is disabled because evidence is missing. Preserve synthetic fixtures and upstream attribution in the repository. Keep secrets and real project data out of shared evidence.
2. Run clean install, lint, typecheck, build, deterministic integration/browser tests and coverage gates from documented entry points. Publish global and per-module line and branch coverage. Re-run the M0 workflow with both CLIs disabled, including local-only routing, durable approvals, rejection, restart and retention (M1-A09).
3. For M1a, map provider and onboarding smoke outcomes to M1-A01–A04. Demonstrate an installed-auth read-only result for each enabled provider, clone over supported SSH and HTTPS, and upgrade an M0 fixture through multi-area board use. Record unavailable modes and cause.
4. For M1b, map parallel execution and recovery to M1-A05–A08. Demonstrate two scoped Windows workers with LiteLLM, dependency/overlap handling, a composed proposal, verification, separate review and exact-byte acceptance. Include a conflict or interruption and show how it reconciles.
5. Commission independent review under the project guidance. Include findings and their verified fixes. If needed, document the rollout gate that disables an unverified mode and rerun the enabled-mode matrix. Record the recovery or restore procedure for upgrades and unresolved operations.

## Acceptance

| ID     | Observable result                                                                                                                                  |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-6.1 | Required scenarios link to actual automated or smoke evidence on the candidate revision. Required tests and coverage pass on the supported matrix. |
| M1-6.2 | M1a and M1b each have their own go/no-go evidence. M1b includes the real Windows two-worker demonstration.                                         |
| M1-6.3 | A teammate can reproduce setup, identify disabled capabilities, recover a failed upgrade or operation, and see the independent review outcome.     |

**Handoff.** Publish the checkpoint summary with test commands, evidence links, known limitations and the next backlog items. [M1 acceptance matrix](../development-plan.md#acceptance-cases) · [Project guidance](../../../AGENTS.md)
