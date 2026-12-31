# F6-6 provider lifecycle — LiteLLM attempt (attempt 9)

Date: 2026-12-20. Starting HEAD `14de2b76dab378e1e413ca4c5a0b189d01069c6f`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded here; the LiteLLM test token was
loaded shell-only (`ACC_LITELLM_API_KEY`) from the coordinator env file.

## M0-06 / M0-03 — LiteLLM `glimmer:single-low`: BLOCKED by transport policy, not the model

Coordinator re-verified and re-confirmed here: `POST
http://192.168.100.49:4000/v1/chat/completions` with model
`glimmer:single-low` and the test token returns **200 in 748ms**
(content `{"ok": true}`, `finish_reason: stop`, with `max_tokens: 2048`).
The model itself is fast and reachable. Two transport blockers prevent
the production harness from using it:

1. **Plain-HTTP LAN endpoint rejected at settings validation.**
   `validateEndpointUrl` (`src/server/provider/settings.ts:262`) allows
   `http:` only for literal loopback/`localhost`; other hosts require
   `https:`. Configuring `http://192.168.100.49:4000` through the
   production route fails the settings PUT (observed: 400).
2. **HTTPS to the same host is unreachable.** `https://192.168.100.49:4000`
   fails TLS (`ERR_SSL_WRONG_VERSION_NUMBER` from Node fetch; Windows
   Schannel `SEC_E_INVALID_TOKEN` from curl) — the server speaks plain
   HTTP on :4000 only. With the endpoint configured over `https:`,
   the browser lifecycle reached planning and failed closed:
   `provider failure: Provider call failed: endpoint unreachable: fetch
failed` (run `Failed`, no plan revision).

Unblocking options (operator/product decision): terminate HTTPS in
front of the LiteLLM proxy, or deliberately extend the endpoint policy
to allow operator-declared private-LAN http endpoints. No plan approval
was produced, so **M0-03 remains OPEN** and there is no local-model
approval evidence to record separately. The spec now parameterizes
endpoint/model/classification via `ACC_E2E_PROVIDER_*` env vars and
accepts `unknown` classification (operatorConfirmedLocal=false) for
non-loopback endpoints.

## M0-11 — offline candidate: `ornith-1.5:9b` pre-warmed, loopback-only

Pre-warm: `POST http://localhost:11434/api/generate` with
`keep_alive: "10m"` loaded `ornith-1.5:9b`. Command:
`ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_MODEL=ornith-1.5:9b npx
playwright test --config=playwright.provider-lifecycle.config.ts` —
**1 passed (42.2s)**, fail-closed timeout as in attempts 7–8
(plan generation exceeds `PROVIDER_CALL_TIMEOUT_MS = 30_000`).
Only loopback network paths were exercised (webServer, browser,
Ollama). What was NOT done: no firewall/hosts/network-namespace
isolation and no ambient-network instrumentation — so this remains an
offline-candidate observation only. **M0-11 remains OPEN** pending
operator attestation.

## Unchanged

M0-09 record-only (ADR 0020); M0-07 applied-byte browser comparison
and M0-10 product restore remain OPEN. The only code change this
attempt is harness-side: env parameterization of the provider-lifecycle
spec (endpoint/model/classification, with classification defaulting
from the endpoint host — loopback only claims `local`) and a
scenario-specific fail-closed reason assertion (loopback: `timed out`;
remote: `unreachable`). No fail-closed assertion was weakened: no plan
revision is published and the run must end `Failed` on any provider
failure.

## Verification

- LiteLLM direct probe: 200, 748ms.
- LiteLLM lifecycle (https endpoint): 1 failed on the pre-generalization
  timeout-only assertion; failure detail confirmed unreachable/TLS.
- ornith-1.5:9b lifecycle (pre-warmed): 1 passed (42.2s).
- `npm run lint` — exit 0. `npm run typecheck` — exit 0.
- Exact-head CI: recorded in the attempt result after push.
