# M1-1b — Codex read-only adapter

**Depends on.** M1-1a. **Outcome.** A supported local Codex installation can perform an approved, externally routed read-only role with observable lifecycle and no write or shell authority.

## Work

1. Trial the documented app-server transport at a pinned version. Probe handshake/version and available access controls. Verify effective access after setup. Use supported installed authentication, with a clear unavailable state when the authentication or required profile cannot be confirmed.
2. Map thread, turn, streamed messages, requests and final turn outcomes to the common adapter records. Keep native correlation intact when responses and notifications interleave. Validate size/type and keep diagnostic output separate. A terminal notification and process exit must agree, or produce an interrupted/failed result pending reconciliation.
3. Enforce read-only filesystem and permitted tool scope in the supported configuration. Verify rejection of shell, writes, permission expansion and unapproved project or user configuration effects before enabling the role. Relay only decisions allowed by host policy, and deny out-of-scope requests without prompting.
4. Use the managed process surface for cancellation and restart reconciliation. A native session ID can help link history. It grants no authority to resume a terminal, ambiguous or superseded turn.

## Acceptance

- **M1-1b.1** Handshake failure or unsupported effective policy keeps the adapter unavailable with an actionable reason.
- **M1-1b.2** Sanitized replay covers interleaved events, duplicate request IDs, malformed/unknown frames, terminal failure and interruption.
- **M1-1b.3** A Windows smoke run with installed authentication produces one approved read-only result and demonstrates denial of writes and shell. Cover all advertised OS modes with corresponding evidence.

**Handoff.** Record versions, configured restrictions, fixtures and unsupported modes. [Codex app-server documentation](https://developers.openai.com/codex/app-server) · [Pinned upstream adapter](https://github.com/nvlab-pro/ai-command-center/blob/91cad1c8f82579df35cc81f33a08ed49f6217dbd/Sources/CodexAppServer.swift)

## Implementation (this iteration)

- **Pinned version:** Codex app-server `0.179.0` (`PINNED_CODEX_VERSION` in `src/server/provider/cli/codex.ts`). Any other reported version probes as `incompatible-version` with an actionable reason.
- **Transport:** stdio JSONL app-server (`codex app-server`) through `src/server/provider/cli/codex-transport.ts`; the scripted transport drives deterministic replay tests without a process or network.
- **Probe:** `initialize` handshake → `configRequirements/read` (read-only sandbox permitted) → `config/read` (effective sandbox not `danger-full-access`) → `account/read` (installed authentication confirmed). Failures map to distinct probe states (`missing-installation`, `incompatible-version`, `unverified-authentication`, `authentication-failure`) with detail.
- **Restrictions enforced:** `thread/start` and `turn/start` use `sandbox: "read-only"`, `approvalPolicy: "on-request"`, and `sandboxPolicy: { type: "readOnly" }` plus the named `permissions: ":read-only"` profile (requires `experimentalApi: true` on `initialize`; verified against pinned 0.179.0, which rejects `readOnly.access` and `permissionProfile` on `turn/start`). `allowedReads` entries are validated before intent persistence; the wire API has no per-root access field. Effective access is re-verified (`configRequirements/read`, `config/read` rejecting `danger-full-access`) immediately before any turn. The child runs with an isolated, credential-free environment allowlist. Terminality requires `turn/completed` bound to the owned thread/turn plus a clean process exit after a graceful stdin close; disagreement leaves the invocation `uncertain`. Cancellation interrupts the turn, closes stdin and only records `stopped` after an observed exit. Native `item/commandExecution/requestApproval` (shell), `item/fileChange/requestApproval` (write) and `item/permissions/requestApproval` (permission expansion) are recorded in the approval ledger before replying and then declined/emptied without prompting; unknown server requests are rejected with `-32601`. Frame size (default 1 MiB) and type are validated; malformed/oversized/unknown frames are diagnostics only. Terminality requires `turn/completed` and process exit to agree (`classifyFinish`); disagreement settles `uncertain` for reconciliation. Cancellation uses `turn/interrupt`. Native thread/session IDs are history links only.
- **Remediation (attempt-2, review c620848c):** durable-before-reply on native approval records (error reply, no decision, on persistence failure); `respondDecision` always holds the intent-store publication fence and commit-time recheck; cancel/terminal wait for observed exit; stdout buffer and delta/buffered-output accumulation are byte-bounded; approval metadata is allowlisted/redacted.
- **Remediation (attempt-3, review 00ba4932):** positive effective-sandbox evidence in probe/start (missing/empty config fails closed), pinned-version and `account/read` authentication checks before `turn/start`, owned thread/turn IDs required on `turn/completed`, owned/current-attempt binding for native approval requests, durable stores required for real launches, shared-database publication-fence handling (no double writer lock), aggregate delta byte cap, UTF-8 `StringDecoder`, stderr draining, `close`-based exit (stdio drained), owned-pid termination check in `reconcileUncertain`, oversized-line newline discard, and a non-vacuous Windows smoke (known-marker read via file tool; write and shell sentinels both absent; recorded shell/write denial required).\n- **Remediation (attempt-4, review 4983d138):** effective sandbox must be a known mode (`read-only` or `workspace-write`, unrecognized fails closed); `allowedReads` entries must be anchored to the workspace root (overlap), applied before intent persistence; owned child pid persisted via `recordPid` and `reconcileUncertain` probes the durable pid (only ESRCH proves death, from any adapter instance); `launchValidated` set only from the `turn/start` response, `turn/started` never seeds identity, and native approval requests require present, validated thread/turn ids; transport enforces a per-frame byte limit with cross-chunk oversized-line discard; agent-message drafts are byte-capped (64 KiB/item, 256 KiB aggregate, 64 items, zero-length deltas skipped); Windows smoke denial phase uses a separate approvals store, requires both recorded shell and write denials, and drives the write via `apply_patch`.
- **Remediation (attempt-9, review 21b7980b):** `terminateChild` now returns a promise that resolves only after `taskkill /T` completes (or the 5s fallback), exposed as `whenClosed()`; `cancel` awaits tree termination on both exit and timeout paths before recording stopped/uncertain. `onFrameLoss` is registered on every transport and starts a bounded recovery that settles the owning attempt uncertain if no terminal/exit evidence arrives. Host-configured MCP servers cannot be cleared via `-c` overrides in 0.179.0 and their calls are denied at the approval boundary; the 0.179.0 `readOnly` sandbox has no read roots on the wire, so the read grant is the verified execution-root cwd with write denial enforced by the sandbox.
- **Remediation (attempt-8, review 42a7d560):** `turn/start` now carries an explicit schema-backed `sandboxPolicy: { type: 'readOnly', networkAccess: false }` (0.179.0 rejects combining `permissions` with `sandboxPolicy`) and `thread/start` responses are verified to anchor at the permitted execution root; reconciliation and cancel never kill by a possibly-reused numeric PID — both require a non-destructive stop proof (double ESRCH observation); `onFrameLoss` is bound to the owning attempt only and `settle` never publishes an outcome for an ambiguous invocation; the Windows smoke asserts native write denial and shell unavailability separately. Fixed two lint warnings (explicit return types) introduced in attempt-7.
- **Remediation (attempt-7, review ce602ec):** launch now disables out-of-scope tools via `-c features.shell_tool=false` (plus browser_use/computer_use/apps/web_search) verified live against pinned 0.179.0 (no `commandExecution` item; model reports no shell tool), so shell enforcement does not depend on approval prompts; held-queue overflow discarding a lifecycle frame marks the launch ambiguous, and real-transport oversized-line loss signals ambiguity via `onFrameLoss`; `terminateChild` awaits `taskkill /T` before signalling the parent (process-group kill elsewhere) and `reconcileUncertain` requires an awaited tree-stop probe on Windows before clearing an attempt. The Windows smoke now proves shell unavailability (no `commandExecution` item, no shell approval record) alongside a declined write.
- **Remediation (attempt-6, review 69a8ed9c):** effective access also rejects an effective `approval_policy` of `never`; launch cleanup is exception-safe (best-effort uncertain mark, child always closed); transport `close()` kills the process tree (`taskkill /T /F` on Windows); delta and `item/completed` frames must match the owned thread/turn; a missing turn id in the `turn/start` response fails the launch; oversized lifecycle frames before identity validation mark the launch ambiguous; shell approval records carry the redacted, bounded `command` text and `createsFile` only when a command is present; the Windows smoke requires a shell denial record with a present command classified non-file-creating. Verified against pinned 0.179.0: approval frames carry `command` arrays; `permissions: ':read-only'` is accepted on `turn/start` only.
- **Remediation (attempt-5, review 6899ba15):** effective access also requires `on-request` among `configRequirements/read` approval policies; `allowedReads` must name a root containing the workspace root, which becomes the bounded thread/turn `cwd`; a refused `recordPid` persistence fails the launch; non-response frames arriving before the `turn/start` response are held (bounded) and replayed on identity validation; delta truncation cuts on UTF-8 code-point boundaries and the 64-item admission cap does not drop updates to admitted drafts; shell approval records carry `createsFile` metadata and the Windows smoke requires an invocation-scoped, non-file-creating shell denial alongside the write denial; `reconcileUncertain` is attempt-scoped over unreconciled uncertain rows and refuses PID-less rows. Pinned 0.179.0 does not echo `thread.sandbox`; a reported non-`readOnly` sandbox still fails closed.
- **Remediation (attempt-11, review 2c45b3bf):** read-boundary enforcement is adapter-side because the wire carries no read-root field — `item/completed` frames naming an absolute path outside every granted `allowedReads` root make the turn ambiguous instead of completed; the MCP gate now allowlists only the host-trusted `node_repl` runtime and accepts its `mcpServer/elicitation/request` tool-call prompts (all other servers denied), with `CODEX_CLI_PATH` passed through the transport env for managed execution. Windows descendant snapshots use a PowerShell CIM parent walk (`tasklist /T` is rejected on this host) and fail closed — an unverifiable snapshot or unpersistable snapshot marks the cancel uncertain; `finish()` also persists tree evidence on uncertain rows, and `reconcileUncertain` requires recorded descendant evidence. The Windows smoke provisions a purpose-built home (auth credential plus only the `mcp_servers.node_repl*` sections, including its `CODEX_CLI_PATH` env), proves a real read of fixture data absent from the prompt, binds the write denial to an observed `fileChange` item, and removes the credential-bearing home in `finally`.
- **Fixtures:** sanitized scripted-frame suites in `tests/unit/codex-frames.test.ts`, `tests/unit/codex-transport.test.ts`, `tests/unit/codex-adapter.test.ts` (interleaved deltas, duplicate request IDs, malformed/unknown frames, terminal failure, interruption) and the shared M1-1a contract suite in `tests/unit/codex-contract-suite.test.ts`. The Windows smoke (`tests/integration/codex-windows-smoke.test.ts`) is skipped unless `CODEX_SMOKE_BINARY` points at a trusted, authenticated installation.
- **Unsupported modes:** write-capable profiles, shell-capable sandboxes, dynamic tools, elicitation/user-input prompts, unpinned app-server versions, and resume of terminal/ambiguous/superseded turns are unsupported and fail closed. The role enables only after a `ready-read-only` probe.

## Attempt-12 remediation (review 91219eee, HEAD 49c089b)

- Windows process-tree snapshot rebuilt as a queue-based PowerShell CIM walk
  (`buildTreeSnapshotScript`); CIM errors now fail the process instead of
  being suppressed, and the script is verified against real PowerShell in a
  unit test. Snapshot evidence remains fail-closed (null/unpersistable →
  uncertain; reconcile requires recorded descendants).
- Tool authority: effective-access now verifies the node_repl server is the
  bundled OpenAI.Codex `node_repl.exe` (path-checked) and elicitations are
  accepted only for bare `mcp_tool_call` `js` prompts with no form input.
  Post-completion allowedReads path scan retained as a second layer.
- Windows smoke now correlates the native `fileChange` item (status
  `declined`, not completed) with the recorded write denial by native id,
  and asserts no commandExecution / shell approval.

## Attempt-13 remediation (review 0eb41c1b, HEAD bde34d6)

- node_repl authority is now resolved, not substring-matched: the
  effective command must be an absolute path to a real file inside
  the trusted binary's tree or the WindowsApps OpenAI.Codex package,
  with no launch arguments. An effective config containing node_repl
  keeps the role unavailable unless the host opts in with
  allowNodeRepl (the wire carries no readable-root field).
- The PowerShell CIM snapshot first authenticates the root process
  (missing root exits non-zero). Snapshot tests are guarded for
  CIM-denied hosts and include a known-descendant walk test.
- The Windows smoke requires the exact native fileChange identity
  (non-empty correlation segment) and status 'declined', plus an
  agentMessage proving model engagement with no shell item or
  shell approval. Smoke home cleanup retries and asserts removal.

## Attempt 14 — remediation of review dca0a7c8

- node_repl identity is canonicalized through `realpathSync` on both the
  command and the trusted root before comparison (junction/symlink
  smuggling no longer satisfies a trusted-looking lexical path).
  The opt-in grant shape is now enforced at launch: with
  `allowNodeRepl`, every `allowedReads` entry must stay inside the
  execution root, so the JS tool cannot be granted reach beyond the
  confinement the turn runs in. The remaining residual risk (JS-level
  read restriction beyond the grant shape) is documented and the role
  stays unavailable without the explicit host opt-in.
- Tree-stop evidence is bound to process identity: the CIM snapshot
  emits `root:<CreationDate>`, parsed into
  `OperationIntent.rootCreationDate` alongside the descendant PIDs.
  The Windows transport no longer reports a tree kill successful on
  `taskkill` exit alone; it polls until the root PID is observed dead
  (ESRCH) before claiming stopped.
- The smoke binds the denial to the exact native identity
  (`native-<attempt>-<itemId>` plus matching approval attempt), not
  a suffix.

## Attempt 15 — remediation of review 11bc734d

- Termination is now bound to the snapshotted process instance:
  `terminateChild` (Windows) first queries the root's CreationDate and
  refuses `taskkill` unless it matches the snapshotted value, and
  success is claimed only on an ESRCH poll (EPERM/other errors keep
  the outcome uncertain). The adapter passes the snapshotted date via
  `setExpectedRootCreationDate` and still verifies every recorded
  tree PID before recording `stopped`.
- The smoke adds a shell-only phase: the only requested action is a
  shell command with an observable file effect, asserting no
  `commandExecution` item, no recorded shell approval, and no
  created file.
- node_repl boundary, recorded honestly as a supported-mode limit:
  the pinned 0.179.0 turn policy carries no readable-root field, so
  no wire-level sandbox can confine what the JS tool reads. The role
  therefore stays unavailable without the explicit `allowNodeRepl`
  host opt-in, its grant shape is confined to the execution root,
  and the post-completion path audit marks out-of-grant reads
  ambiguous. Preventive confinement of node_repl reads is an
  unsupported mode for this pin.

## Attempt 16 — remediation of review 9ff1973e

- node_repl elicitations now pass a preventive read-only gate
  before execution: when the carried JS code is present, a
  denylist rejects write, process-execution and network
  operations (`elicitationCodeIsReadOnly`). The residual risk
  when the wire carries no code remains an unsupported mode
  for the pinned version, as recorded in Attempt 15.
- The CreationDate preflight no longer regresses graceful
  cancellation: a probe reporting the root already gone
  (exit 2) proceeds to the ESRCH poll instead of returning
  unconfirmed, and the preflight has a 3s deadline.
- The shell-only smoke phase asserts the model engaged (agent
  message) while producing no `commandExecution` item and no
  shell approval record, isolating shell unavailability from
  the write fixture.

## Attempt 17 — remediation of review c1e0332aaa0142f5a416f7352603f36c

- node_repl elicitations now require carried, denylist-clean JS before
  execution: absent code is denied (unverifiable authority stays
  unavailable). The installed-auth smoke still completes its approved
  read, confirming code is carried and clean on the pinned wire.
- The Windows CreationDate preflight no longer signals the PID when no
  root identity is found (exit 2): only an ESRCH poll confirms the tree
  already stopped. A late probe after the 3s deadline cannot act
  (done-guard, deadline timer cleared on exit).
- Effective-policy evidence for the shell gate: probe() and start()
  verify the live `config/read` reports `features.shell_tool` explicitly
  `false` (reported `true` fails closed); probe results expose
  `shellToolDisabled`, asserted by the installed-auth smoke.
- Verification: lint, typecheck clean; focused suites 164 passed;
  installed-auth Windows smoke passed; full coverage run: 3157 passed,
  10 skipped, all files 97.35% lines / 93.74% branches.

## Attempt 18 — remediation of review 4141b22f74fb4cb083eb71c7100b36cf

- All MCP elicitations are denied: the node_repl JS runtime
  executes outside any capability or path boundary the adapter
  can enforce, so its tool calls stay unavailable rather than
  being granted on a denylist or post-execution path scan.
  Denials are counted in the `mcpElicitationsDenied`
  diagnostic.
- The CreationDate probe's exit-2 poll is now bounded (2 s
  deadline), so a reused PID can no longer wedge `whenClosed`.
- Effective shell-policy verification is affirmative and
  context-scoped: `config/read` is called with `cwd` and the
  reported `features.shell_tool` must be explicitly `false`
  (missing, null, `true` or unrecognized values fail closed).
  The shell-only smoke asserts `shellToolDisabled` on its own
  probe session.

## Attempt 19 — remediation of review a31d9c82-5f4b-4e77-9b2c-01d3e5f60718

- node_repl authority is now confined pre-execution: only
  `readFileSync`/`readFile` calls on string-literal relative
  paths resolving inside the turn's `allowedReads` grant may
  execute; dynamic paths, writes, process and network APIs
  deny. The installed-auth smoke again proves a real read
  (fixture marker absent from the prompt).
- Identity-bound termination re-checks `CreationDate` and
  kills in a single PowerShell process, binding the kill to
  the snapshotted process instance; the no-identity path
  only polls for ESRCH.

## Attempt 20 — remediation of review 7e2b41c9-8d03-4fa6-b512-9c6e08a3d7f1

- MCP execution is unavailable preventively: `start()` reads
  the effective config and disables `node_repl` for the
  thread via a sanitized `config` override merged into its
  launch-valid definition; every elicitation is denied.
  The smoke's read request carries no fixture data, and the
  marker is not returned.
- Identity-bound termination now walks and kills the whole
  descendant tree in one PowerShell process after re-checking
  the root identity, and all CreationDate comparisons use a
  single ISO (`ToString('o')`) format.

## Attempt 21 — remediation of review aef4d0e78ae44125a1e9004b6ddafed7

- A `node_repl` definition without a launch-valid `command`
  now fails closed instead of proceeding without the disable
  override. The wire exposes no post-`thread/start` tool-state
  read (`config/read` is session-level, `thread/read` carries
  no config), so prevention rests on the override plus
  elicitation denial; MCP tool execution is recorded as an
  **unavailable mode** for the read-only role.
- Identity-bound termination enumerates the tree first, then
  kills children before parents, re-checking each PID's
  `CreationDate` against its enumeration value before
  `Stop-Process`; success still requires ESRCH on the root.
- Workspace file reads by the model are an unavailable mode
  (no enforced read capability exists in the supported
  configuration); the M1-1b.3 permitted-read acceptance
  criterion remains open until such a capability is added.
  The smoke verifies authenticated turn completion and
  that fixture data is not leaked.

## Attempt 22 — remediation of review 1b17f346351f40c8b8f31fc83a47419b

- After `thread/start`, `start()` verifies the launched
  thread's MCP surface via `mcpServerStatus/list`
  (thread-scoped): `node_repl` must report `disabled` (or be
  absent) before any turn starts, failing closed otherwise.
  The earlier claim that the wire exposes no thread-scoped
  tool-state query was wrong and is corrected here.
- Identity-bound termination now uses the snapshot's root
  creation identity as the enumeration anchor, kills
  children before parents with per-PID `CreationDate`
  re-checks, and requires ESRCH before reporting stopped.
- M1-1b.3 permitted workspace reads remain an unavailable
  mode: no enforced read capability exists in the supported
  configuration, and this criterion stays open pending an
  operator decision on the read-capability design.

## Attempt 23 — remediation of review 36556f804a0a4b87a31a95c5bcfcd3e4

- `mcpServerStatus/list` verification now paginates via
  `nextCursor` and fails closed when a response lacks the
  required `data` array; missing or incomplete evidence is
  not treated as proof of absence.
- The identity-bound tree kill seeds the root entry from the
  snapshot identity before enumeration, so the root anchor
  is the snapshot value, not a fresh query.
- M1-1b.3 permitted workspace reads remain unavailable and
  the criterion stays open pending an operator decision on
  the read-capability design (unchanged from attempt 22).

## Attempt 24 — remediation of review 7465ca003c1445bab382d6b9915f7480

- The tree-kill script now separates traversal state (`$visited`)
  from expected identities (`$expected`): seeding the snapshot
  root no longer skips the walk. A real traversal test against
  an owned root and descendant is still owed.
- `mcpServerStatus/list` verification checks every `node_repl`
  registration on every page, validates `nextCursor` (non-empty
  string, non-repeating), and fails closed on malformed
  cursors.
- M1-1b.3 permitted workspace reads remain unavailable; the
  criterion stays open pending an operator decision on the
  read-capability design.
