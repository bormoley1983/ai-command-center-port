# F6-2 task record — guarded application and rollback

Status: IN PROGRESS (branch `feat/f6-integration-recovery`, PR #25; per operator
instruction m03851 the remaining F6 scope ships on this branch without per-subtask
PRs or confirmations).

Design authority: ADR 0014 (`docs/decisions/0014-f6-os-primitive-selection-and-proof.md`),
baseline §3/§4 (`docs/dev/f6-0-baseline-fault-model.md`), ADR 0013/0015.
Plan: `docs/first-deliverable-pack/f6-development-plan.md` §F6-2.

## Scope

Consume the F6-1 authorized intent (operation kind `file_apply`, run in
`applying`, per-path journal with pre/post identities) and apply it under
the verified per-OS identity/atomicity contract, or refuse without
touching anything.

1. Stage private content; persist each target's expected pre/post-image and
   operation order (migration 35 extends `operation_paths`).
2. Revalidate each target AND its ancestor chain (C4 `lstat`, never `stat`)
   at its mutation boundary; existing path guard stays.
3. Checkpoint actual outcomes, bytes (digests) and supported metadata (mode)
   per path; mark an operation complete only after EVERY expected post-image
   is verified (verified-release condition, baseline §4).
4. Sensitive contents stay out of logs; respect private artifact retention
   (C10 owner records = operation ids; cleanup only after the §4.4 release
   rule; F6-4 wires the startup sweep).
5. On failure: reverse-order rollback ONLY for app-owned post-images whose
   identity AND content are still verified; record per-path
   applied/restored/unchanged/uncertain; hold the reservation and enter
   `recovery_required` (typed `recoveryRequiredError`, ADR 0015) for
   incomplete rollback, failed verification, or ambiguous effects; never
   mark the whole operation successful from a subset.
6. Production gate: capability re-probe (workspace-scoped) + ADR 0014 §3
   enablement gate — on the current Node runtime production apply REFUSES
   with a typed error before any mutation (identity-bound primitive
   unavailable). Engine logic is fully tested through the backend seam with
   real OS primitives in sandbox fixtures + injected faults
   (`createFaultInjector`, `plantSymlink`, `createF6GitFixture`,
   `createF6NonGitFixture` — extend, never replace).

## Sub-slices (each verified before commit)

- [x] S1 ADR 0014 + this record.
- [ ] S2 migration 35 (`operation_paths` plan/checkpoint columns) + registry
      (`src/server/db/migrations-baseline.ts`) + TS vocabulary extension in
      `src/server/workspace/operations.ts` (full migration-34 DB state list;
      `recovery_required` operation status) + red→green schema tests.
- [ ] S3 apply engine (`src/server/workspace/apply.ts`): backend seam
      (bytes+mode, hooks at mutation boundaries), ancestor revalidation,
      pre-image capture+staging (C10 owner record), post-image verification,
      checkpointing, completion rule; typed production refusal.
- [ ] S4 rollback engine: reverse order, ownership+content verified,
      restored/unchanged/uncertain recording, `recovery_required` + holds
      preserved, intervening-edit preservation.
- [ ] S5 test matrix (plan §F6-2): exact bytes/modes for
      create/edit/delete/move; absent paths; Git + non-Git; concurrent edit
      before write; ancestor/link swaps; case + mode collisions; injected
      failure after each mutation/checkpoint; reverse rollback; filesystem/DB
      failures + restart; branch/index/unrelated-changes intact; C3/C6
      delete-op + tombstone proofs; coverage gate ≥90% lines AND branches
      (global + per first-party module).

## Key existing contracts (do not re-derive)

- Journal: `src/server/workspace/operations.ts` — `OperationStatus`,
  `OperationPathState`, `recordOperationPaths`, `updateOperationPath`,
  `listOperationPaths`, `markOperationStarted/Completed/Failed`,
  `recordOperationChildIdentity`; migration-34 columns on `operations`
  (`proposal_digest`, `decision_id`, `preflight_result`).
- Blocking predicate: `src/server/workspace/conflicts.ts` —
  `blocksConflictingWork`, `hasUnresolvedEvidence`,
  `ACTIVE_CLAIM_PATH_STATES`, `UNRESOLVED_EVIDENCE_PATH_STATES`,
  `VERIFIED_RELEASE_PATH_STATES` (`completed`/`restored`/`unchanged`).
- Staging: `src/server/workspace/content-store.ts` — `storeProposedContent`,
  `claimContent`, `readProposedContent`, `readBoundedContentBytes`.
- Reservations/holds: `src/server/workspace/reservations.ts` —
  `acquireReservation`, `releaseReservation`, `reconcileStaleReservations`.
- Intent entry: `src/server/runs/apply-intent.ts` — `FILE_APPLY_OPERATION_KIND
= 'file_apply'`, `applyIntent(app, {runId, proposalDigest, expectedRunVersion}, deps)`.
- Schema: `operations.status` has NO CHECK (any status persists);
  `operation_paths.state` CHECK (migration 34) = pending, applied, completed,
  restoring, restored, unchanged, uncertain, recovery_required, skipped.
  Migration registry: `src/server/db/migrations-baseline.ts`.
- Mechanism: `src/server/progress-log/safe-write.ts` (string-content,
  gated) — F6-2's backend seam is bytes+mode equivalent with the same
  hook/verification discipline (ADR 0014 §2 C2).

## Verification commands

- `npx tsc --noEmit`; `npx eslint src tests --max-warnings 0`;
  `npx vitest run tests/integration/f6-2-*.test.ts`;
  full suite + `npm run coverage` gate (pre-existing upstream violations on
  develop remain tracked separately — record, do not silently widen scope).
- Independent review: per AGENTS.md, arrange reviewer after checks; until
  then task status is "awaiting review" (never label self-review independent).
