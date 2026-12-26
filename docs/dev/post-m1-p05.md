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
- Fresh per-workspace probe: every collection probes the **canonical
  (realpath)** workspace — symlinks / `..` segments cannot redirect it
  — never cached, never taken from a temp dir. A probe of one directory
  does not enable another. The fixture root is created inside the
  canonical directory and `sameVolume` is the honest `dev` comparison;
  if the probe is unavailable or volumes differ, no backend operation
  runs and `npm run proof:p05` exits non-zero.
- Restart reconciliation: each phase seeds an in-flight operation in a
  fresh file-backed store, closes it, reopens it on a new connection and
  runs `reconcileStartupOperations` — `confirmed-postimage` (applied),
  `confirmed-preimage` (reverted), `uncertain` (divergent bytes) and a
  delete tombstone (`confirmed-postimage` for an absent target with a
  recorded absent postimage). No in-memory state crosses the reopen.
- Enablement is bound to evidence: `hasCompleteCheckSet()` requires
  exactly the ten required check ids, each with its expected operation
  and passed, and `evaluateEnablement()` can require an expected
  platform + workspace identity (canonical dir, dev, ino).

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
Move is proven by identity (dev/ino/nlink/mode/digest preserved, source
absent), not bytes alone; the swap red case requires the exact
substituted identity to survive at the target.

Evidence commands (developer-run):

```sh
npx vitest run tests/integration/p05-platform-proof.test.ts tests/unit/workspace/platform-proof.test.ts tests/integration/f6-adr0014-platform-backends.test.ts tests/integration/f6-adr0014-identity-probe.test.ts tests/integration/f6-4-startup-reconciliation.test.ts tests/integration/f6-primitives.test.ts  # Windows: 128 passed, 2 skipped (130); Linux (WSL): 130 passed (130)
npx tsx scripts/p05-platform-proof.ts <isolated-workspace>
npm run test:coverage
```

Proof receipts (developer-run, revision-pinned to the final SHA):

- Windows (win32): `npx tsx scripts/p05-platform-proof.ts .` exit 0,
  10/10 checks passed, `enabled: false`, restart post/pre/divergent =
  confirmed-postimage/confirmed-preimage/uncertain, delete tombstone =
  confirmed-postimage, no-op = confirmed-preimage, omitted path =
  uncertain, tombstone recreation = uncertain and blocked. Workspace
  identity: canonicalDir `D:\DEV\ai-command-center-port\workflows\post-m1-p05-platform-proof`, dev 4038179660, ino 281474977817781.
- Linux (WSL Ubuntu): `tsx scripts/p05-platform-proof.ts /tmp/p05-linux-ws`
  exit 0, 10/10 checks passed, `enabled: false`, same restart outcomes.
  Workspace identity: canonicalDir `/tmp/p05-linux-ws`, dev 73, ino 1885.
- Coverage (Windows full gate): global lines 97.14%, branches 93.36%,
  functions 98.98%, statements 97.11%; `coverage:check`: all 205
  production modules meet 90% thresholds. Full suite: 3723 passed,
  36 skipped (3759). Skips are pre-existing platform-conditional suites
  (e.g. Windows-only / Linux-only / macOS-only tests on the host running
  them), not P05 checks; P05 tests run on both Windows and Linux.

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
first-party module, distribution smoke). Browser jobs were not run for
this slice: it adds no UI/client code (server-only proof harness and
script); `npm run build` covers the client bundle. macOS and the
unresolved syscall windows remain explicitly disabled.
