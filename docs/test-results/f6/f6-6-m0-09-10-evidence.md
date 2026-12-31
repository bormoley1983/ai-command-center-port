# F6-6 slice 3 — M0-09 to M0-10 revision-pinned evidence matrix

- Slice: F6-6, third bounded slice (M0-09–M0-10 evidence collection only;
  M0-11 is an operator-run manual demonstration — this slice prepares its
  checklist at `docs/test-results/f6/f6-6-m0-11-checklist.md` and does not claim it).
- Candidate HEAD: `c069bedffbbd8e930663ec050dde7386c5d93ae5`
  (branch `feat/f6-integration-recovery`).
- Criteria source: `docs/first-deliverable-pack/development-plan.md` § Acceptance
  matrix; F6-6 section of `docs/first-deliverable-pack/f6-development-plan.md`.
- Rule: an entry is `VERIFIED` only where automated evidence exists at the
  candidate HEAD. Operator-gated or cross-platform evidence that has not been
  collected is recorded as `GAP` — never claimed.

## Execution provenance

- Targeted suites executed this turn at `c069bed` (all passing):
  `npx vitest run tests/integration/crash-recovery.test.ts
tests/integration/f6-4-startup-reconciliation.test.ts
tests/integration/f6-5-recovery-routes.test.ts
tests/integration/retention-lifecycle.test.ts
tests/integration/project-retention-routes.test.ts
tests/integration/metrics-api.test.ts tests/unit/metrics-adapter.test.ts`
  — 7 files, 148 passed. This slice changed no production code.
- Linux/macOS restart and browser-UI evidence was **not collected** in this
  turn. Real multi-process restart evidence is platform-gated: the real-restart
  suites in `crash-recovery.test.ts` and
  `f6-4-startup-reconciliation.test.ts` exercise durable-store reopen and
  process ownership on this Windows host; a Linux/macOS restart run was not
  collected.

## Matrix

| Case  | Criterion (summary)                                                                                                                                                                                                                                        | Evidence at candidate HEAD                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Status                                                                                                                                                                                                                                            |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0-09 | Kill the service before launch, after ownership is recorded, after child release, after file mutation and before checkpoint. Restart with stale PID, live orphan and pending approval fixtures. Safe state resumes once and unknown external effects pause | Classification and idempotency only: `tests/integration/f6-4-startup-reconciliation.test.ts` (crash-boundary fault matrix, reconcile-once/idempotency, stale-PID/live-orphan/pending-approval classification); `tests/integration/crash-recovery.test.ts` (DB crash and simultaneous-start recovery); `tests/integration/f6-5-recovery-routes.test.ts` (authenticated recovery surface). Real-restart cases verify durable-store reopen, orphan pause and approval binding — not executing a supported continuation once after a real crash. Suites run this turn: 148 passed across the slice's suites | PARTIAL — Windows classification/idempotency + durable-store reopen verified; GAP: executing a supported continuation exactly once after a real crash (including after-child-release and after-file-mutation boundaries), and Linux/macOS restart |
| M0-10 | Compare task, project and global dashboard totals against known event fixtures. Include absent token info, unknown prices, mixed currencies, downtime and retry deduplication. Delete expired terminal history and keep unresolved recovery records        | Metrics: `tests/integration/metrics-api.test.ts`, `tests/unit/metrics-adapter.test.ts`. Retention: `tests/integration/retention-lifecycle.test.ts`, `tests/integration/project-retention-routes.test.ts` (cleanup-intents status surface, deletion API, persistence across restart). Suites run this turn: 148 passed across the slice's suites                                                                                                                                                                                                                                                         | PARTIAL — event-projection and retention API evidence verified; browser UI dashboard assertions and restore/deletion run at this candidate GAP                                                                                                    |

## Known gaps carried forward (not claimed)

1. M0-11 offline Windows manual demonstration — operator-run; checklist
   prepared at `docs/test-results/f6/f6-6-m0-11-checklist.md`; not collected by this slice.
2. M0-03 real configured Windows LiteLLM demonstration (Gap D,
   `docs/dev/f6-human-gaps.md`); M0-06/M0-07/M0-08 browser E2E gaps from the
   earlier slices; three-platform CI; whole-PR release review.
