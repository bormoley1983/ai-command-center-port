/**
 * Fix-cycle diff delivery (F5-2 review round 1, P2-3): the bounded,
 * revision-scoped diff the worker handoff delivers WITH the findings.
 *
 * Plan F5-2: "when there are actionable findings, send the full findings
 * and the relevant diff to the worker through a permitted route, within
 * the approved scope". The run detail's `fixCycle` context carries the
 * findings; THIS module delivers the relevant diff for the bound
 * proposal — the actual base/proposed changes, read from the
 * content-addressed private store (the same store F5-1 round 2 and F6
 * application use).
 *
 * Bounds (documented):
 * - Revision-scoped: ONLY the bound proposal's own operation paths are
 *   delivered — previous-revision and out-of-scope content is never
 *   touched (no operation outside the proposal is read).
 * - Per-side content bound: FIX_DIFF_MAX_SIDE_BYTES per side; a side
 *   above the bound is delivered truncated (first N bytes) with
 *   `contentTruncated: true` — the full bytes stay in the private store
 *   for F6's application step.
 * - Diff bound: the line diff is computed over at most
 *   FIX_DIFF_MAX_LINES lines per side and emitted with at most
 *   FIX_DIFF_MAX_OUTPUT_LINES lines (`diffTruncated: true` beyond).
 * - Unavailable sides are MARKED (`baseAvailable`/`proposedAvailable`
 *   false), never a server error: a missing private directory, a missing
 *   object or a malformed identity degrades the entry, not the route.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { proposedContentDir, type ContentStoreOptions } from './content-store.js';
import { listProposalOperations } from '../proposals/store.js';

/** Per-side content bound for diff delivery (bytes). */
export const FIX_DIFF_MAX_SIDE_BYTES = 64 * 1024;
/** Line-diff computation bound (lines per side). */
export const FIX_DIFF_MAX_LINES = 1000;
/** Emitted diff bound (lines). */
export const FIX_DIFF_MAX_OUTPUT_LINES = 400;

/** The identity document shape the content store keys on (F4.2). */
interface IdentityDoc {
  kind?: unknown;
  digest?: unknown;
}

export interface FixDiffEntry {
  relPath: string;
  ordinal: number;
  baseAvailable: boolean;
  proposedAvailable: boolean;
  /** Bounded base content (null when unavailable — create/absent/damaged). */
  baseContent: string | null;
  /** Bounded proposed content (null when unavailable — delete/damaged). */
  proposedContent: string | null;
  baseTruncated: boolean;
  proposedTruncated: boolean;
  /** Unified-style line diff (' '/'-'/'+' markers); null when a side is unavailable. */
  diff: string | null;
  diffTruncated: boolean;
}

function parseIdentity(raw: string | null): IdentityDoc | null {
  if (raw === null) {
    return null;
  }
  try {
    const doc: unknown = JSON.parse(raw);
    if (typeof doc === 'object' && doc !== null && !Array.isArray(doc)) {
      return doc as IdentityDoc;
    }
  } catch {
    // Malformed identity: the side is unavailable (marked, never fatal).
  }
  return null;
}

interface SideContent {
  content: string | null;
  available: boolean;
  truncated: boolean;
}

function readIdentitySide(
  app: AppDatabase,
  options: ContentStoreOptions,
  rawIdentity: string | null,
): SideContent {
  const identity = parseIdentity(rawIdentity);
  // Only a stored FILE identity with a digest has retrievable bytes
  // ('absent' identities are creates; non-file/non-digest identities
  // carry no content object).
  if (identity?.kind !== 'file' || typeof identity.digest !== 'string') {
    return { content: null, available: false, truncated: false };
  }
  try {
    // The directory resolves lazily: a database without a private store
    // degrades the side to unavailable (marked), never a server error.
    const dir = proposedContentDir(app, options);
    const bytes = readFileSync(join(dir, identity.digest));
    const truncated = bytes.byteLength > FIX_DIFF_MAX_SIDE_BYTES;
    const slice = truncated ? bytes.subarray(0, FIX_DIFF_MAX_SIDE_BYTES) : bytes;
    return { content: slice.toString('utf8'), available: true, truncated };
  } catch {
    // Missing object / missing private directory / read error: the side
    // is unavailable (the worker sees the marker, not a 500).
    return { content: null, available: false, truncated: false };
  }
}

/**
 * Line diff over bounded inputs: LCS-based alignment emitted as
 * ' '/'-'/'+' marked lines (context kept whole for readability), capped
 * at FIX_DIFF_MAX_OUTPUT_LINES. Returns null when the work would exceed
 * the computation bound (the caller marks the diff unavailable — the
 * bounded contents are still delivered). Exported for direct unit
 * coverage of the alignment/bound behavior.
 */
export function computeLineDiff(base: string[], proposed: string[]): string[] | null {
  if (base.length > FIX_DIFF_MAX_LINES || proposed.length > FIX_DIFF_MAX_LINES) {
    return null;
  }
  const n = base.length;
  const m = proposed.length;
  // LCS length table (bounded: at most ~1M cells at the line bound).
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        base[i] === proposed[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === proposed[j]) {
      out.push(` ${base[i]}`);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push(`-${base[i]}`);
      i += 1;
    } else {
      out.push(`+${proposed[j]}`);
      j += 1;
    }
  }
  while (i < n) {
    out.push(`-${base[i]}`);
    i += 1;
  }
  while (j < m) {
    out.push(`+${proposed[j]}`);
    j += 1;
  }
  return out;
}

/**
 * The bounded diff entries for ONE proposal's operations (the bound
 * proposal only — revision-scoped). Each entry carries the bounded
 * base/proposed contents (when retrievable) and their line diff.
 */
export function buildProposalDiff(
  app: AppDatabase,
  proposalId: string,
  options: ContentStoreOptions = {},
): FixDiffEntry[] {
  return listProposalOperations(app, proposalId).map((operation) => {
    const base = readIdentitySide(app, options, operation.baseIdentity);
    const proposed = readIdentitySide(app, options, operation.proposedIdentity);
    let diff: string[] | null = null;
    let diffTruncated = false;
    if (base.content !== null && proposed.content !== null) {
      diff = computeLineDiff(base.content.split('\n'), proposed.content.split('\n'));
      if (diff !== null && diff.length > FIX_DIFF_MAX_OUTPUT_LINES) {
        diff = diff.slice(0, FIX_DIFF_MAX_OUTPUT_LINES);
        diffTruncated = true;
      }
    }
    return {
      relPath: operation.relPath,
      ordinal: operation.ordinal,
      baseAvailable: base.available,
      proposedAvailable: proposed.available,
      baseContent: base.content,
      proposedContent: proposed.content,
      baseTruncated: base.truncated,
      proposedTruncated: proposed.truncated,
      diff: diff === null ? null : diff.join('\n'),
      diffTruncated,
    };
  });
}
