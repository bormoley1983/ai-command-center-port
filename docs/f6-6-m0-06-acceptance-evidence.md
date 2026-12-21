# F6-6 M0-06 lifecycle acceptance attempt — evidence

Date: 2026-12-21. Platform: Windows 11, Node 26.15.1, Playwright 1.65.2.
Chain: browser → production server → loopback forwarder
(`ACC_FORWARDER_CA_FILE`, strict HTTPS verification) →
`https://litellm.lab.local`, model `glimmer:single-low` for all roles.
Credential loaded shell-only; never recorded.

## Harness fixes (harness-only, no fail-closed assertion weakened)

- `tests/e2e/provider-lifecycle.spec.ts`: the post-approval legs are
  now driven as fix cycles (up to 4): command approvals → worker
  proposal → verified review → on `changes_requested`, the worker
  correction handoff (`POST /worker/correction`) → review again.
  Correction failure is a recorded fail-closed outcome.
- Command approvals: the harness reads the pending command from the
  detail response's top-level `pendingCommand`, then _denies_ it
  through `POST /decisions` (kind `command`, decision `deny`). No
  grant is submitted and no command is executed: Windows has no
  verified suspended-start adapter, so launch fails closed by
  design, and a denial satisfies the command-completion condition.
  The observed passing run returned `requested: false`, so the
  denial branch was not exercised in that run; it was exercised in
  earlier runs of this slice.
- Planning retries once on any provider failure (transient) and on
  non-read-only plans for the analysis goal; every provider-failure
  attempt is asserted fail-closed (no plan revision, terminal
  `Failed`, named reason) before any retry. A second non-read-only
  plan is approved as a recorded scope: approval never executes
  anything (commands are denied; no launch on Windows).

## Passing run (36.2s, `1 passed`, remediation re-run)

Plan approved (attempt 2) →
command-approval leg (`requested: false`) → worker proposal →
`reviewing` → verified review `completed`, `applied: true` →
`changes_requested` → correction handoff `failed` (`out_of_scope_output`:
"an analysis-only candidate carries no authorized file-operation
scope"), with the run verified still in `executing` afterwards.
Acceptance was **not reached** — recorded, not softened.

The remediation re-run exercised the tightened correction check:
the refusal was verified as `out_of_scope_output` and the run was
confirmed still `executing` afterwards. This run's plan shape is
logged (`second plan is non-read-only; approving recorded scope`
when applicable) and recorded below; the observed proposal carried
no file operations. A correction handoff cannot authorize
file operations through such a candidate — that requires a
candidate that already carries authorized operations. Earlier
runs in this slice with file-changing plans produced the same
correction refusal for the same reason; neither scope reached
acceptance.

## Why acceptance is blocked on Windows with this model

- File-operation intents are created only by worker tool execution
  (correction handoff) or command execution. Command execution on
  Windows fails closed (no verified suspended-start adapter).
- The correction handoff correctly refuses to add file operations
  to an analysis-only candidate.
- `glimmer:single-low` consistently produces plans whose proposals
  the verified reviewer returns `changes_requested` for (no
  operations / no proposed change).

A patch-bearing acceptance requires either a Windows
suspended-start adapter or a model that produces a correct
file-operation plan through the correction handoff. M0-06 acceptance
remains **OPEN**; all legs through verified review are driven and
recorded. M0-11 (offline attestation), M0-07, M0-10 unchanged;
M0-09 record-only (ADR 0020).
