# F6-6 provider lifecycle — bonsai-2:9b attempt (attempt 8)

Date: 2026-12-20. Starting HEAD `df3e2c73bd20c8cf13412a99be6ca13061805430`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded here.

## M0-06 — Ollama `bonsai-2:9b`: FAIL-CLOSED TIMEOUT (not completed)

Pre-warm: `POST http://localhost:11434/api/generate` with
`keep_alive: "10m"` loaded `bonsai-2:9b` (confirmed via `/api/ps`).

Command:
`ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_MODEL=bonsai-2:9b npx playwright test --config=playwright.provider-lifecycle.config.ts`
— **1 passed (42.7s)**. The test passes on its fail-closed assertions:
planning outcome `provider-failure`, detail
`provider failure: Provider call failed: endpoint timed out (no response
within the call budget)`, no `plan-revision` published, run state
`Failed`. Plan → approve → worker → review → acceptance did NOT
complete.

Precise reason: `bonsai-2:9b` is a thinking model; a trivial
structured plan-JSON probe against the same endpoint took **33.96s**
(warm, model already loaded), exceeding the product's
`PROVIDER_CALL_TIMEOUT_MS = 30_000` (`src/server/provider/client.ts:51`).
The timeout is generation latency, not model load (pre-warmed with
10m keep-alive). The same timeout was observed for `gemma4:12b` and
`ornith-1.5:9b` in attempt 7. Raising the timeout is a product decision
outside this evidence slice. M0-06 remains OPEN.

## M0-03 — real-model approval via remote LiteLLM: BLOCKED (proxy-side)

Coordinator-verified 2026-12-20: LiteLLM `http://192.168.100.49:4000/v1`,
model `glimmer:single-low`, test key returns **403
`key_model_access_denied`** on `/v1/chat/completions`,
`/v1/completions`, and `/chat/completions`; `/key/info` also denied
(key restricted to `llm_api_routes`). This is a proxy-side allowlist
issue, not fixable from this repo, and was not re-tried this attempt.
No Ollama run produced a real-model plan approval either, so there is
no local-model approval evidence to record separately. M0-03 remains
OPEN pending a key authorized for `glimmer:single-low` chat completions
and operator attestation.

## M0-11 — offline candidate: LOOPBACK-ONLY PATH, NOT ATTESTED

The bonsai run above exercised only loopback network paths: the E2E
webServer, browser, and provider endpoint (`http://localhost:11434`)
are all local; no external endpoint was configured and no
LiteLLM/cloud alias was used. What was NOT done: no firewall, hosts,
or network-namespace isolation was applied by the harness, and no
other ambient network activity was instrumented. This is an
offline-candidate observation only — M0-11 remains OPEN pending
operator attestation of a genuinely offline run (QA Q5).

## Unchanged

M0-09 record-only (ADR 0020, investigation-only, no exactly-once
claim); M0-07 applied-byte browser comparison and M0-10 product
restore remain OPEN. No production code changed this attempt.

## Verification

- Bonsai lifecycle (above): 1 passed (42.7s), fail-closed timeout.
- `npm run lint` — exit 0. `npm run typecheck` — exit 0.
- Exact-head CI: recorded in the attempt result after push.
