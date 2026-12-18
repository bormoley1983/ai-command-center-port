# F6 integration and recovery development plan

## Status, scope and baseline

**Status: NEXT IN LINE — F5 is complete (PR #19 merged, `725c6f1`, 2026-12-18); F6 has not started. The F6-0 handoff baseline (F6-owned open items + the F5 interfaces/contracts consumed) is recorded in the archived [F5-7 integration evidence](../dev/done/f5-7-integration-evidence.md) ("F6 handoff" section).**

This is a proposed implementation plan, not evidence that F6 or M0 is complete. It decomposes F6 from the [M0 development plan](development-plan.md), [technical specification](technical-specification.md), [first-deliverable scope](../first-deliverable-spec.md), [backlog](../backlog.md) V5/V6 and P2/P5, and [ADR 0002](../decisions/0002-first-deliverable.md). The [F5 plan](f5-development-plan.md) owns verified review, decisions, reporting and retention; F6 must consume those contracts and provide safe apply and recovery evidence. Any material design choice or gap in accepted requirements requires a specification update and, when appropriate, an ADR before implementation.

Planning baseline: `origin/develop` at `d5289f8` includes the F5 plan, not F5 implementation. F4 is in progress; the locally observed F4 branch was `72f5f46`. Its [evidence at that revision](https://github.com/bormoley1983/ai-command-center-port/blob/72f5f46/docs/f4-workspace-evidence.md) contains historical and potentially stale status text. Confirm actual merged code and acceptance evidence rather than treating that record as current. In particular, verify the safe state of F4's caller-supplied unverified review path, command launch capabilities, reservation lifecycle and any `applying`/`accepted` transitions. No F6 path may apply a patch based on an unverified review or claim success based solely on a state transition.

F4 must provide verified workspace, proposal, command and reservation seams; F5 must provide verified proposal-bound review and acceptance before production patch application is enabled. Design, fixture preparation and isolated infrastructure may proceed earlier with fake ports, but revalidate the baseline and contract before merging dependent behavior. F6 completes the integration and recovery portions of M0; release requires the full M0 acceptance matrix and independent review, not only F6 tests.

## Invariants and contracts

- Original patch-target files change only after a current, authorized acceptance of the exact verified proposal, a held project reservation, full preflight and durable application intent. Rejection and analysis-only acceptance never apply a patch. Service-generated progress log and Git-local bookkeeping are separately disclosed, not patch effects.
- Compare base, current and proposed identities and supported metadata. Validate target and ancestor identity at preflight **and at each mutation**, with equivalent handle-backed safety or demonstrated platform protection. Unverifiable identity, unsupported file type, containment or atomicity fails closed; a recheck alone does not prove race safety.
- Any changed base or resulting bytes, including a clean automatic merge, creates a new immutable proposal requiring a new verified review and user acceptance. Never silently modify an accepted proposal. Conflict generation itself does not mutate originals.
- Persist intent and expected before/after identities per path before mutation; record observed outcomes. No database transaction claims atomicity across filesystem effects. Roll back in reverse only when identity and contents still match the app's recorded postimage; never overwrite an intervening edit. Preserve evidence and hold the reservation on uncertainty.
- Record process ownership before release of a gated child. PID alone proves neither identity nor termination. Resume only from a committed, demonstrably replay-safe checkpoint; an uncertain child, external request, approval or file operation pauses with evidence. Reconciliation is idempotent and must not duplicate side effects.
- Preserve Git index, branch and unrelated modifications. Paths and repository/model content are untrusted. The OS capability matrix governs enabled operations, including explicitly opted-in unrestricted execution; a working staged directory is not proof of filesystem or network containment.

## Delivery graph

These are proposed separately reviewable deliverables. Each must leave the existing flow usable and avoid exposing an incomplete mutation path. Split further where useful. Ordering describes dependencies, not permission to create parallel agents or change shared state without coordination.

| ID   | Deliverable                          | Prerequisites                                                    | Exit evidence                                                                                                       |
| ---- | ------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| F6-0 | Baseline, contracts and fault model  | Final inventory after F4/F5 merge; preparation can start earlier | Versioned seam map, operation/state model, capability matrix, fixtures and acceptance ownership.                    |
| F6-1 | Journal, authorization and preflight | F6-0; verified F4/F5 contracts for enablement                    | Durable intent, exact revision/decision binding, reservation and full three-way preflight; no original writes.      |
| F6-2 | Guarded application and rollback     | F6-1; proven platform file primitives                            | Exact bytes and metadata on enabled OSes, per-path checkpoints, safe rollback and uncertain-path reports.           |
| F6-3 | Conflict and resolution proposals    | F6-1; F5 proposal/review interfaces                              | Visible three-way conflicts; changed base/bytes produce new proposal, review and acceptance.                        |
| F6-4 | Process and operation reconciliation | F6-0, F4 ownership contracts; F6-1/2 for apply integration       | Crash-boundary tests, verified ownership, conservative startup classification, no duplicate launch or mutation.     |
| F6-5 | Recovery UI and operator runbook     | F6-1–4 contracts; F5 flow issues/retention                       | Actionable, authenticated recovery views and runbook; unresolved evidence/reservations retained.                    |
| F6-6 | M0 integration, release and evidence | F6-1–5 and F4/F5 accepted                                        | M0-01–11 matrix, cross-platform results, Windows real and offline demonstrations, inventory and independent review. |

F6-3 and process reconciliation design may proceed against stable fake contracts independently of guarded writes. F6-2 and F6-4 must be integrated before enabling crash-sensitive apply. F6-5 can prepare interfaces early but cannot claim recovery functionality before its producers exist. Serialize shared migrations, operation state and configuration; agree ownership before parallel work. Commit and review each task separately under [project guidance](../../AGENTS.md).

## F6-0 — Baseline and fault model

1. Pin final merged F4 and F5 commits and inventory immutable proposal content/digests, review invocation and acceptance provenance, decisions, idempotency, reservation ownership, guarded path primitives, operation ledger, process gate, event and retention contracts. Record existing behavior and gaps with tests; reconcile F5's separate plan and avoid duplicating delivered work.
2. Specify versioned operation and per-path states, allowed transitions, durable transaction boundaries and event/causation IDs. Include create/edit/delete/move, supported mode bits and absent markers, case/rename collisions, data and cleanup ownership, and concurrent attempts. Define how legacy and in-flight F4/F5 runs migrate or pause; do not synthesize verified decisions or completion.
3. Select and prove OS-specific primitives for safe replacement, deletion, ancestor/target identity and process ownership. Record unsupported/unproven capabilities and disabled modes, including Windows. Set evidence required before enabling a mode; do not assume Git, process groups or a staging directory supplies a sandbox. Specify cleanup and recovery of temporary private artifacts.
4. Create sanitized Git and non-Git fixtures and a fault-injection matrix for each DB/file/process boundary; map upstream staged-edit/reservation scenarios to adapted tests and record revision, license and modifications under U4/U5. Specify route schemas, errors, idempotency/expected-version behavior, retention protection and required ADRs.

## F6-1 — Authorized intent and preflight

- Bind operation ID, run, approved plan, verified review, acceptance decision, proposal digest, reservation owner and effective policy. Validate current state and identities atomically with durable intent/event creation; serialize competing applies, reject stale decisions and handle repeated idempotency keys with identical intent without starting another operation.
- Preflight all paths against saved base, current original and proposed content/metadata before any original mutation. Reject unsafe paths, links/reparse points, hard links, special files, protected paths, path/case collisions and unsupported metadata; expose conflict details without leaking secrets. Preserve source Git index and branch. Revalidate state at execution time as specified in F6-2.
- **Tests:** normal and analysis-only/rejection paths; missing/forged/legacy review, stale digest or acceptance, policy narrowing, missing reservation, duplicate/concurrent submissions and mismatched idempotency; Git staged/unstaged/untracked and non-Git fixtures; all target conflicts found before writes and no original patch effects on failure. Verify auth, CSRF, typed conflicts, event atomicity and restart of intent-only operations.

## F6-2 — Guarded application and rollback

- Stage private content, persist each target's expected preimage/postimage and operation order, then apply only under the verified per-OS identity/atomicity contract. Revalidate each target and ancestor at its mutation boundary. Checkpoint actual outcomes, bytes and supported metadata; mark complete only after verifying every expected postimage. Keep sensitive contents out of logs and respect private artifact retention.
- On failure, attempt reverse-order rollback only for app-owned postimages whose identity and content remain verified. Record verified applied, restored, unchanged and uncertain paths. Hold the reservation and enter `recovery_required` for incomplete rollback, failed verification or ambiguous effects. Never mark the entire operation successful based on a subset of paths.
- **Tests:** exact create/edit/delete/move bytes and modes, absent paths, Git and non-Git; concurrent edit before a write, ancestor/link swaps, case and mode collisions; injected failure after each mutation/checkpoint; reverse rollback and intervening-edit preservation; filesystem/DB failures and restart. Assert branch, index and unrelated user changes remain intact. Exercise actual OS primitives on each advertised platform; unavailable primitives disable the path.

## F6-3 — Conflict and resolution proposals

- Present base/current/proposed versions and conflict reason before writing. Use direct-argument `git merge-file` for eligible UTF-8 text where Git is available and policy permits; otherwise expose the saved versions. Treat binary, mode, add/delete and move conflicts as explicit intent. Agent assistance uses only approved inputs and cannot expand scope or cause original writes.
- Any resolved or rebased output with changed base or bytes becomes a new immutable proposal, invalidates the prior acceptance and returns through F5 verified review and user acceptance. Even a clean automatic merge is not pre-approved. Preserve original and resolution history.
- **Tests:** stale preimages before apply and race after preflight; clean and conflicting text merges, unavailable Git, binary and operation-type conflicts, stale resolution and concurrent user edits. Confirm no mutation before renewed approval, exact digest binding, no credential/unsafe Git configuration inheritance and rejection leaves originals intact.

## F6-4 — Startup reconciliation and process ownership

- On startup reconcile durable operation records, reservations, pending approvals and process identities before allowing conflicting work. Classify confirmed preimage, confirmed postimage and uncertain paths individually; a known file state does not by itself establish completion of a multi-file operation. Preserve unresolved evidence and present explicit safe next steps. Do not replay ambiguous file, model, command or external effects.
- Verify recorded OS process identity and ownership before termination; distinguish absent, live owned, live unowned/reused PID and unknown. Gated launch must persist ownership before release. A stale PID alone is insufficient; unsupported ownership or descendant-cleanup behavior remains unavailable. Pending approvals must remain bound to their exact current payload, policy and revision after restart.
- **Fault matrix:** kill before launch, after intent, after ownership recording, after child release, before/after each file mutation and before each checkpoint, during rollback and during startup reconciliation. Use real restarts and benign child fixtures on supported OSes; simulate stale PID, live orphan, PID reuse, approval expiry and ambiguous provider result. Assert safe work resumes once, uncertain work pauses, repeated restart is idempotent, no unrelated process is terminated and no effects are duplicated. Document any platform case not proven.

## F6-5 — Recovery experience and runbook

- Provide authenticated, keyboard-accessible views of conflict and recovery status, per-path evidence, pending decisions, held reservations and sanitized actionable errors. Connect to F5 flow issues and preserve unresolved records/artifacts from retention. User actions use expected versions, idempotency and policy rechecks; do not offer a blind force-success or overwrite action. Release reservations only when a safe terminal/reconciled state is established.
- Write an operator runbook for installation, startup, credentials reset, capability status, safe resume, held reservations, conflict handling, backups/restores, retention and limitations. Clearly label unrestricted execution and unavailable capabilities; avoid secrets in diagnostics.
- **Tests:** permission and stale action denial, event reconnect/restart, partial rollback/unknown process display, safe resolution, retention interaction and keyboard/narrow viewport. Verify instructions against actual supported entry points and fault fixtures.

## F6-6 — M0 acceptance and release handoff

Build a revision-pinned evidence matrix for every M0-01–11 case in the [M0 plan](development-plan.md#acceptance-matrix). In particular:

| Cases    | Required evidence                                                                                                                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0-01–05 | Account and security checks; Git/non-Git snapshot and restart; provider gating; command approval and actual per-OS capability status; path-identity attack fixtures.                                       |
| M0-06–08 | F5 review/correction and decisions; exact accepted bytes and rejected originals; stale preimages, renewed review, per-file races and guarded rollback.                                                     |
| M0-09    | Real child/DB crash-boundary and restart tests, orphan and approval fixtures, verified safe resume or explicit ambiguous pause.                                                                            |
| M0-10    | F5 reports and retention reconciliation, including unresolved F6 recovery artifacts.                                                                                                                       |
| M0-11    | Sanitized Windows manual end-to-end run with a genuinely local LiteLLM/model and internet disabled, approved tools, history and acceptance after restart; deterministic CI substitute does not replace it. |

Also record the real configured Windows LiteLLM demonstration required by M0-03, supported capability matrix, clean setup and version matrix, sample fixtures, migration/backup/restore drill, dependency/source and license inventory, locked commit and CI links, known limitations, and independent review. Demonstrate both Git and non-Git and the necessary verified Windows command/apply path; if an optional mode is unsupported, label it unavailable rather than treating it as proof of a working path. Distinguish the M0-03 configured-provider demonstration from M0-11's offline requirement; one run can satisfy both only if its evidence proves both.

## Verification and completion rules

For each behavior change, first add meaningful acceptance-derived automated tests and record the expected red failure, implement the smallest passing behavior, then refactor while green. Include normal, boundary, security, concurrency, recovery and regression cases; adapt representative sanitized upstream scenarios with provenance. Run unit, API, filesystem/process integration and browser tests on the appropriate Windows, Linux and macOS jobs. Measure TypeScript production source including browser code: at least 90% lines and branches globally and per first-party module/package, with actual reports, commands and any narrowly justified exclusions recorded. Coverage does not replace real platform or crash tests.

Each independently completed task starts on a branch from current `origin/develop`, includes only its changes, and is committed, pushed and proposed to `develop` with verification and independent-review status. Arrange review after checks, resolve actionable findings and have the reviewer verify fixes. If an independent reviewer is unavailable, record **awaiting review**; do not label self-review independent. Keep open criteria in the backlog and never claim F6 or M0 complete until the applicable evidence, supported-platform gates and independent reviews are satisfied.
