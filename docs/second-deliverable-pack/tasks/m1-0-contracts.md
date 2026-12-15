# M1-0 — Contracts and fixtures

**Outcome.** Give each implementation task a verified dependency list, stable contract boundary and reproducible fixtures. Preparation can start while M0 is in progress.

## Work

1. Record the reviewed `develop` SHA, F0 implementation reference and the merged implementation status of F1–F6. For each consumer, record the owning M0 module, input/output types, persistence or process side effects, and the commit/test that verifies the seam. Use explicit states for verified, pending, or changed. The existing F0 app metadata database can validate migration mechanics. Use a seeded M0 domain database for the eventual board and team upgrade tests.
2. Inventory session/CSRF and mutation guards, project registration and canonical path ownership, provider identity and routing, event cursor/approval identity, managed launch and cancellation, workspace/preimage capture, proposal/review and apply journal. Reuse these boundaries across all M1 tasks. Propose additive changes with event versioning, idempotency and restore behavior when an extension is needed.
3. Build synthetic fixture inventories for CLI events, Git transport/destination behavior, M0 project upgrades, dependency graphs and merge outcomes. CLI samples need source/version, sanitized payloads, expected normalized events and unknown-field behavior. Git tests need disposable remotes with no developer credentials. Preserve pinned upstream attribution for adapted cases.
4. Record decisions for provider transport selection, clone trust policy, team lease/resource ordering and migration compatibility. Identify the test that would change each decision. Update the readiness inventory when the corresponding M0 seam lands.

## Acceptance

| ID     | Observable result                                                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1-0.1 | Each downstream task can name its consumed M0 seams and evidence, or the missing prerequisite that keeps it gated.                                   |
| M1-0.2 | Fixtures are reproducible without model subscriptions, real project data or host credentials. Source-adjusted cases cite revision and modifications. |
| M1-0.3 | A contract change has an explicit consumer list, backward-compatibility decision, verification and migration/restore path.                           |

**Handoff.** Deliver the seam matrix, fixture inventory and decision records in the relevant implementation PRs. M1-3 storage work can begin once F1/F2 are available. M1-1 and M1-2 can prepare fixtures before process gates are ready. [M1 plan](../development-plan.md) · [Source reuse](../../source-reuse.md)
