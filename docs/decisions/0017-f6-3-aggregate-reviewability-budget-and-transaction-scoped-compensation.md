# ADR 0017 — F6-3 resolution: aggregate reviewer-delivery budget and transaction-scoped content compensation

- Status: accepted (F6-3 slice; remediation of independent review `24e225af-5d9a-4190-a729-971080c12eb8`)
- Date: 2026-12-19
- Verified at head: `fe7662fb302f4563ef6c08ada670b716624cf2e7` (the F6-3 head under review `24e225af`); this ADR is committed together with the remediation of that review.
- Scope: records three design decisions inside the F6-3 resolution path (`src/server/runs/resolution.ts`, `src/server/db/transaction.ts`, `src/server/workspace/conflict-report.ts`) taken while remediating review `24e225af` findings (P1 aggregate budget, P1 transaction-scoped compensation, P2 create-branch postimage). It **refines** ADR 0016 §2 (catch-based content cleanup) and §3 (per-path reviewability). It does **not** change the F6-3 contract — expose the saved three-way versions without modifying originals; any changed base or bytes produce a fresh immutable proposal that returns through F5 verified review and user acceptance — nor the apply/rollback behaviour owned by F6-2.

## 1. Background

ADR 0016 hardened two F6-3 gaps: it made `storeProposedContent` report whether it **created** a new content-store object and compensating-clean the freshly-created objects on rejection (P1-2), and it validated the resolution's introduced content against the reviewer-delivery contract **per path** before superseding (P1-3). Independent review `24e225af` (at head `fe7662f`) identified three residual gaps against the same F6-3 requirement that a changed base or bytes "become a new immutable proposal [that] returns through F5 verified review," and that a rejection "leaves originals intact":

- **P1 (aggregate budget):** ADR 0016 §3 scoped reviewability to the content the resolution _introduces_ (the resolved postimage plus re-captured base), validated **one path at a time** against `REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES` (192 KiB). But verified dispatch (`src/server/review/dispatch.ts`, `createContentBudget`) charges **192 KiB across the entire proposal**, including retained paths. An independent integration probe confirmed two 100 KiB replacements in one proposal succeed and supersede the source even though dispatch's aggregate byte budget rejects the resulting proposal — stranding a fresh proposal that can never be reviewed.
- **P1 (transaction-scoped compensation):** ADR 0016 §2 tied compensating cleanup of content-store objects to a `catch` around the **resolution call's** write transaction. An independent integration probe confirmed two failures: (a) a _successful nested_ resolution followed by an _outer_ throw rolls back the proposal/history rows but leaves both newly published byte objects orphaned, because the nested call's own `catch` never runs (it succeeded) and the outer transaction's rollback does not know about them; (b) for a _direct_ refusal the `catch` runs **after** SQLite releases the `BEGIN IMMEDIATE` write lock, so another connection could reuse a digest in the intervening window before the unlink.
- **P2 (create-branch postimage):** the unavailable-postimage guard added by ADR 0016 covered only an unchanged existing file (the edit branch). When a `create` still has no live file and its proposed object is unavailable, the conflict report entered the earlier clean-three-way branch and supplied no reason that the postimage cannot be applied.

## 2. Decision — validate the FULL candidate against the aggregate delivery budget before supersede (P1)

`createResolutionProposal` now assembles the **complete candidate proposal** (every operation, including retained paths) and validates it against the _same_ aggregate budget dispatch enforces, **before** any object is published or the source proposal is superseded. Two helpers in `resolution.ts`:

- `chargeCandidateContent(app, budget, identity, contentOptions, label)` charges one operation's bytes against a shared `createContentBudget(REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES)` accumulator (the same budget factory `dispatch.ts` uses). It charges the operation's base bytes and its proposed bytes via `readVerifiedStoredContent` (the verified, fail-closed reader), skipping null content, non-file kinds, and content that cannot be read (those are refused elsewhere by the record-time fence). A move destination is charged as a file because move destinations carry file content; a single `chargeCandidateContent(proposed)` call therefore mirrors dispatch's byte-charge for every valid identity without a special-cased move branch.
- `assertCandidateReviewableBudget(app, proposalId, contentOptions)` iterates `listProposalOperations` of the assembled candidate and charges base + proposed for every operation. If the aggregate exceeds the budget it raises a `resolutionRefusedError` (409) **before** publication or supersede, so the rejection stays actionable and the reviewable source is left intact.

This **supersedes ADR 0016 §3's per-path scoping**: the resolution now guarantees the _whole_ candidate — not only the content it introduces — is within the reviewer-delivery budget. The per-object and UTF-8 round-trip checks of ADR 0016 remain in force (they are part of `readVerifiedStoredContent` and the per-path validator).

### Alternatives considered

1. **Keep per-path validation and rely on dispatch to reject the aggregate.** Rejected: the proposal has already superseded the reviewable source by the time dispatch rejects it, stranding an unreviewable fresh proposal — exactly the gap `24e225af` reproduced.
2. **Estimate the aggregate from the resolution's own inputs.** Rejected: retained paths contribute bytes the resolution did not author; only the assembled candidate (read back from the content store) reflects the true dispatch charge.

## 3. Decision — transaction-scoped compensating cleanup on the owning transaction's rollback (P1)

This **supersedes ADR 0016 §2's resolution-call `catch`**. Content-store object cleanup is now tied to the **owning write transaction's rollback**, not to the resolution call's own control flow.

- `src/server/db/transaction.ts` adds a `rollbackCleanups` `WeakMap<AppDatabase, Array<() => void>>` and `export function registerRollbackCleanup(app, cleanup)`. The registration is a no-op outside a tracked write transaction (when the list is absent), so a caller can register unconditionally.
- The **outermost** `withWriteTransaction` sets `rollbackCleanups.set(app, [])` when it begins. On **COMMIT** it discards the list (`rollbackCleanups.delete(app)`) — the published objects are now referenced by committed state and must survive. On **rollback** (the `catch`) it runs every registered cleanup **before** issuing `ROLLBACK`, each isolated so a cleanup failure never masks the original error, then `ROLLBACK`.
- `createResolutionProposal` registers `registerRollbackCleanup(app, () => cleanupPublishedContent(publishedDigests))` at the top of its transaction function. Because nested calls join the outermost transaction (the nested `withWriteTransaction` only bumps the depth and never resets the cleanup list), a _successful nested_ resolution whose objects are later rolled back by an _outer_ transaction now has its freshly-created objects cleaned up on the outer rollback.

This closes both `24e225af` failures:

- **Nested-success + outer-throw:** the nested call succeeds (its own `catch` never runs), but the outer transaction's rollback now runs the registered cleanup, removing the byte objects instead of orphaning them.
- **Post-write-lock digest-reuse race:** cleanup runs **before** `ROLLBACK`, while the `BEGIN IMMEDIATE` write lock is **still held**. A concurrent publisher's `claimContent` (`BEGIN IMMEDIATE`) blocks instead of reusing a digest this transaction is about to delete.

**Dedup-reuse exclusion is preserved from ADR 0016 §2.** `publishedDigests` only ever contains objects whose `storeProposedContent` call returned `created: true` (a freshly-created object; content-address deduplication never rewrites an existing object). Reused objects are never registered, so rollback cannot delete an object another committed proposal references. Combined with running under the write lock, the cleanup removes exactly the bytes this transaction created and nothing else. The resolution call's own `catch` is retained as an idempotent safety net (it unregisters cleanly via the same `publishedDigests` map), but correctness no longer depends on it.

### Alternatives considered

1. **Clean up in the resolution call's `catch` (ADR 0016 §2).** Rejected: `24e225af` reproduced orphaning on nested-success + outer-throw, and a post-lock-release unlink race.
2. **Publish after commit (defer `storeProposedContent`).** Rejected (ADR 0016 §2 alternatives): the record-time fence `assertContentBytesPresent` and the single-transaction atomicity of intent + paths + history + supersede require the objects to exist during the transaction.
3. **Sweep orphaned digests by a background janitor.** Rejected: introduces a reclamation window in which a digest could be reused between orphaning and sweep, and leaks private bytes indefinitely under load; the rollback-time cleanup is synchronous and lock-protected.

## 4. Decision — apply the unavailable-postimage classification to the create branch (P2)

`src/server/workspace/conflict-report.ts` now applies the same unavailable-postimage guard to the **create** branch as to the edit branch. When a recorded base is absent and the live file is missing (a `create`), and the proposed postimage state is `not-stored` or `missing`, the report is a **content-conflict** with an explicit reason ("the proposal is a new file but the proposed postimage is unavailable — there are no bytes to apply; re-record it so the postimage is stored and reviewable") instead of entering the clean-three-way branch with no reason. An unchanged existing base with an available postimage remains clean three-way. This makes the create path symmetric with the edit path: a resolution that cannot supply reviewable bytes is never reported as cleanly applicable.

## 5. Consequences

- A resolution whose _whole_ candidate (including retained paths) exceeds the 192 KiB aggregate delivery budget is refused at proposal time (409) before supersede, so no unreviewable fresh proposal is stranded.
- A rolled-back resolution — whether a direct refusal or a nested call whose outer transaction aborts — leaves no orphaned content-store bytes; cleanup runs while the write lock is held, closing the digest-reuse race.
- Deduplicated-reused objects still survive rollback (no stranded shared reference), and committed objects survive (cleanup discarded on COMMIT).
- A create resolution with an unavailable postimage is reported as a content-conflict with an actionable reason rather than a silent clean three-way.
- The cleanup relies on the write-lock invariant and the `created`-flag exclusion; if a future change allows concurrent content publication during the transaction or makes dedup rewrite existing objects, this safety argument must be revisited (as with ADR 0016 §4).
