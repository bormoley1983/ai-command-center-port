# 0012. Worker correction handoff semantics

Status: accepted as the F5 remediation contract for slice 2 (full-scope review
finding 1, P1); implemented in this slice.

The technical specification requires: "On actionable findings, send the full
findings and relevant diff to the worker through the permitted provider route,
constrain fixes to the approved scope and review the next proposal." Plan F5-2
adds: "Create a new immutable proposal and a new reviewer invocation for each
revision." The independent full-scope review (finding 1, P1) established that
the correction loop never delivered its inputs to a worker invocation:
actionable findings returned the run to `executing` and the findings/diff were
only EXPOSED through the session-guarded HTTP surface (the run-detail
`fixCycle` context + the fix-cycle diff route) — production provider calls
covered planning and review only. The session-endpoint interpretation has no
identified scope approval.

Decision: wire the missing delivery as a durable, policy-gated worker
correction handoff (`src/server/worker/correction-handoff.ts`, migration v31,
`POST /api/v1/runs/:id/worker/correction`), with the semantics below.

## Handoff content and route

- The handoff delivers the FULL actionable findings + limitations + suggested
  corrections, the failed/skipped recorded checks, the bounded
  revision-scoped diff (the SAME content-verified builder the fix-cycle diff
  route uses — `workspace/fix-diff.ts`; only the bound proposal's own
  operations), the approved (frozen) plan revision and the current-proposal
  binding (proposal identity + digest) — scoped to the bound proposal ONLY
  (no scope escalation).
- Delivery is through the WORKER provider role (`callRole('worker')`) — the
  permitted provider route — gated exactly like the reviewer dispatch:
  provider configured, route resolved, local-only policy when requested,
  capability probe. Denials fail closed: pre-claim denials consume nothing; a
  probe/capability denial is RECORDED on the handoff (auditable probe
  evidence) and the run stays usable.
- The worker's response is validated as UNTRUSTED output (a versioned, bounded
  contract — `worker/correction-response.ts`). Malformed output is a recorded
  `invalid_output` failure — never a proposal, never a finding.

## Fresh revision and the separate review

- On a valid response, the handoff submits the FRESH IMMUTABLE proposal
  (`submitRunProposal` — a new digest; the run -> `reviewing` edge) in the
  SAME transaction as the handoff completion (all-or-nothing; a submission
  failure rolls the whole finalize back). The handoff record carries the
  validated result + the new proposal binding.
- The SEPARATE review of that revision is the EXISTING verified reviewer
  dispatch (`POST /review` dispatches a new invocation for the run's current
  candidate — a new reviewer invocation for each revision, per plan F5-2).
  The loop stays operator-driven step by step (plan approval, command grants,
  review dispatch, handoff, acceptance are each explicit) — consistent with
  the product's approval-heavy design. No automatic chaining is introduced.
- The handoff NEVER applies file changes: its only effect is an internal
  record (the delivered evidence + the correction record). Guarded
  application of exact bytes remains F6-owned (F6-1/F6-2). The workspace
  bytes are unchanged across a handoff (asserted by tests).

## Barrier, cancellation, restart

- SINGLE ACTIVE handoff per run: the partial unique index on
  `worker_handoffs(run_id) WHERE status='dispatched'` is the
  database-level enforcement; a second dispatch while one is active is a
  typed 409. `dispatched` is the ONLY non-terminal status
  (dispatched | completed | failed | cancelled).
- Cancellation: the run-cancel boundary requests the handoff cancellation
  atomically with the cancel writes; the in-flight call is aborted AFTER the
  transaction commits (the K4 pattern). A late response is NEVER applied (the
  finalize re-checks the claim, the run state and the bound candidate — the
  stale-completion gates). `POST /worker/correction/cancel` is the explicit
  operator recovery for a stranded handoff.
- Restart: the durable row is the restart evidence. The startup
  reconciliation (`reconcileWorkerHandoffsOnStartup`, wired into the server
  entry) NEVER auto-re-dispatches: a dispatched handoff whose run has a newer
  proposal was applied through another path before the crash — it is recorded
  completed, bound to the newer proposal; any other dispatched row keeps the
  barrier (the explicit cancellation is the recovery).

## Documented deviations / open items

- LEAN failure semantics (deliberate deviation): a local settlement without
  an observed response records a terminal `provider_settlement_uncertain`
  failure instead of the reviewer invocation's durable uncertainty barrier.
  The handoff's ONLY effect is an internal record (no workspace write, no
  external side effect to reconcile), so releasing the barrier is safe: a
  retry may spend provider quota twice but can never duplicate state. The
  reviewer invocation's uncertain/abandon machinery remains the richer
  precedent for calls with external effects.
- Usage consumption IS persisted for handoffs (round-1 amendment — the
  bullet above originally deferred it; the review (9fceff8d) held the
  reviewer-specific FK as an explanation, not approval to omit worker
  usage): migration v32 adds `worker_handoff_usage` (the invocation_usage
  pattern for handoff invocations); the finalize persists the provider's
  usage verdict atomically with the completion (`persistObservedWorkerUsage`
  — statuses recorded/missing/invalid; the absence of a row is the legacy
  `missing` verdict — unknown, never zero-as-fact). The METRICS inclusion
  of non-reviewer (planning + worker handoff) usage is tracked with an
  owner + acceptance disposition before final F5 (the metrics model is
  reviewer-invocation-centric — M0-10; see the M0-06 evidence + the task
  record).
- The handoff is operator-triggered (no UI control yet); the UI trigger is
  recorded as a follow-up in the M0-06 evidence. The route surface + the
  production service wiring are the slice's deliverable.
- Current-candidate determination inside the handoff module uses ROWID order
  (insertion order == assembly order): `listProposals`' `(created_at, id)`
  order has an arbitrary UUID tiebreak under clock ties. The reviewed
  fix-cycle context uses the `(created_at, id)` order; under a pathological
  tie the two could disagree — the handoff then fails closed (stale
  candidate), never applying the wrong revision.

---

## Amendment — review round 1 (request `9fceff8d`, REVIEW_FAILED at `0f9c98e`)

The independent full-scope Tech Lead review returned REVIEW_FAILED with 2×P1,
2×P2 + follow-ups. This amendment records the contract changes implemented in
the remediation (task record `docs/dev/done/f5-remediation.md`, slice-2 round-1
section):

1. **P1-1 — corrected intents travel through the proposal machinery.** The
   correction response contract is now schema version 2: an optional
   `operations` array (`file_create`/`file_edit`/`file_delete` — content
   corrections only; a move is structural and refused — re-issue as
   delete+create within scope). Every `relPath` is machine-validated against
   the APPROVED SCOPE (the bound proposal's recorded paths + the frozen
   plan's change paths + move destinations) — out-of-scope output is refused
   (`out_of_scope_output`; nothing recorded). A patch-bearing candidate MUST
   carry corrected operations (a prose-only response would drop the entire
   patch — the assembler excludes the consumed intents → `invalid_output`);
   an analysis-only candidate MUST NOT add file operations. The corrected
   intents/content are recorded through the production operation/content
   machinery (`recordOperationIntent`/`recordOperationPaths`/
   `storeProposedContent` — the workspace bytes stay UNTOUCHED; the content
   store holds the proposed bytes only) and assembled EXACTLY via the
   assembler's new explicit `operationIds` selection (validated: exists,
   belongs to the run, file operation of THIS plan revision, unconsumed —
   fail closed). Bounds: ≤50 operations, ≤256 KiB content each, ≤2 MiB
   total, ≤1000-char relPaths, safe relative paths only.
2. **P1-2 — plan/execution-epoch binding.** The claim PINS the execution
   version (the run's `stateVersion`) + the current approved (frozen) plan
   revision (migration v32 columns). The pre-transmission AND the
   transactional finalize rechecks compare against the pins — a
   replan/reapproval while a probe or provider response is outstanding can
   no longer transmit old-scope context or accept its result under a
   different plan (`stale_epoch`/`plan_drifted`, both boundaries). The
   context delivers the PINNED current approved plan (not a stale
   proposal's revision); the corrected intents are recorded under the pinned
   revision; the submission assembles under the latest frozen revision, which
   the pin equates to the pinned one at completion.
3. **P2-3 — restart never fabricates a completion.**
   `reconcileWorkerHandoffsOnStartup` NO LONGER marks a stranded handoff
   completed from unrelated proposal activity (a proposal from the separate
   submission path is not evidence the worker returned). Every dispatched
   row keeps its barrier; the explicit cancellation (the cancel route or the
   run-cancel boundary) is the only recovery; a restart never silently
   re-dispatches. The startup hook recognizes + counts stranded rows for the
   log (the server-entry contract).
4. **P2-4 — retention coverage.** `worker_handoffs` +
   `worker_handoff_usage` join the ADR 0010 retention contract: terminal
   handoff rows (completed/failed/cancelled) are deletable with the
   project's terminal history (preview counts + deletion rules); DISPATCHED
   handoffs are PRESERVED (they hold the barrier; their runs are protected
   from eligibility by `protectedRunNotExists` — the model output, probe/
   failure evidence and proposal links never die with the project history
   before settlement or the explicit cancellation). See the ADR 0010
   amendment.
5. **Usage follow-up.** Worker usage persistence implemented (see the
   amended bullet above). The metrics-inclusion owner + acceptance
   disposition is tracked before final F5.
6. **Lean failure semantics — conditionally accepted.** The reviewer found
   the terminal `provider_settlement_uncertain` failure acceptable for a
   tool-less call AS LONG AS the explicit retry's possible duplicate provider
   spend is preserved (documented — the failure reason states it) and a
   restart never silently retries (guaranteed — the barrier holds + no
   auto-re-dispatch).

The original contract (delivery through the permitted worker provider route,
the fresh immutable proposal, the separate review, the barrier, the
cancellation/stale gates) is UNCHANGED by this amendment — the round-1
findings refined the correction CONTENT (P1-1), the plan binding (P1-2), the
restart disposition (P2-3) and the retention/usage coverage (P2-4 + follow-up).

---

## Amendment — review round 2 (request `d6fa5c94`, REVIEW_FAILED at `e64a800`)

The independent re-review confirmed P1-2 (plan/execution-epoch pins), P2-3
(restart no-fabrication) and the P2-4 core retention SQL, and verified the
patch-to-patch route + separate review — but returned five findings
(2×P1, 3×P2), all addressed in this amendment (task record
`docs/dev/done/f5-remediation.md`, slice-2 round-2 section):

1. **P1-A — the corrected-operation authorization was path-only and could
   widen the approved operation.** The old scope check accepted any allowed
   kind at any path in the union of the old proposal + the current plan.
   The handoff now enforces the ESTABLISHED operation-authorization rule
   (`workspace/tools.ts` `requireApprovedChange`/`matchesChange`): every
   corrected operation must match an approved change of the CURRENT frozen
   plan — the change operation AND the folded path. An edit-approved path
   cannot become delete; a path found only in a SUPERSEDED proposal carries
   no new intent under the current frozen plan (`operation_not_approved`);
   structural changes (move) are never authorized by a correction (the
   contract refuses `file_move`). The identity rules follow the established
   `beforeIdentity`/mode conventions: the base = the bound proposal's base
   (authoritative) or the real workspace file's FACTS (existence + mode +
   size + nlink + executable — never `absent` for an existing-file
   edit/delete); an edit PRESERVES the source mode (the executable bit
   follows); a create uses the default; a delete carries the EXPLICIT
   `{kind:'absent'}` postimage; the proposed after identity carries the
   `contentStore: true` provenance marker (the retention fence + claim
   release scope to marked identities — P2-C). The workspace guard is
   created LAZILY (only when corrected operations exist — an analysis-only
   correction never touches the workspace filesystem, whose root an
   analysis-only run has never materialized).
2. **P1-B — an analysis-only correction could assemble unrelated pending
   patch intents.** The submission OMITTED `operationIds` when the
   correction generated none, so the assembler's default sweep collected
   ALL unconsumed file intents of the plan revision into the handoff's
   result. The handoff now ALWAYS passes the explicit operation set —
   including `[]` for an analysis-only correction (the fresh proposal stays
   analysis-only; the unrelated pending intent remains unconsumed).
3. **P2-C — corrected content bypassed the content-store registration
   fence.** The proposed after identity now carries the `contentStore: true`
   provenance marker (the established publication rule — `operations.ts`
   releases the publication claims scoped to MARKED identities; an ordinary
   identity whose hash coincides with a published object is never fenced).
4. **P2-D — the retention preview hid the stranded handoffs it protects.**
   The dispatched handoffs were excluded from `eligibleRuns` (terminal-only)
   and then counted only among `eligibleRuns`, so the
   `unresolved_worker_handoffs` exclusion ALWAYS reported zero. The exclusion
   is now computed from the project's SCOPED HISTORY (all its runs) BEFORE
   the terminal/protection filters — a dispatched handoff on an in-progress
   (executing) run is recognized (non-zero protected count); its evidence
   survives, terminal handoffs/usage are cleaned with the terminal history.
5. **P2-E — worker usage was persisted only for successful proposal
   completion.** The stale gates / invalid / refused-output paths settled
   AFTER the provider responded without storing the observed usage. The
   handoff now persists the observed usage verdict IMMEDIATELY at response
   time (every terminal path — completion, stale gates, invalid/refused
   output — settles with the usage already recorded; a call that THREW
   observed nothing). The METRICS inclusion of non-reviewer (planning +
   worker handoff) usage remains tracked with an owner + acceptance
   disposition before final F5 (owner = TechLead — the M0-10 metrics model
   is reviewer-invocation-centric; acceptance = the final full-head F5
   verdict must include it or record an explicit accepted-gap disposition).

The round-1 contract (the permitted worker provider route, the fresh
immutable proposal, the separate review, the barrier, the cancellation /
stale / plan-epoch gates) is UNCHANGED — round 2 tightened the operation
AUTHORIZATION (P1-A), the intent-selection EXPLICITNESS (P1-B), the content
provenance (P2-C), the retention visibility (P2-D) and the usage
persistence timing (P2-E).

---

## Amendment — review round 3 (request `b8d2b461`, REVIEW_FAILED at `719c62a`)

The independent re-review of the round-2 remediation verified P1-B (the
explicit `operationIds`), P2-C (the `contentStore` marker), P2-D (the
scoped-history retention exclusion) and P2-E (usage at response time), and
confirmed P1-A's operation-kind + current-plan path check — but returned two
new P1 findings, both about the base-evidence / guard path. Both are
addressed in this amendment (task record `docs/dev/done/f5-remediation.md`,
slice-2 round-3 section):

1. **P1 — the existing-file fallback produced edit/delete revisions the
   verified reviewer could not review.** The round-2 fallback recorded only
   file METADATA (no base digest / stored bytes) when a current-plan
   edit/delete targeted a file absent from the bound proposal, but
   `review/dispatch.ts` requires a valid base SHA-256 digest + corresponding
   stored bytes for EVERY file base — so the revision failed verified
   reviewer context construction. The handoff now REUSES the PRODUCTION
   base-evidence path (`workspace/tools.ts` `beforeIdentity`): a VERIFIED
   handle read (`readVerifiedFile` — the handle's dev/ino facts are verified
   against the guard's resolved facts; the pathname is never reopened), the
   content digest, the base bytes published to the content store
   (content-addressed) and the `contentStore` provenance marker — so the
   verified review path can deliver an identity-verified BASE snapshot. A
   target that is not a regular file, an above-bound base, a vanished /
   identity-raced file or a content store that fails closed is a typed
   refusal — the handoff FAILS BEFORE revision submission (never recording
   an unreviewable revision). Integrated production HTTP coverage proves
   the path (patch-bearing candidate → approved existing-file edit on a
   path absent from the bound proposal → separate successful review).
2. **P1 — guard refusals could become absent preimages, and already-bound
   paths skipped the guard entirely.** The round-2 fallback conflated
   `!resolved.ok` (a guard refusal) with `!resolved.exists` (an absence),
   and bound paths never ran the guard. The handoff now runs the
   operation-aware path guard (`resolveToolPath` with the per-operation
   existence requirement) for EVERY corrected target (bound or unbound)
   BEFORE publishing/recording intents: the guard's refusals (protected
   paths, link / symlink / hard-link / special-file identities, shape
   refusals; for edit/delete a MISSING target) propagate SEPARATELY from an
   absence (a typed `operation_not_approved` refusal — never an `absent`
   preimage); the create/edit/delete target conditions hold (an edit/delete
   target MUST exist; a create at an EXISTING target is refused — the
   established writer rule); the bound-base lookup is FOLDED (case-insensitive
   guard-canonical comparison); the original base evidence is preserved
   where applicable WITHOUT treating it as evidence the current path
   satisfies the guard; the original workspace bytes are never modified.

The round-1 / round-2 contract (the permitted worker provider route, the
fresh immutable proposal, the separate review, the barrier, the
cancellation / stale / plan-epoch gates, the explicit `operationIds`, the
`contentStore` marker, the scoped-history retention exclusion, the
usage-at-response-time persistence) is UNCHANGED — round 3 completed the
base-evidence capture (the production verified read + stored base bytes +
marker) and made the operation-aware guard universal (every target, refusals
separate from absence, the target conditions, the folded bound-base lookup).

The M0-06 evidence qualification (round 3: the existing-file fallback was
broken) is LIFTED by this amendment — the fallback now captures the
production base evidence (verified by the integrated HTTP test).

---

## Amendment — review round 4 (request `c59d03c8`, REVIEW_FAILED at `18d882a`)

The independent re-review of the round-3 remediation verified the
unbound-base finding RESOLVED for the reviewed path (captureBaseEvidence
reuses the production verified handle reader, publishes bounded base bytes
with SHA-256 + content-store provenance, refuses failed captures; the
integrated HTTP test demonstrates a fresh edit on an existing unbound path

- original bytes unchanged + a separate verified review — the metadata-only
  fallback qualification is lifted for that path) and the second round-3
  finding PARTIAL (the guard runs for bound + unbound targets + handles
  missing edit/delete + occupied create separately; folded lookup exists — but
  guard success alone does not guarantee a regular file). It returned ONE new
  P1, addressed in this amendment (task record `docs/dev/done/f5-remediation.md`,
  slice-2 round-4 section):

* **A directory replacement at a bound edit/delete target passed the new
  validation.** `path-guard.ts` returns `ok:true` for directories; the
  validation checked guard success + create existence, then took a STORED
  base WITHOUT requiring the current resolved target to be a regular file
  (only the unbound `captureBaseEvidence` fallback checked isFile). If a
  previously reviewed regular file was replaced by a directory before a
  correction, the bound-base branch could record an edit/delete proposal
  for that directory (the reviewer could still read the old stored file
  evidence; the original bytes were not mutated, but the proposal violated
  the regular-file target contract). The handoff now VALIDATES regular-file
  status for EVERY edit/delete target BEFORE choosing a base (the guard's
  refusals remain separate — a typed `operation_not_approved` target
  condition, never an `absent` preimage), and CARRIES the guard-canonical
  (normalized) relPath into the bound lookup AND the recording (the
  provider's path spelling is no longer retained). Regressions: bound edit
  - bound delete directory replacements (typed refusal, no corrected
    intent/proposal, unchanged workspace) + the guard-normalized relPath case
    (the provider's backslash spelling normalizes to the forward-slash path);
    the existing missing/existing-target tests are retained.

The round-1 / round-2 / round-3 contract (the permitted worker provider
route, the fresh immutable proposal, the separate review, the barrier, the
cancellation / stale / plan-epoch gates, the explicit `operationIds`, the
`contentStore` marker, the scoped-history retention exclusion, the
usage-at-response-time persistence, the production base-evidence path, the
universal operation-aware guard) is UNCHANGED — round 4 completed the
target validation (the regular-file condition for every edit/delete, before
the base selection) and the guard-canonical path propagation.

The M0-06 evidence qualification (round 4: the directory-replacement
target-validation gap) is LIFTED by this amendment — the regular-file
validation now guards every edit/delete target (bound and unbound) before
the base selection, verified by the bound edit/delete directory-replacement
regressions.
