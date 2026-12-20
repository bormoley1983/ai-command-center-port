# F6-6 private-LAN HTTP allowlist and M0-03/M0-06 evidence (attempt 10)

Date: 2026-12-20. Starting HEAD `5d9ccd730288c46ea9335e2478433a78f6839981`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded; the LiteLLM test token was loaded
shell-only (`ACC_LITELLM_API_KEY`).

## Policy implemented

`src/server/provider/settings.ts` — `validateEndpointUrl(raw, deps,
options)` gains an explicit `allowPrivateLanHttp` flag (default
`false`):

- HTTP: literal loopback / validated `localhost` (unchanged); plus
  RFC1918 private IPv4 LITERALS only (10/8, 172.16/12, 192.168/16)
  when the flag is `true`. Accepted LAN endpoints return
  `transportException: 'private-lan-http'` and the PUT response
  surfaces it alongside the stored endpoint, so the relaxed rule and
  destination are visible. The flag is also part of the idempotency
  intent (changing it is a different operation).
- DNS hostnames are never allowlisted; public IPs, link-local
  (169.254/16), multicast, 172.15/172.32 boundaries, embedded
  credentials, query/fragment and non-http(s) protocols stay
  rejected. HTTPS remains allowed for any host; the production HTTPS
  default is unchanged.
- Unit tests: `tests/unit/provider-settings.test.ts` covers loopback
  http, https, RFC1918 without/with flag, 172.15/172.32 boundaries,
  public/link-local/multicast, hostnames, credentials and flag
  non-relaxation (43 tests pass).

## M0-03 — real Windows LiteLLM plan approval: PROVEN

Command (dedicated config, gated):

```
ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_ENDPOINT=http://192.168.100.49:4000 \
ACC_E2E_PROVIDER_MODEL=glimmer:single-low \
npx playwright test --config=playwright.provider-lifecycle.config.ts
```

Endpoint `http://192.168.100.49:4000` (private-LAN http, flag set),
alias `glimmer:single-low` for coordinator, worker and reviewer.
Result: `1 passed (16.2s)`; planning outcome `plan`; the plan was
approved and `plan-frozen` was visible. This is a real Windows
LiteLLM plan approval, distinct from the local Ollama path.

## M0-06 — provider-backed lifecycle: plan+approve proven, remainder not yet driven

The same run proves plan generation against the provider and plan
approval end to end. The worker-attempt, review and acceptance legs
are not exercised by this harness: `RunsPanel.tsx` exposes no
worker/acceptance controls (only `start-planning`, `approve-plan`,
`reject-plan`, `cancel-run`, cycle-cap controls), so those legs are
scheduler/API-driven and need a dedicated leg. **M0-06 remains
PARTIALLY OPEN** pending that worker→review→acceptance leg.

## M0-11 — offline candidate (unchanged)

Pre-warmed `ornith-1.5:9b`, loopback-only:
`ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_MODEL=ornith-1.5:9b`
— `1 passed (42.1s)`, fail-closed timeout. No network isolation
performed; **M0-11 remains OPEN** pending operator attestation.

## Unchanged

M0-09 record-only (ADR 0020); M0-07 applied-byte comparison and M0-10
product restore remain open. Exact-head CI recorded after push.
