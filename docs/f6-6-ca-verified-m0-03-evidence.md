# F6-6 CA-verified HTTPS LiteLLM lifecycle — remediation evidence

Date: 2026-12-21. Starting HEAD `0dfd2256695075af84820256bcd9bdb84e57029f`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded; the LiteLLM test token was loaded
shell-only (`ACC_LITELLM_API_KEY`).

## What changed (review dee5f730 remediation)

The operator installed a proper certificate on `litellm.lab.local`:
leaf `CN=litellm.lab.local` issued directly by `CN=Homelab Root CA`.
Coordinator verified 2026-12-21 that strict verification passes with
the PEM CA at `%LOCALAPPDATA%/HerdrFlows/runs/f6-closeout/homelab-root-ca.pem`
(openssl `Verify return code: 0`; Node `rejectUnauthorized: true`
returns HTTP 200). In response:

- `scripts/provider-forwarder.mjs`: the `ACC_FORWARDER_INSECURE_TEST`
  opt-in was **removed entirely**. Certificate verification is
  always on (`rejectUnauthorized: true`, explicit). A lab CA not in
  local trust stores is supplied via `ACC_FORWARDER_CA_FILE` (PEM
  bundle, read at startup; unreadable file exits 2). Plaintext
  `http:` upstreams remain refused.
- `tests/unit/provider-forwarder.test.ts`: 5 hermetic tests pin
  http rejection, default verification (untrusted → 502), the
  ignored legacy insecure flag (→ 502), CA-file trust (→ 200), and
  unreadable CA file (exit 2).

## M0-03 — real Windows LiteLLM plan approval under strict HTTPS: ACHIEVED

Command (no insecure flag):

```
ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_FORWARDER=1 \
ACC_E2E_FORWARDER_UPSTREAM=https://litellm.lab.local \
ACC_FORWARDER_CA_FILE=C:/Users/localadmin/AppData/Local/HerdrFlows/runs/f6-closeout/homelab-root-ca.pem \
ACC_E2E_PROVIDER_MODEL=glimmer:single-low \
npx playwright test --config=playwright.provider-lifecycle.config.ts
```

Chain: browser → production server → `http://127.0.0.1:<random>`
(loopback forwarder, CA-verified) → `https://litellm.lab.local`
(LiteLLM, Homelab Root CA). Alias `glimmer:single-low` for
coordinator, worker and reviewer. Result: `1 passed (21.5s)` —
attempt 1 schema-invalid (retried, fail-closed), attempt 2 plan
produced and approved (`plan-frozen` visible). This is
policy-compliant transport evidence: HTTPS with strict chain
verification against an operator-supplied CA.

## M0-06 — lifecycle legs

Driven through the production API: command approvals
(`requested: false`), worker proposal (state `reviewing`), verified
review invocation (`completed`, `applied: true`). The reviewer
returned `changes_requested` and the run returned to `executing`;
**acceptance was not reached**. As in attempts 11–12, the proposal
assembles from model plans that do not produce a non-empty patch in
this sandbox, so the reviewer correctly refuses them. The legs are
all implemented and driven; the remaining blocker is model plan
quality, recorded honestly rather than softened.

## Unchanged / still open

M0-11 offline candidate (attestation required); M0-09 record-only
(ADR 0020); M0-07 applied-byte comparison; M0-10 product restore.
Exact-head CI recorded after push.
