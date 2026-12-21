# M1-1a implementation notes (work item 1)

## M0-11 status (restated, per work item 1)

- M0 acceptance is **not** complete: merged ≠ accepted. M0-11
  (offline operator attestation) is deferred by operator ruling and
  stays open; M0-06 and M0-07 acceptance legs are open, and M0-09 /
  M0-10 are PARTIAL/record-only (ADR 0020). See
  `../m1-0/readiness.md` (sole acceptance authority).
- M1-1a preparation on merged seams (F1/F3/F4/F6) is permitted;
  M1a/M1b release still requires full M0 acceptance, including
  M0-11 attestation.

## Hidden-M0-dependency check (before coding)

No hidden M0 dependency was found. This foundation uses only merged,
verified seams: provider settings/probe (F3), managed process
ownership and reconciliation (F4/F6), and the durable event/store
contracts. It introduces no new migration, no route and no change to
LiteLLM behavior — an unavailable CLI leaves LiteLLM and history
usable (M1-A01/A09). Real CLI transport, installed authentication
and provider pins remain gated on D1 and external pins in the
adapter slices (M1-1b / M1-1c), not on M0.

## What this slice delivers

- `src/server/provider/cli/capability.ts` — capability key
  (provider, binary identity/version, OS, effective profile) with
  evidence invalidation on any relevant change; five distinct probe
  states (missing-installation, incompatible-version,
  unverified-authentication, authentication-failure,
  ready-read-only).
- `src/server/provider/cli/resolver.ts` — executables resolved only
  from trusted host configuration (explicit absolute paths from an
  environment allowlist); no PATH search.
- `src/server/provider/cli/adapter.ts` — adapter boundary: probe,
  start, normalized events (native ids scoped to invocation+session,
  separate host sequence), cancel, decision response; approval
  ledger records requests (native correlation, active invocation,
  expected run revision, policy) before replies, deduplicates input
  to one host decision, refuses stale revisions, and denies
  out-of-scope write/shell without escalation; local-only tasks fail
  closed before launch.
- `src/server/provider/cli/redaction.ts` — bounded frames with
  secret redaction before any normalized event is produced.
- `src/server/provider/cli/fake.ts` — deterministic fake provider
  surface for both adapters (the M1-1a handoff contract-suite fake).
- `tests/unit/cli-provider-contract.test.ts` — 30 tests.

Not delivered here (next slices): real Codex/Claude adapters,
installed-auth smokes, UI/API probe
states (M1-1a.1), and the reusable contract suite over real
envelopes.

## M1-1a.2 approvals-and-scope (this slice)

- `src/server/provider/cli/approval-store.ts` — `FileCliApprovalStore`:
  pending requests and decisions are persisted synchronously via
  sibling-temp-file + rename BEFORE any reply is returned; mutations
  run under an exclusive lock file with locked re-read/merge, and a
  lock naming a dead owner pid is reclaimed (verified by test; pid
  reuse is a documented residual risk). A new ledger over the same
  store reloads both pending and decided state, so duplicate/stale
  inputs produce one host decision across restarts, including when
  overlapping ledgers share one store path.
- `CliApprovalLedger` accepts an optional store; `decide` persists
  stale and out-of-scope decisions too. `CliApprovalRequest` gains
  `extraTools`, `configOverrides` and `providerProfile` — any extra
  tool/config, a non-read-only provider profile, a non-read action
  (write/shell/tool), an unscoped read or a policy mismatch is
  `denied-out-of-scope` with no escalation path, even under a
  nominally permissive provider profile.
- `FakeCliProviderAdapter.requestApproval` requires an active
  (running, session-matching) invocation; re-recording an already
  persisted request is idempotent. `approvalStorePath` option wires
  the durable store.
