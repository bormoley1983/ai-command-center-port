# F5-7 — F5 integration and evidence

Task record for F5-7 (the F5 integration + evidence milestone). Grounded in
`docs/first-deliverable-pack/f5-development-plan.md` (§"F5-7 — Integration,
review and handoff" + the F5 delivery graph), `docs/specification.md`, and the
F5-1..F5-6 task records. This record is created by F5-7 slice 1 (verify F5
integration + map acceptance); slices 2–3 add cross-feature tests, platform
evidence, the F6 handoff and the independent review.

## Slice status

1. **Verify F5 integration and map acceptance** — IN PROGRESS (this record).
2. **Cross-feature tests, coverage and platform evidence** — PENDING.
3. **F6 handoff and independent review** — PENDING.

## Integration verification (slice 1)

**Branch / head**: `feat/f5-0-baseline-contracts` (PR #19) at
`c32d32b51c952fdf34489838ae401842ef35ebd7` — the F5-6 reviewed, code-complete
head (the F5-7 task-record commits are documentation-only; the production code
is unchanged from `b959a1d`). Worktree clean.

**Full battery (local Windows, at this head)** — all green:

- `npm run test` (unit + integration): **2084 passed | 1 skipped** (105 files).
- `npm run test:coverage`: **all 133 production modules meet 90% line AND
  branch** (no exclusions) — the per-module gate required by the F5-7 plan.
- `npm run test:e2e`: **60 passed** (all specs x chromium / firefox / webkit).
- `npm run typecheck` 0 errors; `npm run lint` (--max-warnings 0) 0;
  `npm run format:check` clean; `npm run build` OK;
  `npm audit --omit=dev --audit-level=moderate` 0 vulnerabilities;
  `npm run smoke:dist` OK.

**CI matrix (the Linux/macOS + Windows CI evidence)** — GREEN: the `Test
(windows-latest)`, `Test (ubuntu-latest)`, `Test (macos-latest)` and
`Coverage gate verification (ubuntu)` check-runs are all `success` at the fixed
head `b959a1d` and at `c32d32b` (runs `49736476402` / `49736483276`). The
slice-4 CI regression (a single test-expectation failure) is resolved.

**F5 task records present** (integration artifacts):
`docs/dev/f5-1-verified-reviewer.md`, `f5-2-corrections-cycles.md`,
`f5-3-outages-retries-fallback.md`, `f5-4-metrics-flow-issues.md`,
`f5-5-retention-deletion.md` + `f5-5-acceptance.md`,
`f5-6-progress-log.md`.

**Cross-slice interfaces intact** (the "final shared event/state contract"):

- F5-4 (metrics) consumes the F5-2/F5-3 durable events and the F5-0 event
  inventory — `metrics-*` tests reconcile task/project/global projections
  against fixtures (partial time, unknown usage, costs by currency).
- F5-5 (retention) integrates F5-4 metrics + the F5 record inventory —
  `retention-*` tests verify previewed scoped deletion preserves unresolved
  recovery evidence and reports reconcile after deletion.
- F5-6 (progress log) builds on the F5-5 event contract + the F4 path/link
  safeguards — `progress-log*` tests verify safe serialized replacement,
  Git-local exclusion, sanitized content and failure reporting (Git + non-Git).
- No regressions: the full suite (2084 tests) + CI are green at this head, so
  the integrated F5 surface is consistent.

**Recorded limitation (carried from F5-6)**: the F5-6 projection write path is
capability-gated — DISABLED on every platform (Node's `node:fs` is
pathname-only; the verified identity-preserving openat-style mutation backend
required by ADR 0011 §6 is unavailable everywhere). The mechanism + fail-closed
behavior are tested; production writes stay disabled until a verified backend
exists. This is an F6-adjacent open item, recorded here and in the F6 handoff.

## F5 acceptance mapping (delivery-graph criterion → record → tests → observed output)

The F5 delivery graph (f5-development-plan.md) states the acceptance criterion
for each slice. The detailed per-criterion mapping lives in each slice's task
record (referenced below); the observed output is the green full-suite/CI run
at the head above (each slice's tests are part of the 2084-test suite).

| Slice | Delivery-graph acceptance criterion                                                                                                                      | Task record (detailed mapping)                                        | Representative tests                                                                                                                                                                                                                                                                                        | Observed output                                                                                  |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| F5-1  | Service-owned separate invocation, enforced read-only tools, immutable proposal/check binding, and no acceptance from forged or legacy unverified review | `docs/dev/f5-1-verified-reviewer.md`                                  | `tests/integration/review-invocations.test.ts`, `tests/unit/review-response.test.ts`, `tests/integration/review-acceptance.test.ts`                                                                                                                                                                         | green in the full suite (2084 passed) + CI                                                       |
| F5-2  | Bounded, durable cycles and explicit revision-bound decisions; stale, duplicate and concurrent actions tested                                            | `docs/dev/f5-2-corrections-cycles.md`                                 | `tests/unit/cycle-controls.test.ts`, `tests/integration/cycle-decisions.test.ts`, `tests/integration/fix-cycle-diff.test.ts`                                                                                                                                                                                | green in the full suite + CI                                                                     |
| F5-3  | Fake-clock retry, eligible fallback, cancellation, restart and no overlapping invocations tested                                                         | `docs/dev/f5-3-outages-retries-fallback.md`                           | `tests/integration/retry-dispatch.test.ts`, `tests/integration/review-dispatch.test.ts`                                                                                                                                                                                                                     | green in the full suite + CI                                                                     |
| F5-4  | Task/project/global projections reconcile with fixtures, including partial time, unknown usage and costs by currency                                     | `docs/dev/f5-4-metrics-flow-issues.md`                                | `tests/unit/metrics-projection.test.ts`, `metrics-costs.test.ts`, `metrics-flow-issues.test.ts`, `metrics-intervals.test.ts`, `metrics-event-counts.test.ts`, `metrics-filters.test.ts`, `metrics-adapter.test.ts`, `metrics-api.test.ts`, `tests/integration/metrics-api.test.ts`                          | green in the full suite + CI                                                                     |
| F5-5  | Previewed scoped deletion preserves unresolved recovery evidence; reports reconcile after deletion                                                       | `docs/dev/f5-5-retention-deletion.md` + `docs/dev/f5-5-acceptance.md` | `tests/unit/retention-preview.test.ts`, `retention-deletion.test.ts`, `retention-cleanup.test.ts`, `retention-inventory.test.ts`, `retention-metrics.test.ts`, `retention-panel.test.tsx`, `project-retention.test.ts`, `tests/integration/retention-lifecycle.test.ts`, `project-retention-routes.test.ts` | green in the full suite + CI                                                                     |
| F5-6  | Safe, serialized replacement, Git-local exclusion, sanitized content and failure reporting tested for Git and non-Git                                    | `docs/dev/f5-6-progress-log.md`                                       | `tests/unit/progress-log*.test.ts`, `tests/integration/progress-log*.test.ts`                                                                                                                                                                                                                               | green in the full suite + CI; capability-gated (fail-closed on Node) — limitation recorded above |

**F5 portions of M0-06 / M0-07 / M0-10**: the F5-7 plan requires mapping these
too (recording F6-owned portions as open). This is addressed in slice 2/3 with
the cross-feature tests + the F6 handoff (the F5-owned portions are the
reviewer-invocation, correction-cycle, retention and progress-log surfaces
above; the apply/conflict/crash-boundary/recovery portions are F6-owned and are
recorded as open in the F6 handoff).

## Resume point

F5-7 slice 1 (integration verification + F5 acceptance mapping) is recorded
here at head `c32d32b`. Next: slice 2 (cross-feature tests, coverage and
platform evidence), then slice 3 (F6 handoff + independent review), then the
operator-directed full-scope Tech Lead review of F5-1..F5-7 in PR #19.
