# First deliverable pack

Baseline: port `develop` at [624b831](https://github.com/bormoley1983/ai-command-center-port/commit/624b831f41cc0a0788014b987afd5881c722550f), which includes [PR #3](https://github.com/bormoley1983/ai-command-center-port/pull/3). Source: upstream `main` at [91cad1c](https://github.com/nvlab-pro/ai-command-center/tree/91cad1c8f82579df35cc81f33a08ed49f6217dbd). Both remote tips were verified on December 5, 2026. The documentation fork adds analysis and diagrams over that source revision without changes to runtime or tests.

| Document                                               | Purpose                                                                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| [Technical specification](technical-specification.md)  | User flows, API and storage contracts, state machine, approval and recovery rules, defaults                                    |
| [Development and validation plan](development-plan.md) | Sequenced implementation work, acceptance tests and release evidence                                                           |
| [F5 development plan](f5-development-plan.md)          | Delivered F5 review/reporting plan and durable implementation contract; execution records are in [docs/dev/done](../dev/done/) |
| [F6 development plan](f6-development-plan.md)          | Integration, recovery and M0 release deliverables and verification                                                             |
| [Develop and source review](review.md)                 | Findings against the merged branch and upstream decisions to carry forward                                                     |

The [first-deliverable scope](../first-deliverable-spec.md) and [owner Q&A](../first-deliverable-qa.md) establish the user outcome. The [M0 decision record](../decisions/0002-first-deliverable.md) applies ADR 0001 and identifies the choices and validation gates. This pack awaits independent review under [project guidance](../../AGENTS.md). Runtime, coverage and platform support remain to be demonstrated.

## Deliverable

A developer can start a loopback-only web app on Windows, provision a local account, open an existing Git or non-Git directory, create a task, and approve a structured plan. A separately managed LiteLLM endpoint serves the coordinator, one worker and a separate read-only reviewer. The user can inspect changes and verification evidence, accept or reject a versioned proposal, recover interrupted work and view task, project and cross-project metrics. CI runs on Windows, Linux and macOS from bootstrap.

The release package comprises reproducible setup commands, the app, a synthetic demo project and provider test double, test reports for all three operating systems, and a Windows run against an actual configured LiteLLM model. CLI adapters, clone UI, LAN HTTPS, parallel teams, cloud-assistance presets, source workspace import, relay/PWA compatibility and public installers follow the first pack. The configured reviewer fallback and optional role models are included as defined in the [technical specification](technical-specification.md).
