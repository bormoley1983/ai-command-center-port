# Project contribution guidance

## Scope and source

Follow [the product specification](docs/specification.md), [implementation backlog](docs/backlog.md), and relevant accepted decisions in `docs/decisions/`. Use [source provenance](docs/source-analysis/source-reference.md), [port map](docs/source-analysis/port-map.md), [source comparison](docs/source-analysis/source-comparison.md) and [reuse plan](docs/source-analysis/source-reuse.md) to understand and attribute upstream behavior. The reference snapshot is historical analysis, not an overriding specification. Preserve applicable licenses and notices. Do not claim compatibility without evidence.

## Branch and pull request workflow

For implementation and documentation changes, start a new task branch from the current `origin/develop`. Check the working tree and coordinate before switching branches or changing shared state. Commit only task changes on that branch. Push the branch to `origin` and open a pull request targeting `develop`. Include the scope, verification results and any pending independent review in the pull request.

Keep `develop` as the integration branch. Route changes through pull requests and leave the merge to the authorized reviewer or maintainer. A task branch may be pushed for review while independent review is pending.

## Specification-driven delivery

Before implementing a task, identify the applicable specification, acceptance criteria, constraints, dependencies and relevant source behavior. Add or revise the specification and record an ADR when the existing documentation is incomplete or a material design choice is made; distinguish accepted requirements from assumptions. Decompose work into independently verifiable tasks and update the backlog as scope changes. Do not silently expand a task or treat unimplemented items as complete.

## Test-driven development and coverage

For each behavior change, start with meaningful automated tests derived from the specification and acceptance criteria. Confirm the relevant test fails for the expected reason before implementation (red), implement the smallest behavior that passes (green), then refactor while keeping tests green. Cover normal operation, boundaries, relevant error and security paths, and regressions; prefer observable behavior to tests that duplicate implementation. For source reuse, adapt representative upstream scenarios with sanitized fixtures and provenance. A test harness or implementation does not exist yet; establish both during bootstrap before claiming coverage.

Cover all first-party production source, including core, API, UI and platform adapters. Configure the test runner and CI to measure and enforce **at least 90% lines and 90% branches across the complete first-party production codebase**. Also enforce 90% lines and branches for each first-party production module/package so a large well-tested module cannot hide an untested module. If the chosen coverage tool cannot enforce a per-module branch threshold, implement a separate coverage check or document an equivalent auditable check in CI. Instrument TypeScript source rather than generated JavaScript where possible. Add appropriate integration, end-to-end, OS-specific and failure-recovery tests; coverage is not proof of correctness or a substitute for these tests.

Exclude only test/fixture files, generated or vendored code, declarations, and build or configuration files that contain no production behavior. Every other exclusion requires an explicit, narrowly scoped and documented rationale, tracked follow-up and review; never exclude production paths simply to reach the threshold. Unsupported OS-specific paths need platform-specific test jobs or justified documented temporary treatment. Record actual coverage, test commands and limitations in task results. Do not claim the goal is met until the reports demonstrate it.

## Independent task review

At the end of every separately completed implementation or documentation task, arrange a review by a reviewer independent of its author, after changes and appropriate checks are complete. The reviewer examines the requirements, diff, tests and coverage where applicable, source provenance, security and concurrency consequences; provide findings with file references and severity, or explicitly report no findings and remaining risks. Resolve actionable findings and rerun affected checks; have the reviewer verify fixes before marking the task complete. A separate agent or a human reviewer may perform this review when available and authorized. If no independent reviewer is available, record the task as awaiting review and report the limitation; never label a self-review as independent. Do not spawn or delegate unless authorized by the active session instructions.

## Development documentation and records

Put new development-process documentation and durable task records in `docs/dev/`. Once a task is fully complete, move its completed job logs to the Git-ignored `docs/dev/done/` directory and update links and references as appropriate. Keep active F4-related documents in their current locations until F4 is complete, then organize the remaining development-process documentation under `docs/dev/`. Keep specifications, accepted decisions, acceptance evidence and review records tracked outside that directory, including any open evidence; do not broadly Git-ignore `docs/dev/`. Existing tracked files in `docs/dev/done/` remain tracked until separately removed. Use `.agent-work/` for temporary machine-local logs and coordination as described below.

## Local agent workspace and parallel work

Use `.agent-work/` for machine-local development logs, session summaries, temporary coordination and review notes. This directory is Git-ignored and is not a substitute for committed specifications, tests, decisions or the product's user-facing project progress log. Never store secrets, access tokens, private keys, personal data or unsanitized conversations there. Logs and summaries must contain only the minimum task context necessary and should be cleaned up when no longer useful.

Before starting parallel work, agree ownership and write boundaries, identify shared files and state, and record active assignments in `.agent-work/coordination/`. Use separate branches or worktrees when useful — task worktrees live in the Git-ignored `workflows/` directory in the project root (one subdirectory per task, e.g. `workflows/f5`); do not assume isolation prevents shared-file, database, process, or integration conflicts. Do not edit another agent's active files, overwrite unrelated work, change branches, or run destructive Git/file operations without coordinating. Identify dependencies and integration order, serialize shared migrations/configuration edits, use atomic updates or locks for shared coordination files, and resolve conflicts explicitly. Review the combined result and rerun integration tests after merging. Do not create parallel agents unless the current instructions authorize them.

## Working safely

Never commit credentials, real workspace databases, pairing secrets or private keys. Keep subprocess credentials isolated and logs redacted. Staging, Git worktrees and process groups alone do not provide a filesystem or network sandbox. Respect the effective access policy and report any unverified behavior, unsupported platform or incomplete review.
