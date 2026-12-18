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
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getRun } from './store.js';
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
import { readStoredContent, storeProposedContent } from '../workspace/content-store.js';
import { classifyConflict, gitMergeAvailable, mergeThreeWay } from '../workspace/text-merge.js';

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

type IdentityDoc = { kind?: string; digest?: string; size?: number; executable?: boolean };

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** True when `child` is `parent` itself or resolves under it. */
function isUnder(child: string, parent: string): boolean {
  const resolvedParent = resolve(parent);
  const rel = resolve(child).slice(resolvedParent.length);
  return rel === '' || (rel.startsWith(sep) && !rel.slice(sep.length).startsWith('..'));
}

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
 * Create a fresh resolution proposal for a conflicted source proposal.
 * Runs in ONE reentrant write transaction: any refusal throws and rolls
 * back every write (no partial history, no dangling intent).
 */
export function createResolutionProposal(
  app: AppDatabase,
  input: ResolutionInput,
  deps: ResolutionDeps = {},
): ResolutionResult {
  return withWriteTransaction(app, () => {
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

    for (const resolution of input.resolutions) {
      const entry = pathMap.get(resolution.relPath)!;
      if (entry.kind === 'file_delete' || entry.kind === 'file_move') {
        throw resolutionRefusedError(
          `path ${resolution.relPath} is a structural operation (${entry.kind}) — it requires explicit re-proposal, not conflict resolution`,
        );
      }
      const absPath = join(projectRoot, resolution.relPath);
      if (!isUnder(absPath, projectRoot)) {
        throw resolutionRefusedError(`path ${resolution.relPath} escapes the project root`);
      }

      // Re-capture the LIVE identity (the resolution `before`).
      let liveBytes: Buffer | null = null;
      let liveExecutable = false;
      if (existsSync(absPath)) {
        liveBytes = readFileSync(absPath);
        liveExecutable = (statSync(absPath).mode & 0o111) !== 0;
      }
      const liveDigest = liveBytes === null ? null : sha256Hex(liveBytes);

      // Base bytes: live when unchanged, else the stored preimage.
      const baseDigest = entry.baseId?.digest ?? null;
      let baseBytes: Buffer | null = null;
      if (baseDigest !== null) {
        if (liveDigest !== null && liveDigest === baseDigest) {
          baseBytes = liveBytes;
        } else {
          try {
            baseBytes = readStoredContent(app, baseDigest, contentOptions);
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
          proposedBytes = readStoredContent(app, proposedDigest, contentOptions);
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

      const stored = storeProposedContent(app, resolved, contentOptions);
      kinds.add(resolutionKind);
      pathResults.push({
        relPath: resolution.relPath,
        resolutionKind,
        digest: stored.digest,
        size: stored.size,
        executable,
      });
      pathRecords.push({
        relPath: resolution.relPath,
        beforeIdentity:
          liveBytes === null
            ? undefined
            : {
                kind: 'file',
                digest: sha256Hex(liveBytes),
                size: liveBytes.byteLength,
                executable: liveExecutable,
              },
        afterIdentity: {
          kind: 'file',
          digest: stored.digest,
          size: stored.size,
          executable,
        },
      });
    }

    const overallKind: ResolutionKind | 'mixed' =
      kinds.size === 1 ? (kinds.values().next().value as ResolutionKind) : 'mixed';

    // --- 7. record the resolution intent + paths -----------------------
    const intent = recordOperationIntent(
      app,
      {
        kind: 'file_edit',
        runId: input.runId,
        projectId: source.project_id,
        planRevisionId: source.plan_revision_id ?? undefined,
        authorizedInputIdentity: {
          flow: 'f6',
          kind: 'resolution',
          runId: input.runId,
          sourceProposalId: input.sourceProposalId,
          sourceProposalDigest: source.proposal_digest,
          resolutionId,
          resolutionKind: overallKind,
        },
      },
      { now: deps.now },
    );
    recordOperationPaths(app, intent.id, pathRecords, contentOptions);

    // --- 8. fresh immutable proposal -----------------------------------
    const proposal = assembleProposal(
      app,
      {
        runId: input.runId,
        planRevisionId: source.plan_revision_id ?? undefined,
        operationIds: [intent.id],
      },
      { now: deps.now },
    );

    // --- 9. supersede the source (invalidates its acceptance) ----------
    transitionProposal(app, input.sourceProposalId, { to: 'superseded' }, { now: deps.now });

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
      decisionVersionAfter: run.stateVersion,
    };
  });
}
