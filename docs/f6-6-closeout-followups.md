# F6-6 closeout follow-ups — evidence addendum

Supplements `docs/f6-6-candidate-evidence.md` (tested revision
`e1301e07553a3e517245c411114ab90e34dcc198`). This addendum records what
was actually delivered after that checkpoint, and what remains open.
Nothing here upgrades a PARTIAL/OPEN row to complete without the evidence
named for it.

## Delivered in this follow-up

### Three-platform CI at the `7c2ee92` checkpoint — HISTORICAL (superseded)

This is evidence for `7c2ee928cebfdcb626a31cfe0d56508ac3188869` only,
not for the current candidate. The current candidate
(`dc6ba773fff850f99c26888d4d262446de0a1862`) is covered by run
`50618015598`, which FAILED only on `E2E Tests (macos-latest)`
[webkit] — the open macOS WebKit full-keyboard-access platform
limitation recorded below. Green three-platform CI at the current
candidate is therefore OPEN. Historical result for `7c2ee92`:
GitHub Actions run `50595588821` (CI) and `50595588809` (CI Fast) for
`feat/f6-6-closeout` at `7c2ee928cebfdcb626a31cfe0d56508ac3188869`
(candidate-evidence checkpoint): **all jobs success**, including
`Test (windows-latest)`, `Test (ubuntu-latest)`, `Test (macos-latest)`,
`E2E Tests` on all three platforms, `Coverage gate verification`,
`Capability probes` on all three, container smoke and backup interchange.
Verified via `gh run view` on 2026-12-20.

### M0-08 standalone recovered-path report — DONE (generated artifact)

Pinned artifact: `docs/f6-6-m0-08-recovered-path-report.json`, generated
2026-12-20 by the `M0-08 recovered-path report` test in
`tests/integration/f6-2-rollback.test.ts` (set `F6_08_REPORT_OUT` to
regenerate; `F6_08_TESTED_REVISION` records the SHA it ran against).
The fault-injection run writes garbage for the `file.txt` postimage
(digest mismatch at verification): `new.txt` was rolled back
(`restored`, absent on disk), `file.txt` is `uncertain` and present, and
the operation is held in `recovery_required`. The report contains only
relative paths, final states, backend call labels and the tested
revision — no absolute paths, file contents or credentials. The same
file additionally asserts that clean rollbacks record `restored` per
path and that user-modified create postimages are preserved as
`uncertain`, never deleted. No production change.

### Recovery-panel browser evidence (M0-11 partial) — Windows-local only, empty/ready state

`tests/e2e/recovery.spec.ts`: keyboard-only Tab navigation + Enter
activation of "Refresh recovery status" (asserting the project-scoped
recovery GET) and no horizontal overflow at a 360px viewport.
**6 passed on Windows (chromium/firefox/webkit-2388) at `dc6ba77`**;
this does NOT establish macOS WebKit keyboard operability (see the
open platform limitation below) and does not cover seeded per-path
recovery evidence, which still requires a seeded in-flight operation
and remains open (see below).

## M0-03 real Windows LiteLLM demonstration — PARTIAL (real provider exercised)

Environment (Windows, 2026-12-20): LiteLLM proxy installed from PyPI in
an isolated venv (`litellm[proxy]`), config pointing `local-gemma` at a
genuinely local Ollama `gemma4:e4b` on `127.0.0.1:11434`; proxy on
`127.0.0.1:4000`, local master key only, no hosted endpoint. Driver:
`.agent-work/m0-03-demo.mts` (not committed; temp DB + workspace).

Observed (fresh DB each run, via `createServer` + `server.inject`):

- Direct proxy call returned `LITELLM-OK` with usage — real LiteLLM→Ollama.
- App `PUT /api/v1/provider/settings` (loopback endpoint, alias
  `local-gemma`, operator-confirmed local) — 200.
- App `POST /api/v1/provider/probe` — 200; reachability, authentication,
  model-availability and tool-calling `supported`; structured-output
  `unsupported` (model returned plain text in the probe's small check).
- `POST /api/v1/runs` — 201 draft.
- `POST /api/v1/runs/:id/plan` against the real model — invoked the
  provider and failed closed on schema validation (e.g. dependency not a
  UUID; step `kind` not in the enum) and, with `gemma4:12b`, on the
  app's 30s call budget. Runs ended `failed` with the reason recorded.
- Restart against the same DB file: run persisted (`state=failed`,
  version 3).

**Not demonstrated:** a schema-valid plan and plan approval (`executing`)
from a real model. The local reasoning models either exceeded the 30s
budget (`gemma4:12b`) or produced near-valid but invalid plans
(`gemma4:e4b`, even with `think: false` via the LiteLLM config). M0-03
remains PARTIAL; a stronger local model or a prompt/schema change is
needed. Do not treat this as a plan-approval demonstration.

## Still open

1. **M0-03 plan approval with a real model** (above).
2. **M0-11 offline operator demo** — internet was enabled for the M0-03
   runs and no complete project workflow with acceptance-after-restart
   was performed. Checklist `docs/f6-6-m0-11-checklist.md` remains
   unchecked; operator sign-off still required.
3. **M0-09 real crash continuation** — real SIGKILL DB-crash recovery and
   startup-reconciliation classification are tested (111 targeted tests
   above; CI three-platform). Executing a supported continuation exactly
   once after a real crash is not a supported path in this build for
   partial/uncertain operations (investigation-only, ADR 0020); that
   product limitation stands.
4. **M0-06 provider-backed full-lifecycle browser E2E** and the
   M0-10 dashboard UI assertions at a candidate.
5. **Whole-PR independent release review** and merge — operator-controlled.

## macOS WebKit recovery-tab fix (candidate 408539e follow-up)

GitHub Actions run 50614522361 (`E2E Tests (macos-latest)`) failed
1/89 at the recovery Tab loop: 60 Tab presses never reached
"Refresh recovery status" on WebKit (all retries); Chromium/Firefox
passed. Diagnosis (hypothesis, unverified on macOS WebKit): the refresh
control is a plain native `<button>` first in its section, so a
tabIndex/focusability defect is unlikely, but the failed run alone
does not establish that the button is in WebKit's tab sequence or that
the sequence exceeds 60 stops — it establishes only that 60 Tab
presses did not reach it. The working hypothesis is that the board's
many focusable controls above the panel plus WebKit's starting focus
make the fixed 60-stop budget insufficient. Fix (tests only): the loop
is now bounded by a full tab-order cycle detected on DOM node identity
(repeated node without reaching the control = failure; 500-stop safety
cap reported separately), still keyboard-only, no `focus()`, and the
Enter → project-scoped recovery GET (200) assertion is unchanged. The
hypothesis stays open until a macOS WebKit run or focus trace verifies
it.
Verification: Chromium + Firefox recovery specs 4 passed; lint and
typecheck pass. Local Windows WebKit (webkit-2388) could not exercise
the loop: all attempts failed earlier in the shared
`ensureProjectWithPrefix` setup (`project-select` never appears — a
pre-existing load-timing race on this machine, not the Tab loop; the
macOS CI run did reach the loop). macOS WebKit verification is
deferred to three-platform CI at the new candidate; that CI is NOT
recorded as done here.

## CI run 50615654644 follow-up (candidate 8a664e7)

(A) macOS E2E: recovery Tab loop failed on both webkit and chromium
with "tab-order cycle detected". Local Tab trace shows only 10 stops
with Refresh as stop 6, so the previous expando cycle check was
tripping before reaching the control on macOS — consistent with focus
landing on a node that React replaces on re-render (identity lost) or
a Tab press that does not move focus yet. Fix (tests only): traversal
now assigns a stable identity id per node, polls until focus settles
after each Tab, retries a press that leaves focus on the same node
(≤3), treats a repeated identity as a genuine cycle, and reports all
visited targets on failure. Chromium/Firefox recovery specs pass
locally (4); macOS verification deferred to CI at the new candidate.

(B) Windows unit/integration: 5 file-backed DB close/reopen tests
failed with `TestTimeoutError` at Vitest's 5s default (one observed
at 6.3s) under CI parallel load; this slice touched no production
code and the same suite passed at 408539e. Flake, not a regression.
Fix: explicit 30_000ms timeouts on those five tests. All five files
pass locally (263 tests).

## macOS WebKit text-controls-only tabbing (run 50616753994) � OPEN platform limitation

The remaining failure visited only `SELECT#project-select ->
INPUT#new-title -> TEXTAREA#new-details -> SELECT#project-select` and
never reached the Refresh button. A controlled local probe (same
Playwright build, button/input/select/anchor/text/textarea page)
shows Windows WebKit Tabs into every control except anchors, while
macOS WebKit in CI Tabs only into text controls. Mechanism: macOS
WebKit runs with full keyboard access off (text-controls-only
tabbing); the page has no tabIndex/inert/preventDefault and the
button is a plain `type="button"`, so this is a platform keyboard
model, not an app focusability defect.

No deterministic fix is available in this stack: Playwright 1.65
exposes no setting to enable `WebKitFullKeyboardAccess` for WebKit
(only generic `args`/`env`, and WebKit on macOS ignores Chromium
flags), and Safari's Ctrl+F7 toggle is a macOS _system_ shortcut
that page-level `page.keyboard` input does not reach (and an
unconditional press would flip, not set, the state). The attempted
Ctrl+F7 toggle was reverted. The traversal therefore fails honestly
on macOS WebKit with the visited-target diagnostics, and the
keyboard-operability claim for macOS WebKit stays **open** until a
runner setting or a verified WebKit navigation path exists. Locally
all six recovery specs pass (chromium/firefox/webkit-2388, where
full keyboard access is already on).

## Consolidated release status at dc6ba77 (whole-PR review 233e36e0)

Release verdict: **not releasable** — P1 release blocker. The diff is
tests/documentation only; prior evidence history is verified, but the
following gates remain open and no prior green run substitutes for
them at this revision:

1. Green three-platform CI at `dc6ba773fff850f99c26888d4d262446de0a1862`
   — run `50618015598` failed `E2E Tests (macos-latest)` [webkit] only.
2. macOS WebKit keyboard operability (full keyboard access off;
   text-controls-only tabbing; no deterministic Playwright 1.65
   setting) and seeded per-path browser recovery evidence.
3. M0-03 real Windows LiteLLM plan approval with a real model (PARTIAL).
4. M0-11 offline operator demonstration (operator-gated, unchecked).
5. M0-09 exactly-once real-crash continuation (ADR 0020
   investigation-only limitation).
6. M0-06 provider-backed full-lifecycle E2E; M0-10 dashboard browser
   assertions and separately recorded restore/deletion evidence.
7. M0-07 separately recorded Git/non-Git assertion evidence at a
   candidate, and any other earlier-matrix items without follow-up
   evidence.
8. Operator merge decision.
