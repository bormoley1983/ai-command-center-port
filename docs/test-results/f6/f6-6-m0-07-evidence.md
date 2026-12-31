# F6-6 M0-07 applied-byte and Git/non-Git evidence

Date: 2026-12-21. Platform: Windows 11, Node 26.15.1, Vitest 5.1.2.
This evidence is recorded separately from candidate evidence
(`docs/test-results/f6/f6-6-candidate-evidence.md`), which is not sufficient for
M0-07. No provider or credential was involved; local-only.

## Test

`tests/integration/m0-07-applied-bytes.test.ts` (4 tests, all
passing). Each test seeds a real run chain (frozen plan, patch-bearing
proposal with three-way identities, verified approved review, held
reservation) and drives the production `applyIntent` service, then
the guarded `applyOperation` engine.

### Non-Git project

- `applyIntent` is intent-only: the run moves to `applying` while the
  target file still holds the base bytes.
- After `recordApplyPlan` + `applyOperation`, the target holds
  **exactly** the proposed bytes (byte-for-byte `Buffer` equality and
  SHA-256 match); the journal reports
  `{ relPath, state: 'completed', appliedDigest }` and the operation
  is `completed`.

### Git project

- With an unrelated staged user modification (`other.txt`) present,
  `applyIntent` leaves `git status --porcelain` and the staged file
  list byte-identical and the target untouched.
- After apply, the target holds exactly the proposed bytes,
  `git status --porcelain` is exactly `M  other.txt\n M src/x.ts`,
  and the staged modification remains staged only. The staged
  blob bytes (`git show :other.txt`), the worktree copy, HEAD
  and the current branch are captured before intent and asserted
  byte-identical after intent and after apply.

### Rejection (both paths)

- A target drifted after review is refused by `applyIntent` with a
  typed 409 on **both** paths (parameterized): drifted bytes
  preserved, run still `awaiting_acceptance`, no `FILE_APPLY`
  operation, no acceptance decision, event count unchanged; in the
  Git variant HEAD, branch, staged blob and worktree copy of the
  unrelated file are also unchanged.

### Production backend gap (recorded, not hidden)

- `getApplyBackend()` returns `null` (ADR 0014 proof obligation).
  `applyOperation` without an injected backend refuses with a typed
  409 before any filesystem mutation. The applied-byte assertions
  above therefore use a test backend that writes real bytes and
  re-verifies target identity at the mutation boundary; a
  production-platform backend proof remains a follow-up. The
  accept-intent recording, preflight, journal and Git/non-Git
  assertions do not depend on that backend.

## Scope remaining

M0-07's browser-E2E surface (accept through the UI and observe the
applied bytes in the project) and the production apply backend are
not covered by this slice. The API/filesystem assertions required
for the Git and non-Git paths are now separately recorded here.
