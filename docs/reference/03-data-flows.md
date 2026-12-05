# 03 — Data Flows

> Each flow below has a matching PlantUML sequence diagram in [diagrams/](diagrams/README.md).
> The overview map is `diagrams/flows-overview.drawio`.
> Actors: **Owner** (human), **Desk** (SwiftUI UI), **Store** (`Workspace`), **Agents**
> (orchestrator), **Run** (`CardRun`/`Job`), **CLI** (codex/claude process), **DB**
> (`WorkspaceDatabase`/SQLite), **Phone** (PWA/Android), **Relay** (Node server),
> **Mac-Remote** (`RemoteMobile`).

## Flow 1 — Task execution, single engine (happy path)

Diagram: [flow-task-execution.puml](diagrams/flow-task-execution.puml)

```
Owner → Desk: type instruction on card, press Run
Desk → Store: edit card (draft/documents), stage change
Desk → Agents: launch(card, command, store)
Agents → Store: change { running=true, stage=active, interruptedCommand=command,
                        Activity("Поручение") }            -- persisted in ONE transaction
Agents → Run: build CardRun (area prompts, team mode plan [[codex]])
Agents → Agents: write runs join waitingWriters; conflict-check WriteScope roots
Run → CLI: Job.run → LocalCLI.path + authenticated → Process (gate wrapper) → stdin prompt
loop JSONL lines
  CLI → Run: stdout events (item.started / reasoning / command_execution / turn.completed)
  Run → AgentOutput: consume(line) → model, tokens, progress detail, commands
  Run → Desk: @Published progress/started/workers → board tile updates
end
CLI → Run: exit 0 + answer
Run → Agents: accept(answer) → finish:
  Store: Activity("Итог"/"Вопрос", tokens, seconds, runID), unreadResultID,
         stage=review|awaitingAnswer, running=false  (SQLite transaction)
  Agents: release write lock, reset timer, completion sound
Desk → Owner: card shows result in "На проверке"; unread badge
```

Failure variants: non-zero exit / `is_error` → `Activity("Ошибка")` + stage `review`,
`lastRunSucceeded=false`; quota event → `AgentQuotaExceeded` + `quotaUntil[engine]`
(scheduler skips that engine until reset); owner stop → SIGINT→SIGKILL on the process group,
"Остановлено" entry.

## Flow 2 — Team modes & automatic engine choice

Diagram: [flow-team-modes.puml](diagrams/flow-team-modes.puml)

- **single/automatic**: one engine. `automatic` first calls `UsageLimitSnapshot.read`
  (Codex + Claude quota windows from CLI-reported usage) and picks the engine with remaining
  quota; if none → failed run with a history entry.
- **parallel**: plan `[[codex, claude]]` — both run the same prompt concurrently (separate
  `Job`s under the same `CardRun`); first usable answer wins the card.
- **sequence**: plan `[[codex],[claude]]` — step 2 receives step 1's text as context and
  verifies/extends it.
- **peerReview**: plan `[[worker],[reviewer]]` — reviewer gets the worker's result and the
  area's review prompt; review may add checks limited to changed code.
- **rounds**: plan `[[codex],[claude]] × N` — each step parses a `RoundDecision` JSON
  (agreement/difference/conclusion); loop ends on agreement or last round; the final
  conclusion is shown even on disagreement.
- **write runs** interleave a *plan* step (read-only, `WritePlan` schema) before the write
  step and a *verification* step after it (see Flow 4).

## Flow 3 — Approvals (permission requests at runtime)

Diagram: [flow-approvals.puml](diagrams/flow-approvals.puml)

```
CLI: needs a privileged action (write outside plan / bash / web / MCP state change)
 ├─ Codex (app-server): JSON-RPC approval/requested {command, reason, write paths}
 │    → CodexApprovalResources.permissionWrites/patchWrites → RunResources
 └─ Claude (stdio): permission-prompt-tool request over stdin stream-json
      → ClaudeApprovalChannel
Run → Agents: AgentApproval(token, engine, title, reason, details, writeResources, reply)
Agents → Desk/Phone: approvals[cardID] published → AgentApprovalPanel / POST /api/cards/<id>/approval
Owner → allow:
  Agents → Run: conflict-check requested paths against writers{} (and previous-run leases)
    ├─ conflict → refuse with localized error (owner sees why)
    └─ ok → writers[cardID] += paths; reply(true) → CLI proceeds; Activity("Действие разрешено")
Owner → deny: reply(false) → CLI continues within its rights; Activity("Действие отклонено")
Timeout (project tools): 90 s → auto-deny
```

Policy resolution order (card → area → default `onRequest`); `automatic` maps to Codex
`auto_review` / Claude `auto` permission mode with a hard invariant check
(`system/init.permissionMode == "auto"`, else the run fails with a clear message).

## Flow 4 — Write isolation: plan → stage → merge

Diagram: [flow-write-isolation.puml](diagrams/flow-write-isolation.puml)

```
Run (planned access, step 0):
  1. PLAN: read-only Job with WritePlan.schema (structured JSON output)
     → WritePlan{kind: files|folder|operation|read|question, changes[], checks, reason}
     kind=read → no local writes needed; kind=question → awaitingAnswer; kind=operation →
     full-operation stage with per-action approvals; kind=files → continue
  2. RESERVE: StageFiles = validated paths inside WriteScope(folder);
     writers lock taken (conflict → wait queue / error naming the blocking card)
  3. STAGE: StagedEdits copies base versions of the declared files into
     $TMPDIR/Buro-edits-<uuid>; agent runs with:
       Codex: sandbox-exec profile allowing only staged paths (+TMPDIR)
       Claude: /bin/sh wrapper redirecting writes; CLAUDE_CODE_TMPDIR set
  4. MERGE: 3-way merge (base, current, proposal) back into the project folder;
     Conflict(current vs draft) → blocked merge, owner resolves (mergeAttempts)
  5. VERIFY: second run executes planned check commands in the sandbox;
     one attempt per command; reports done/blocked/failed with evidence
Store: final Activity carries tokens (per model), seconds, and the merge result
```

Parallel-safety: two cards editing overlapping roots serialize via `WriteScope.conflicts`;
`revalidateReservation` re-plans when the working tree changed under a waiting run.

## Flow 5 — Architect → developer handoff

Diagram: [flow-handoff.puml](diagrams/flow-handoff.puml)

```
Owner: card assigned to a READ-ONLY agent (e.g. support/architect) with a work request
Run: prompt includes transfer instructions; agent may answer
     [HANDOFF:DEVELOPMENT] + a self-contained brief (or [BLOCKED] + reason, or a question)
Agents.launch: PreparedHandoff.requested(command, sender) detected on manual runs
  → requires exactly ONE development area in the project (else localized error /
    owner picks recipient via "Передать")
Store: pendingHandoff persisted; architect runs read-only (handoff ⇒ AgentRunAccess(writing:false))
Desk: owner reviews the prepared brief → approves transfer
Agents.launchHandoff(developerCard, brief):
  → new run for the developer area with the approved brief as the command
  → developer works under its own permissions; blocked stays blocked with reason in history
```

## Flow 6 — Mobile access over LAN

Diagram: [flow-mobile-lan.puml](diagrams/flow-mobile-lan.puml)

```
Pairing (once):
Desk → MobileBridge: attach(store, agents); MobilePairing.token(in: workspace dir)
Desk → Owner: MobileAccessPanel shows QR of http://<mac-ip>:8765/?token=<32hex>
Phone: opens link → app.js stores token in localStorage, strips it from the URL

Session:
Phone → MobileServer: GET /api/board  (Bearer token)
MobileServer: NWListener connection → queue → hop to MAIN queue
MobileServer → MobileAPI.respond: constant-time token check
MobileAPI → Store: board summary (projects, stages, cards w/ live timers, pending counts)
MobileAPI → Phone: JSON (no-store); static assets cached max-age=600
Phone → MobileAPI: POST /api/cards/<id>/message {text}
  ├─ run active → enqueueMessage: queuedMessages[] persisted; reply {queued:true}
  └─ idle → Agents.launch(...) → reply with fresh card detail
Phone → MobileAPI: POST approval | stop | viewed  → same main-queue path as Desk
Android shell: identical PWA from bundled assets; only relay mode adds native WS/HTTP
```

Security properties: token never leaves the LAN unauthenticated request; `folder` paths are
omitted for remote sessions; all checks and launches execute on the Mac; 2 MiB body cap;
Connection: close per exchange.

## Flow 7 — Remote access through the relay (E2E)

Diagram: [flow-relay-remote.puml](diagrams/flow-relay-remote.puml)

```
Registration:
Relay admin → bootstrap code (10 min) → Mac RemoteMobile.register(code)
  POST /v1/hosts/register → {id, token}; Mac generates P-256 keypair → Keychain
Pairing:
Mac → POST /v1/host/pair-code → code (5 min) → buropair://connect link + QR
Phone → POST /v1/devices/register {code, name, devicePubKey} → device token (unapproved, 15 min)
Mac owner → POST /v1/host/devices/<id>/approve → device approved; Mac pins devicePubKey
Tunnel:
Phone ↔ Relay: WSS /v1/connect (Bearer) — binary frames only, 2 MiB cap, 20 s ping
Mac  ↔ Relay: WSS /v1/connect (Bearer host token), auto-reconnect (backoff 1→30 s)
Request path (relay cannot read any of it):
Phone: frame = deviceUUID(16B) || AES-GCM(HKDF(ECDH(hostPriv, devicePub), "request"))
Relay: routes by UUID prefix to the host socket (no crypto knowledge)
Mac-Remote.receive: open(request key) → RelayFrame
  ├─ hello → derive session, reply ready{session} (response key)
  └─ request{index>last, method, path:/api/…, body}
       → MobileAPI.respondAuthenticated(remote:true)   [same code path as LAN, minus folder paths]
       → reply response{body, status} sealed with response key
  index monotonic per session → replay protection; >1.5 MB replies → 413 hint
Teardown: revoke device (Mac or relay) → key pin removed, socket terminated
```

## Flow 8 — Persistence & crash recovery

Diagram: [flow-persistence-recovery.puml](diagrams/flow-persistence-recovery.puml)

```
Steady state:
Store.change { … } → diff config/cards → DB.transaction:
  configuration blob (projects+catalogue) and/or tasks upsert + task_activity blob
  → objectWillChange → UI; taskRevision++ (invalidates DeskTaskIndex cache)
Drafts: setDraft → dirtyDrafts → 400 ms debounce → persistDrafts (skipped cards excluded)
Quit: willTerminate → flushDrafts

Run start (crash-safety):
Job.start → RunProcess.wrap: executable := /bin/sh gate-loop (waits for gate file)
         → authorize: record pgid in run-processes/<instance>-<uuid>; touch gate file
         → child proceeds; lease removed when group dies

Crash / quit with live runs:
Next launch → Workspace init → DB load → recoverAfterRestart per card
Coordinator.monitor (15 s) → RunProcess.previous(in:) → live pgids of OTHER instances
  → Agents.coordinatorRecheck(recover:true)
    → Workspace.recoverInterruptedRuns(isOrphaned)
       question recoverable → draft restored, stage=awaitingAnswer, unread badge
       otherwise → Activity("Прервано", reason), command restored to draft, stage=review
    → advanceWriters / nextInQueue resume scheduling
install.sh → reads DB (running=1 count) → refuses update while runs are active
```

## Flow 9 — Project tools (embedded MCP)

Diagram: [flow-project-tools.puml](diagrams/flow-project-tools.puml)

```
Run start (project has connections):
Job → ProjectToolSession.start: MobileServer on 127.0.0.1:<ephemeral>, path /mcp/<token>
Job → CLI args: Codex "-c mcp_servers.buro_project.url=…" / Claude "--mcp-config {…}"
Agent → MCP: initialize → tools/list (filtered by policy & configuration)
Agent → MCP: tools/call
  read-only (browser_open/snapshot, ftp_list/read) → execute → text result
  state-changing (browser_click/fill, ssh_run, ftp_upload):
     policy=never → tool not listed
     policy=automatic/onRequest → requireApproval → Agents.approvals → Owner
        allow (≤90 s) → execute (ProjectRemoteTools.ssh / ProjectBrowser / FTP) → result
        deny/timeout → error text "The action was not approved."
Job end → toolSession.stop() → server cancelled, pending approvals auto-denied
```

## Cross-flow invariants

1. **One mutation path**: every board change goes through `Workspace.change`/`edit` inside a
   DB transaction; UI never writes SQLite directly.
2. **Main-queue confinement**: `Agents`, `Workspace`, `MobileAPI` all execute on the main
   actor/queue; CLI I/O is off-main with locked `Job` state; no shared-mutable-state races.
3. **Idempotent remote commands**: `remoteID`/`requestID` UUIDs dedupe sends across
   reconnects (`remoteMessages`, queued-message check by id+text).
4. **No privilege escalation across steps**: continuation access is the intersection
   (never > onRequest > automatic) of the previous step's approved access.
5. **History is append-only truth**: runs, interruptions, approvals, merges and quota
   events all leave `Activity` entries; statistics derive from them (`MeasuredActivity`).
