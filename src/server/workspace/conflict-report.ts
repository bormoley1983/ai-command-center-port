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
 * The report is bounded: it exposes digests, sizes, executable bits, a
 * per-side byte-availability state and a BOUNDED safe text preview of each
 * available side — never unbounded inline content. Binary / oversize sides
 * are flagged and their preview is withheld (an explicit unavailable state),
 * never merged. The authenticated, keyboard-accessible product presentation
 * of this report is F6-5 scope (plan lines 33/75).
 */
import type { AppDatabase } from '../db/database.js';
import { getRun } from '../runs/store.js';
import { listProposalOperations } from '../proposals/store.js';
import { resolutionNotFoundError } from '../proposals/errors.js';
import { readVerifiedStoredContent } from './content-store.js';
import { MERGE_INPUT_MAX_BYTES, gitMergeAvailable } from './text-merge.js';
import { createPathGuard, type PathGuard } from './path-guard.js';
import { captureLiveFile } from './safe-read.js';

/** Per-side byte-availability state (bounded exposure, never raw bytes). */
export type SideState =
  'available' | 'not-stored' | 'binary' | 'too-large' | 'read-error' | 'missing';

/**
 * Bounded text-preview cap (characters) for each side of the report. The
 * preview lets an inspector view the three sides BEFORE deciding (the F6-3
 * "present base/current/proposed versions" requirement) without ever
 * exposing unbounded raw bytes; the product-level authenticated presentation
 * is F6-5 scope (plan lines 33/75).
 */
export const SIDE_PREVIEW_MAX_CHARS = 4096;

export type SideReport = {
  digest: string | null;
  size: number | null;
  executable: boolean | null;
  state: SideState;
  /**
   * Bounded, SAFE text preview of this side's content (valid UTF-8,
   * truncated to `SIDE_PREVIEW_MAX_CHARS` with an explicit marker). `null`
   * whenever the content is unavailable, binary, oversize or unreadable —
   * an explicit unavailable state is carried by `state`, so the report
   * never exposes unbounded or unsafe raw bytes.
   */
  preview: string | null;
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

/**
 * A bounded, SAFE text preview of one side's bytes: valid UTF-8 text only,
 * truncated to `SIDE_PREVIEW_MAX_CHARS` with an explicit marker. Binary,
 * oversize or undecodable content yields `null` (the explicit unavailable
 * state is carried by `SideState`), so the report never exposes unbounded or
 * unsafe raw bytes.
 */
function safePreview(bytes: Buffer | null): string | null {
  if (bytes === null) {
    return null;
  }
  if (bytes.byteLength > MERGE_INPUT_MAX_BYTES || bytes.includes(0)) {
    return null; // binary or oversize: unavailable
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null; // not valid UTF-8: unavailable
  }
  const excess = text.length - SIDE_PREVIEW_MAX_CHARS;
  return excess > 0
    ? `${text.slice(0, SIDE_PREVIEW_MAX_CHARS)}…[truncated ${String(excess)} chars]`
    : text;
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
  // F6-3 finding 1: guarded, bounded, verified-handle live reads. When the
  // project root is unreachable (degenerate), the guard is null and every
  // live side reports an explicit unavailable state — the read-only report
  // never reads unverified bytes.
  const guard: PathGuard | null = projectRoot !== '' ? createPathGuard(projectRoot) : null;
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
    // F6-3 finding 1: the live side is captured through the guarded,
    // bounded, verified-handle path (workspace guard + O_NOFOLLOW/O_NONBLOCK
    // handle + pre-read bound + fail-closed on swaps/links/special files),
    // never a raw join+existsSync+readFileSync. A guard refusal, special
    // file, oversized target or resolve→capture race becomes an explicit
    // unavailable state — never unverified bytes, never a block on a FIFO.
    let live: SideReport = {
      digest: null,
      size: null,
      executable: null,
      state: 'missing',
      preview: null,
    };
    let liveBytes: Buffer | null = null;
    if (guard !== null) {
      const capture = captureLiveFile(guard, op.relPath);
      if (capture.status === 'ok') {
        liveBytes = capture.bytes;
        live = {
          digest: capture.digest,
          size: capture.size,
          executable: capture.executable,
          state: classifyBytes(capture.bytes),
          preview: safePreview(capture.bytes),
        };
      } else if (capture.status === 'too-large') {
        live = {
          digest: null,
          size: capture.size,
          executable: null,
          state: 'too-large',
          preview: null,
        };
      } else if (capture.status === 'absent') {
        live = { digest: null, size: null, executable: null, state: 'missing', preview: null };
      } else {
        // refused / identity-race / uncapturable: explicit unavailable state.
        live = { digest: null, size: null, executable: null, state: 'read-error', preview: null };
      }
    }

    // --- base side (recorded preimage) ---------------------------------
    let base: SideReport = {
      digest: null,
      size: null,
      executable: null,
      state: 'missing',
      preview: null,
    };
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
          preview: safePreview(liveBytes),
        };
      } else {
        try {
          const stored = readVerifiedStoredContent(app, baseDigest, contentOptions);
          base = {
            digest: baseDigest,
            size: baseId.size ?? stored.byteLength,
            executable: baseId.executable ?? null,
            state: classifyBytes(stored),
            preview: safePreview(stored),
          };
        } catch {
          base = {
            digest: baseDigest,
            size: baseId.size ?? null,
            executable: baseId.executable ?? null,
            state: 'not-stored',
            preview: null,
          };
        }
      }
    }

    // --- proposed side (stored postimage) ------------------------------
    let proposed: SideReport = {
      digest: null,
      size: null,
      executable: null,
      state: 'missing',
      preview: null,
    };
    if (proposedId !== null) {
      const proposedDigest = proposedId.digest as string;
      try {
        const stored = readVerifiedStoredContent(app, proposedDigest, contentOptions);
        proposed = {
          digest: proposedDigest,
          size: proposedId.size ?? stored.byteLength,
          executable: proposedId.executable ?? null,
          state: classifyBytes(stored),
          preview: safePreview(stored),
        };
      } catch {
        proposed = {
          digest: proposedDigest,
          size: proposedId.size ?? null,
          executable: proposedId.executable ?? null,
          state: 'not-stored',
          preview: null,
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
        // F6-3 review 24e225af P2 (F3): mirror the unavailable-postimage guard
        // for the CREATE branch (recorded base absent). A create whose proposed
        // postimage is unavailable (not stored / missing) has no bytes to apply,
        // so it must NOT report clean-three-way ("applies cleanly"). An unchanged
        // EXISTING base with an available postimage stays clean; a missing live
        // file with a recorded base stays a content-conflict (base drift).
        if (baseId === null) {
          if (proposed.state === 'not-stored' || proposed.state === 'missing') {
            conflictClass = 'content-conflict';
            reason =
              'the proposal is a new file but the proposed postimage is unavailable ' +
              `(${proposed.state}) — there are no bytes to apply; re-record it so the ` +
              'postimage is stored and reviewable';
          } else {
            conflictClass = 'clean-three-way';
            reason = 'a new file that has not been created in the workspace yet';
          }
        } else {
          conflictClass = 'content-conflict';
          reason = 'the live file is missing although the source proposal recorded a base';
        }
      } else if (baseId === null) {
        // live.state is guaranteed non-missing here (handled above).
        conflictClass = 'content-conflict';
        reason = 'a new file whose live state diverges from the proposal';
      } else if (live.digest !== null && live.digest === base.digest) {
        // F6-3 review c03fdf6e P2: an unchanged live base is only "clean" when
        // the proposal's POSTIMAGE is actually available to apply. A missing or
        // unreadable proposed object (not-stored / no recorded identity) means
        // the three-way merge has no postimage to take — the proposal cannot be
        // applied as-is. Surface the unavailable postimage as a fresh-proposal
        // conflict so the operator knows to re-record, instead of claiming the
        // proposal "applies cleanly" while its postimage is unreadable.
        if (proposed.state === 'not-stored' || proposed.state === 'missing') {
          conflictClass = 'content-conflict';
          reason =
            'the live file is unchanged since the recorded base, but the proposed postimage is ' +
            `unavailable (${proposed.state}) — the proposal cannot be applied; re-record it so the ` +
            'postimage is stored and reviewable';
        } else {
          conflictClass = 'clean-three-way';
          reason =
            'the live file is unchanged since the recorded base; the proposal applies cleanly';
        }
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
