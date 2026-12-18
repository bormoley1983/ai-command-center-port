# F5 review and reports development plan

## Status and scope

**Status: DELIVERED — F5 merged via PR #19 (`725c6f1`, 2026-12-18); every slice and the final full-head independent verdict are REVIEW_PASSED. Task records: `docs/dev/done/` (the F5-7 integration evidence record is the entry point); the four owner-approved deferred follow-ups stay open in the [backlog](../backlog.md) (V5). F6-0 baseline and fixture work is in progress on open PR #25.**

This is an implementation plan, not evidence that F5 is complete. It decomposes F5 in the [M0 development plan](development-plan.md) and implements the accepted behavior in the [technical specification](technical-specification.md), [first-deliverable scope](../first-deliverable-spec.md), and backlog V5/P4. F6 owns safe application, conflict resolution and full crash reconciliation. M0 release still requires F6 and the complete acceptance matrix.

Planning baseline: `origin/develop` at `89a8e895` (F0–F3 merged); F4 is being finalized separately. The F4 branch observed during planning was `bd03cf7a`. Its [evidence record at that revision](https://github.com/bormoley1983/ai-command-center-port/blob/bd03cf7a/docs/f4-workspace-evidence.md) is not necessarily on the planning baseline. Treat branch details as provisional until F4 merges. Before each dependent patch, compare this plan with the merged F4 contracts, migration numbers and evidence; update the plan and fixtures for any changes. Do not assume a branch commit, endpoint or implementation below has shipped.

F5 delivers a separate, read-only reviewer invocation for each proposal; bounded correction and outage handling; revision-bound user decisions; and durable reports, retention and the project progress log. A separate invocation may use the same model as the worker: independence means a distinct reviewer role/invocation with restricted tools and independently recorded provenance, not a guarantee that the model or its conclusions are statistically independent.

## F4 handoff and safety gate

The observed F4 branch documents `POST /api/v1/runs/:id/review` as accepting caller-supplied reviewer name, outcome and findings without verifying a reviewer invocation. That mechanism must not be treated as an independent review. F5-1 must close every path by which such a record can authorize acceptance: a client-submitted review cannot stand in for a service-owned reviewer invocation, and existing unverified records must remain visibly unverified and cannot silently become verified during migration. Establish a safe transition for runs already in progress, including re-review or an actionable pause. Explicit acceptance of unresolved findings under the cycle-cap policy does not confer verified-review provenance. Verify actual behavior on merged F4 rather than assuming this endpoint remains unchanged.

Before implementation, inventory merged F4 proposal identity and digest, review and acceptance transitions, observed checks, provider role gates, events, idempotency, cancellation, existing cycle limits, and workspace/log protection. Map each to tests and record gaps and migration compatibility. Confirm whether F4 already implements each item before adding it. F4 completion and review are a prerequisite to claiming its evidence; prepare contracts and synthetic fixtures earlier if useful.

## Delivery graph

The following are proposed independently reviewable PR-sized deliverables; order is a dependency order, not an authorization to run parallel agents or modify shared state concurrently. Each must leave existing functionality usable and must not enable an incomplete security-sensitive flow. A patch may include smaller commits and should split further if its review becomes unwieldy.

| ID   | Deliverable                               | Prerequisites                                                         | Exit evidence                                                                                                                                             |
| ---- | ----------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F5-0 | Baseline inventory and contract decisions | Merged F4 for final inventory                                         | Seam map, gap list, fixture inventory, migration and API compatibility decisions; open assumptions and accepted requirements distinguished.               |
| F5-1 | Verified read-only reviewer               | F5-0, merged F4                                                       | Service-owned separate invocation, enforced read-only tools, immutable proposal/check binding, and no acceptance from forged or legacy unverified review. |
| F5-2 | Corrections, cycle limits and acceptance  | F5-1                                                                  | Bounded, durable cycles and explicit revision-bound decisions; stale, duplicate and concurrent actions tested.                                            |
| F5-3 | Reviewer outage and fallback              | F5-1; coordinate states with F5-2                                     | Fake-clock retry, eligible fallback, cancellation, restart and no overlapping invocations tested.                                                         |
| F5-4 | Metrics and flow issues                   | F5-0 and available durable events; consume F5-2/3 events as they land | Task/project/global projections reconcile with fixtures, including partial time, unknown usage and costs by currency.                                     |
| F5-5 | Retention and deletion                    | F5-0 and inventory of F5 records; integrate F5-4                      | Previewed scoped deletion preserves unresolved recovery evidence; reports reconcile after deletion.                                                       |
| F5-6 | Local progress-log projection             | F5-0 and verified project/path safeguards                             | Safe, serialized replacement, Git-local exclusion, sanitized content and failure reporting tested for Git and non-Git.                                    |
| F5-7 | F5 integration and evidence               | F5-1–F5-6 merged                                                      | Acceptance mapping, cross-feature tests, coverage, platform evidence, documented F6 handoff and independent review.                                       |

F5-3 and F5-4 can be designed independently after their prerequisites, but integration must use the final shared event/state contract. F5-5 depends on the final inventory of persisted records and must not race schema changes. F5-6 may be delivered separately only once the necessary F4 safety properties are proven. The owner must coordinate branches, shared migrations and review in accordance with [project guidance](../../AGENTS.md).

## F5-0 — Baseline and contracts

- Record exact merged F4 commit and current interface/test inventory; document the handling of legacy review records, in-flight runs, migrations, event versions and client compatibility. Identify all transitions into acceptance, including analysis-only and any privileged/internal paths.
- Specify a structured, versioned reviewer response with bounded fields for outcome, severity, evidence references, observed check IDs, limitations and corrections. Validate provider output as untrusted. Define how records bind run, approved plan, immutable proposal digest, service-owned invocation, model and route; distinguish observed checks from reviewer claims.
- Establish event identities and interval boundaries shared by review, retry, reporting and deletion. Define fake provider/clock fixtures, sanitized proposals/checks, source attribution and intended test ownership. Decide defaults still marked proposed in the specification before implementation, with rationale or an ADR for material choices. In particular, distinguish the 5/15/30-second retry and 60-second fallback proposal from proven configuration semantics.
- List any F6 dependency and safe disabled state. Do not mark V5 complete or change accepted scope merely because a seam is missing.

## F5-1 — Verified review

- Dispatch a distinct service-owned reviewer invocation for each candidate, using a policy-allowed and capability-verified route. Give it read-only access to the appropriate proposal/diff and recorded checks; enforce role restrictions at dispatch and tool boundaries, not only in prompts. Treat provider content, file content and evidence references as untrusted.
- Persist invocation identity, route/model, proposal digest, structured result and evidence references with the associated state/event update. Reject malformed output, unknown or mismatched check IDs and stale proposal results. Distinguish provider errors from findings and unverified claims from observed checks.
- Replace or constrain every caller-controlled advancement path identified in F5-0; preserve old records as unverified and pause or require re-review before acceptance. Keep one active reviewer invocation per role. Define restart handling conservatively: never assume an uncertain external invocation completed or replay one that may have caused effects.
- **Acceptance tests:** reviewer cannot write or execute commands; same model in a distinct restricted invocation is allowed; caller-forged approval, wrong run/digest, stale result, invalid schema/evidence and concurrent invocation cannot advance the run; legacy/in-flight cases remain safe; valid review survives restart and event replay. Cover route-policy denial and auth/CSRF/idempotency boundaries.

## F5-2 — Corrections and user decisions

- On actionable findings, send the full findings and relevant diff to the worker through a permitted route, within the approved scope. Create a new immutable proposal and a new reviewer invocation for each revision. Persist cycle counters and a flow issue for extended loops.
- Implement ordinary and extended cycle caps and the paused choices: bounded continuation, rejection, or explicit acceptance of an unresolved outcome. The specification proposes two ordinary and up to two extended cycles; settle their configuration in F5-0. Show the actual findings, failed and skipped checks, limitations and selected digest in the confirmation; persist explicit consent. Normal clean approval and analysis-only outcomes also remain bound to the reviewed digest.
- **Acceptance tests:** ordinary and extended boundaries, capped pause, continuation, rejection and explicit consent; no scope escalation; old revision decisions, duplicate keys with changed intent and concurrent decisions fail safely; history and warnings survive restart. Use fake provider/clock and keyboard-accessible UI tests. F6 remains responsible for applying patch bytes and any changed-base re-review.

## F5-3 — Outages, retries and fallback

- Persist retry timing, attempt identity and actionable pause reasons. Apply the agreed retry window and ordered fallback only to configured, eligible routes that comply with the task's data-sharing and local-only policy. Do not silently switch destination. Keep outage backoff separate from active time.
- Cancellation must stop future retries and prevent a late response from advancing state. Recheck policy and proposal identity at dispatch and completion; allow at most one active invocation for the role. Handle restart and ambiguous provider outcomes under the replay-safe rules; uncertain effects pause rather than being replayed blindly.
- **Acceptance tests:** fake-clock scheduling and exhaustion, permitted and forbidden fallback, local-only denial, cancellation at each boundary, late responses, restart, duplicate triggers and provider failure distinguished from findings. Verify no local runtime or usage quota is silently introduced.

## F5-4 — Metrics and flow issues

- Derive task, project and global views from durable state/events and distinct invocations. Elapsed time spans attempt creation to terminal time or now; active time sums nonoverlapping persisted planning/execution/review/apply intervals, excluding user waits, queues and outage backoff. Mark interrupted intervals partial using last confirmed activity.
- Count deduplicated cycles, handoffs and retries. Show missing usage and prices as unknown; validate costs and sum separately by currency, including known/unknown counts. Add project, time, model and outcome filters and a flow-issues view with run, type, opened time, status and resolution for extended loops, reviewer outages and unresolved recovery.
- **Acceptance tests:** deterministic fixtures with duplicate events/invocations, open and interrupted intervals, missing tokens/prices, multiple currencies and filters; totals reconcile at all levels and after restart. UI identifies partial and unknown values rather than presenting zero as fact. Coordinate recovery-issue events with F6 and show only evidence actually available.

## F5-5 — Retention and deletion

- Keep history by default. Provide authenticated project retention settings and a scope preview before deleting terminal history. Cover events, conversations, proposal content, attachments, invocation data and derived views together; preserve unresolved operations and recovery artifacts until reconciliation. Define transaction, file cleanup and retry behavior so partial deletion is visible and safe.
- **Acceptance tests:** scoped preview and deletion, concurrent new activity, restart/partial cleanup, unresolved operation protection, authorization and stale confirmation, plus metrics after deletion. Document SQLite WAL, backup and deletion limitations; do not promise secure erasure of prior backups. Integrate F6 recovery records as their contract lands.

## F5-6 — Project progress log

- Publish a concise app-managed project-root log as a projection of authoritative database state. Serialize replacement per project; validate path identity and prevent link-based writes. Use Git-local exclude without modifying tracked ignore files; keep service-generated log/bookkeeping distinct from patch effects and disclose them. Exclude secrets, full transcripts and model-controlled text that could be mistaken for permission.
- **Acceptance tests:** Git and non-Git projects, concurrent updates, path/link swaps, protected paths, failed writes and exclusion setup; source files and tracked ignore files stay intact. Failures are surfaced and recoverable; database history remains authoritative. If required safe mutation is unproven on a platform, disable the projection there and record the limitation.

## F5-7 — Integration, review and handoff

Map each F5 requirement and the F5 portions of M0-06, M0-07 and M0-10 to specific tests and evidence, recording F6-owned portions as open. Exercise analysis-only and patch attempts, cycle caps, outage/fallback/cancellation, acceptance warnings and restart in integrated API and browser flows. Verify that an accepted patch is not claimed applied until F6 proves guarded application. Run relevant unit, integration and browser suites and Windows/Linux/macOS jobs for supported paths; record exact revisions, commands, results and limitations.

For every behavior change, write meaningful acceptance-derived tests first, demonstrate the expected failure, implement and rerun. Enforce at least 90% lines and branches globally and per first-party production module/package; record actual coverage and explain any approved narrow exclusions. Track source behavior and licensing for any adapted fixtures or prompts. Arrange independent review of each completed task after checks; resolve findings and obtain verification. If no independent reviewer is available, record **awaiting review** rather than claiming completion. Each task branch starts from current `origin/develop`, is committed and pushed, and has a PR targeting `develop` with scope, checks and review status.

F5 completion requires all deliverables and their independent reviews, the applicable acceptance evidence, and a documented handoff of apply, conflict, crash-boundary and recovery work to F6. Full M0 acceptance also requires the real Windows LiteLLM and offline demonstrations and the remaining M0 release gates; F5 alone does not close them.
