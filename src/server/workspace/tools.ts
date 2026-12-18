/**
 * Bounded file tools + dispatch validation (F4.3b).
 *
 * Technical specification ("Workspace and command policy"): "The
 * coordinator and reviewer are read-only. Workers can use bounded
 * read/list/search and propose writes within the approved snapshot.
 * Tool dispatch validates role, current plan, scope, action, and
 * approval immediately before use. New scopes require approval by
 * default. Optional adjustments stay within the approved bounding
 * policy and cannot grant new permissions or destinations. Record the
 * reason and revision even for allowed adjustments."
 *
 * Contract:
 *
 * - ROLES: coordinator and reviewer may use the read tools (read /
 *   list / search); only the worker may propose writes. Enforced at
 *   dispatch, immediately before use — never cached.
 * - CURRENT PLAN: every tool call requires the run to have a plan
 *   revision; writes additionally require an APPROVED (frozen) plan
 *   revision whose changes contain the exact operation + path (moves:
 *   path AND destination). A write outside the approved changes is a
 *   scope refusal — "New scopes require approval by default" (the
 *   approval flow for new scopes is the decision/grant mechanism,
 *   F4.6/F4.7 — this module refuses, it never grants).
 * - SCOPE (reads): read/list/search results are confined to the plan's
 *   `readScope` (prefix match, platform case rules). The search walk
 *   root is scope-checked too; results are filtered by scope as
 *   defense in depth.
 * - BOUNDS: reads are refused above maxReadBytes (never silently
 *   truncated — a partial file would mislead an editor), listings and
 *   search results above their caps are refused with the count, write
 *   payloads above maxWriteBytes are refused.
 * - PATH IDENTITY: every path passes the F4.3a guard BEFORE any
 *   filesystem access by the tool; guard refusals map to typed errors
 *   (shape 400 / identity-security 403).
 * - PROPOSALS ARE INTENTS: propose-write records a durable operation
 *   (kind file_create|file_edit|file_delete|file_move) in INTENT
 *   status with per-path BEFORE identities and the INTENDED AFTER
 *   identities ("Persist application intent and the expected
 *   before/after identities per path before mutating" — F4.5). The
 *   proposed content is stored content-addressed in PRIVATE storage
 *   (F6 applies the exact bytes from there) — nothing is applied to the
 *   workspace here. F4.5 assembles immutable proposals from these
 *   intents; F6 applies them through the journal. The authorized-input
 *   identity binds the proposal to the frozen revision (+ the recorded
 *   reason, if any).
 *
 * The dispatch context carries the workspace root (the run's
 * materialized worktree/copy — the worker operates in the MATERIALIZED
 * workspace, never the live project root) and the guard for it.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { getRun, listPlanRevisions, type PlanRevisionRecord } from '../runs/store.js';
import { runNotFoundError } from '../runs/errors.js';
import type { WriteChange } from '../runs/plan-schema.js';
import {
  invalidOperationError,
  pathRefusalError,
  toolBoundError,
  toolPlanError,
  toolRoleError,
  toolScopeError,
  type WorkspaceError,
} from './errors.js';
import { isExcluded } from './exclusions.js';
import { storeProposedContent } from './content-store.js';
import { resolveToolPath, type PathGuard, type ResolvedToolPath } from './path-guard.js';
import { recordOperationIntent, recordOperationPaths, type OperationRecord } from './operations.js';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** The calling roles (plan roleAssignments vocabulary). */
export type ToolRole = 'coordinator' | 'worker' | 'reviewer';

/** The tool actions. */
export type ToolAction = 'read' | 'list' | 'search' | 'propose-write';

/** The write operations (plan change operations). */
export type WriteOperation = 'create' | 'edit' | 'delete' | 'move';

export interface ToolBounds {
  /** Reads above this size are refused (default 1 MiB). */
  maxReadBytes: number;
  /** Directory listings above this many entries are refused (default 1000). */
  maxListEntries: number;
  /** Search results above this many matches are refused (default 500). */
  maxSearchResults: number;
  /** Write payloads above this size are refused (default 4 MiB). */
  maxWriteBytes: number;
}

export const DEFAULT_TOOL_BOUNDS: ToolBounds = {
  maxReadBytes: 1024 * 1024,
  maxListEntries: 1000,
  maxSearchResults: 500,
  maxWriteBytes: 4 * 1024 * 1024,
};

/** Default mode for created files (edits preserve the source mode). */
const DEFAULT_FILE_MODE = 0o100644;

/**
 * The dispatch context, built by the orchestration layer (F4.6) per
 * worker session: the run's MATERIALIZED workspace root + its guard +
 * the run identity. `actor` rides along for the audit layer (the
 * event stream records it; the operation record binds the revision).
 */
export interface ToolDispatchContext {
  app: AppDatabase;
  /** The run's materialized workspace root (worktree/copy). */
  root: string;
  /** The path identity guard for that root. */
  guard: PathGuard;
  runId: number;
  actor: string;
  now: () => Date;
  bounds?: Partial<ToolBounds>;
  /**
   * The app's private data directory for proposed-content storage
   * (F4.5: "Keep snapshots in private storage"). Production derives it
   * from the database (privateDataDirFor); tests inject a temp dir.
   * Omitted + an in-memory database -> the content store fails closed.
   */
  privateDataDir?: string;
}

// ---------------------------------------------------------------------------
// Dispatch validation (immediately before use — never cached)
// ---------------------------------------------------------------------------

function boundsOf(ctx: ToolDispatchContext): ToolBounds {
  return { ...DEFAULT_TOOL_BOUNDS, ...(ctx.bounds ?? {}) };
}

/** Normalize a path for comparison (forward slashes). */
function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

/** Case-fold for comparison on case-insensitive filesystems. */
function foldFor(guard: PathGuard, path: string): string {
  const normalized = normalizePath(path);
  return guard.caseSensitive ? normalized : normalized.toLowerCase();
}

/** True when `relPath` is the scope entry or lies under it (prefix match). */
function isWithinScope(guard: PathGuard, relPath: string, scopePaths: readonly string[]): boolean {
  const target = foldFor(guard, relPath);
  return scopePaths.some((entry) => {
    const normalized = normalizePath(entry).replace(/\/+$/, '');
    if (normalized === '') {
      return false;
    }
    const folded = guard.caseSensitive ? normalized : normalized.toLowerCase();
    return target === folded || target.startsWith(`${folded}/`);
  });
}

/** Resolve a guard result or throw the typed refusal. */
function resolveOrThrow(
  ctx: ToolDispatchContext,
  relPath: string,
  options: { mustExist?: boolean } = {},
): ResolvedToolPath {
  const result = resolveToolPath(ctx.guard, relPath, options);
  if (!result.ok) {
    throw pathRefusalError(result.reason, result.detail);
  }
  return result;
}

/**
 * The single EFFECTIVE revision (F4 review #5, P2): the latest
 * revision when it is APPROVED (frozen); otherwise the latest frozen
 * revision. Reads enforce its readScope; writes are authorized by its
 * changes ONLY — never by an older frozen revision (a superseded
 * approval no longer authorizes writes), and reads never use an
 * unfrozen draft's scope. No frozen revision -> typed plan error.
 */
function effectiveRevision(revisions: readonly PlanRevisionRecord[]): PlanRevisionRecord {
  const latest = revisions[revisions.length - 1]!;
  if (latest.frozen) {
    return latest;
  }
  const frozen = revisions.filter((revision) => revision.frozen);
  if (frozen.length === 0) {
    throw toolPlanError('no approved (frozen) plan revision; tools require an approved scope');
  }
  return frozen[frozen.length - 1]!;
}

/**
 * Verify an opened file handle against the guard's verified identity
 * facts (F4 review #4, P1): the guard established the target's
 * identity (realpath walk + lstat) and returned its dev/ino; the
 * caller opens the pathname and must prove the OPENED inode is the
 * verified inode before reading through the handle. A mismatch means
 * the path was replaced between verification and access — a typed
 * identity-security refusal (fail closed). Missing identity facts are
 * likewise refused: handle-verified access is the protection, and
 * without it the operation cannot be trusted.
 */
function verifyHandleIdentity(resolved: ResolvedToolPath, stats: Stats): void {
  if (resolved.dev === undefined || resolved.ino === undefined) {
    throw pathRefusalError(
      'identity-race',
      `verified identity facts are unavailable for ${resolved.relPath} — handle-verified access is unavailable; failing closed`,
    );
  }
  if (stats.dev !== resolved.dev || stats.ino !== resolved.ino) {
    throw pathRefusalError(
      'identity-race',
      `the opened file is not the verified file (inode changed between verification and access): ${resolved.relPath}`,
    );
  }
}

/**
 * The verified handle read (F4 review #4, P1): open once, verify the
 * handle's identity (dev/ino) against the guard's resolved facts, then
 * read exclusively through the file descriptor — the pathname is never
 * reopened (a concurrent replacement cannot swap the target between
 * verification and access). The actual byte count is bound-checked (the
 * file may have grown between the guard's lstat and the open); a bound
 * error is thrown above `maxBytes`. Exported so the worker correction
 * handoff (F5 remediation slice 2, round 3) REUSES the production
 * base-evidence read instead of reimplementing it.
 */
export function readVerifiedFile(resolved: ResolvedToolPath, maxBytes: number): Buffer {
  const fd = openSync(resolved.absPath, 'r');
  try {
    const stats = fstatSync(fd);
    verifyHandleIdentity(resolved, stats);
    if (stats.size > maxBytes) {
      throw toolBoundError(
        `file is ${String(stats.size)} bytes, above the bound of ${String(maxBytes)} bytes`,
      );
    }
    const buffer = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < stats.size) {
      const bytesRead = readSync(fd, buffer, offset, stats.size - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Directory identity for the listing bracket (undefined: vanished). */
function directoryIdentityOrNull(dirAbs: string): { dev: number; ino: number } | undefined {
  try {
    const stats = statSync(dirAbs);
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return undefined;
  }
}

/** True for a Node ENOENT error (the file vanished mid-operation). */
function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Verify a directory listing's identity bracket (F4 review #4, P1):
 * Node offers no handle-relative readdir (openat), so the equivalent
 * verified protection is identity bracketing — the directory's dev/ino
 * is captured before AND after the readdir; a change between the two
 * means the listing spans two different directories (fail closed).
 * For guard-resolved directories the BEFORE identity is also compared
 * against the guard's verified facts (the check-then-access window).
 * A vanished directory (no identity to bracket) keeps the existing
 * best-effort empty-listing semantics — it leaks nothing.
 */
function verifyDirectoryBracket(
  dirAbs: string,
  guardFacts: { dev?: number; ino?: number } | undefined,
  before: { dev: number; ino: number } | undefined,
  after: { dev: number; ino: number } | undefined,
): void {
  if (
    guardFacts !== undefined &&
    before !== undefined &&
    (guardFacts.dev === undefined ||
      guardFacts.ino === undefined ||
      guardFacts.dev !== before.dev ||
      guardFacts.ino !== before.ino)
  ) {
    throw pathRefusalError(
      'identity-race',
      `the directory changed between verification and listing: ${dirAbs}`,
    );
  }
  if (
    before !== undefined &&
    after !== undefined &&
    (before.dev !== after.dev || before.ino !== after.ino)
  ) {
    throw pathRefusalError(
      'identity-race',
      `the directory changed during the listing (identity bracket mismatch): ${dirAbs}`,
    );
  }
}

/**
 * Classify a directory entry's type. With `withFileTypes` the type comes
 * from the readdir result itself (a Dirent anchored to the enumeration —
 * F4 review #4, P1); otherwise (and as a fallback when the platform
 * reports DT_UNKNOWN) it is resolved via lstat.
 */
function entryKind(dirent: Dirent | undefined, stats: Stats): ListEntry['kind'] {
  if (dirent !== undefined) {
    if (dirent.isSymbolicLink()) {
      return 'link';
    }
    if (dirent.isDirectory()) {
      return 'directory';
    }
    if (dirent.isFile()) {
      return 'file';
    }
    // DT_UNKNOWN (or an unclassified entry): fall back to the lstat facts.
  }
  return stats.isSymbolicLink()
    ? 'link'
    : stats.isDirectory()
      ? 'directory'
      : stats.isFile()
        ? 'file'
        : 'other';
}

/**
 * Enumerate a directory with its identity bracket spanning the WHOLE
 * enumeration + metadata collection (F4 review #4, P1): the directory's
 * dev/ino is captured before AND after the readdir + per-entry metadata
 * pass, so a directory replaced at any point in the operation fails
 * closed. Entry TYPES come from the readdir result (`withFileTypes` —
 * anchored to the enumeration, not a post-hoc pathname re-lookup). Node
 * offers no handle-relative readdir (openat) or per-entry size, so the
 * size of regular files is a best-effort lstat INSIDE the bracket
 * (informational; it is never a security decision). A vanished directory
 * (no identity to bracket) keeps the best-effort empty-listing semantics
 * — it leaks nothing.
 */
function listDirectoryBracketed(
  ctx: ToolDispatchContext,
  dirAbs: string,
  guardFacts: { dev?: number; ino?: number } | undefined,
  dirRel: string,
  readScope: readonly string[],
  scopeFilter: boolean,
  maxListEntries: number,
): ListEntry[] {
  const before = directoryIdentityOrNull(dirAbs);
  let dirents: Dirent[] | undefined;
  if (before !== undefined) {
    try {
      dirents = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      dirents = undefined;
    }
  }
  const names: string[] = (dirents ?? []).map((dirent) => dirent.name);
  if (names.length > maxListEntries) {
    throw toolBoundError(
      `directory has ${String(names.length)} entries, above the list bound of ${String(maxListEntries)}`,
    );
  }
  const entries: ListEntry[] = [];
  for (const name of names) {
    const entryRel = dirRel === '' ? name : `${dirRel}/${name}`;
    if (
      isExcluded(entryRel, ctx.guard.exclusionRules, { caseSensitive: ctx.guard.caseSensitive })
    ) {
      continue;
    }
    // F4 review #5 (P2): scope-filter EVERY returned entry — the root
    // listing no longer bypasses the scope filter.
    if (scopeFilter && !isWithinScope(ctx.guard, entryRel, readScope)) {
      continue;
    }
    try {
      const dirent = dirents?.find((candidate) => candidate.name === name);
      const stats = lstatSync(join(dirAbs, name));
      entries.push({
        name,
        kind: entryKind(dirent, stats),
        ...(stats.isFile() ? { size: stats.size } : {}),
      });
    } catch {
      // A vanished entry mid-listing: skip it (the listing reflects a
      // moment in time; bounded and best-effort by design).
      continue;
    }
  }
  // The bracket's AFTER identity spans the metadata collection too — a
  // directory replaced during enumeration OR metadata fails closed.
  verifyDirectoryBracket(dirAbs, guardFacts, before, directoryIdentityOrNull(dirAbs));
  return entries;
}

interface DispatchState {
  run: { projectId: number };
  revisions: PlanRevisionRecord[];
}

/**
 * The dispatch validation shared by EVERY tool call: role permission,
 * current plan existence, scope, (for writes) approval. Runs
 * immediately before the tool's own work — nothing is cached between
 * calls.
 */
function dispatch(ctx: ToolDispatchContext, action: ToolAction, role: ToolRole): DispatchState {
  // 1. ROLE — coordinator/reviewer are read-only.
  if (action === 'propose-write' && role !== 'worker') {
    throw toolRoleError(role, action);
  }

  // 2. CURRENT PLAN — the run exists and has a plan revision.
  const run = getRun(ctx.app, ctx.runId);
  if (run === undefined) {
    throw runNotFoundError(ctx.runId);
  }
  const revisions = listPlanRevisions(ctx.app, ctx.runId);
  if (revisions.length === 0) {
    throw toolPlanError(
      `run ${String(ctx.runId)} has no plan revision; tools require a current plan`,
    );
  }
  return { run: { projectId: run.projectId }, revisions };
}

/**
 * Validate a WRITE against the approved plan: the EFFECTIVE (latest
 * frozen) revision must contain the exact operation + path (moves:
 * path AND destination). Returns the authorizing revision. New scopes
 * are refused — never granted (the approval flow is F4.6/F4.7).
 *
 * F4 review #5 (P2): the effective revision is the SOLE authorizer —
 * scanning ALL frozen revisions let a write authorized by a SUPERSEDED
 * (older) frozen revision through; a superseded approval no longer
 * authorizes writes.
 */
function requireApprovedChange(
  ctx: ToolDispatchContext,
  revisions: readonly PlanRevisionRecord[],
  operation: WriteOperation,
  relPath: string,
  moveTo: string | undefined,
): PlanRevisionRecord {
  const revision = effectiveRevision(revisions);
  const target = foldFor(ctx.guard, relPath);
  const destination = moveTo === undefined ? undefined : foldFor(ctx.guard, moveTo);
  for (const step of revision.steps) {
    for (const change of step.changes) {
      if (matchesChange(ctx.guard, change, operation, target, destination)) {
        return revision;
      }
    }
  }
  throw toolScopeError(
    moveTo === undefined ? relPath : `${relPath} -> ${moveTo}`,
    'plan operations',
  );
}

function matchesChange(
  guard: PathGuard,
  change: WriteChange,
  operation: WriteOperation,
  target: string,
  destination: string | undefined,
): boolean {
  if (change.operation !== operation) {
    return false;
  }
  if (foldFor(guard, change.path) !== target) {
    return false;
  }
  if (operation === 'move') {
    if (destination === undefined) {
      return false;
    }
    const changeDestination =
      change.destination === undefined || change.destination === null
        ? undefined
        : foldFor(guard, change.destination);
    return changeDestination === destination;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

export interface ReadResult {
  relPath: string;
  content: string;
  digest: string;
  size: number;
}

/**
 * Read a file (worker/coordinator/reviewer). Bounded: files above
 * maxReadBytes are REFUSED (never silently truncated — a partial file
 * would mislead an editor). Scope: within the EFFECTIVE revision's
 * readScope (F4 review #5 — an unfrozen draft never governs reads).
 * The content is read THROUGH THE HANDLE verified against the guard's
 * identity facts (F4 review #4 — the pathname is never reopened).
 */
export function readFileTool(
  ctx: ToolDispatchContext,
  input: { role: ToolRole; relPath: string },
): ReadResult {
  const { revisions } = dispatch(ctx, 'read', input.role);
  const revision = effectiveRevision(revisions);
  if (!isWithinScope(ctx.guard, input.relPath, revision.readScope)) {
    throw toolScopeError(input.relPath, 'read scope');
  }
  const resolved = resolveOrThrow(ctx, input.relPath, { mustExist: true });
  if (!resolved.isFile) {
    throw invalidOperationError(`path is not a regular file: ${input.relPath}`);
  }
  const bounds = boundsOf(ctx);
  if ((resolved.size ?? 0) > bounds.maxReadBytes) {
    throw toolBoundError(
      `file is ${String(resolved.size)} bytes, above the read bound of ${String(bounds.maxReadBytes)} bytes`,
    );
  }
  const content = readVerifiedFile(resolved, bounds.maxReadBytes);
  const digest = createHash('sha256').update(content).digest('hex');
  return {
    relPath: resolved.relPath,
    content: content.toString('utf8'),
    digest,
    size: content.byteLength,
  };
}

export interface ListEntry {
  name: string;
  kind: 'file' | 'directory' | 'link' | 'other';
  size?: number;
}

export interface ListResult {
  relPath: string;
  entries: ListEntry[];
}

/**
 * List a directory (all roles). `relPath` omitted/empty lists the
 * workspace root. Scope-checked (the EFFECTIVE revision's readScope —
 * F4 review #5); EVERY returned entry is scope-filtered (the root
 * listing no longer bypasses the filter); excluded components are
 * skipped; the readdir is identity-bracketed (F4 review #4); listings
 * above maxListEntries are refused with the count.
 */
export function listDirTool(
  ctx: ToolDispatchContext,
  input: { role: ToolRole; relPath?: string },
): ListResult {
  const { revisions } = dispatch(ctx, 'list', input.role);
  const revision = effectiveRevision(revisions);
  const relPath = input.relPath ?? '';
  const isRoot = relPath === '' || relPath === '.';
  if (!isRoot && !isWithinScope(ctx.guard, relPath, revision.readScope)) {
    throw toolScopeError(relPath, 'read scope');
  }

  let dirAbs: string;
  let dirRel: string;
  let dirFacts: { dev?: number; ino?: number } | undefined;
  if (isRoot) {
    dirAbs = ctx.guard.root;
    dirRel = '';
  } else {
    const resolved = resolveOrThrow(ctx, relPath, { mustExist: true });
    if (!resolved.isDirectory) {
      throw invalidOperationError(`path is not a directory: ${relPath}`);
    }
    dirAbs = resolved.absPath;
    dirRel = resolved.relPath;
    dirFacts = { dev: resolved.dev, ino: resolved.ino };
  }

  const bounds = boundsOf(ctx);
  // F4 review #4 (P1): the identity bracket spans the WHOLE enumeration
  // + metadata collection (a directory replaced at any point fails
  // closed); entry TYPES come from the readdir result itself
  // (`withFileTypes` — anchored to the enumeration, not a post-hoc
  // pathname re-lookup). A vanished directory keeps the best-effort
  // empty-listing semantics (it leaks nothing).
  const entries = listDirectoryBracketed(
    ctx,
    dirAbs,
    dirFacts,
    dirRel,
    revision.readScope,
    true,
    bounds.maxListEntries,
  );
  return { relPath: dirRel, entries };
}

export interface SearchMatch {
  relPath: string;
  kind: 'file' | 'directory' | 'link' | 'other';
}

export interface SearchResult {
  pattern: string;
  matches: SearchMatch[];
}

/** Compile a search pattern: '*' wildcards within one component, or a
 * plain substring when the pattern has no '*'. Case rules follow the
 * guard (case-insensitive folding on case-insensitive filesystems). */
function matchesPattern(pattern: string, name: string, caseSensitive: boolean): boolean {
  const needle = caseSensitive ? name : name.toLowerCase();
  const hay = caseSensitive ? pattern : pattern.toLowerCase();
  if (!hay.includes('*')) {
    return needle.includes(hay);
  }
  // Glob: split on '*' and require an ordered subsequence match within
  // the single component (no '/' crossing).
  const parts = hay.split('*');
  let cursor = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part === '') {
      continue;
    }
    const found = needle.indexOf(part, cursor);
    if (found < 0) {
      return false;
    }
    if (index === 0 && found !== 0) {
      return false; // leading literal must anchor
    }
    cursor = found + part.length;
  }
  const last = parts[parts.length - 1]!;
  if (last !== '' && !needle.endsWith(last)) {
    return false; // trailing literal must anchor
  }
  return true;
}

/**
 * Search file/directory NAMES (all roles). Recursive from `relPath`
 * (default: the workspace root); the walk skips excluded components;
 * results are confined to the plan's readScope (defense in depth — the
 * walk root is scope-checked by dispatch). Results above
 * maxSearchResults are refused with the count.
 */
export function searchTool(
  ctx: ToolDispatchContext,
  input: { role: ToolRole; pattern: string; relPath?: string },
): SearchResult {
  const { revisions } = dispatch(ctx, 'search', input.role);
  // F4 review #5 (P2): the EFFECTIVE revision's readScope.
  const revision = effectiveRevision(revisions);
  const startRel = input.relPath ?? '';
  const isRoot = startRel === '' || startRel === '.';
  if (!isRoot && !isWithinScope(ctx.guard, startRel, revision.readScope)) {
    throw toolScopeError(startRel, 'read scope');
  }

  const bounds = boundsOf(ctx);
  const matches: SearchMatch[] = [];
  const stack: string[] = [];
  if (isRoot) {
    stack.push('');
  } else {
    const resolved = resolveOrThrow(ctx, startRel, { mustExist: true });
    if (!resolved.isDirectory) {
      throw invalidOperationError(`search root is not a directory: ${startRel}`);
    }
    stack.push(resolved.relPath);
  }
  while (stack.length > 0 && matches.length <= bounds.maxSearchResults) {
    const relDir = stack.pop()!;
    const absDir = relDir === '' ? ctx.guard.root : join(ctx.guard.root, relDir);
    // F4 review #4 (P1): the identity bracket spans the WHOLE enumeration
    // + metadata collection; entry TYPES come from the readdir result
    // (withFileTypes — anchored to the enumeration, not a post-hoc
    // pathname re-lookup). Node offers no handle-relative readdir — the
    // bracket is the verified equivalent; a directory that changed fails
    // closed. A vanished directory keeps the best-effort skip semantics.
    const before = directoryIdentityOrNull(absDir);
    let dirents: Dirent[] | undefined;
    if (before !== undefined) {
      try {
        dirents = readdirSync(absDir, { withFileTypes: true });
      } catch {
        dirents = undefined;
      }
    }
    for (const dirent of dirents ?? []) {
      const name = dirent.name;
      const entryRel = relDir === '' ? name : `${relDir}/${name}`;
      if (
        isExcluded(entryRel, ctx.guard.exclusionRules, { caseSensitive: ctx.guard.caseSensitive })
      ) {
        continue;
      }
      let stats;
      try {
        stats = lstatSync(join(absDir, name));
      } catch {
        continue;
      }
      const kind: SearchMatch['kind'] = entryKind(dirent, stats);
      if (matchesPattern(input.pattern, name, ctx.guard.caseSensitive)) {
        // Scope filter (defense in depth): only readScope members.
        if (isWithinScope(ctx.guard, entryRel, revision.readScope)) {
          matches.push({ relPath: entryRel, kind });
          if (matches.length > bounds.maxSearchResults) {
            throw toolBoundError(
              `more than ${String(bounds.maxSearchResults)} matches for pattern '${input.pattern}'`,
            );
          }
        }
      }
      // Descend only into IN-SCOPE directories (prefix property: an
      // out-of-scope directory cannot contain an in-scope entry). The
      // anchored kind (readdir type, lstat fallback) drives descent.
      if (kind === 'directory' && isWithinScope(ctx.guard, entryRel, revision.readScope)) {
        stack.push(entryRel);
      }
    }
    // The bracket's AFTER identity spans the metadata collection + descent
    // decisions too — a directory replaced during the walk fails closed.
    verifyDirectoryBracket(absDir, undefined, before, directoryIdentityOrNull(absDir));
  }
  return { pattern: input.pattern, matches };
}

// ---------------------------------------------------------------------------
// Write proposals (worker only)
// ---------------------------------------------------------------------------

export interface ProposeWriteInput {
  role: ToolRole;
  operation: WriteOperation;
  relPath: string;
  /** New content (create/edit); utf8. */
  content?: string;
  /** Move destination (move only). */
  moveTo?: string;
  /** Recorded with the proposal (audit: "record the reason ... even
   * for allowed adjustments"). */
  reason?: string;
}

export interface ProposeWriteResult {
  operation: OperationRecord;
  /** The frozen revision that authorized the write. */
  authorization: { revisionId: number; revision: number; frozenAt: string | null };
}

/** Build a before-identity document from resolved facts (+ bounded digest).
 *  M0 patch operations are limited to REGULAR files (spec): anything
 *  else that reaches here is a typed refusal, not a silent identity. */
function beforeIdentity(
  ctx: ToolDispatchContext,
  resolved: ResolvedToolPath,
): Record<string, unknown> {
  const bounds = boundsOf(ctx);
  if (!resolved.exists) {
    return { kind: 'absent' };
  }
  if (!resolved.isFile) {
    throw invalidOperationError(`not a regular file: ${resolved.relPath}`);
  }
  const identity: Record<string, unknown> = {
    kind: 'file',
    size: resolved.size,
    mode: resolved.mode,
    nlink: resolved.nlink,
    executable: ((resolved.mode ?? 0) & 0o111) !== 0,
  };
  // The content digest is computed only within the write bound (hashing
  // an unbounded file is not a tool operation); the size still proxies
  // identity above the bound (documented). The digest reads THROUGH
  // THE HANDLE verified against the guard's identity facts (F4 review
  // #4, P1 — the pathname is never reopened).
  if ((resolved.size ?? 0) <= bounds.maxWriteBytes) {
    let baseContent: Buffer | undefined;
    try {
      baseContent = readVerifiedFile(resolved, bounds.maxWriteBytes);
    } catch (error) {
      // A VANISHED file mid-proposal: the size/mode facts stand. An
      // identity-race refusal is NOT a vanished file — it propagates
      // (the proposal must not record an unverified before-identity).
      if (!isEnoent(error)) {
        throw error;
      }
    }
    if (baseContent !== undefined) {
      identity.digest = createHash('sha256').update(baseContent).digest('hex');
      // F5-1 review round 2 (P1-A): store the BASE bytes content-addressed
      // (the same private store; content-addressed dedup) so the verified
      // review path can deliver an identity-verified base snapshot for
      // edit/delete/move — the reviewer must be able to inspect what is
      // removed or changed, not just the proposed side. The store fails
      // closed without a private directory (same rule as the proposed
      // content): an intent whose base cannot be snapshotted is refused
      // here, never recorded without its base evidence. A store failure
      // PROPAGATES — it is never swallowed as a vanished file.
      storeProposedContent(ctx.app, baseContent, { privateDataDir: ctx.privateDataDir });
      // F5-5 slice 5 (round-6 review): the base bytes are now published to
      // the content store AND this identity relies on that stored object
      // (the verified review path reads the base FROM the store —
      // dispatch.ts). Attach the provenance marker so the registration
      // fence covers the base evidence too: after the base claim expires,
      // a removed base object makes registration reject the missing
      // evidence instead of committing a proposal without its base.
      // Snapshot hashes stay unmarked (no store object).
      identity.contentStore = true;
    }
  }
  return identity;
}

/**
 * Propose a write (WORKER ONLY): the operation is recorded as a
 * durable INTENT operation (kind file_create|file_edit|file_delete|
 * file_move) with per-path before identities AND the intended after
 * identities — nothing is applied. The proposed content (create/edit)
 * is stored content-addressed in private storage; its digest rides in
 * the intended after identity (F4.5 proposals / F6 application read it
 * from there).
 *
 * Dispatch validation (immediately before use): role (worker only),
 * current plan, approved (frozen) revision containing the exact
 * operation + path (moves: path AND destination), path identity (guard)
 * + action state (create: must not exist; edit/delete: must exist;
 * move: source exists, destination must not), payload bound.
 */
export function proposeWriteTool(
  ctx: ToolDispatchContext,
  input: ProposeWriteInput,
): ProposeWriteResult {
  const { run, revisions } = dispatch(ctx, 'propose-write', input.role);
  const authorizationRevision = requireApprovedChange(
    ctx,
    revisions,
    input.operation,
    input.relPath,
    input.moveTo,
  );

  // Action state + path identity via the guard.
  const sourceResolved = resolveOrThrow(ctx, input.relPath, {
    mustExist: input.operation !== 'create',
  });
  if (input.operation === 'create' && sourceResolved.exists) {
    throw invalidOperationError(`create target already exists: ${input.relPath}`);
  }
  let destinationResolved: ResolvedToolPath | undefined;
  if (input.operation === 'move') {
    // requireApprovedChange matched a move change, which structurally
    // requires a destination — moveTo is guaranteed here (an
    // unspecified one matches no change and never reaches this point).
    destinationResolved = resolveOrThrow(ctx, input.moveTo as string);
    if (destinationResolved.exists) {
      throw invalidOperationError(`move destination already exists: ${input.moveTo}`);
    }
  }
  // Build the per-path BEFORE + INTENDED AFTER identities BEFORE
  // recording anything (spec: "Persist application intent and the
  // expected before/after identities per path before mutating"): a
  // refusal here (e.g. a non-regular edit target) must not leave an
  // orphaned intent operation behind. The proposed content is stored
  // CONTENT-ADDRESSED in private storage (F4.5: "Keep snapshots in
  // private storage" — F6 applies the exact bytes from there); the
  // intended after identity carries its digest + supported metadata.
  const paths: Array<{
    relPath: string;
    beforeIdentity?: unknown;
    afterIdentity?: unknown;
  }> = [];
  if (input.operation === 'create' || input.operation === 'edit') {
    if (input.content === undefined) {
      throw invalidOperationError(`${input.operation} requires content`);
    }
    const bounds = boundsOf(ctx);
    const size = Buffer.byteLength(input.content, 'utf8');
    if (size > bounds.maxWriteBytes) {
      throw toolBoundError(
        `write payload is ${String(size)} bytes, above the bound of ${String(bounds.maxWriteBytes)} bytes`,
      );
    }
    const stored = storeProposedContent(ctx.app, input.content, {
      privateDataDir: ctx.privateDataDir,
    });
    // Edits preserve the source mode; creates use the default.
    const mode =
      input.operation === 'edit' ? (sourceResolved.mode ?? DEFAULT_FILE_MODE) : DEFAULT_FILE_MODE;
    paths.push({
      relPath: sourceResolved.relPath,
      beforeIdentity: beforeIdentity(ctx, sourceResolved),
      afterIdentity: {
        kind: 'file',
        digest: stored.digest,
        size: stored.size,
        mode,
        executable: (mode & 0o111) !== 0,
        // F5-5 slice 5 (round-5 review): the provenance marker — this
        // identity references the proposal-content store (the bytes were
        // published via storeProposedContent). The retention fence + claim
        // release scope to marked identities: ordinary workspace/snapshot
        // identities (no marker) are never fenced, even when their hash
        // coincides with a published object's digest.
        contentStore: true,
      },
    });
  } else if (input.operation === 'delete') {
    if (sourceResolved.isDirectory) {
      throw invalidOperationError(`delete target is a directory: ${input.relPath}`);
    }
    paths.push({
      relPath: sourceResolved.relPath,
      beforeIdentity: beforeIdentity(ctx, sourceResolved),
      afterIdentity: { kind: 'absent' },
    });
  } else {
    // move: the source becomes absent; the destination carries the
    // SOURCE's identity facts (the content does not change — the
    // before-identity digest, computed within the write bound, is
    // reused; above the bound the size proxies identity, as documented
    // in beforeIdentity).
    const sourceFacts = beforeIdentity(ctx, sourceResolved);
    paths.push({
      relPath: sourceResolved.relPath,
      beforeIdentity: sourceFacts,
      afterIdentity: { kind: 'absent' },
    });
    if (destinationResolved !== undefined) {
      paths.push({
        relPath: destinationResolved.relPath,
        // Destination rows carry the move source (audit: which move
        // this destination belongs to — listOperationPaths order is
        // source first, destination second).
        beforeIdentity: { kind: 'absent', moveTo: sourceResolved.relPath },
        afterIdentity: {
          kind: 'file',
          ...(typeof sourceFacts.digest === 'string' ? { digest: sourceFacts.digest } : {}),
          size: sourceFacts.size,
          mode: sourceFacts.mode,
          executable: sourceFacts.executable === true,
          moveTo: sourceResolved.relPath,
        },
      });
    }
  }

  // Record the durable INTENT operation (F4.5 assembles proposals from
  // these; F6 applies them through the journal).
  const kindByOperation: Record<WriteOperation, string> = {
    create: 'file_create',
    edit: 'file_edit',
    delete: 'file_delete',
    move: 'file_move',
  };
  const authorizedInputIdentity: Record<string, unknown> = {
    kind: 'plan_revision',
    revisionId: authorizationRevision.id,
    revision: authorizationRevision.revision,
    frozenAt: authorizationRevision.frozenAt,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  };
  const operation = recordOperationIntent(
    ctx.app,
    {
      kind: kindByOperation[input.operation],
      runId: ctx.runId,
      projectId: run.projectId,
      // F4 review #9 (P2): bind the intent to the APPROVED revision that
      // authorized it — proposal assembly collects ONLY the intents
      // authorized by the proposal's plan revision (no revision mixing).
      planRevisionId: authorizationRevision.id,
      authorizedInputIdentity,
    },
    { now: ctx.now },
  );
  // The fence resolves the store with the SAME options publication used
  // (ctx.privateDataDir) — the base + proposed identities are verified
  // against the store the bytes were actually published to.
  recordOperationPaths(ctx.app, operation.id, paths, { privateDataDir: ctx.privateDataDir });

  return {
    operation,
    authorization: {
      revisionId: authorizationRevision.id,
      revision: authorizationRevision.revision,
      frozenAt: authorizationRevision.frozenAt,
    },
  };
}

// Re-export the error type for route/orchestration catch sites.
export type { WorkspaceError };
