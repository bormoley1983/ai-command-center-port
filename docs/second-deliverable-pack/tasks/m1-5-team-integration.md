# M1-5 — Combined review and apply

**Depends on.** M1-4 scheduler and lease, M0 immutable proposals, independent review, verification evidence and guarded apply. **Outcome.** Compose child proposals into one reviewable result with exact-byte acceptance and recoverable application.

## Contract

- Each candidate links child and plan revision, approved base/checkpoint, a diff/content digest, changed identities and observed checks. Store inputs immutably. Integrate candidates in dependency order with stable tie-breaking. A checkpoint includes its parent and ordered contributions. Record processed candidate IDs so restart and duplicate delivery yield the same checkpoint or unresolved action. Use integration storage separate from the original project.
- Compare per-file base/current/candidate. If a conflict occurs, persist all three versions, affected candidates and blocked descendants. A resolution is a separately versioned proposal within approved scope. Re-evaluate descendants if their recorded base changes. Resolve policy expansion via a fresh user decision. A new combined base or byte sequence invalidates prior verification, review and acceptance for that revision.
- Freeze an aggregate proposal with ordered candidate/resolve IDs, final preimages/postimages and a digest computed by the M0 proposal contract. Run combined verification and link observed evidence to that digest. Use a separate read-only review against the actual combined proposal and keep individual findings and checks visible. Use the existing M0 bounded correction and explicit override rules for failures or unresolved findings.
- Accept, reject and apply through M0 with the same idempotency and expected revision rules. A changed original stages a conflict flow with re-review and acceptance. Mid-apply errors use the guarded rollback/reconciliation journal. No agent or scheduler writes directly to the originals. The user sees child outcomes and aggregate metrics without double-counted overlapping activity.

## Acceptance

- **M1-5.1** Repeat the same composition inputs and obtain the same ordered contributions and combined bytes. Restart mid-integration and recover without duplicate contribution.
- **M1-5.2** Individually passing child proposals conflict or fail in combination. Surface the actual failure, block dependent work and require a new verified, reviewed and approved revision after resolution (M1-A07).
- **M1-5.3** Rejection preserves originals. Acceptance uses the exact reviewed digest and bytes. An approval on a stale digest does not apply (M1-A08).
- **M1-5.4** Inject external edits and a mid-apply fault. Verify guarded rollback, blocked uncertain paths, and retained audit and child metrics.

**Handoff.** Include the conflict/recovery matrix and a recorded Windows two-worker review and apply demonstration for M1b. [M0 acceptance contract](../../first-deliverable-pack/technical-specification.md) · [Upstream comparison](../../source-comparison.md)

## Implementation (attempt 1)

- `src/server/integration/store.ts` (migration v52, tables
  `integration_*`): immutable candidate registration; deterministic
  dependency-ordered three-way composition with a persisted processed
  journal (restart replay rebuilds the tree without duplicate
  contributions); conflicts persist base/current/candidate, affected
  candidates and blocked descendants and resolve only via a separately
  versioned, scope-checked resolution; frozen aggregates bind ordered
  candidate IDs, preimages/postimages and an M0-shaped canonical
  digest; verification and a separate read-only review bind to the
  digest; acceptance requires expected revision + digest and prior
  verification/approval, with idempotency keys; apply checks
  preimages, journals each write, and rolls back verified postimages
  on mid-apply faults. Checkpoint parent/ordered-contributions
  behavior is implemented by `integration_checkpoints` and satisfies
  the M1-4 `CheckpointComposer` contract shape (revision + includes).

## Conflict / recovery matrix

| Situation | Behavior |
|---|---|
| Disjoint line edits | Three-way merge combines both contributions |
| Same-line edits | Conflict persisted (base/current/candidate); descendants blocked |
| Restart / duplicate delivery | Processed journal replays deterministically; same revision |
| Resolution outside scope | Refused; conflict stays open |
| Stale digest acceptance | Refused; originals untouched |
| External edit before apply | Preimage mismatch; re-review required |
| Mid-apply fault | Verified postimages rolled back; journal marked rolled_back |
| Rejection | Originals preserved; apply refused |

## Demonstration (Windows, this slice)

`tests/unit/integration/m1-5.test.ts` (10 tests) exercises a
two-worker composition (cand-a + cand-b), a conflicting combination
with blocked descendant, a scoped resolution, frozen/verified/
reviewed/accepted aggregate, rejection, external-edit refusal, and
mid-apply rollback against an in-memory filesystem adapter.
