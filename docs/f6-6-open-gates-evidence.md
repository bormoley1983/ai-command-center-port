# F6-6 open-gates evidence (attempt 7)

Date: 2026-12-20. Starting HEAD `54b69548df5ea2d4b0a0ed9f4d77264b4fb0f6f4` (PR #31).
Platform: Windows 11, Node 26.15.1, Playwright 1.65.2. Credential values are
never recorded here; the LiteLLM test token was loaded shell-only from
`%LOCALAPPDATA%/HerdrFlows/runs/f6-closeout/litellm-test-credential.env`.

## M0-06 — provider-backed full-lifecycle browser E2E: ATTEMPTED, NOT CLOSED

New spec `tests/e2e/provider-lifecycle.spec.ts` (serial, run in isolation —
it configures provider settings on the shared per-run E2E DB; other specs
assert the unconfigured-provider 409). It signs in, configures provider
settings via `PUT /api/v1/provider/settings` from the browser context,
creates a card + run via the UI, clicks `start-planning`, and races
`plan-revision` / `run-provider-failure` / `error-strip` (180s).

### Remote LiteLLM (operator-provided, preferred): BLOCKED on key-model access

- `https://192.168.100.49:4000` — TLS handshake fails from this client
  (`ERR_SSL_WRONG_VERSION_NUMBER`; Windows Schannel `SEC_E_INVALID_TOKEN`);
  the server answers plain HTTP on :4000 (`401` without a key).
- With the test token over `http://192.168.100.49:4000`: `/v1/models`
  returns 200 listing only `glimmer:single-low`, but
  `POST /v1/chat/completions` with model `glimmer:single-low` returns
  **403 `key_model_access_denied`** — the key is provisioned for
  `llm_api_routes` but not for that model. `/health` returns 403 for the
  same key (route not allowed). Missing precondition: a key authorized
  for `glimmer:single-low` chat completions (QA Q1/Q2/Q4), or a
  differently-named authorized alias.

### Ollama fallback (`http://localhost:11434`, `gemma4:12b`): FAIL-CLOSED TIMEOUT

Command: `ACC_E2E_PROVIDER_LIFECYCLE=1 npx playwright test --config=playwright.provider-lifecycle.config.ts`
— **1 passed (42.2s)**. The spec is gated behind `ACC_E2E_PROVIDER_LIFECYCLE=1`
(because it mutates provider settings on the shared per-run E2E DB): the main config testIgnores it and it runs only under the dedicated playwright.provider-lifecycle.config.ts, which generates its own per-run DB, so CI run 50651018259 initially failed on this
interaction and the gate was added before the next commit. The test passes because it asserts the fail-closed
outcome: planning outcome `provider-failure`, detail
`provider failure: Provider call failed: endpoint timed out (no response
within the call budget)`, run state `Failed`, no plan revision published.
Root cause: plan generation by gemma4:12b exceeds the product's
30s `PROVIDER_CALL_TIMEOUT_MS` (`src/server/provider/client.ts:51`).
A second run with `ACC_E2E_PROVIDER_MODEL=ornith-1.5:9b` (operator-
provided local model, verified present alongside gemma4:12b) produced
the identical fail-closed timeout (1 passed, 42.1s), so the timeout is
not gemma-specific. Endpoint+alias per run: `http://localhost:11434` /
`gemma4:12b` and `http://localhost:11434` / `ornith-1.5:9b`.
So no plan/approve/worker/review/acceptance stages were reached in a
browser against either endpoint. M0-06 remains OPEN pending an
authorized LiteLLM key (or a provider model that plans inside 30s) and
operator ruling on Ollama-vs-LiteLLM (QA Q4).

## M0-10 — restore: FILE-LEVEL DRILL ONLY (QA Q6 pending)

No backup/restore route exists in `src/server/routes` and no product
restore feature exists. Drill performed 2026-12-20 with `node:sqlite`
(`DatabaseSync`, the ADR 0003 driver): created a temp DB with a marker
row, copied it to `service.db.bak` (sha256
`4be95a3cdd2668c0dda2302605d673db2229591453b1ae88e0e3fda0c4af459b`),
corrupted the live marker to `corrupted`, restored by copying the backup
over the live file, and verified the marker returned to
`original-marker-1797784343822` — **RESTORE DRILL: PASS**. This is
evidence that file-level copy/restore works; it is NOT product-restore
evidence and does not close M0-10 restore. M0-10 restore remains OPEN
pending operator ruling (QA Q6).

## M0-07 / seeded per-path recovery: NO NEW BROWSER LEG (honest record)

- `tests/e2e/review-acceptance.spec.ts` already drives acceptance from
  the signed-in browser context and asserts workspace file bytes are
  unchanged on refusal (e.g. lines 393/422) — this is browser-context
  API evidence with byte assertions, not a UI-driven applied-byte
  comparison after a successful worker apply. That remaining stage
  requires a real worker attempt and is provider-gated (M0-06).
- `tests/e2e/recovery.spec.ts` registers a project and exercises the
  recovery panel's empty/ready rendering through the UI only — it does
  NOT seed in-flight operation state. Its own header records that
  mid-operation recovery still requires a seeded in-flight operation and
  remains an open M0-11 item; no seeded per-path recovery browser leg
  exists today.
- No tests were weakened and no API-level evidence is claimed as
  browser evidence. These two gaps remain OPEN and provider/operator
  gated.

## M0-09 — record-only (ADR 0020)

Unchanged. Investigation-only scope per accepted ADR 0020; no
exactly-once claim is made and no new evidence was attempted this
attempt. Remains OPEN as a recorded limitation (QA Q7 pending).

## M0-03 and M0-11 — remain OPEN

M0-03 (real Windows LiteLLM demo with real-model plan approval) and
M0-11 (offline operator demo) remain OPEN pending operator attestation
and answers to QA Q1–Q5 (LiteLLM key, model aliases, demo scope,
endpoint ruling, offline-demo procedure/sanitization). The remote
LiteLLM probe above shows the current test key cannot serve M0-03 as
supplied.

## Verification this attempt

- `npx playwright test tests/e2e/provider-lifecycle.spec.ts --project=chromium`
  — 1 passed (42.2s) at `54b6954` + spec fix (fail-closed timeout).
- `npm run lint` — exit 0. `npm run typecheck` — exit 0.
- Restore drill (node:sqlite script above) — PASS.
- Exact-head CI: recorded in the attempt result after push.
