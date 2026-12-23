# M1-1c evidence — Claude Code read-only adapter

## Host facts (trial)

- Host: Windows (win32), branch `feat/m1-1c-claude-adapter`.
- `claude` binary: **not installed** (`which claude` → not found, `claude --version` → command not found). Therefore the installed-auth Windows smoke (M1-1c.3) is **unavailable** — not fabricated. Auth/subscription state is modelled distinctly from binary availability in the probe.
- No installation trial was possible; permission/stream behaviour is implemented against the documented surface below with sanitized fixtures.

## Chosen interface

- Headless CLI: `claude -p <prompt> --output-format stream-json --verbose --include-partial-messages --setting-sources none --strict-mcp-config --permission-mode dontAsk --permission-prompts none --allowedTools Read(<allowedRead>),Grep(<allowedRead>),Glob(<allowedRead>) --disallowedTools Edit,Write,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Task,Agent`. Resume via `--resume <session_id>`. Settings/MCP sources are isolated (`--setting-sources none`, `--strict-mcp-config`) and the child runs in an explicit `launchCwd` when configured; `validateLaunchScope` verifies the generated args before launch. The stream `result` frame is deferred to `finish()`, which consumes the child's recorded exit code from its `whenDone` promise — start() registers the handle without awaiting the child, so cancel() can kill a live process.
- Alternative considered: Claude Agent SDK (programmatic). Not adopted: the CLI stream exposes `session_id`, `tool_use`/`tool_result` correlation and `permission_denials`, so request correlation is demonstrable from the documented surface. Revisit if the CLI cannot demonstrate correlation on an installed host.
- Pinned supported version: `2.1.302` (docs state Manual default from v2.1.302+; `dontAsk`/`--permission-prompts none` documented). Only this exact pin is `ready-read-only`; other versions → `incompatible-version`.
- Auth verification: default probe runs `claude --version` then `claude auth status` and parses `loggedIn`; no credentials are scraped or copied. inaccessible/unparseable → `authentication-failure`, unauthenticated → `unverified-authentication`, unprovable/denied permission controls → `permission-mode-denied`, missing binary → `missing-installation`. A `probeInfo` fixture seam is the only other source and is used only by tests.

## Stream mapping (sanitized fixtures)

- `system/init` → started (session_id, tools, plugins preserved); `stream_event` text deltas → output (dedup by uuid, split-safe); assistant `tool_use` → decision-request; `user` `tool_result` → output; `result` → terminal with usage/cost; disagreeing `subtype:"success"` + `is_error:true` → terminal `uncertain`; malformed/oversized frames dropped as diagnostics; stderr kept separate from machine output.

## Permission enforcement

- Enforced by CLI flags only, never prompt wording. Write/shell/extra tools/config overrides are denied by the shared `CliApprovalLedger`; duplicate permission requests produce one host decision.

## Unsupported / open

- Installed-auth Windows smoke (valid read-only result, denied writes/shell) — **unavailable** until a pinned, authenticated installation is present.
- Real spawn transport is wired through `defaultLaunchProcess` (bounded 1 MiB/stream, resolves on `close`, streaming handle registered before exit). Other OS modes use the same fixture suite; no OS-specific installed smoke has run.

## Remediation (attempt-2, review f2e421b66d854b329fe99e5d19edbe82)

- Real probe/launch/cancel transport: injectable `ClaudeProbeRunner`/`ClaudeLaunchProcess` seams with `defaultProbeRunner`/`defaultLaunchProcess` (child_process); probe fails closed when binary identity cannot be verified; cancel kills the launched handle.
- Effective scope: `--allowedTools` is path-scoped to `request.allowedReads` (`Read|Grep|Glob(<path>)`); `validateLaunchScope` is checked before launch; unexpected init tools mark the invocation uncertain.
- Terminal binding: stream `result` frames are deferred (`pendingTerminal`); `finish()` derives the outcome from native evidence, validates init/result session agreement and `is_error` presence, and only then binds process exit evidence. Missing terminal frame with consumed stream → uncertain.
- All assistant/user content blocks are mapped; repeated tool_use ids deduplicated; `system/permission_denied` frames enter the ledger via `requestApproval`.
- `feedClaudeChunks` buffers split lines and counts stderr diagnostics separately from machine output.
- Denied permission mode is a distinct probe state `permission-mode-denied` (capability/adapter/selection); LiteLLM selection is unaffected.
- Coverage: claude.ts lines 96.47%, branches 90.24%, functions 97.87% (single-file vitest run, 48 tests).
- Installed-auth Windows smoke remains unavailable: no `claude` binary on this host (verified again during remediation).

## Remediation (attempt-3, review f5b1cbd052544c6bac4996afb2aacaee)

- Auth probing via `claude auth status` (JSON `loggedIn` / text heuristics); version runner exitCode null → missing-installation.
- Async launch: start() registers the handle immediately and returns running; finish() awaits `whenDone`, consumes bounded chunks, and uses the recorded exit code — caller evidence cannot override it; empty live stream → uncertain.
- Second conflicting `result` flags the first `pendingTerminal` (terminalConflict → uncertain).
- Ledger entries are input-aware: tool_use/permission_denied payloads preserve tool, input target (`file_path`/`path`/`pattern`) and action (read/shell/write/tool); non-read tools carry `extraTools` and are denied by the shared ledger.
- Evidence current-interface section refreshed above. Installed-auth Windows smoke remains unavailable: no `claude` binary on this host.
- Coverage: claude.ts lines 97.2%, branches 90.22%, functions 98% (single-file vitest run, 61 tests).

## Attempt-4 remediation (review 6c2b6fb30fe649efb97fe5ae959c2c8c)

- Effective isolation is now a probe requirement: `effectiveIsolation !== true`
  fails closed as `permission-mode-denied`; the default `auth status` probe
  reports no isolation evidence, so it never reports ready. Live launches
  require an absolute `launchCwd`; `--setting-sources none` /
  `--strict-mcp-config` remain on the argv. Init frames with missing or
  malformed tools, or non-empty plugins, count as scope violations.
- `claude auth status` exit 1 is documented logged-out and wins over
  positive stdout; a nonzero `--version` exit is treated as not installed.
  `--resume` is only sent for the exact caller-verified `resumeSessionId`;
  otherwise a fresh native session is launched. The default live path
  (`liveLaunch` / `launchProcess: 'default'`) is wired to
  `defaultLaunchProcess`; scripted frames remain the fixture surface.
- `finish` rejects null recorded exit codes and truncated streams as
  uncertain, and for live launches requires both init and result native
  session ids, equal. Terminal events carry the native init session id.
  `finish`/`cancel` are serialized per invocation; `cancel` awaits
  `whenDone` before reporting stopped; a rejected launch settles the
  durable intent (markStopped) and can be retried.
- Native denials are ledger-forced out-of-scope; only `file_path`/`path`
  count as targets (patterns and missing targets never fall back to an
  approved path). Live `finish` records decision-requests in the ledger.
  Normalized events carry only `tool`/`target`/`inputKeys`, never raw
  provider input. Stream collection uses incremental `TextDecoder`
  byte-bounded at 1 MiB. Scope diagnostics are computed per invocation.
- Verification: 71 claude-adapter tests; 210 across the three CLI suites;
  `claude.ts` coverage 95.65% lines / 90.11% branches. Installed-auth
  Windows smoke remains unavailable (no `claude` binary on host).

## Attempt-5 remediation (review c31c6b4b-9ace-4234-a7f6-47afe1bbd0a4)

- Start validates the read grant (relative, no `..`) and the generated
  launch argv before any durable intent mutation; a rejected launch
  settles the intent as uncertain (reconcileable) so the same invocation
  can be retried after reconciliation. Live launches still require an
  absolute launchCwd and the probe still requires effectiveIsolation.
- finish collects live handle evidence outside the serialized transition
  queue; cancel signals the child immediately and the transition queue
  enforces a single claimed terminal transition between finish and cancel.
- A native denial invalidates any earlier pending ledger entry for the
  same correlation (new CliApprovalLedger.invalidateByIdentity) before
  recording the denial, so tool-use-then-denial is denied.
- Resumed runs require both init and result native session ids to equal
  the verified resume session id; any mismatch is uncertain.
- Verification: 76 claude-adapter tests; 215 across the three CLI suites;
  claude.ts coverage 95.2% lines / 90.23% branches. Installed-auth
  Windows smoke remains unavailable (no `claude` binary on host).

## Attempt-6 remediation (review bb568443)

- Finding 0 (preventive boundary): live launches now require an
  `isolationEvidence` record binding the exact `binaryPath` and
  `launchCwd`, validated in preflight before any durable intent
  mutation. The probe Boolean alone never enables a live launch; the
  default probe reports `effectiveIsolation: false`, so the live
  capability remains unavailable until installed positive/negative
  read evidence exists. M1-1c.3 installed-auth Windows smoke remains
  recorded as unavailable (no Claude installation on this host).
- Finding 1 (transition ownership): `settleFinish` claims the
  transition and performs all event/evidence/ledger mutation inside
  the lifecycle queue; `cancel()` only kills when running and
  unclaimed and records `cancelRequested` so a finish awaiting
  `whenDone` settles as `stopped` exactly once. Parallel finishes
  and finish/cancel races emit one terminal/interrupted event.
- Finding 2 (preflight ordering): the absolute-`launchCwd` /
  isolation-evidence check moved before grant validation and intent
  recording. New durable-store test proves a rejected preflight
  leaves no running intent, `reconcileUncertain` returns false, and
  a corrected start succeeds at attempt 1.
- Finding 3 (atomic denial): new `CliApprovalLedger.recordDenial`
  invalidates the prior pending entry and inserts the denial record
  in a single store transaction; `recordNativeApproval` uses it for
  `permissionDenied`. Covered with the real `FileCliApprovalStore`.
- Verification: 78 claude-adapter tests; 217 across the three CLI
  suites; `claude.ts` 95.94% lines / 90.59% branches; `tsc --noEmit`
  shows only the pre-existing `tests/ui/baseline.browser.ts` errors.

## Attempt-6 follow-up (review 58732bd9)

- `ClaudeIsolationEvidence` now binds binary digest, launch cwd,
  verified read scope, and attested positive-read / denied-write /
  denied-shell results; preflight rejects evidence missing any of
  these or not covering the request's allowed reads.
- `cancel()` kills whenever running (claimed or not) and sets
  `cancelRequested`; `settleFinish` honours it after `whenDone`.
- Preflight test asserts on persisted `state === 'running'`.
- Verification: 219 tests across the three CLI suites; `claude.ts`
  96.16% lines / 90.66% branches.

## Attempt-6 follow-up 5 (review ce3f12fd)

- The real transport (`launchProcess: 'default'` or `liveLaunch`
  without an injected seam) is gated entirely: `start()` rejects
  before any durable intent mutation. Caller-supplied isolation
  evidence, digest checks and staging were removed rather than
  treated as proof of the effective filesystem boundary; the
  provider's live capability stays unavailable until installed
  positive/negative evidence exists for a pinned binary.
  M1-1c.3 installed-auth Windows smoke remains recorded unavailable.
- Verification: 219 tests across the three CLI suites; `claude.ts`
  96.15% lines / 90.22% branches.
