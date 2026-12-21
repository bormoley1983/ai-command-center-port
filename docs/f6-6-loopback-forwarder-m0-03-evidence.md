# F6-6 loopback forwarder — M0-03 / M0-06 evidence (attempt 11)

Date: 2026-12-20. Starting HEAD `6db05d303bd0932c5d2caa3494c5a5ea3e9b493c`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded; the LiteLLM test token was loaded
shell-only (`ACC_LITELLM_API_KEY`).

## Forwarder (TEST-ONLY, not a production feature)

`scripts/provider-forwarder.mjs` (Node stdlib `http`/`https` only, no
dependencies) listens on `127.0.0.1` (random per-run port unless
`ACC_E2E_FORWARDER_PORT` is set) and proxies `/v1/*` to
`ACC_E2E_FORWARDER_UPSTREAM` (default `https://192.168.100.49:4000`),
forwarding headers and bodies unchanged except hop-by-hop headers.
It never logs `Authorization`. The upstream hop is **HTTPS only with
certificate verification** — a plaintext upstream is refused at
startup. **The production validator is unchanged**: HTTP remains
loopback-only, HTTPS elsewhere (the private-LAN exception from
attempt 10 was reverted at `af32e86` and is not reintroduced).

Wiring: `tests/e2e/provider-lifecycle-global-setup.ts` runs the base
E2E account provisioning, then starts the forwarder when
`ACC_E2E_PROVIDER_FORWARDER=1` and sets
`ACC_E2E_PROVIDER_ENDPOINT=http://127.0.0.1:<port>` for the workers;
`globalTeardown` stops it and removes the per-run directory. The
dedicated `playwright.provider-lifecycle.config.ts` uses this
setup; the regular suite never does.

Note: the current LiteLLM speaks plain HTTP only on :4000 (HTTPS
fails TLS). Runs made through a plaintext upstream before this
restriction were therefore harness diagnostics, not policy-compliant
evidence, and are superseded by this section.

## M0-03 — real Windows LiteLLM plan approval: OPEN (pending HTTPS endpoint)

The forwarder now refuses plaintext upstreams, so the gated
lifecycle cannot run against the plain-HTTP LiteLLM until an
HTTPS-reachable provider endpoint exists. Earlier plaintext-LAN
runs (plan approval in 12.9s/21.3s) demonstrated the model path only
and are **not** counted as M0-03 evidence under the accepted
transport policy (technical-specification.md §18).

The recorded command once an HTTPS endpoint exists:

```
ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_FORWARDER=1 \
ACC_E2E_FORWARDER_UPSTREAM=https://<provider-host>:<port> \
ACC_E2E_PROVIDER_MODEL=glimmer:single-low \
npx playwright test --config=playwright.provider-lifecycle.config.ts
```

## (Superseded) M0-03 runs through the plaintext upstream — diagnostics only

Command (dedicated config, gated):

```
ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_FORWARDER=1 \
ACC_E2E_PROVIDER_MODEL=glimmer:single-low \
npx playwright test --config=playwright.provider-lifecycle.config.ts
```

Endpoint chain was browser → production server →
`http://127.0.0.1:<random>` (forwarder) → `http://192.168.100.49:4000`
(LiteLLM, plaintext). Alias `glimmer:single-low` for coordinator,
worker and reviewer. Passing runs: 12.9s (plan+approve) and 21.3s
(full harness). Plan generation and plan approval (`plan-frozen`
visible) completed against the real Windows LiteLLM provider, but
the plaintext upstream hop makes these runs non-compliant evidence
for M0-03.

## M0-06 — full lifecycle: plan→approve→worker proposal→verified review driven; acceptance not reached

The spec now drives post-approval legs through the production API
from the browser context (the UI has no worker/review/acceptance
controls): worker command approvals, worker proposal, verified
review dispatch, then acceptance when the review approves. Final
run (21.3s): planning outcome `plan`; command approvals
`{"requested": false}` (no commands); worker proposal assembled,
state `reviewing`; verified review invocation `completed`,
`applied: true`, probe evidence all `supported` (see below), but
outcome `changes_requested` — "Proposal contains no operations, so
there is no proposed change to review". The run returned to
`executing` (fix cycle); acceptance was not reached. Across six
attempts the model produced operation-free plans (empty `changes`)
or schema-invalid plans; the reviewer correctly refused them. This
is a recorded model-output limit, not a harness gap: the acceptance
leg is implemented and will fire when a proposal is approved.

Fixes that made the review leg reachable:

- Capability probes in `src/server/provider/probe.ts` used
  `max_tokens: 1`; a reasoning model can never emit JSON/tool calls
  in one token, so structured-output was always `unsupported` and
  review dispatch was `capability_denied`. Raised all four probe
  requests to `max_tokens: 256` (still cheap, still requires JSON).
- The proposal leg tries the patch path first and falls back to
  `analysisResult` only on the server's explicit "empty patch"
  refusal.
- Fail-closed planning reasons now also include schema-validation
  refusals (`Invalid input` / `Unrecognized keys`), alongside the
  scenario-specific `timed out` / `unreachable`.

## M0-11 — offline candidate (unchanged)

Pre-warmed `ornith-1.5:9b`, loopback-only, `1 passed (42.2s)`
fail-closed timeout. OPEN pending operator attestation; not claimed
closed here.

## Unchanged

M0-09 record-only (ADR 0020); M0-07 applied-byte comparison and
M0-10 product restore remain open. Exact-head CI recorded after
push.
