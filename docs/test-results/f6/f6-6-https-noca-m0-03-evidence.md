# F6-6 HTTPS (no CA) via loopback forwarder — M0-03 / M0-06 evidence (attempt 12)

Date: 2026-12-21. Starting HEAD `244ceaeff81a662ef141eeb731952df6d78eb3a2`
(PR #31). Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Credential values are never recorded; the LiteLLM test token was loaded
shell-only (`ACC_LITELLM_API_KEY`).

> **SUPERSEDED — historical record only.** The insecure opt-in
> (`ACC_FORWARDER_INSECURE_TEST`) and commands described below were
> removed: at the current HEAD the forwarder always verifies the
> upstream chain and ignores that variable (pinned by
> `tests/unit/provider-forwarder.test.ts`). For current,
> CA-verified instructions see `docs/test-results/f6/f6-6-ca-verified-m0-03-evidence.md`.
> Do not run the no-CA procedure below against a current build.

## CA status — read this first

**HTTPS with untrusted-chain verification disabled in TEST ONLY.**
`https://litellm.lab.local/` (DNS → 192.168.100.49 via pi.hole)
serves HTTPS with a leaf issued by `CN=Caddy Local Authority - ECC
Intermediate`; the server sends the leaf only, with no AIA, and the
intermediate is not in local trust stores. Strict verification fails
(`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, verified with Node
`https.request`); verification-disabled calls return 200. The runs
below are therefore **not policy-compliant production evidence**;
strict verification remains pending the Caddy intermediate / a CA.

## Forwarder change

`scripts/provider-forwarder.mjs` gained an explicit, test-only
opt-in: `ACC_FORWARDER_INSECURE_TEST` must be **exactly `1`** to set
`rejectUnauthorized: false` on the HTTPS upstream. Default and any
other value (including `true`) keep `rejectUnauthorized: true`.
Plaintext `http:` upstreams are still refused (exit 2) with the flag
set. Insecure mode logs a prominent warning (no credentials). Two
hermetic unit tests (`tests/unit/provider-forwarder.test.ts`, local
self-signed HTTPS upstream) pin: http upstream rejected with flag,
default 502 on untrusted cert, `true` does not opt in, exact `1`
proxies 200. A related fix drops the client's `host` header so
name-based upstreams (Caddy) accept forwarded requests.

## M0-03 — real Windows LiteLLM plan approval via HTTPS: ACHIEVED (test-only TLS)

Command:

```
ACC_E2E_PROVIDER_LIFECYCLE=1 ACC_E2E_PROVIDER_FORWARDER=1 \
ACC_E2E_FORWARDER_UPSTREAM=https://litellm.lab.local \
ACC_FORWARDER_INSECURE_TEST=1 \
ACC_E2E_PROVIDER_MODEL=glimmer:single-low \
npx playwright test --config=playwright.provider-lifecycle.config.ts
```

Endpoint chain: browser → production server →
`http://127.0.0.1:<random>` (loopback forwarder, insecure-test mode)
→ `https://litellm.lab.local` (LiteLLM, Caddy Local Authority chain).
Alias `glimmer:single-low` for coordinator, worker and reviewer.
Observed: planning attempt 1 produced a plan, approved
(`plan-frozen` visible) in 18.4s. A second run approved a plan on
attempt 2 after the first produced no file-changing steps.

## M0-06 — lifecycle legs

Driven through the production API from the browser context:
command approvals (`requested: false`), worker proposal, verified
review invocation (`completed`, `applied: true`, all capability
checks `supported`), then acceptance when the review approves. The
verified reviewer returned `changes_requested` ("Proposal contains
no operations…") because the proposal assembled from these model
plans fell back to analysis-only (empty patch refused without an
analysis result). The run returned to `executing`. **Acceptance
was not reached** — recorded, not softened: the legs are all
implemented and driven; the blocker is model plan quality in this
sandbox (plans do not assemble a non-empty patch), not harness
coverage. Harness improvements this attempt: retry planning once on
schema-invalid plans and once on plans with no file-changing steps
(fresh run each time, fail-closed assertions unchanged).

## M0-11 — offline candidate (not re-driven this attempt)

The previously recorded candidate evidence stands from attempts
7–11 (pre-warmed `ornith-1.5:9b`, loopback-only, `1 passed
(42.2s)`, fail-closed timeout). This attempt could not re-drive
it: the Ollama instance now running on this machine has an empty
model store (`/api/tags` → `[]`), so `ornith-1.5:9b` returns HTTP
404 and the run fails closed on that. Re-driving requires
reinstalling the model. OPEN pending operator attestation.

## Unchanged

M0-09 record-only (ADR 0020); M0-07 applied-byte comparison and
M0-10 product restore remain open. Exact-head CI recorded after
push.
