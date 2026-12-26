# H0 / P01 active record (post-M1 provider setup)

Checked commit: `a2dee32` (Merge PR #36, includes M1 #33, checkpoint #34,
coverage #35). Branch `feat/post-m1-provider-setup`, fast-forwarded from
`origin/develop` before editing. PR #36 was OPEN at session start and
merged during the session; its design docs are now merged under
`docs/post-m1-design/` (README, delivery, first-task, contracts,
start-mode). No unmerged-PR files were bundled.

## Verified against integrated code

- Provider routes exist as designed: `src/server/routes/provider.ts`
  GET/PUT `/api/v1/provider/settings` (CSRF + idempotency-key +
  `expectedRevision`, 409 on stale), GET `/api/v1/provider/availability`,
  POST `/api/v1/provider/probe` (CSRF, stateless, no idempotency key).
  `hasApiKey` is a presence boolean only; credential is
  `ACC_LITELLM_API_KEY` from the host environment, never rendered.
- P01 prerequisites present: authenticated shell (`SignedInShell.tsx`),
  provider routes, `Board.tsx`, `board-api.ts`/`runs-api.ts` patterns.
  No schema change needed — P01 reuses existing settings.
- Optional CLIs (codex, claude) report `unprobed` when no probe state is
  injected; P01 starts with both disabled and never masks LiteLLM.

## Inventory of blocked / outstanding M1 modes

- M1a / production M1b holds from `docs/dev/m1-6-release-evidence.md`
  (offline operator test, installed CLI status, live clone, board
  reorder, crash, verified apply) remain OPEN — branch integration is
  not release acceptance. Production writes remain blocked until
  ADR 0014 proof (P05/P06).
- Manual/YOLO switch + Start/Proceed: design only (`start-mode.md`,
  MODE-01..10). P01 supplies readiness only; launch/scheduling is P02–P03.
  No mode behaviour implemented in P01.

## P01 scope

- `src/client/provider-api.ts`, `src/client/ProviderSettings.tsx`
  (settings discovery, save draft, test/fix, stale-probe discard,
  409 draft preservation, missing-host-key guidance, CLIs disabled).
- `SignedInShell.tsx`: Provider setup nav view. `Board.tsx`: readiness
  banner (configured / not configured).
- Tests: `tests/unit/provider-api.test.ts`,
  `tests/unit/provider-settings-view.test.tsx` (fake fetch only).

## Live checks not run

- No live LiteLLM operator instance was available in this session;
  probe behaviour is covered with deterministic fake-fetch fixtures.
  Recorded explicitly — not claimed as live verification.
