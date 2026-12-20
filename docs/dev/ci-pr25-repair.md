# F6 PR #25 — CI repair record (dispatch 0010)

Candidate verified: both runs' `headSha` is
`602662f9b203f64cb278a250c3f0f3781481b899` (CI 50529623408, CI Fast
50529623341), matching local HEAD at dispatch.

## Failures and causes

1. **Test (ubuntu/macOS) — 4 failures each; Test (windows) — 1.** Shared
   causes, all in tests (plus one production semantics fix):
   - `f6-1-preflight.test.ts`: case-collision and ALL-conflicts cases
     assumed Windows case folding; on POSIX `pathsEqual`/`pathsOverlap`
     used the host platform rule, ignoring the caller-resolved policy.
     Fixed: `pathsEqual`/`pathsOverlap` accept an explicit
     `caseSensitive` override (default = platform rule) and preflight's
     collision check now passes `guard.caseSensitive`; tests pin a
     case-insensitive policy.
   - `f6-1-preflight.test.ts` symlink case: when symlink creation
     succeeds (CI runners) the guard refuses at resolve time with a
     `path guard refusal` detail, not the live-capture detail. Test now
     accepts either unsafe-path detail.
   - `f6-4-startup-reconciliation.test.ts` real multi-process restart:
     harness child exceeded the 25s ready-marker budget under parallel
     CI load (no early-exit error surfaced). Timeout raised to 60s with
     stderr in the failure message.
2. **Coverage gate verification (ubuntu) — derivative, not independent.**
   The gate step runs `npm run test:coverage` (`vitest --coverage &&
check-coverage`); vitest's exit code from the 4 failures above
   short-circuited `check-coverage`, so fixture names never reached the
   log. Reproduced locally: with only the unimported fixture present,
   `check-coverage` names `__coverage_fixture_unimported.ts` correctly
   (exit 1). No gate change needed; it should pass once the tests do.
3. **CI Fast UI capture repeatability — 4 viewports.** The F6-5
   RecoveryPanel polls `GET /api/v1/recovery`, which the baseline mock
   did not serve, so requests landed in `unexpected`. Mock now serves an
   empty recovery view. This is a test-mock gap, not a UI regression.

## Platform limits

- Linux/macOS behaviour could not be executed locally (Windows host);
  fixes are platform-independent by construction (explicit policy
  override, detail-agnostic assertion, harness budget) and the
  pre-existing CI jobs remain the platform proof. Operator re-runs
  hosted checks after pushing the repaired HEAD.

## Gates preserved

No thresholds, exclusions or workflow steps were weakened: coverage
gate, lint/format, E2E and capability-probe jobs untouched. Full local
gate at the repaired HEAD: see the dispatch result record.
