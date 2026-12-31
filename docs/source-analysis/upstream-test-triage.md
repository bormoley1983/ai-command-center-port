# Upstream test-case triage (U1)

Records how the attributed upstream Modes, Approvals, CommandCenter and
Routing test cases were handled for the port (backlog U1, F0 review
item 12): what was ported now against the F0 contract, and where the
scenarios that need later features were moved, with the explicit
acceptance test each owning milestone must add.

## Upstream reference

- Repository: https://github.com/bormoley1983/ai-command-center
  (mirror of the reference nvlab-pro/ai-command-center)
- Revision: `91cad1c8f82579df35cc81f33a08ed49f6217dbd`
- Files examined: `Tests/Modes.swift` (20 scenarios),
  `Tests/Approvals.swift` (13), `Tests/CommandCenter.swift` (11),
  `Tests/Routing.swift` (1) — 45 scenarios total.
- License: Apache-2.0 (upstream `LICENSE`).

**Attribution policy:** this port reuses no upstream source or test
code (docs/source-analysis/source-reuse.md: behavioral adaptation only). The upstream
scenarios are recorded here as BEHAVIORAL requirements — the port's
tests are written natively against the port contract and never copied.
Scenario names below are upstream identifiers, quoted for traceability.

## Ported now against the F0 contract

The one upstream behavior that maps onto what F0 actually delivers is
**fixture isolation**: every upstream test constructs a fresh, private
workspace in a temp directory (`Workspace(directory: tempDir, seed:
false)`) with cleanup, so no test inherits caller state. F0's fixture
harness (`tests/fixtures/harness.ts`) embodies and hardens that
pattern:

- Sandboxed temp roots (`createSandbox`), deterministic synthetic
  content (`syntheticContent(seed)`), cleanup (`cleanup`).
- **Sanitized Git environment (F0 review item 12):** Git operations run
  in a minimal, platform-aware env (`sanitizedGitEnv`) that excludes
  inherited repository/worktree/index/object-store/config overrides
  (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
  `GIT_CONFIG_COUNT/KEY/VALUE`, `GIT_TEMPLATE_DIR`, ...) and unrelated
  credentials (`SSH_AUTH_SOCK`, tokens, proxies, askpass), with a
  deterministic credential-free identity, null'd global/system config
  and `LC_ALL=C` for deterministic output.
- **Verification (review-required):**
  `tests/integration/fixture-harness.test.ts` sets conflicting GIT
  variables pointing at ANOTHER disposable repo (plus config and
  identity injection) and proves fixture operations stay inside their
  sandbox: the fixture's own status/index/commit are produced, the
  commit author is the fixture identity (not the injected one), and the
  other repo's HEAD, index bytes and worktree file are unchanged.
  Unit tests pin the allowlist behavior (Windows case-insensitive
  system keys; POSIX exact allowlist).

Sanitization note: the sanitized env is deliberately minimal — only the
system values Git needs per platform (POSIX: `PATH`, `HOME`, `TMPDIR`;
Windows: `PATH`, `PATHEXT`, `SYSTEMROOT`, `SYSTEMDRIVE`, `COMSPEC`,
`TEMP`, `TMP`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`) survive, matched
case-insensitively on Windows.

## Deferred scenarios (need later features)

None of the remaining 44 upstream scenarios can execute against the F0
contract: they exercise the upstream Workspace/store/agent/run/approval
engines the port has not built yet (F2–F6). Each is moved to its owning
milestone below with the acceptance test that milestone must add. All
port tests are written natively (no upstream code) and inherit the
sanitized-fixture discipline above.

### Modes.swift → owning milestones

| Upstream scenario                                                                                                                | Focus                                                                   | Milestone | Acceptance test the milestone must add                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| checkRunClock, checkClockPauses                                                                                                  | run clock derived from server timestamps (K9)                           | F5        | clock advances/pauses from server time; no client-side wall clock in run state                                                            |
| checkAutomaticMode, checkAutomaticWorkerRefresh, checkQuotaContinuation, checkLiveRounds                                         | automatic mode, worker refresh, conservative quota continuation, rounds | F4 (V4)   | auto mode runs a worker to completion without prompts; quota continuation stops on ambiguity; round history recorded                      |
| checkManualAccess, checkExpansionAndFullAccess                                                                                   | manual access grant, expansion/full access                              | F4/S1     | access never escalates across delegation, handoff, retry or recovery (P3)                                                                 |
| checkOperationPlan, testWritePlan, checkWriteQueue, checkPlannedWriteQueue, checkAutomaticWriteQueue, checkProjectAnalysisQueues | operation/write plans and queues                                        | V4/P1     | strict malformed-input rejection, protected-path enforcement, plan-vs-executed verification, conflicting/disjoint work, dependency cycles |
| checkStagedEdits, checkFolderVerification, checkPlanningDoesNotReserveFolder                                                     | staged edits, folder reservations                                       | V5/P2     | eligible-file capture, base/current/proposed comparison, guarded rollback, concurrent-edit detection, incomplete-rollback handling        |
| checkResourcesAndDependencies, checkLegacyDependencies                                                                           | resources/dependencies and legacy import                                | V4        | dependency resolution tests + legacy import-path tests                                                                                    |

### Approvals.swift → owning milestones

| Upstream scenario                                                                                                                                                                | Focus                                           | Milestone  | Acceptance test the milestone must add                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| checkApprovalSettings, checkProjectFullAccess, checkScopedApprovals                                                                                                              | per-project approval policy, scoped approvals   | F1/F4 (S1) | project default + task override resolution; effective protection displayed before execution                                                                             |
| checkStageShell, checkPreviousProcess, checkStageLive, checkAutomaticLive, checkClaudeAutomaticReview, checkClaudeReadOnlyApproval, checkQuestions, checkQuestionLive, checkLive | runtime approvals through the CLI adapters (K2) | F4/A1      | approval tokens bound to the request; decision buttons disabled during evaluation; typed errors; per-engine protocol re-verification (read-only/review/automatic modes) |
| checkCardRouting                                                                                                                                                                 | card routing between areas                      | F2/F3      | routing preset applied to card transitions                                                                                                                              |

### CommandCenter.swift → owning milestones

| Upstream scenario                                      | Focus                           | Milestone  | Acceptance test the milestone must add                                                             |
| ------------------------------------------------------ | ------------------------------- | ---------- | -------------------------------------------------------------------------------------------------- |
| checkHandoff, checkPreparedHandoff, checkNewCardLaunch | handoff + gated launch          | F2/F4 (P5) | handoff creates the child card; launch is gated, durable, never replayed on ambiguity              |
| checkReplyImages, checkReplyFileReferences             | evidence rendering (K10)        | F5         | escape-by-default; file references inert; links restricted to http(s); images only from provenance |
| checkAgentPreferencesAndAttachments                    | agent preferences + attachments | F1/F2      | preferences persist per worker; attachments handled through the validated pipeline                 |
| checkThemeContrast                                     | theme contrast                  | F2         | contrast assertions in the E2E/visual suite                                                        |
| checkDocumentViewer                                    | document viewer                 | F2/F5      | viewer contract tests (supported types, failure envelopes)                                         |
| checkTokenUsage, checkUsageStatistics                  | usage metrics                   | F5         | task/project/global metrics with the documented retention                                          |

### Routing.swift → owning milestones

| Upstream scenario                                                                           | Focus                                | Milestone  | Acceptance test the milestone must add                                                                    |
| ------------------------------------------------------------------------------------------- | ------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------- |
| main handoff scenario (`[HANDOFF:DEVELOPMENT]` marker, child card runs, `lastRunSucceeded`) | handoff routing through area presets | F2/F3 (S4) | handoff marker moves the card to the target area; source blocked until resolved; presets honored per area |

## Rejected scenarios

| Upstream scenario                                                                             | Reason                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CommandCenter.swift microphone authorization gate (checkCommandCenter's AVFoundation portion) | macOS-only (AVFoundation/SwiftUI/AppKit). U1 explicitly rejects macOS-only validation scripts as CI; voice capture stays a later, separately designed capability (R4). |

## Cross-references

- Backlog U1 (docs/backlog.md) — this triage.
- Fixture harness: tests/fixtures/harness.ts; tests:
  tests/integration/fixture-harness.test.ts.
- Attribution policy: docs/source-analysis/source-reuse.md; UI pattern decisions:
  docs/ui-design/ui-spike-decisions.md.
