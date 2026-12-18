/**
 * F6-3 conflict report — READ-ONLY three-way exposure.
 *
 * Plan F6-3: "Present base/current/proposed versions and the conflict
 * reason BEFORE any write." `buildConflictReport` inspects a source
 * proposal's recorded identities against the LIVE workspace bytes and the
 * stored content objects, and classifies every path. It writes NOTHING
 * (no operations, no proposals, no history rows) and never mutates the
 * originals — it is the evidence surface that precedes any resolution.
 *
 * The report is bounded: it exposes digests, sizes, executable bits and a
 * per-side byte-availability state, not unbounded inline content. Binary /
 * oversize sides are flagged, never merged.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { getRun } from '../runs/store.js';
import { listProposalOperations } from '../proposals/store.js';
import { resolutionNotFoundError } from '../proposals/errors.js';
import { readStoredContent } from './content-store.js';
import { MERGE_INPUT_MAX_BYTES, gitMergeAvailable } from './text-merge.js';

/** Per-side byte-availability state (bounded exposure, never raw bytes). */
export type SideState =
  'available' | 'not-stored' | 'binary' | 'too-large' | 'read-error' | 'missing';

export type SideReport = {
  digest: string | null;
  size: number | null;
  executable: boolean | null;
  state: SideState;
};

export type ConflictClass =
  'clean-three-way' | 'content-conflict' | 'binary' | 'mode-conflict' | 'structural';

export type PathConflictReport = {
  relPath: string;
  operationKind: string;
  conflictClass: ConflictClass;
  base: SideReport;
  live: SideReport;
  proposed: SideReport;
  mergeAvailable: boolean;
  reason: string;
};

export type ConflictReport = {
  runId: number;
  sourceProposalId: string;
  sourceProposalDigest: string;
  runState: string;
  generatedAt: string;
  paths: PathConflictReport[];
};

export type ConflictReportDeps = {
  /** Private content directory for reading stored base/proposed bytes. */
  privateDataDir?: string;
  now?: () => Date;
};

type IdentityDoc = {
  kind?: string;
  digest?: string;
  size?: number;
  executable?: boolean;
};

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function classifyBytes(bytes: Buffer): Exclude<SideState, 'missing' | 'not-stored' | 'read-error'> {
  if (bytes.byteLength > MERGE_INPUT_MAX_BYTES) {
    return 'too-large';
  }
  if (bytes.includes(0)) {
    return 'binary';
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return 'available';
  } catch {
    return 'binary';
  }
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
 * Build the read-only conflict report for a source proposal. Throws
 * `resolutionNotFoundError` (404) when the proposal is unknown or belongs
 * to a different run. NEVER writes.
 */
export function buildConflictReport(
  app: AppDatabase,
  input: { runId: number; sourceProposalId: string },
  deps: ConflictReportDeps = {},
): ConflictReport {
  const proposal = app
    .statement<{
      id: string;
      run_id: number;
      project_id: number;
      status: string;
      proposal_digest: string;
    }>(`SELECT id, run_id, project_id, status, proposal_digest FROM proposals WHERE id = ?`)
    .get(input.sourceProposalId);
  if (proposal?.run_id !== input.runId) {
    throw resolutionNotFoundError(input.sourceProposalId);
  }
  const run = getRun(app, input.runId);
  const project = app
    .statement<{ root_path: string }>(`SELECT root_path FROM projects WHERE id = ?`)
    .get(proposal.project_id);
  const projectRoot = project?.root_path ?? '';
  const contentOptions = deps.privateDataDir ? { privateDataDir: deps.privateDataDir } : {};
  const mergeAvailable = gitMergeAvailable().available;

  const operations = listProposalOperations(app, input.sourceProposalId);
  const paths: PathConflictReport[] = operations.map((op) => {
    const kindRow = app
      .statement<{ kind: string }>(`SELECT kind FROM operations WHERE id = ?`)
      .get(op.operationId);
    const operationKind = kindRow?.kind ?? 'file_edit';
    const baseId = parseIdentity(op.baseIdentity);
    const proposedId = parseIdentity(op.proposedIdentity);

    // --- live side (current workspace bytes) ---------------------------
    const absPath = join(projectRoot, op.relPath);
    let live: SideReport = { digest: null, size: null, executable: null, state: 'missing' };
    let liveBytes: Buffer | null = null;
    if (existsSync(absPath)) {
      try {
        liveBytes = readFileSync(absPath);
        const stat = statSync(absPath);
        live = {
          digest: sha256Hex(liveBytes),
          size: liveBytes.byteLength,
          executable: (stat.mode & 0o111) !== 0,
          state: classifyBytes(liveBytes),
        };
      } catch {
        live = { digest: null, size: null, executable: null, state: 'read-error' };
      }
    }

    // --- base side (recorded preimage) ---------------------------------
    let base: SideReport = { digest: null, size: null, executable: null, state: 'missing' };
    if (baseId !== null) {
      const baseDigest = baseId.digest as string;
      if (live.digest !== null && live.digest === baseDigest && live.state === 'available') {
        // The live file IS the recorded base (no drift): base bytes are
        // available through the live side.
        base = {
          digest: baseDigest,
          size: baseId.size ?? live.size,
          executable: baseId.executable ?? null,
          state: 'available',
        };
      } else {
        try {
          const stored = readStoredContent(app, baseDigest, contentOptions);
          base = {
            digest: baseDigest,
            size: baseId.size ?? stored.byteLength,
            executable: baseId.executable ?? null,
            state: classifyBytes(stored),
          };
        } catch {
          base = {
            digest: baseDigest,
            size: baseId.size ?? null,
            executable: baseId.executable ?? null,
            state: 'not-stored',
          };
        }
      }
    }

    // --- proposed side (stored postimage) ------------------------------
    let proposed: SideReport = { digest: null, size: null, executable: null, state: 'missing' };
    if (proposedId !== null) {
      const proposedDigest = proposedId.digest as string;
      try {
        const stored = readStoredContent(app, proposedDigest, contentOptions);
        proposed = {
          digest: proposedDigest,
          size: proposedId.size ?? stored.byteLength,
          executable: proposedId.executable ?? null,
          state: classifyBytes(stored),
        };
      } catch {
        proposed = {
          digest: proposedDigest,
          size: proposedId.size ?? null,
          executable: proposedId.executable ?? null,
          state: 'not-stored',
        };
      }
    }

    // --- classification (structural > binary > mode > drift) -----------
    let conflictClass: ConflictClass;
    let reason: string;
    if (operationKind === 'file_delete' || operationKind === 'file_move') {
      conflictClass = 'structural';
      reason = `the source operation is ${operationKind}: a structural conflict requires explicit re-proposal, not a text merge`;
    } else if (
      base.state === 'binary' ||
      live.state === 'binary' ||
      proposed.state === 'binary' ||
      base.state === 'too-large' ||
      live.state === 'too-large' ||
      proposed.state === 'too-large'
    ) {
      conflictClass = 'binary';
      reason =
        'a side is binary or oversize and cannot be text-merged; explicit replacement is required';
    } else {
      const execs = [base.executable, live.executable, proposed.executable].filter(
        (value): value is boolean => value !== null,
      );
      if (execs.some((value) => value !== execs[0])) {
        conflictClass = 'mode-conflict';
        reason =
          'the executable bit diverges across the three sides; a mode change must not ride an automatic merge';
      } else if (live.state === 'missing') {
        conflictClass = baseId === null ? 'clean-three-way' : 'content-conflict';
        reason =
          baseId === null
            ? 'a new file that has not been created in the workspace yet'
            : 'the live file is missing although the source proposal recorded a base';
      } else if (baseId === null) {
        // live.state is guaranteed non-missing here (handled above).
        conflictClass = 'content-conflict';
        reason = 'a new file whose live state diverges from the proposal';
      } else if (live.digest !== null && live.digest === base.digest) {
        conflictClass = 'clean-three-way';
        reason = 'the live file is unchanged since the recorded base; the proposal applies cleanly';
      } else {
        conflictClass = 'content-conflict';
        reason =
          base.state === 'not-stored'
            ? 'the live file drifted from the recorded base and the base preimage is not stored — a fresh proposal is required'
            : 'the live file drifted from the recorded base; a three-way merge is required';
      }
    }

    return {
      relPath: op.relPath,
      operationKind,
      conflictClass,
      base,
      live,
      proposed,
      mergeAvailable,
      reason,
    };
  });

  return {
    runId: input.runId,
    sourceProposalId: input.sourceProposalId,
    sourceProposalDigest: proposal.proposal_digest,
    runState: run?.state ?? 'unknown',
    generatedAt: (deps.now?.() ?? new Date()).toISOString(),
    paths,
  };
}
