# F6-6 LAN HTTP attempt — REMEDIATED, exception withdrawn (attempt 10)

Date: 2026-12-20. Starting HEAD `5d9ccd730288c46ea9335e2478433a78f6839981`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded; the LiteLLM test token was loaded
shell-only (`ACC_LITELLM_API_KEY`).

## What happened

An operator ruling suggested a private-LAN HTTP exception
(`allowPrivateLanHttp`) in `validateEndpointUrl`, and a run at
`17fa73b` used it: `ACC_E2E_PROVIDER_LIFECYCLE=1
ACC_E2E_PROVIDER_ENDPOINT=http://192.168.100.49:4000
ACC_E2E_PROVIDER_MODEL=glimmer:single-low` passed in 16.2s with a
provider plan approved (`plan-frozen` visible). Independent review
(`c50018cb`) rejected this as P1: the accepted technical specification
permits HTTP only on loopback and requires HTTPS elsewhere, and the
provider client attaches the configured bearer credential to calls
(`src/server/provider/client.ts`), so RFC1918 filtering and opt-in do
not protect the credential or request contents in transit.

## Remediation (this HEAD)

The production exception, its route plumbing, idempotency-intent
change and unit tests have been **fully reverted** to the pre-attempt
policy. `validateEndpointUrl` again accepts HTTP only for literal
loopback / validated `localhost` and HTTPS for any host. The 16.2s
plan approval is recorded here only as a demonstration that the
model path works when transport rules are bypassed — it is **not**
M0-03 evidence under the accepted policy.

## Status

- **M0-03: OPEN.** Requires an HTTPS-reachable LiteLLM endpoint, or a
  formal specification + ADR decision with security review amending
  the transport policy. No code in this slice changes that decision.
- **M0-06: OPEN.** Worker-attempt, review and acceptance legs are
  not yet driven by any harness (no UI controls in
  `RunsPanel.tsx`); the LAN run also covered plan+approve only.
- **M0-11:** pre-warmed `ornith-1.5:9b`, loopback-only, `1 passed
(42.1s)` fail-closed timeout. OPEN pending operator attestation.
- M0-09 record-only (ADR 0020); M0-07 applied-byte comparison and
  M0-10 product restore remain open.

## Verification

Provider-settings unit tests restored and passing; lint and
typecheck exit 0. Exact-head CI recorded after push.
