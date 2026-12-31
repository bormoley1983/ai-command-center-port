# F6-6 M0-10 restore / deletion drill — evidence

Date: 2026-12-21. Local-only. No production code changed and no
backup/restore feature was added: no backup/restore route exists in
`src/server/routes`, and adding one is a maintainer decision.

## File-level restore/deletion drill (local SQLite data)

`tests/integration/m0-10-restore-drill.test.ts` (3 tests), driving
the production apply-intent service and the guarded apply engine on
the same seed shape as M0-07, against an in-memory SQLite database:

- After `applyIntent`, the content store is byte-identical to its
  pre-intent snapshot (intent recording is journal-only) and the
  run is `applying`; after apply the target holds exactly the
  proposed bytes and a completed `FILE_APPLY` operation is
  journaled.
- Restore after corruption: the target is overwritten with garbage,
  then restored from the journal's recorded postimage digest plus
  the content-addressed content-store object (digest verified
  before writing) — exact byte equality and SHA-256 asserted.
- Restore after deletion: the target is removed, then restored the
  same way — exact byte equality asserted.
- Tampered content-store bytes: the restore refuses with a digest
  mismatch and leaves the target's sentinel bytes untouched.

The restore step is an operator drill procedure over the local
SQLite journal + content store, not a product route.

## Browser dashboard leg

`tests/e2e/m0-10-restore-drill.spec.ts` (1 test, 3 browsers):
sign in, register a non-Git fixture project, create a card, then
reload the page fully and assert the board, the card and the
non-Git badge are re-rendered from persisted data — a read-only
persistence assertion against the throwaway E2E database.

## Verification

- `npm test -- --run tests/integration/m0-10-restore-drill.test.ts`:
  3 passed.
- `npx playwright test --config=playwright.config.ts
tests/e2e/m0-10-restore-drill.spec.ts`: 3 passed (chromium,
  firefox, webkit).
- `npm run typecheck`, `npm run lint`: clean.
