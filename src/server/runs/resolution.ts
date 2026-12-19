/**
 * F6-3 conflict resolution — fresh immutable proposals, originals preserved.
 *
 * Plan F6-3: "Any changed base or bytes require a fresh immutable
 * proposal, verified review and acceptance." `createResolutionProposal`
 * turns a set of per-path resolutions (clean auto-merge or explicit
 * replacement) into a NEW proposal that records the resolved bytes as
 * content-addressed postimages, supersedes the conflicted source proposal
 * (so its acceptance is invalidated by digest binding), and appends an
 * INSERT-ONLY `f6_resolutions` history row.
 *
 * HARD GUARANTEES:
 * - the workspace originals are NEVER written (resolved bytes go to the
 *   private content store only);
 * - a structural operation (delete/move), an out-of-scope or duplicate
 *   path, a replace without content, a binary/conflicted/unavailable
 *   merge, a non-`awaiting_acceptance` run or a stale run version are all
 *   TYPED refusals with NO side effects (the whole flow runs in one
 *   reentrant write transaction that rolls back on any throw);
 * - the resolution proposal is a fresh, non-terminal proposal that still
 *   requires its own verified review + acceptance (F5 pipeline).
 */
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction, registerRollbackCleanup } from '../db/transaction.js';
import { getRun, transitionRun } from './store.js';
import { runNotFoundError, staleRunVersionError } from './errors.js';
import {
  assembleProposal,
  listProposalOperations,
  transitionProposal,
} from '../proposals/store.js';
import {
  invalidResolutionError,
  proposalConflictError,
  resolutionNotFoundError,
  resolutionRefusedError,
} from '../proposals/errors.js';
import { recordOperationIntent, recordOperationPaths } from '../workspace/operations.js';
import { readVerifiedStoredContent, storeProposedContent } from '../workspace/content-store.js';
import {
  REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES,
  createContentBudget,
  type ContentBudget,
} from '../review/dispatch.js';
import { classifyConflict, gitMergeAvailable, mergeThreeWay } from '../workspace/text-merge.js';
import { createPathGuard } from '../workspace/path-guard.js';
import { captureLiveFile, LIVE_READ_MAX_BYTES } from '../workspace/safe-read.js';

export type ResolutionMode = 'merge' | 'replace';

export type ResolutionPathInput = {
  relPath: string;
  mode: ResolutionMode;
  /** Required for `replace`: the explicit replacement bytes (UTF-8). */
  content?: string | null;
  /** Optional explicit executable bit for a replacement. */
  expectedExecutable?: boolean | null;
};

export type ResolutionInput = {
  runId: number;
  sourceProposalId: string;
  actor: string;
  /** Optimistic-concurrency guard on the run state version. */
  expectedRunVersion: number;
  resolutions: ResolutionPathInput[];
};

export type ResolutionDeps = {
  now?: () => Date;
  actor?: string;
  /** Private content directory for storing resolved postimages. */
  privateDataDir?: string;
};

export type ResolutionKind = 'auto-merge' | 'explicit-replace';

export type ResolutionPathResult = {
  relPath: string;
  resolutionKind: ResolutionKind;
  digest: string;
  size: number;
  executable: boolean;
};

export type ResolutionResult = {
  resolutionId: string;
  kind: ResolutionKind | 'mixed';
  resolutionProposalId: string;
  resolutionProposalDigest: string;
  supersededProposalIds: string[];
  paths: ResolutionPathResult[];
  decisionVersionAfter: number;
};

const TERMINAL_PROPOSAL_STATUSES: ReadonlySet<string> = new Set([
  'accepted',
  'rejected',
  'superseded',
]);

type IdentityDoc = {
  kind?: string;
  digest?: string;
  size?: number;
  executable?: boolean;
};

function parseIdentity(json: string | null): IdentityDoc | null {
  if (json === null || json === undefined || json === '') {
    return null;
  }
  try {
    const parsed = JSON.parse(json) as IdentityDoc;
    return typeof parsed?.digest === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * F6-3 review c03fdf6e P1-3 support: a valid-UTF-8 check mirroring the
 * reviewer delivery contract (review/dispatch.ts rejects non-UTF-8 content).
 */
function isValidUtf8Text(bytes: Buffer): boolean {
  return Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes);
}

/**
 * F6-3 review c03fdf6e P1-3: refuse resolved content the reviewer delivery
 * contract (review/dispatch.ts) could never verify, BEFORE the source proposal
 * is superseded. dispatch.ts fails closed when a delivered object exceeds
 * REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES or is not valid UTF-8. A resolution that
 * records an oversize / non-UTF-8 postimage or recaptured base — or a
 * base+replacement pair above the bound — would supersede a reviewable source
 * and leave the fresh proposal permanently unreviewable. Validating here keeps
 * the refusal actionable and the source intact.
 */
function assertReviewableResolvedContent(
  relPath: string,
  resolved: Buffer,
  liveBytes: Buffer | null,
): void {
  const bound = REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES;
  if (resolved.byteLength > bound) {
    throw resolutionRefusedError(
      `path ${relPath}: the resolved content is ${String(resolved.byteLength)} bytes, above the ` +
        `${String(bound)}-byte reviewer delivery bound — the fresh proposal could not be reviewed; ` +
        'reduce or split the replacement',
    );
  }
  if (!isValidUtf8Text(resolved)) {
    throw resolutionRefusedError(
      `path ${relPath}: the resolved content is not valid UTF-8 text — the reviewer delivery ` +
        'requires UTF-8 on both sides; the fresh proposal could not be reviewed',
    );
  }
  if (liveBytes !== null) {
    if (liveBytes.byteLength > bound) {
      throw resolutionRefusedError(
        `path ${relPath}: the recaptured live base is ${String(liveBytes.byteLength)} bytes, above ` +
          `the ${String(bound)}-byte reviewer delivery bound — the fresh proposal could not be reviewed`,
      );
    }
    if (!isValidUtf8Text(liveBytes)) {
      throw resolutionRefusedError(
        `path ${relPath}: the recaptured live base is not valid UTF-8 text (binary) — the reviewer ` +
          'delivery requires UTF-8 on both sides; the fresh proposal could not be reviewed',
      );
    }
    if (liveBytes.byteLength + resolved.byteLength > bound) {
      throw resolutionRefusedError(
        `path ${relPath}: the recaptured base and resolved content together are ` +
          `${String(liveBytes.byteLength + resolved.byteLength)} bytes, above the ${String(bound)}-byte ` +
          'reviewer delivery bound — the fresh proposal could not be reviewed; reduce the change',
      );
    }
  }
}

/**
 * F6-3 review c03fdf6e P1-2: compensating cleanup for content-store objects
 * published inside a write transaction that subsequently rolls back. Deletes
 * ONLY the objects THIS resolution newly created (content-addressed dedup reuse
 * is never tracked, so a shared object another committed proposal references is
 * never touched). Best-effort: a cleanup failure must never mask the original
 * error. The BEGIN IMMEDIATE write lock held for the whole transaction means no
 * concurrent publisher can reference an object created here, so deleting it on
 * rollback cannot strand another writer.
 */
function cleanupPublishedContent(published: Map<string, string>): void {
  for (const path of published.values()) {
    try {
      unlinkSync(path);
    } catch {
      // Best-effort: the object may already be gone; never mask the original error.
    }
  }
}

/**
 * F6-3 review 24e225af P1 (F1): charge ONE candidate operation's delivered
 * content against the shared aggregate budget, mirroring review/dispatch.ts
 * `buildReviewerContext`'s per-operation charge. A base/proposed object that
 * cannot be read or verified here is dispatch's fail-closed identity concern
 * (not a budget violation), so it is skipped; an aggregate over-budget is a
 * typed refusal that rolls the whole resolution back BEFORE the source is
 * superseded.
 */
function chargeCandidateContent(
  app: AppDatabase,
  budget: ContentBudget,
  identity: IdentityDoc | null,
  contentOptions: { privateDataDir?: string },
  label: string,
): void {
  if (identity === null) {
    return;
  }
  if (identity.kind !== 'file' || typeof identity.digest !== 'string') {
    return;
  }
  let size: number;
  try {
    size = readVerifiedStoredContent(app, identity.digest, contentOptions).byteLength;
  } catch {
    // Unreadable/unstored object: dispatch fails closed on the identity at
    // delivery time; that is not an aggregate-budget violation here.
    return;
  }
  const over = budget.charge(size, label);
  if (over !== undefined) {
    throw resolutionRefusedError(over);
  }
}

/**
 * F6-3 review 24e225af P1 (F1): charge the COMPLETE assembled candidate
 * proposal's delivered content (base + proposed/moved bytes across ALL
 * operations, retained paths included) against the same aggregate
 * reviewer-delivery bound dispatch.ts enforces, using the shared
 * `createContentBudget` accumulator. Throws a typed `resolutionRefusedError`
 * when the aggregate exceeds the bound — BEFORE the source proposal is
 * superseded — so a resolution can never create a proposal verified delivery
 * would reject merely because each path was individually within the bound.
 */
function assertCandidateReviewableBudget(
  app: AppDatabase,
  proposalId: string,
  contentOptions: { privateDataDir?: string },
): void {
  const budget = createContentBudget(REVIEW_PROPOSAL_CONTENT_LIMIT_BYTES);
  for (const op of listProposalOperations(app, proposalId)) {
    const label = `operation ${String(op.ordinal)} (${op.relPath})`;
    // Mirror review/dispatch.ts buildReviewerContext's aggregate charge: the
    // base bytes (when the base is a file) plus the proposed side. A file
    // (or a move destination, which carries file content) charges its
    // postimage bytes; an 'absent' side (delete / move source) charges
    // nothing. chargeCandidateContent skips any non-file identity, so this
    // single proposed charge mirrors dispatch's base + moved/proposed
    // charging for every valid identity — no separate move branch needed.
    chargeCandidateContent(
      app,
      budget,
      parseIdentity(op.baseIdentity),
      contentOptions,
      `${label} base`,
    );
    chargeCandidateContent(
      app,
      budget,
      parseIdentity(op.proposedIdentity),
      contentOptions,
      `${label} content`,
    );
  }
}

/**
 * Create a fresh resolution proposal for a conflicted source proposal.
 * Runs in ONE reentrant write transaction: any refusal throws and rolls
 * back every write (no partial history, no dangling intent). Content-store
 * objects published inside the transaction are compensating-cleaned on any
 * rollback (F6-3 review c03fdf6e P1-2), so a refusal leaves no orphaned bytes.
 */
export function createResolutionProposal(
  app: AppDatabase,
  input: ResolutionInput,
  deps: ResolutionDeps = {},
): ResolutionResult {
  // F6-3 review c03fdf6e P1-2: content-store digest files published inside the
  // write transaction are filesystem side effects the SQLite transaction cannot
  // roll back. Track the objects THIS call newly creates so a refusal (or any
  // throw) can compensating-clean them on rollback.
  const publishedDigests = new Map<string, string>();
  try {
    return withWriteTransaction(app, () => {
      // F6-3 review 24e225af P1 (F2): tie compensating cleanup to the OUTERMOST
      // write transaction's rollback, not this call's catch. A nested resolution
      // that SUCCEEDS but is later rolled back by an outer transaction never runs
      // this call's catch, so the published objects would be orphaned; the
      // rollback hook runs them on the owning transaction's rollback — BEFORE
      // ROLLBACK, while the IMMEDIATE write lock is still held, so no concurrent
      // publisher can reuse a digest in the window (the prior catch ran only
      // after the lock was released). Best-effort + idempotent.
      registerRollbackCleanup(app, () => cleanupPublishedContent(publishedDigests));
      // --- 1. source proposal (404 when unknown or foreign) --------------
      const source = app
        .statement<{
          id: string;
          run_id: number;
          project_id: number;
          plan_revision_id: number | null;
          status: string;
          proposal_digest: string;
        }>(
          `SELECT id, run_id, project_id, plan_revision_id, status, proposal_digest FROM proposals WHERE id = ?`,
        )
        .get(input.sourceProposalId);
      if (source?.run_id !== input.runId) {
        throw resolutionNotFoundError(input.sourceProposalId);
      }
      if (TERMINAL_PROPOSAL_STATUSES.has(source.status)) {
        throw proposalConflictError(
          `source proposal ${input.sourceProposalId} is ${source.status} (terminal) — a resolution requires a live source proposal`,
        );
      }

      // --- 2. run state + optimistic concurrency -------------------------
      const run = getRun(app, input.runId);
      if (run === undefined) {
        throw runNotFoundError(input.runId);
      }
      if (run.state !== 'awaiting_acceptance') {
        throw proposalConflictError(
          `conflict resolution requires the run to be awaiting_acceptance (got ${run.state})`,
        );
      }
      if (input.expectedRunVersion !== run.stateVersion) {
        throw staleRunVersionError(input.expectedRunVersion, run.stateVersion);
      }

      // --- 3. project root -----------------------------------------------
      const project = app
        .statement<{ root_path: string }>(`SELECT root_path FROM projects WHERE id = ?`)
        .get(source.project_id);
      if (project === undefined) {
        throw proposalConflictError(`project ${String(source.project_id)} not found`);
      }
      const projectRoot = project.root_path;
      // F6-3 finding 1: the guarded, bounded, verified-handle live reads go
      // through the F4.3a workspace path guard (containment + identity facts),
      // never a raw join+readFileSync on user-supplied relative paths.
      const guard = createPathGuard(projectRoot);

      // --- 4. source paths -----------------------------------------------
      const operations = listProposalOperations(app, input.sourceProposalId);
      if (operations.length === 0) {
        throw invalidResolutionError('the source proposal carries no file paths to resolve');
      }
      const pathMap = new Map<
        string,
        {
          operationId: string;
          kind: string;
          baseId: IdentityDoc | null;
          proposedId: IdentityDoc | null;
        }
      >();
      for (const op of operations) {
        const kindRow = app
          .statement<{ kind: string }>(`SELECT kind FROM operations WHERE id = ?`)
          .get(op.operationId);
        pathMap.set(op.relPath, {
          operationId: op.operationId,
          kind: kindRow?.kind ?? 'file_edit',
          baseId: parseIdentity(op.baseIdentity),
          proposedId: parseIdentity(op.proposedIdentity),
        });
      }

      // --- 5. scope guards (no duplicate / out-of-scope paths) -----------
      if (input.resolutions.length === 0) {
        throw invalidResolutionError('a resolution requires at least one path');
      }
      const seen = new Set<string>();
      for (const resolution of input.resolutions) {
        if (!pathMap.has(resolution.relPath)) {
          throw invalidResolutionError(
            `path ${resolution.relPath} is not part of source proposal ${input.sourceProposalId}`,
          );
        }
        if (seen.has(resolution.relPath)) {
          throw invalidResolutionError(`duplicate resolution path ${resolution.relPath}`);
        }
        seen.add(resolution.relPath);
      }

      // --- 6. per-path resolution (compute resolved bytes) ---------------
      const contentOptions = deps.privateDataDir ? { privateDataDir: deps.privateDataDir } : {};
      const resolutionId = randomUUID();
      const pathResults: ResolutionPathResult[] = [];
      const pathRecords: Array<{
        relPath: string;
        beforeIdentity?: unknown;
        afterIdentity: unknown;
      }> = [];
      const kinds = new Set<ResolutionKind>();
      // F6-3 review efc9fd61: per-path re-derived OPERATION kind, keyed by
      // relPath. A resolved path must carry the kind that matches the base it
      // RECORDS, not the source kind it was proposed with. Populated in the §6
      // loop (from the recaptured live base) and consumed in §7 to set each
      // fresh intent's kind.
      const reDerivedKindByPath = new Map<string, string>();

      for (const resolution of input.resolutions) {
        const entry = pathMap.get(resolution.relPath)!;
        if (entry.kind === 'file_delete' || entry.kind === 'file_move') {
          throw resolutionRefusedError(
            `path ${resolution.relPath} is a structural operation (${entry.kind}) — it requires explicit re-proposal, not conflict resolution`,
          );
        }
        // F6-3 finding 1: capture the LIVE identity (the resolution `before`)
        // through the guarded, bounded, verified-handle path — never a raw
        // join+existsSync+readFileSync on a user-supplied relative path. An
        // escape, ancestor/final link swap, reparse point, hard link, special
        // file (FIFO), protected path, case collision, oversized target or a
        // resolve→capture race is a TYPED fail-closed refusal: the resolution
        // never reads unverified bytes and never blocks on a special file.
        const liveCapture = captureLiveFile(guard, resolution.relPath);
        if (liveCapture.status === 'refused' || liveCapture.status === 'uncapturable') {
          throw resolutionRefusedError(
            `path ${resolution.relPath} could not be safely captured for resolution: ${liveCapture.reason}`,
          );
        }
        if (liveCapture.status === 'too-large') {
          throw resolutionRefusedError(
            `path ${resolution.relPath} live content is ${String(liveCapture.size)} bytes, above the ${String(LIVE_READ_MAX_BYTES)}-byte safe-read bound`,
          );
        }
        if (liveCapture.status === 'identity-race') {
          throw resolutionRefusedError(
            `path ${resolution.relPath} changed between guard resolution and capture (swap or removal) — fail closed`,
          );
        }
        const liveBytes = liveCapture.status === 'ok' ? liveCapture.bytes : null;
        const liveExecutable = liveCapture.status === 'ok' ? liveCapture.executable : false;
        const liveDigest = liveCapture.status === 'ok' ? liveCapture.digest : null;

        // Base bytes: live when unchanged, else the stored preimage.
        const baseDigest = entry.baseId?.digest ?? null;
        let baseBytes: Buffer | null = null;
        if (baseDigest !== null) {
          if (liveDigest !== null && liveDigest === baseDigest) {
            baseBytes = liveBytes;
          } else {
            try {
              baseBytes = readVerifiedStoredContent(app, baseDigest, contentOptions);
            } catch {
              baseBytes = null;
            }
          }
        }
        // Proposed bytes: the stored postimage.
        const proposedDigest = entry.proposedId?.digest ?? null;
        let proposedBytes: Buffer | null = null;
        if (proposedDigest !== null) {
          try {
            proposedBytes = readVerifiedStoredContent(app, proposedDigest, contentOptions);
          } catch {
            proposedBytes = null;
          }
        }

        let resolved: Buffer;
        let resolutionKind: ResolutionKind;
        let executable: boolean;

        if (resolution.mode === 'merge') {
          if (baseBytes === null || liveBytes === null || proposedBytes === null) {
            throw resolutionRefusedError(
              `path ${resolution.relPath} cannot auto-merge: the base, live or proposed side is unavailable (a changed base requires a fresh proposal)`,
            );
          }
          const classification = classifyConflict({
            base: baseBytes,
            live: liveBytes,
            proposed: proposedBytes,
            baseExecutable: entry.baseId?.executable,
            liveExecutable,
            proposedExecutable: entry.proposedId?.executable,
            operationKind: entry.kind,
          });
          if (classification !== 'text-merge-eligible') {
            throw resolutionRefusedError(
              `path ${resolution.relPath} cannot auto-merge (${classification}); explicit replacement is required`,
            );
          }
          const git = gitMergeAvailable();
          if (!git.available) {
            throw resolutionRefusedError(
              `path ${resolution.relPath}: the git three-way merge is unavailable (${git.reason ?? 'unknown'})`,
            );
          }
          const outcome = mergeThreeWay({
            base: baseBytes,
            live: liveBytes,
            proposed: proposedBytes,
          });
          if (outcome.outcome !== 'clean') {
            throw resolutionRefusedError(
              `path ${resolution.relPath}: the three-way merge is ${outcome.outcome}` +
                (outcome.outcome === 'conflicted'
                  ? ` (${String(outcome.conflictCount)} conflict(s)) — resolve explicitly`
                  : ` (${outcome.reason})`),
            );
          }
          resolved = outcome.merged;
          resolutionKind = 'auto-merge';
          executable = liveExecutable;
        } else {
          if (resolution.content === null || resolution.content === undefined) {
            throw invalidResolutionError(
              `path ${resolution.relPath}: an explicit replacement requires content`,
            );
          }
          resolved = Buffer.from(resolution.content, 'utf8');
          resolutionKind = 'explicit-replace';
          executable =
            resolution.expectedExecutable ?? entry.proposedId?.executable ?? liveExecutable;
        }

        // F6-3 review c03fdf6e P1-3: validate against the reviewer delivery
        // contract BEFORE publishing/superseding, so an oversize or non-UTF-8
        // replacement/base never supersedes a reviewable source.
        assertReviewableResolvedContent(resolution.relPath, resolved, liveBytes);

        const stored = storeProposedContent(app, resolved, contentOptions);
        // F6-3 review c03fdf6e P1-2: track the freshly-published postimage for
        // compensating cleanup if this resolution is later refused/rolled back.
        if (stored.created) {
          publishedDigests.set(stored.digest, stored.path);
        }
        // F6-3 review finding N1: publish the CAPTURED BASE (live) bytes to the
        // content store so the base identity references a real, dispatch-verifiable
        // object. The review dispatch path (review/dispatch.ts) delivers and verifies
        // the base side FROM the content store; a base identity whose digest has no
        // stored object (e.g. drifted live content that was never published) would
        // make the fresh proposal unreachable for verified review. Content-addressed
        // dedup makes this idempotent when the base preimage is already stored.
        const baseStored =
          liveBytes === null ? null : storeProposedContent(app, liveBytes, contentOptions);
        // F6-3 review c03fdf6e P1-2: track the freshly-published recaptured base
        // for compensating cleanup if this resolution is later refused/rolled back.
        if (baseStored?.created) {
          publishedDigests.set(baseStored.digest, baseStored.path);
        }
        // F6-3 review efc9fd61: the operation kind that matches the base this
        // resolution RECORDS. An absent live base (deleted original) records an
        // explicit absent before-identity, so the operation is a CREATE; a
        // present live base (appeared or unchanged original) records a file
        // before-identity, so the operation is an EDIT. This is the kind §7
        // adopts for the fresh intent, so the proposal never carries a kind that
        // contradicts its own recorded base.
        reDerivedKindByPath.set(
          resolution.relPath,
          baseStored === null ? 'file_create' : 'file_edit',
        );
        kinds.add(resolutionKind);
        pathResults.push({
          relPath: resolution.relPath,
          resolutionKind,
          digest: stored.digest,
          size: stored.size,
          executable,
        });
        // F6-3 review finding 3: an ABSENT live base is recorded as an
        // EXPLICIT `{ kind: 'absent' }` identity, never `undefined`. A null
        // base is rejected by the F6-1 acceptance preflight as
        // `base-unrecorded` (preflight.ts:368), which would make every
        // create-resolution / deleted-original resolution impossible to
        // accept. The explicit absent marker preserves create semantics and
        // satisfies the three-way preflight (base kind equality vs the
        // captured live absent state).
        //
        // F6-3 review finding 4: the resolved postimage IS a proposal-content
        // store object (storeProposedContent published it), so its identity
        // carries the `contentStore: true` provenance marker — the SAME
        // marker the publication path writes (tools.ts:849). Without it the
        // F6-1 preflight content verification (preflight.ts:475) and the
        // record-time presence fence (operations.ts assertContentBytesPresent)
        // both scope OUT this identity, so a missing or corrupted resolution
        // object could pass acceptance and authorize an apply intent.
        pathRecords.push({
          relPath: resolution.relPath,
          beforeIdentity:
            baseStored === null
              ? { kind: 'absent' }
              : {
                  kind: 'file',
                  digest: baseStored.digest,
                  size: baseStored.size,
                  executable: liveExecutable,
                  contentStore: true,
                },
          afterIdentity: {
            kind: 'file',
            digest: stored.digest,
            size: stored.size,
            executable,
            contentStore: true,
          },
        });
      }

      // --- 6b. Group EVERY source operation by its SOURCE operationId, in SOURCE
      // order --------------------------------------------------------------
      // (F6-3 review finding #2 / 5d0ba0fe.) The previous design recorded all
      // resolved paths in ONE shared file_edit intent placed AHEAD of the retained
      // intents. That (a) SPLIT a partially-resolved multi-path source operation
      // apart — the resolved path no longer shared its source operation/grouping
      // with its retained siblings — and (b) REORDERED the source plan (every
      // resolved path first, then the retained ops), so a mixed multi-path or
      // order-dependent change could resolve to DIFFERENT semantics even though
      // the unresolved paths were carried. The fix emits exactly ONE fresh intent
      // per SOURCE operation, in SOURCE order, carrying ALL of that operation's
      // paths: a resolved path gets its fresh resolution identity, an unresolved
      // path keeps the source's OWN recorded identity, and a carried intent keeps
      // the source operation's kind UNLESS a resolved path recaptured to a
      // different kind (F6-3 review efc9fd61 — then the intent adopts the
      // re-derived kind so it matches the base it records; see §7). Source
      // grouping AND ordering are therefore preserved while the selected
      // identities (and, when existence changed, the kind) are corrected.
      const resolvedByPath = new Map(pathRecords.map((record) => [record.relPath, record]));
      const sourceOpsByOp = new Map<string, typeof operations>();
      const sourceOrder: string[] = [];
      for (const op of operations) {
        let group = sourceOpsByOp.get(op.operationId);
        if (group === undefined) {
          group = [];
          sourceOpsByOp.set(op.operationId, group);
          sourceOrder.push(op.operationId);
        }
        group.push(op);
      }

      const overallKind: ResolutionKind | 'mixed' =
        kinds.size === 1 ? (kinds.values().next().value as ResolutionKind) : 'mixed';

      // --- 7. Record ONE fresh intent per source operation, in SOURCE order --
      // Each intent carries ALL of the source operation's paths. A carried
      // (unresolved) intent keeps the source operation's OWN kind (create stays
      // create, edit stays edit, delete stays delete, move stays a paired move);
      // a carried intent that resolves a path adopts the RE-DERIVED kind of that
      // path (F6-3 review efc9fd61) so the kind matches the recorded base. A path
      // explicitly resolved in §6 gets its fresh resolution identity; every other
      // path keeps the source's OWN recorded per-path identity. The record-time presence fence re-verifies any
      // contentStore object, so a retained path whose bytes are gone is a typed
      // refusal, not a silent drop. Structural ops (delete/move) can never be
      // resolved (§6 refuses them), so they are always carried with their source
      // kind and original identities.
      const newOperationIds: string[] = [];
      for (const sourceOperationId of sourceOrder) {
        const opPaths = sourceOpsByOp.get(sourceOperationId)!;
        // The SOURCE operation's OWN kind, already resolved into pathMap in §4
        // (the same `SELECT kind FROM operations` lookup, keyed by relPath). Every
        // path of one source operationId shares that kind, so the first path's kind
        // is the operation's kind and the lookup cannot miss. This is the kind a
        // CARRIED (unresolved) intent keeps; a carried intent that resolves a path
        // adopts the re-derived kind computed below instead.
        const sourceKind = pathMap.get(opPaths[0]!.relPath)!.kind;
        // A source operation is a "resolution" operation when at least one of its
        // paths was explicitly resolved; otherwise it is carried untouched.
        const carriesResolution = opPaths.some((op) => seen.has(op.relPath));
        // F6-3 review efc9fd61: a carried operation adopts the RE-DERIVED kind of
        // its resolved path(s) — the kind that matches the base the resolution
        // records — instead of the source kind. If the resolved paths of ONE
        // source operation recapture to CONFLICTING kinds (one deleted, one
        // present), a single operation cannot both create and edit; refuse with
        // an actionable conflict (typed refusal rolls the whole transaction back,
        // no side effects) rather than emit a self-contradictory plan.
        let intentKind = sourceKind;
        if (carriesResolution) {
          // F6-3 review c03fdf6e P1: the emitted kind must be consistent with the
          // COMPLETE operation — including RETAINED siblings — not just the
          // resolved paths. A retained path keeps the source's OWN recorded base
          // identity, whose kind IS the source operation's kind; a resolved path
          // adopts the re-derived kind of its recaptured base. When those disagree
          // (e.g. a resolved deleted path re-derives to `file_create` while a
          // retained sibling keeps a present `file_edit` base), a single operation
          // cannot both create and edit: refuse with an actionable conflict (the
          // typed refusal rolls the whole transaction back, publishing nothing)
          // instead of emitting a self-contradictory plan that applies
          // create semantics to a retained present base.
          const operationKinds = new Set<string>();
          for (const op of opPaths) {
            if (seen.has(op.relPath)) {
              operationKinds.add(reDerivedKindByPath.get(op.relPath)!);
            } else {
              // Retained path: carries the source's own recorded identity, whose
              // kind is the source operation's kind.
              operationKinds.add(sourceKind);
            }
          }
          if (operationKinds.size > 1) {
            throw resolutionRefusedError(
              `operation ${sourceOperationId} cannot resolve into one consistent operation: its paths imply ` +
                `conflicting operation kinds (${[...operationKinds].sort().join(', ')}) — a retained sibling keeps ` +
                `its recorded base while a resolved path recaptured to a different kind, so a single operation ` +
                `cannot both create and edit; resolve each path in its own proposal`,
            );
          }
          const only = operationKinds.values().next().value;
          if (only !== undefined) {
            intentKind = only;
          }
        }
        const intentPaths = opPaths.map((op) => {
          if (seen.has(op.relPath)) {
            // Resolved path: the fresh resolution identity recorded in §6.
            return resolvedByPath.get(op.relPath)!;
          }
          // Retained path: the source's OWN recorded identity, carried verbatim.
          return {
            relPath: op.relPath,
            beforeIdentity: op.baseIdentity === null ? undefined : JSON.parse(op.baseIdentity),
            afterIdentity:
              op.proposedIdentity === null ? undefined : JSON.parse(op.proposedIdentity),
          };
        });
        const intent = recordOperationIntent(
          app,
          {
            kind: intentKind,
            runId: input.runId,
            projectId: source.project_id,
            planRevisionId: source.plan_revision_id ?? undefined,
            authorizedInputIdentity: carriesResolution
              ? {
                  flow: 'f6',
                  kind: 'resolution',
                  runId: input.runId,
                  sourceProposalId: input.sourceProposalId,
                  sourceProposalDigest: source.proposal_digest,
                  sourceOperationId,
                  resolutionId,
                  resolutionKind: overallKind,
                }
              : {
                  flow: 'f6',
                  kind: 'resolution-retain',
                  runId: input.runId,
                  sourceProposalId: input.sourceProposalId,
                  sourceOperationId,
                  resolutionId,
                },
          },
          { now: deps.now },
        );
        recordOperationPaths(app, intent.id, intentPaths, contentOptions);
        newOperationIds.push(intent.id);
      }

      // --- 8. fresh immutable proposal (source operation order) ----------
      const proposal = assembleProposal(
        app,
        {
          runId: input.runId,
          planRevisionId: source.plan_revision_id ?? undefined,
          operationIds: newOperationIds,
        },
        { now: deps.now },
      );

      // F6-3 review 24e225af P1 (F1): validate the COMPLETE candidate proposal
      // against the same aggregate reviewer-delivery budget dispatch enforces,
      // BEFORE superseding the source. The per-path assertReviewableResolvedContent
      // above bounds each side individually; dispatch bounds the SUM across ALL
      // operations (base + proposed/moved bytes, retained paths included). Without
      // this, two within-bound replacements could supersede a reviewable source
      // into a proposal verified delivery rejects as unreviewable.
      assertCandidateReviewableBudget(app, proposal.id, contentOptions);

      // --- 9. supersede the source (invalidates its acceptance) ----------
      transitionProposal(app, input.sourceProposalId, { to: 'superseded' }, { now: deps.now });

      // --- 9b. Safe transition back to review (F6-3 finding 2) ------------
      // The source proposal is superseded and a fresh immutable resolution
      // proposal now exists. A fresh proposal requires verified review, and
      // the service-owned reviewer dispatch is gated on the run being in
      // `reviewing` (review/dispatch.ts). Transition the run back to review
      // so the resolution→review→fresh-acceptance flow is reachable. This is
      // an allowed awaiting_acceptance→reviewing edge (lifecycle.ts); any
      // unexpected state rolls the whole transaction back (no side effects).
      const reviewing = transitionRun(
        app,
        input.runId,
        {
          to: 'reviewing',
          expectedStateVersion: run.stateVersion,
          reason: `conflict resolution proposal ${proposal.id} submitted for review (source ${input.sourceProposalId} superseded)`,
        },
        { actor: input.actor ?? deps.actor ?? 'unknown', now: deps.now },
      );

      // --- 10. INSERT-ONLY history row -----------------------------------
      const now = (deps.now?.() ?? new Date()).toISOString();
      app
        .statement(
          `INSERT INTO f6_resolutions
           (id, run_id, source_proposal_id, resolution_proposal_id, kind, actor, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          resolutionId,
          input.runId,
          input.sourceProposalId,
          proposal.id,
          overallKind,
          input.actor ?? deps.actor ?? 'unknown',
          JSON.stringify({
            sourceProposalDigest: source.proposal_digest,
            resolutionProposalDigest: proposal.proposalDigest,
            paths: pathResults,
          }),
          now,
        );

      return {
        resolutionId,
        kind: overallKind,
        resolutionProposalId: proposal.id,
        resolutionProposalDigest: proposal.proposalDigest,
        supersededProposalIds: [input.sourceProposalId],
        paths: pathResults,
        decisionVersionAfter: reviewing.stateVersion,
      };
    });
  } catch (err) {
    // F6-3 review 24e225af P1 (F2): SAFETY NET. The primary compensating cleanup
    // is the rollback hook registered above (it runs on the OWNING transaction's
    // rollback, covering a nested success + outer rollback, and runs BEFORE
    // ROLLBACK while the write lock is held). This catch only runs when THIS call
    // throws; the hook has usually already cleaned up, so the second pass is an
    // idempotent no-op. It remains so the objects are never orphaned even if the
    // hook registration was skipped. Best-effort; never masks the error.
    cleanupPublishedContent(publishedDigests);
    throw err;
  }
}
