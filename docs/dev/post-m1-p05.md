# P05 — Platform proof per ADR 0014

Base: `9f0c1b1425b64031583eaa231e9bde4915a59ba1` (develop). Branch:
`feat/post-m1-p05-platform-proof`. P05 is independent of P01/P02; no
launch/placement (P02), Proceed/release (P03), review UI (P04) or guarded
application (P06) code is included.

## What was built

- `src/server/workspace/platform-proof.ts` — `collectPlatformProof()` runs
  real identity-bound fixtures through the platform backend
  (`WindowsApplyBackend` / `PosixApplyBackend`) in a temp dir on the same
  volume as the workspace; `defaultPlatformProof()` returns null on
  unproven platforms; `evaluateEnablement()` / `isOperationEnabled()` are
  fail-closed. Proof script: `scripts/p05-platform-proof.ts`
  (`npm run proof:p05 -- <workspaceDir>`), prints the proof JSON and
  exits non-zero unless every check passes.
- Fixtures: `tests/integration/p05-platform-proof.test.ts` (red case
  first: target swap during write), `tests/unit/workspace/platform-proof.test.ts`
  (enablement gate).
- Fresh per-workspace probe: every collection calls
  `probePlatformApplyBackend(workspaceDir)` — never cached, never taken
  from a temp dir. A probe of one directory does not enable another.
- Restart reconciliation: after an edit, the proof re-reads only from
  disk (`readLiveIdentity` + `classifyPath`) and requires
  `confirmed-postimage` (applied), `confirmed-preimage` (reverted) and
  `uncertain` (divergent bytes).

## Red case

`edit-target-swap-rejected`: a `beforeMutation` hook renames an
attacker file over the target. The guard rejects the write and the
substituted file survives unmodified — the pathname-based
`SafeApplyBackend` failure mode from ADR 0014 §3 does not occur on the
identity-bound backends.

## Platform × operation × volume coverage

| Platform                          | create | edit                       | delete | move | Volume                                               |
| --------------------------------- | ------ | -------------------------- | ------ | ---- | ---------------------------------------------------- |
| Windows 11 (Node 26.15.1)         | PASS   | PASS (incl. swap red case) | PASS   | PASS | same-volume only (`dev` match asserted)              |
| Linux / WSL Ubuntu (Node 26.15.1) | PASS   | PASS (incl. swap red case) | PASS   | PASS | same-volume only                                     |
| macOS                             | —      | —                          | —      | —    | not proven (no test possibility in this environment) |

Cross-volume rename: **disabled** (`crossVolumeEnabled: false` in every
proof). Before/after-mutation failure fixtures pass on both proven
platforms (pre-image preserved before, verified post-image kept after).

Evidence commands (developer-run):

```sh
npx vitest run tests/integration/p05-platform-proof.test.ts tests/integration/f6-adr0014-platform-backends.test.ts tests/integration/f6-adr0014-identity-probe.test.ts  # Windows: 23 passed; Linux (WSL): 23 passed
npm run proof:p05 -- <workspaceDir>
```

## Missing proofs / disabled operations

All operations (`create`, `edit`, `delete`, `move`) remain **disabled**:
`evaluateEnablement()` requires every check to pass **and**
`independentReviewPassed`, `allAdvertisedPlatformsProven` (including
macOS) and `identityBoundAtMutation` — none of which can be asserted
from this environment alone (ADR 0014 §3, attempt-3 residual windows:
Windows replacement/move are pathname-bound at `MoveFileExW`; POSIX
verify-to-`unlinkat` window). `getApplyBackend()` remains `null`.

## Gates

Full CI gate per `docs/post-m1-design/delivery.md` is recorded in the
review request / result handoff for the final SHA (clean install, lint,
type check, format, build, coverage 90% lines/branches globally and per
first-party module, distribution smoke; browser jobs where applicable).
