# F6 human-gap guide (operator runbook)

**PR #25 merged.** Gaps A through C describe the earlier review and merge process. Use [Gap D](#gap-d--m0-03-and-m0-11-windows-manual-demonstrations-f6-6-acceptance) for outstanding Windows demonstrations.

Detailed, step-by-step guide to the **human / operator gaps** that remain on the
F6 (Integration & recovery) epic, so the operator can follow it directly. The
developer (Pi) pane owns implementation, tests and direct Codex communication;
the items below are the ones that need a **human** (the operator / a maintainer
/ a real Windows host) because they are external prerequisites, safety
boundaries, or manual demonstrations that automated CI cannot substitute for.

Recorded 2026-12-19 against `feat/f6-integration-recovery` (worktree clean).
The F6-3 **code** fix is `9decfe1`, its task record `2820b34`, and this guide +
ledger refresh `e04b490` — so the branch HEAD is
`e04b4909a250c85338d7934fe16e92d68c05b3bc` (**3 commits ahead** of `origin`,
all unpushed until the F6-3 verdict). The re-review is obtained at the **branch
HEAD when it is sent** — re-read it with `git rev-parse HEAD` at send time and
use that exact SHA. Companion records:
[F6-3 task record](https://github.com/bormoley1983/ai-command-center-port/blob/8f8223add6fdaf6d392f7f8a49f9d2f88208d521/docs/dev/f6-3-conflict-resolution-proposals.md) and the
[status ledger](status.md).

---

## 0. Current state (what is already done)

- **F6-0** (baseline & fault model) — accepted (independent REVIEW_PASSED).
- **F6-1** (authorized intent & preflight) — implemented, independent
  REVIEW_PASSED.
- **F6-2** (crash-safe apply engine) — implemented, independent REVIEW_PASSED.
- **F6-3** (conflict & resolution proposals) — **implemented and fully
  remediated**, awaiting one final re-review verdict. The last open P1
  (re-review `efc9fd61`, HEAD `93ee438`: a resolved path retained its source
  operation kind even when the recaptured live existence changed, so the derived
  apply plan refused create-on-existing / edit-on-absent) is fixed in commit
  `9decfe1` by **re-deriving the operation kind** from the recaptured live base
  (`file_create`↔`file_edit`) **and refusing** the unrepresentable
  conflicting-kind case with an actionable typed conflict; three regression
  tests cover both cases through the recorded base identity and the derived
  apply-plan kind. Task record updated in `2820b34`.
- **Verification (actual, this HEAD):**
  - F6-3 suites: **127 passed | 1 skipped** (the skip is the POSIX-only
    `O_NONBLOCK`/`O_NOFOLLOW` flag assertion, `skipIf(win32)`).
  - Full suite + gate: `npm run test:coverage` → **2669 passed | 10 skipped,
    0 failed**; `coverage:check` → **all 154 production modules ≥ 90% lines &
    branches (0 violations)**.
- **Unpushed commits:** `9decfe1` (fix), `2820b34` (F6-3 docs) and `e04b490`
  (this guide + ledger) are **3 commits ahead** of `origin/feat/f6-integration-recovery`. They are intentionally
  **not pushed** until the F6-3 re-review verdict is in (the review must be
  obtained at the exact HEAD; pushing mid-review would move the branch under
  the reviewer — see Gap C).

---

## Gap A — Reconcile the orphaned dispatch record (BLOCKS the F6-3 re-review)

**This is the immediate human gap.** The F6-3 remediation re-review cannot be
sent until this is resolved.

### What happened

The remediation turn for `9decfe1` was dispatched as iteration `0004`
`attempt-3` with `dispatch_id` `5d08c7d92ef346c684a8a4755d406fea`. Only the
developer **start receipt** survived:

```
C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\state\0004\attempt-3\
  started.json      <- ORPHAN: {"dispatch_id":"5d08c7d9…","task":"f6-3"}
```

There is **no** `dispatch.json`, `submitted.json` or `result.json` in that
folder, and the id `5d08c7d9…` has **zero** entries in
`developer-review-journal.jsonl`. The dispatch record was lost (or never fully
written) after the start receipt was emitted.

### Why it blocks

Per the driver (`D:\DEV\_Tools_\herdr-flow\iteration_flow.py`, `step()`):

1. An attempt folder **without** `dispatch.json` is treated as not-yet-dispatched
   and the driver re-dispatches it with a **fresh** `dispatch_id` (call it `X`),
   writing a new `dispatch.json` + `submitted.json`.
2. On the next step the driver calls `verify_receipt(started, dispatch)`, which
   requires `started.dispatch_id == dispatch.dispatch_id`.
3. The orphan `started.json` still carries `5d08c7d9…` ≠ `X`, so verification
   **raises** and the run halts as blocked.

The sanctioned operator hold (`flow.py reconcile-blocked`) **cannot** clear this:
it only operates on attempts that already have a `dispatch.json`
(`state/NNNN/attempt-*/dispatch.json`), which `attempt-3` does not. The
developer pane is correctly forbidden from fabricating a `dispatch.json`,
resending the uncertain `5d08c7d9…` intent, or deleting the record
unilaterally (AGENTS.md / protocol: _never delete unrelated records; an uncertain
intent is never resent_). Therefore this is an **operator** action.

### Steps (operator)

1. **Confirm the orphan** (read-only):

   ```powershell
   Get-Content "C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\state\0004\attempt-3\started.json"
   Get-ChildItem "C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\state\0004\attempt-3\"
   ```

   Expect: `started.json` shows `dispatch_id` `5d08c7d9…`, task `f6-3`; and the
   folder contains **only** `started.json` (no `dispatch.json`, `submitted.json`,
   `result.json`).

2. **Confirm the id is unknown to the journal** (read-only):

   ```powershell
   Select-String -Path "C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\developer-review-journal.jsonl" `
     -Pattern "5d08c7d9" -SimpleMatch
   ```

   Expect: **no matches** (zero journal entries for `5d08c7d9…`).

3. **Stash the orphan aside** (non-destructive, reversible — do **not** delete):

   ```powershell
   $orphan = "C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\state\0004\attempt-3\started.json"
   $stash  = "D:\DEV\ai-command-center-port\workflows\f6\.agent-work\orphan-started-5d08c7d9.json"
   New-Item -ItemType Directory -Force -Path (Split-Path $stash) | Out-Null
   Move-Item -Force $orphan $stash
   ```

   `.agent-work/` is Git-ignored and is the sanctioned place for machine-local
   recovery artifacts (AGENTS.md). Keeping the orphan there preserves the
   evidence instead of destroying it.

4. **Let the driver re-dispatch `attempt-3`.** With the orphan cleared, the
   driver's next `step()` re-dispatches `attempt-3` cleanly with a fresh
   `dispatch_id` `X` (new `dispatch.json` + `submitted.json`) and waits for the
   developer start receipt. Trigger/observe it with the flow entry point:

   ```powershell
   & 'D:\DEV\_Tools_\herdr-flow\flow.ps1' check f6
   ```

   (Use `resume f6` if the supervisor is stopped.) The developer pane then
   acknowledges the new dispatch by writing `started.json` with the **new**
   `dispatch_id` `X` (the Pi pane does this automatically at the start of the
   dispatched turn).

5. **Verify** `attempt-3` now holds a consistent triple (`dispatch.json`,
   `submitted.json`, `started.json` all carrying the same new `dispatch_id X`)
   before proceeding to Gap B.

> **Do not** hand-edit `dispatch.json`, reuse `5d08c7d9…`, or create an
> `attempt-4` by hand. The driver owns dispatch records; the operator's job here
> is only to clear the orphan so the driver can re-dispatch.

---

## Gap B — Send the F6-3 remediation re-review (after Gap A)

Once Gap A is done and `attempt-3` has a clean dispatch `X`, the F6-3 remediation
re-review is sent to the Tech Lead (reviewer pane **t20**) at the branch HEAD
(`git rev-parse HEAD` at send time — now `e04b490`; the F6-3 code is `9decfe1`).

### Steps (developer pane, or operator driving the flow)

1. **Create the review request file** at
   `C:\Users\localadmin\AppData\Local\HerdrFlows\F6-mailbox\<request_id>.request.md`
   where `<request_id>` is a fresh `uuid.uuid4().hex` (lowercase). Content must
   ask the reviewer to write back a matching `<request_id>.json` and include the
   receipt schema with the **actual** values:

   ```json
   {
     "flow": "F6",
     "request_id": "<request_id>",
     "role": "reviewer",
     "type": "REVIEW_PASSED",
     "commit_sha": "<git rev-parse HEAD at send time>",
     "detail": "<review summary + test evidence>",
     "findings": []
   }
   ```

   For a fail, `type` is `REVIEW_FAILED` and `findings` is a non-empty array of
   `{"detail": "…"}`. Set `commit_sha` to `git rev-parse HEAD` **at send time**
   (the F6-3 code is unchanged since `9decfe1`; the HEAD now also carries the
   task record `2820b34` and this guide `e04b490`). The request body should:
   name the branch (`feat/f6-integration-recovery`) and that exact commit; summarize the
   `efc9fd61` remediation (re-derived operation kind + conflicting-kind refusal,
   3 regression tests); cite the test evidence (F6-3 suites 127 passed / full
   2669 passed / coverage 0 violations); and **ask the reviewer to author
   `<mailbox>\<request_id>.json`** with the schema above.

2. **Deliver it** with the sanctioned entry point (this pastes into the Codex /
   Tech Lead pane **t20** without submitting):

   ```powershell
   & 'D:\DEV\_Tools_\herdr-flow\flow.ps1' review-send `
     --dispatch "C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\state\0004\attempt-3\dispatch.json" `
     --request-id <request_id>
   ```

3. **Handle the delivery states.** `review-send` reports one of
   `response_available` / `submission_observed` / `enter_submitted`. If it
   returns **uncertain**, do **not** resend — inspect the Codex pane, preserve
   the same `<request_id>`, and journal `enter_intent` then a **single**
   `hc keys t20 enter` (never re-run `review-send`, never re-press).

4. **Verify the receipt** before consuming it: the reviewer-authored
   `<mailbox>\<request_id>.json` must match `flow`/`request_id`/`role`/`type`
   and `commit_sha ==` the exact HEAD the review was sent at. Only then is the
   reference usable.

5. **Publish `result.json`** beside the dispatch record (atomic: UTF-8 sibling
   temp file + rename) with `outcome` = `complete` (review passed) carrying an
   **empty** `reviews[].dispositions` array, or `review_remediation` (review
   failed, turn ending) carrying the failed review's `request_id` with **empty**
   dispositions for its still-open findings. Keys: `dispatch_id`, `task`,
   `outcome`, `head` (not `git_head`), `summary`, `next_action`,
   `pending_requests`, `tests[]` (`name`/`command`/`result`=`PASS`/`evidence`),
   `reviews[]` (`request_id`/`commit`/`dispositions`).

> If the re-review at `2820b34` passes, F6-3 is complete and the branch is ready
> for Gap C. If it fails with new findings, they are remediated in a fresh
> bounded slice and re-reviewed at the new HEAD (the same loop that closed
> `b1207384` → `9bcb65fc` → `5d0ba0fe` → `efc9fd61`).

---

## Gap C — Push and merge PR #25 (after F6-3 review passes)

**Owner:** maintainer / authorized reviewer (merge is left to them — AGENTS.md:
_"Keep `develop` as the integration branch. Route changes through pull requests
and leave the merge to the authorized reviewer or maintainer."_)

1. **Push the branch** once the F6-3 verdict is in (the two commits `9decfe1` +
   `2820b34` are currently unpushed):

   ```powershell
   git -C "D:\DEV\ai-command-center-port\workflows\f6" push origin feat/f6-integration-recovery
   ```

   > Push **after** the review, not during: the review must be obtained at the
   > exact HEAD the reviewer inspected. (The earlier rebase was pushed with
   > `--force-with-lease`; this is a normal fast-forward push.)

2. **Confirm PR #25** (`bormoley1983/ai-command-center-port`) reflects the full
   rebased F6-0…F6-3 work at HEAD `2820b34` and is green (CI: build, tests,
   coverage gate). Note: `develop` had pre-existing red CI from the vitest 5.1.2
   upgrade (PR #26) — if that is still red on the base, it is **not** F6's fault;
   record it as the baseline rather than blocking F6.

3. **Merge to `develop`** by the authorized reviewer/maintainer. F6-3 is then
   accepted; the separate **whole-PR release review** remains due at F6-6.

---

## Gap D — M0-03 and M0-11 Windows manual demonstrations (F6-6 acceptance)

**Owner:** human, on a real Windows host. These are **manual acceptance
evidences** that deterministic CI cannot substitute for (plan §F6-6 / M0 matrix).

### M0-03 — Real configured Windows LiteLLM demonstration

1. On a Windows host, configure the **real** LiteLLM provider (endpoint + model
   - credentials per the deployment config — never commit credentials).
2. Run the product end-to-end against it and capture the transcript/artifacts as
   acceptance evidence (board → workspace → propose → review → apply → recovery).
3. Record the result against M0-03 in the acceptance inventory. This closes the
   "real Windows LiteLLM demonstration remains open under V3" item carried since
   F3.

### M0-11 — Sanitized Windows manual end-to-end run with internet disabled

Per the plan: _"Sanitized Windows manual end-to-end run with a genuinely local
LiteLLM/model and internet disabled… deterministic CI substitute does not
replace it."_

1. **Sanitize** the workspace/test data (no secrets, no private data).
2. Stand up a **genuinely local** LiteLLM/model on the Windows host.
3. **Disable internet** (network isolation) on the host.
4. Run the end-to-end flow against the local model with internet disabled;
   capture the evidence.
5. Record the result against M0-11. This is a **hard human prerequisite** — an
   offline run cannot be automated in CI here.

---

## After the gaps

With Gaps A–C closed, **F6-3 is accepted** and the operator/developer proceeds
with the remaining F6 slices on the same branch (PR #25):

- **F6-4** — startup reconciliation & process ownership (idempotency, no
  duplicate launch/mutation, evidence retention on uncertainty).
- **F6-5** — recovery UI & operator runbook (authenticated actionable recovery,
  reservation/evidence preservation, supported recovery + refusal paths).
- **F6-6** — M0 acceptance & release handoff (reconcile M0-01…M0-11 at the
  candidate, cross-platform checks, Windows real-provider + offline demos =
  Gap D, inventory/evidence, independent slice review; the separate whole-PR
  release review remains due).

Each slice follows the same TDD + independent-review + `result.json` handoff
loop, dispatched by the driver.

---

## Quick reference — paths & ids

| Item                       | Value                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| Worktree                   | `D:\DEV\ai-command-center-port\workflows\f6`                                                |
| Branch                     | `feat/f6-integration-recovery`                                                              |
| Review HEAD                | branch HEAD at send time — `git rev-parse HEAD` (now `e04b490…`; F6-3 code `9decfe1`)       |
| Unpushed commits           | `9decfe1` (fix), `2820b34` (F6-3 docs), `e04b490` (guide + ledger) — **3 ahead**            |
| PR                         | #25 (`bormoley1983/ai-command-center-port`)                                                 |
| Mailbox                    | `C:\Users\localadmin\AppData\Local\HerdrFlows\F6-mailbox`                                   |
| Runs state                 | `C:\Users\localadmin\AppData\Local\HerdrFlows\runs\f6\state`                                |
| Orphan (Gap A)             | `…\runs\f6\state\0004\attempt-3\started.json` (`5d08c7d9…`)                                 |
| Developer / reviewer panes | t33 / t20                                                                                   |
| Flow entry point           | `D:\DEV\_Tools_\herdr-flow\flow.ps1`                                                        |
| Ledger                     | [docs/dev/status.md](status.md) · [F6-3 task record](https://github.com/bormoley1983/ai-command-center-port/blob/8f8223add6fdaf6d392f7f8a49f9d2f88208d521/docs/dev/f6-3-conflict-resolution-proposals.md) |
