# ADR 0016 — F6-3 resolution: content-store rollback and pre-supersede reviewability validation

- Status: accepted (F6-3 slice; remediation of independent review `c03fdf6e-fd15-4513-b134-a2431ba3a316`)
- Date: 2026-12-19
- Verified at head: `014e6993e2476b77140004db1527e3f0c1ecf321` (the F6-3 head under review `c03fdf6e`); this ADR is committed together with the remediation of that review.
- Scope: records two design decisions inside `createResolutionProposal` (`src/server/runs/resolution.ts`) taken while remediating review findings P1-2 (rollback) and P1-3 (reviewability). It does **not** change the F6-3 contract — expose the saved three-way versions without modifying originals; any changed base or bytes produce a fresh immutable proposal that returns through F5 verified review and user acceptance — nor the apply/rollback behaviour owned by F6-2.

## 1. Background

A resolution proposal is recorded inside a single re-entrant SQLite write transaction (`withWriteTransaction`, `BEGIN IMMEDIATE`). During that transaction the command publishes content-store objects — the resolved postimage and, when the live file is re-captured as the recorded base, the re-captured live base — via `storeProposedContent` (content-addressed digest files under the private content directory). SQLite rolls back the claim, history and proposal rows on rejection, but it cannot roll back filesystem side effects.

The F6-3 plan requires that a rejection "leaves originals intact" and that a changed base or bytes "become a new immutable proposal [that] returns through F5 verified review." Independent review `c03fdf6e` identified two gaps against that requirement:

- **P1-2 (rollback):** a rejection after publication — for example an operation-kind conflict detected while assembling the resolved paths — left newly published digest files orphaned on disk.
- **P1-3 (reviewability):** an oversize (>192 KiB), non-UTF-8, or base+replacement pair exceeding 192 KiB resolution could supersede a reviewable source and then be refused at reviewer delivery (`readVerifiedContentForReview` / `buildReviewerContext` in `src/server/review/dispatch.ts` fail closed on the per-object bound, the aggregate bound, and the UTF-8 round-trip), stranding a fresh proposal that could never be reviewed.

## 2. Decision — compensating cleanup of transaction-created content objects (P1-2)

`storeProposedContent` now reports whether it **created** a new object (`created: boolean`), computed under the content-store write lock (`!existsSync(path)` immediately before the rename). `createResolutionProposal` tracks every freshly created object in a `publishedDigests` map and, in a `catch` around the write transaction, compensating-cleans them (`cleanupPublishedContent`) before re-throwing the original error. Cleanup is best-effort: an unlink failure is swallowed so it can never mask the original rejection.

**Dedup reuse is never tracked.** The content store deduplicates by digest: when an object with the same digest already exists, `storeProposedContent` returns `created: false` and reuses it. Reused objects are therefore never added to `publishedDigests`, so rollback cannot delete an object that another committed proposal may reference. Only bytes this call newly created are ever removed.

### Alternatives considered

1. **Publish after commit** (defer `storeProposedContent` until the transaction commits). Rejected: the record-time fence `assertContentBytesPresent` (`src/server/workspace/operations.ts`, invoked by `recordOperationPaths` inside the transaction) requires the content objects to exist **during** the transaction, and the single-transaction atomicity of intent + paths + history + supersede requires them to be present when the intent is recorded. Deferring publication would split the transaction or weaken the fence.
2. **Stage to a temporary name and atomically move to the digest path after commit.** Rejected: it still requires objects at their digest paths during the transaction for the fence and the verified read, and the deferred move introduces a new crash window (staged-but-not-moved) without removing the need for in-transaction objects.
3. **Leave the orphaned objects** (no cleanup). Rejected: it violates "rejection leaves originals intact" / complete rollback and leaks private content-store bytes on every rejection.

### Why compensating cleanup is safe

The `BEGIN IMMEDIATE` write lock is held for the whole transaction. No other writer can commit a proposal referencing objects created here during the transaction window, so deleting created-but-now-orphaned objects on rollback cannot strand a concurrent committed writer. Combined with the dedup-reuse exclusion, the cleanup removes exactly the bytes this call created and nothing else.

## 3. Decision — validate against the reviewer delivery contract before supersede (P1-3)

Before publishing or superseding, `assertReviewableResolvedContent` validates the resolved content and the re-captured base against the **actual** reviewer-delivery contract (mirroring the fail-closed checks in `src/server/review/dispatch.ts`): the resolved postimage and each re-captured base must be within `REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES` (192 KiB) individually, be valid UTF-8 (round-trip stable), and the base+replacement pair must not exceed the delivery bound in aggregate. A violation raises a `resolutionRefusedError` (409) **before** any object is published or the source proposal is superseded, so the rejection stays actionable and the reviewable source is left intact.

This is scoped to the content the resolution **introduces** (the resolved postimage plus re-captured base). The whole-proposal aggregate across retained paths remains a dispatch-time re-check; the resolution guarantees it does not itself introduce an unreviewable postimage or base.

## 4. Consequences

- A rejected resolution leaves no orphaned content-store bytes and no partial history; the source proposal remains `proposed` (not superseded).
- Deduplicated-reused objects survive rollback (no stranded shared reference).
- A resolution that cannot be reviewed is refused at proposal time rather than stranding an unreviewable fresh proposal after supersede.
- The cleanup relies on the write-lock invariant; if a future change allows concurrent content publication during the transaction, this safety argument must be revisited.
