# F4 workspace & execution evidence (M0-04, M0-05)

**Status:** F4's governed workspace + command-approval/execution surface is implemented
and pushed on `feat/f4-workspace-execution` (HEAD `37e401d`, PR #14, 19 commits over
`develop`). All automated gates are green. The M0-04 / M0-05 acceptance criteria are
covered by automated tests (mapped below). TWO F4 deliverables remain open and are
tracked in `docs/backlog.md` per the development plan's rule ("track unfinished criteria
in the backlog until evidence exists"):

- **F4.7a — the explicit command UI** (the runtime approve/decline/execute surface and
  the containment "pause" display). The process-start gate, the orchestration, and the
  HTTP routes it would call are all delivered and covered; the client component is not
  yet built (client code is coverage-gated, so it lands with its jsdom tests).
- **F4.6b/c — the worker / review loop** that DRIVES proposals, observed checks and the
  `applying → accepted` completion. The proposal/check building blocks and the
  acceptance decision (`awaiting_acceptance → applying`) are delivered; the loop that
  produces the proposals and verifies the application is the agreed follow-on.

This doc maps the F4 exit evidence and the M0-04 / M0-05 acceptance criteria to concrete
tests and commands, in the same shape as `docs/test-results/f3-provider-evidence.md`.

## Scope delivered

| Step                                           | Commits (grouped)                         | What landed                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F4.1 durable workspace foundation              | `7c88331` + `6672477` `898fa2c` `bb25e6f` | project reservations (run-bound, owner-verified, same-owner re-acquire + explicit transfer reconciliation), verification resources, the durable operation ledger.                                                                                                                                   |
| F4.2 live baseline snapshot                    | `33eca63` + `e6b0b38`                     | capture → materialize (detached worktree or private copy) → comparison; full-identity snapshot re-verification; case-variant exclusions; git fixtures with mixed index/working/untracked files.                                                                                                     |
| F4.3 path-identity guard (M0-05 core)          | `60a8fd8` + `1eef6a9` `02fc585`           | the canonical-identity guard: realpath walk + lstat, handle-verified file access, the identity bracket spanning the WHOLE enumeration + metadata collection, traversal / link / hard-link / reparse / case / protected-path refusals — fail closed before any mutation.                             |
| F4.4 bounded file tools + command gate (M0-04) | `8dabb4f` `318d1f6` + `27e565a` `a4e0268` | bounded file tools with dispatch validation (role / plan / scope / approval); the process-start gate — single-use grants, exact-payload + command + revision binding, containment adapter fail-closed, deterministic pipe barrier, Windows fail-closed launch, credential-free minimal environment. |
| F4.5 immutable proposals + observed checks     | `67b7e6b` + `9fa2138`                     | immutable proposals with private content storage, observed checks independent of reviewer text, execution-backed checks, analysis-aware digest, revision-consistent assembly.                                                                                                                       |
| F4.6a command approval/execution orchestration | `df5d1cf`                                 | run-workspace provisioning (capture → materialize → record, tracked through the snapshot operation), gate-context assembly, the command-request trigger (`executing → awaiting_command_approval` + the resolved pre-approval display), post-grant execution through the gate. 19 integration tests. |
| F4.6d command-execution routes                 | `37e401d`                                 | `POST /runs/:id/commands/:commandId/approval` and `.../execute` — async claim-then-apply (`runIdempotentAsync`), resource-check-first 404, fail-closed without a verified containment adapter. 6 route tests.                                                                                       |

## M0-04 acceptance criteria → evidence

Development plan line: _"Propose an allowed edit and try to expand scope. Decline a
command, then explicitly approve a different current command. Verify exact payload
identity, no credential inheritance and clear containment status. When containment is
unavailable, show the pause and exercise the separately granted unrestricted path where
supported."_ Evidence: _"API/policy tests and OS process fixtures; benign commands only."_

### Propose an allowed edit and try to expand scope

- Immutable proposals + scope enforcement: `tests/integration/workspace-proposals.test.ts`
  (a proposal is frozen at creation; its write scope cannot be widened after the fact).
- Bounded file tools refuse out-of-scope dispatch: `tests/integration/workspace-tools.test.ts`
  (dispatch validation rejects a write outside the plan's scope / an unapproved role /
  an unapproved command) — a rejected operation leaves the original tree untouched.

### Decline a command, then approve a different current command

- `tests/integration/workspace-commands.test.ts` — the command gate records a denial and
  then a grant for a DIFFERENT planned command; a grant authorizes ONLY the exact
  command it binds (F4 review #2: the grant carries `commandId` + the frozen revision,
  not just the payload fields), so approving command A does not authorize command B.
- Orchestration-level: `tests/integration/command-orchestration.test.ts` — the
  command-request trigger validates the command against the CURRENT frozen plan
  (`requestCommandApproval` refuses a command not in the approved revision) and the
  post-grant execution runs only the granted command.

### Exact payload identity

- `tests/integration/workspace-commands.test.ts` — the gate re-resolves the executable
  BEFORE approval and requires a fresh exact-payload grant with NO later denial; a
  payload drift between plan and grant is a typed refusal (the resolved executable /
  arguments / working directory must match the granted identity).
- `tests/integration/command-orchestration.test.ts` — the resolved display carries the
  RESOLVED absolute executable + canonical working directory (what will actually run),
  distinct from the planned strings (audit trail).

### No credential inheritance

- `tests/integration/workspace-commands.test.ts` — "inherits NO ambient environment
  (credential isolation)" (the launched process receives an allow-listed minimal
  environment, never the parent's env), "minimalCommandEnv is allow-listed and
  credential-free", and the approval display's access effects state "inherits NO
  credentials". The adapter's minimal environment is the ONLY environment a governed
  command sees.

### Clear containment status + the pause when containment is unavailable

- Containment status: `tests/integration/workspace-commands.test.ts` +
  `tests/integration/command-orchestration.test.ts` (the resolved display carries a
  `containmentStatus` — mode, availability, reason, per-capability status).
- Fail-closed pause: `tests/integration/command-orchestration.test.ts` — "FAILS CLOSED
  without a verified containment adapter (the production default)": with no verified
  OS-backed adapter (none ships in this milestone; `getContainmentAdapter()` →
  `undefined`), contained execution is refused BEFORE launch and NO command operation is
  recorded. `tests/integration/command-routes.test.ts` — the execute route refuses
  without a grant (409); the production route injects no adapter, so contained execution
  is unavailable until a verified adapter ships (M0-04's pause, at the API level).
- The user-facing "show the pause" (the UI surfacing the unavailable state) is the open
  F4.7a item; the refusal + status it would display are delivered and covered.

### Separately granted unrestricted path where supported

- `tests/integration/workspace-commands.test.ts` — unrestricted execution requires an
  explicit opt-in + a persisted risk acknowledgment + its OWN grant (separate from the
  contained grant); it is refused without them.
- `tests/integration/command-orchestration.test.ts` — "executes the unrestricted path
  (opt-in + separate grant + acknowledgment)": unrestricted works WITHOUT the tree-kill
  capability (spawn + termination only) — the escape hatch where containment is
  unavailable.
- OS process fixtures use benign commands only (`node -e 'process.exit(0)'`), per the
  criterion.

## M0-05 acceptance criteria → evidence

Development plan line: _"Exercise traversal, ancestor link swaps, hard links, reparse
points, mode and case collisions, and protected paths. An operation with unverifiable
path identity pauses or fails before mutation."_ Evidence: _"Platform capability and
filesystem integration tests with synthetic fixtures."_

- `tests/integration/workspace-path-guard.test.ts` — the canonical-identity guard:
  traversal (`..`), ancestor link swaps (a parent directory replaced mid-operation),
  hard links, reparse points / junctions, mode + case collisions, and protected paths
  are all refused; the identity bracket spans the WHOLE enumeration + metadata
  collection (a swap detected mid-loop fails closed — F4 review #4).
- `tests/integration/workspace-tools.test.ts` — every file operation routes through the
  guard; an operation with unverifiable path identity fails BEFORE any mutation (the
  original tree is never touched).
- `tests/integration/security.test.ts` + `tests/integration/workspace-registration.test.ts`
  - `tests/integration/workspace-snapshot.test.ts` — path-identity enforcement across
    registration, snapshot capture/materialization, and the security surface, with
    synthetic filesystem fixtures.
- `tests/unit/workspace-snapshot-race.test.ts` — the race window between identity
  verification and access (handle-verified access; fail closed on mismatch).

## F4 exit evidence (development plan line)

_"Git fixture with mixed index/working files and untracked files yields equivalent worker
inputs. File races, command denial, policy narrowing, unavailable containment and stale
ownership pass on enabled platforms. Rejected or blocked operations produce no original
patch effects."_

| Criterion                                         | Exercised by                                                                                                                                                     |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| mixed index/working/untracked → equivalent inputs | `workspace-snapshot.test.ts` (capture/materialize over a git fixture with staged, unstaged and untracked files; the materialized worker input matches).          |
| file races                                        | `workspace-snapshot-race.test.ts` (unit) + `workspace-path-guard.test.ts` (mid-operation swap fails closed).                                                     |
| command denial                                    | `workspace-commands.test.ts` (deny + grant bindings; denial before launch).                                                                                      |
| policy narrowing                                  | `workspace-commands.test.ts` (contained vs unrestricted policy; the gate narrows to the granted policy + payload).                                               |
| unavailable containment                           | `command-orchestration.test.ts` + `command-routes.test.ts` (fail closed without a verified adapter; refused before launch).                                      |
| stale ownership                                   | `workspace-reservations.test.ts` (run-bound operations; same-owner re-acquire; owner-aware startup reconciliation — F4 review #8).                               |
| rejected/blocked → no original patch effects      | `workspace-tools.test.ts` + `workspace-proposals.test.ts` + `workspace-commands.test.ts` (a refused dispatch / denied command leaves the source tree untouched). |

## Gates at F4 HEAD (`37e401d`)

- Unit + integration: **1130 passed | 1 skipped (1131)** across **63 test files**
  (`npm run test:coverage`). The single skip is a pre-existing POSIX-only case.
- Coverage: the per-module **90/90 gate reports zero violations** across all instrumented
  first-party production modules. F4.6a `orchestration.ts`: **98.57% statements / 93.33%
  branches / 100% functions / 98.57% lines**.
- `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build`: OK.
- Post-commit hook verification: the lint-staged pre-commit hook (eslint --fix +
  prettier --write) passed on both F4.6a and F4.6d commits; gates re-run clean after.

## Known limits and documented deviations

- **Contained execution fails closed in production.** No verified OS-backed containment
  adapter ships in this milestone (`getContainmentAdapter()` → `undefined`), so contained
  mode is UNAVAILABLE until one is verified — the spec-mandated fail-closed behavior, not
  a defect. Tests inject verified adapter doubles. The unrestricted path (opt-in +
  acknowledgment + separate grant) is the supported escape hatch where containment is
  unavailable.
- **The command UI (F4.7a) is BUILT** — `CommandApprovals` (approve/deny the pending command
  with the resolved display + containment status) and `PendingExecution` (the post-grant Execute
  control) are wired into `RunsPanel` with jsdom component tests. The one UI gap is recovery
  INITIATION (below): the UI surfaces the approvals + Execute control but has no control that
  calls the worker command step to re-request a failed command.
- **The worker / review loop (F4.6b/c) is BUILT** — `requestNextCommandApproval`,
  `submitRunProposal`, `recordRunReview` and `acceptRunProposal` are implemented + served by the
  worker routes (`POST /runs/:id/worker/commands/approval`, `.../worker/proposal`,
  `POST /runs/:id/review`, `POST /runs/:id/acceptance`), and the proposal/review/check DETAIL
  routes (`GET /runs/:id/proposals`, `.../:proposalId`) expose the data the loop creates. The
  loop's acceptance is ANALYSIS-ONLY (`awaiting_acceptance → accepted` when the proposal carries
  no file operations); the `applying → accepted` application of file operations through the
  journal is F6, not F4.
- **Run-workspace base directory** defaults to a re-materializable temp directory
  (`RunRoutesOptions.workspaceRoot`, fallback `tmpdir/acc-run-workspaces`); a configured
  persistent source is future work. Workspaces are rebuilt from the project baseline, so
  a lost base is recoverable.
- **Benign commands only** in the OS process fixtures, per M0-04.
- **The review step accepts UNVERIFIED, caller-supplied reviews (F4.6b).** The worker
  loop's review endpoint (`POST /api/v1/runs/:id/review` → `recordRunReview`) records the
  reviewer name, outcome and findings supplied by the caller and advances the run on
  approval. It does NOT verify a reviewer invocation or the reviewer's INDEPENDENCE from
  the worker, so an authenticated caller can submit an unverified "approved" review and
  reach acceptance. This endpoint is the F4 worker-loop review-cycle mechanism, NOT the
  independent review, and must not be treated as fulfilling the independent-review
  requirement. The verified, independent reviewer — binding each review to a reviewer
  invocation and proving independence from the worker — is F5; that requirement is
  recorded as an explicit F5 acceptance criterion in `docs/backlog.md` (P4). F5 ownership
  does not remove this current limitation.
- **Recovery from a failed/interrupted command is worker-driver-initiated, not UI-initiated
  (F4 disposition, Codex round 5).** When a command's execution fails or is interrupted, the
  server CAN drive recovery: the worker command step (`POST /api/v1/runs/:id/worker/commands/approval`
  → `requestNextCommandApproval`) re-requests a fresh approval for the command (its grant was
  claimed by a non-observed operation, so it is not "resolved"), and the runtime UI then surfaces
  the fresh approval (`CommandApprovals`) and, once granted, the Execute control
  (`PendingExecution`). But the CLIENT never calls the worker approval endpoint — the worker loop
  is provider-driven (an external worker driver initiates each step), and the UI is the
  operator-control surface (approve/deny/execute), so the UI itself offers no button to initiate
  recovery. This is a deliberate scope disposition, not a defect: F4's worker loop is the
  provider-driven deliverable and the runtime command UI is the operator surface; UI-initiated
  recovery initiation was not an F4 requirement. If a future milestone wants the operator to
  trigger recovery (or the whole worker step) from the UI, it needs a client worker-trigger call +
  a RunsPanel control + an end-to-end test — tracked as a candidate follow-on, not F4 scope.

## Open items (tracked in `docs/backlog.md`)

The F4 command UI (F4.7a) and the worker / review loop (F4.6b/c) + the
proposal/review/check DETAIL routes are BUILT (see Known limits above) — no F4
open items remain. What stays open OUTSIDE F4:

- UI-initiated recovery — a candidate follow-on recorded as a limitation above (a
  client worker-trigger call + a RunsPanel control + an end-to-end test), if a future
  milestone wants the operator to trigger the worker step from the UI rather than an
  external worker driver.
- F6 — patch application through the journal (`applying → accepted`); F4's acceptance
  is analysis-only (`awaiting_acceptance → accepted` when no file operations ride the
  proposal).

## Reproduce

```sh
npm ci
npm run lint && npm run format:check && npm run typecheck
npm run test:coverage        # 1130 passed | 1 skipped, zero per-module coverage violations
npm run build
```

Environment: Windows 11, Node v26.13.1, npm 11.20.0 (exact-pinned deps), node:sqlite via
`node:sqlite`. The Linux gate matrix runs in CI (`node:26`); the F4.6a/F4.6d work was
verified green on Windows locally.
