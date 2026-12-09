/**
 * Live baseline snapshot (F4.2).
 *
 * Technical specification ("Workspace and command policy"): "Snapshot
 * eligible live files — including unstaged and untracked eligible
 * content — with content hash, file type, executable metadata, and
 * absent-path markers. Capture a baseline of the current live file
 * state. If source files change during capture, retry or fail; do not
 * mix snapshots. Materialize a private detached worktree (or reported
 * private copy) syncing content to the snapshot while preserving the
 * original index and branch, with checkout hooks and external filters
 * disabled and no implicit network operations. Verify the resulting
 * tree before exposing it to the worker."
 *
 * Contract:
 *
 * - CAPTURE walks the eligible live tree (exclusions enforced with the
 *   F2 policy matcher — control directories, generated caches, the
 *   app-private data directory) and records a per-path identity:
 *   sha256 content digest + size + executable metadata for files,
 *   kind for directories, link TARGETS for symlinks (recorded, never
 *   followed), 'absent' markers for expected paths that do not exist
 *   (the plan's not-yet-created paths). Untracked and unstaged content
 *   is included because the walk reads the LIVE tree, not git objects.
 *
 * - RACE POLICY ("retry or fail; do not mix snapshots"): every file is
 *   stat-hashed-stat'd (size/mtime stability across the hash) and the
 *   path set is re-walked after a clean pass; any instability retries
 *   the WHOLE capture (bounded attempts), then fails with a typed 409
 *   — a snapshot never mixes two live states.
 *
 * - MATERIALIZATION targets a caller-owned private directory:
 *   * Git projects get a private DETACHED worktree (`git worktree add
 *     --detach`, hooks disabled via an empty core.hooksPath, LFS/
 *     smudge filters off, no network — worktree add never fetches),
 *     then the snapshot content is synced over it (copy live files,
 *     recreate links, delete checked-out content that is not in the
 *     snapshot). The ORIGINAL repository's index and branch are
 *     untouched (a worktree has its own index; the main repo keeps
 *     its branch).
 *   * Non-Git roots or any worktree failure fall back to a REPORTED
 *     private copy (the result carries `mode` + `gitReason`).
 *   * The materialized tree is VERIFIED (re-hash every file, check
 *     link targets, confirm absent markers) before it is returned —
 *     "Verify the resulting tree before exposing it to the worker".
 *     A verification mismatch is a typed 409 (the live state drifted
 *     between capture and materialization — no partial exposure).
 *
 * - PERSISTENCE reuses the F4.1 durable operation record: a snapshot
 *   is an operation of kind 'snapshot' whose per-path rows carry the
 *   identity documents (operation_paths.before_identity) and whose
 *   completion output carries mode/path/entryCount.
 *
 * - COMPARISON re-captures the live state and diffs it against the
 *   stored snapshot (changed/added/removed) — the staleness basis the
 *   F6 recovery flow builds on.
 *
 * Platform notes: executable metadata is the POSIX mode bits (any exec
 * bit); Windows has no exec bits, so `executable` is false there
 * (documented, not guessed). Symlink materialization uses
 * fs.symlinkSync (Windows may lack the privilege — a failed link
 * materialization fails the whole materialization rather than
 * degrading silently).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { invalidOperationError, snapshotUnstableError, snapshotVerifyError } from './errors.js';
import {
  DEFAULT_EXCLUSIONS,
  isCredentialPath,
  isExcluded,
  type CaseRules,
  type ExclusionRule,
} from './exclusions.js';
import {
  getOperation,
  markOperationCompleted,
  markOperationStarted,
  recordOperationIntent,
  recordOperationPaths,
  type OperationRecord,
} from './operations.js';

// ---------------------------------------------------------------------------
// Identity documents
// ---------------------------------------------------------------------------

/**
 * The per-path identity document (stored as operation_paths
 * before_identity JSON). `kind` is required; the remaining fields are
 * kind-specific.
 */
export interface FileIdentity {
  kind: 'file' | 'directory' | 'link' | 'other' | 'absent';
  /** sha256 hex digest of the content (files only). */
  digest?: string;
  /** Size in bytes (files only). */
  size?: number;
  /** Any POSIX executable bit (files only; false on Windows). */
  executable?: boolean;
  /** Link target (links only — recorded, never followed). */
  target?: string;
}

export interface SnapshotEntry {
  /** Project-root-relative path, forward slashes. */
  relPath: string;
  identity: FileIdentity;
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

export interface CaptureResult {
  entries: SnapshotEntry[];
  capturedAt: string;
  /** Capture attempts used (1 = clean first pass). */
  attempts: number;
}

export interface CaptureDeps {
  /** Bounded whole-capture retries on instability (default 3). */
  maxAttempts?: number;
  /**
   * Expected paths (the plan's referenced paths): any that do not
   * exist live receive an 'absent' identity marker. Present paths are
   * captured normally by the walk.
   */
  expectedPaths?: readonly string[];
  /** Exclusion rules (default: the F2 static policy + private data dir). */
  exclusionRules?: readonly ExclusionRule[];
  /**
   * The volume's case-sensitivity rules for exclusion + credential
   * matching (F4 review P2, gap 7): on a case-insensitive volume the
   * protected/credential names fold case (`.ENV` === `.env`). Default:
   * the platform default (case-insensitive on Windows); orchestration
   * passes the probed volume rules.
   */
  caseSensitive?: boolean;
  /** Injectable clock. */
  now?: () => Date;
  /**
   * Test hook invoked after each entry is captured — used to mutate
   * the tree STRUCTURE mid-capture (add/remove a path) and exercise
   * the path-set stability check.
   */
  onEntryCaptured?: (relPath: string) => void;
  /**
   * Test hook invoked between the stability stat and the content hash
   * of a file — used to mutate a file DURING its hash window and
   * exercise the per-file race policy.
   */
  onBeforeHash?: (relPath: string) => void;
}

function hashFile(absPath: string): { digest: string; size: number } {
  const hash = createHash('sha256');
  const buffer = readFileSync(absPath);
  hash.update(buffer);
  return { digest: hash.digest('hex'), size: buffer.byteLength };
}

interface RawEntry {
  relPath: string;
  identity: FileIdentity;
}

interface WalkOutcome {
  entries: RawEntry[];
  /** A file changed while it was being hashed (size/mtime drift). */
  unstable: boolean;
}

function captureOnce(
  root: string,
  rules: readonly ExclusionRule[],
  caseRules: CaseRules,
  hooks: {
    onEntryCaptured?: (relPath: string) => void;
    onBeforeHash?: (relPath: string) => void;
  } = {},
): WalkOutcome {
  const entries: RawEntry[] = [];
  let unstable = false;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir === '' ? root : join(root, relDir);
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch {
      // A directory that vanished mid-walk: the path-set recheck or
      // the retry policy handles it; treat as unstable.
      unstable = true;
      continue;
    }
    for (const name of names) {
      const relPath = relDir === '' ? name : `${relDir}/${name}`;
      if (isExcluded(relPath, rules, caseRules) || isCredentialPath(relPath, caseRules)) {
        continue;
      }
      const absPath = join(root, relPath);
      let stats;
      try {
        stats = lstatSync(absPath);
      } catch {
        // Vanished between readdir and lstat: unstable (retry decides).
        unstable = true;
        continue;
      }
      if (stats.isSymbolicLink()) {
        let target = '';
        try {
          target = readlinkSync(absPath);
        } catch {
          unstable = true;
          continue;
        }
        entries.push({ relPath, identity: { kind: 'link', target } });
      } else if (stats.isDirectory()) {
        entries.push({ relPath, identity: { kind: 'directory' } });
        stack.push(relPath);
      } else if (stats.isFile()) {
        // Race policy: stat-hash-stat. A size/mtime/kind/exec drift
        // across the hash marks the capture unstable (the whole
        // capture retries). F4 review P2 (gap 6): the comparison
        // covers the COMPLETE supported file identity — kind and
        // executable bit included (a file swapped for a directory or
        // a chmod mid-window is drift too).
        const before = statSync(absPath);
        hooks.onBeforeHash?.(relPath);
        const { digest, size } = hashFile(absPath);
        const after = statSync(absPath);
        if (
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs ||
          !before.isFile() ||
          !after.isFile() ||
          (before.mode & 0o111) !== (after.mode & 0o111)
        ) {
          unstable = true;
        }
        entries.push({
          relPath,
          identity: {
            kind: 'file',
            digest,
            size,
            executable: (stats.mode & 0o111) !== 0,
          },
        });
      } else {
        // FIFOs, sockets, devices: recorded as 'other' (never hashed).
        entries.push({ relPath, identity: { kind: 'other' } });
      }
      hooks.onEntryCaptured?.(relPath);
    }
  }
  return { entries, unstable };
}

/** Path-set recheck: a cheap second walk collecting only relPaths. */
function walkPathSet(
  root: string,
  rules: readonly ExclusionRule[],
  caseRules: CaseRules,
): Set<string> {
  const paths = new Set<string>();
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir === '' ? root : join(root, relDir);
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch {
      continue;
    }
    for (const name of names) {
      const relPath = relDir === '' ? name : `${relDir}/${name}`;
      if (isExcluded(relPath, rules, caseRules) || isCredentialPath(relPath, caseRules)) {
        continue;
      }
      paths.add(relPath);
      try {
        if (lstatSync(join(root, relPath)).isDirectory()) {
          stack.push(relPath);
        }
      } catch {
        continue;
      }
    }
  }
  return paths;
}

/**
 * Capture the eligible live baseline. Retries the WHOLE capture on any
 * instability (bounded), then fails with a typed 409 — a snapshot never
 * mixes two live states ("If source files change during capture, retry
 * or fail; do not mix snapshots").
 */
export function captureBaseline(root: string, deps: CaptureDeps = {}): CaptureResult {
  const maxAttempts = deps.maxAttempts ?? 3;
  const capturedAt = (deps.now?.() ?? new Date()).toISOString();
  // The F2 static exclusion policy (control directories + generated
  // caches). The app-private-data category needs no snapshot rule:
  // registration rejects ANY project/private-data overlap in either
  // direction (registration.ts), so app-private artifacts cannot exist
  // under a registered project root.
  const rules = deps.exclusionRules ?? DEFAULT_EXCLUSIONS;
  // F4 review P2 (gap 7): the volume's case rules for exclusion +
  // credential matching (default: the platform default — case-
  // insensitive on Windows, where `.ENV` === `.env`).
  const caseRules: CaseRules =
    deps.caseSensitive !== undefined ? { caseSensitive: deps.caseSensitive } : {};

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const { entries, unstable } = captureOnce(root, rules, caseRules, {
      ...(deps.onEntryCaptured !== undefined ? { onEntryCaptured: deps.onEntryCaptured } : {}),
      ...(deps.onBeforeHash !== undefined ? { onBeforeHash: deps.onBeforeHash } : {}),
    });
    if (unstable) {
      continue;
    }
    // Path-set stability: the tree must not have gained/lost entries
    // during the hashing pass (a cheap second walk, paths only).
    const settled = walkPathSet(root, rules, caseRules);
    const captured = new Set(entries.map((entry) => entry.relPath));
    const mixed =
      settled.size !== captured.size || [...settled].some((path) => !captured.has(path));
    if (mixed) {
      continue;
    }
    // F4 review P2 (gap 4 + gap 6): the per-file stat-hash-stat only
    // catches a change to the file BEING hashed, and the original
    // re-verification pass re-hashed REGULAR FILES ONLY — a directory
    // replaced by a file (or a file by a directory) at an already-
    // visited path keeps the same NAME (the path-set recheck cannot
    // see it) and a different KIND; the old pass recorded the stale
    // kind. Re-verify the COMPLETE supported identity of every
    // captured entry: kind, size, executable bit and digest (files),
    // kind (directories), link target (links). Any drift means the
    // capture mixed two live states -> retry the WHOLE capture ("do
    // not mix snapshots").
    const drifted = entries.some((entry) => {
      const absPath = join(root, entry.relPath);
      let stats;
      try {
        stats = lstatSync(absPath);
      } catch {
        return true; // vanished since the hash: unstable
      }
      const identity = entry.identity;
      if (identity.kind === 'file') {
        if (!stats.isFile()) {
          return true; // type changed (file -> directory/link/other)
        }
        if (stats.size !== identity.size) {
          return true; // size changed
        }
        if (((stats.mode & 0o111) !== 0) !== (identity.executable ?? false)) {
          return true; // executable bit changed
        }
        try {
          return hashFile(absPath).digest !== identity.digest;
        } catch {
          return true; // unreadable since the hash: unstable
        }
      }
      if (identity.kind === 'directory') {
        return !stats.isDirectory();
      }
      if (identity.kind === 'link') {
        if (!stats.isSymbolicLink()) {
          return true;
        }
        try {
          return readlinkSync(absPath) !== (identity.target ?? '');
        } catch {
          return true;
        }
      }
      // 'other': must still be neither file, directory, nor link.
      return stats.isFile() || stats.isDirectory() || stats.isSymbolicLink();
    });
    if (drifted) {
      continue;
    }
    // Absent markers for expected paths that do not exist live.
    const finalEntries = [...entries];
    for (const expected of deps.expectedPaths ?? []) {
      const normalized = expected.replace(/\\/g, '/');
      // Credential paths are excluded from eligibility entirely — no
      // marker either way (they are never captured, never materialized).
      if (isCredentialPath(normalized, caseRules)) {
        continue;
      }
      if (!captured.has(normalized)) {
        finalEntries.push({ relPath: normalized, identity: { kind: 'absent' } });
      }
    }
    return { entries: finalEntries, capturedAt, attempts: attempt };
  }
  throw snapshotUnstableError(maxAttempts);
}

// ---------------------------------------------------------------------------
// Materialization
// ---------------------------------------------------------------------------

export interface MaterializeOptions {
  /** The caller-owned private target directory (recreated if present). */
  targetDir: string;
  /** Registration-time Git recognition (projects.git_detected). */
  gitDetected: boolean;
  /** Injectable git availability probe (tests). */
  gitAvailable?: boolean;
}

export interface MaterializeResult {
  mode: 'worktree' | 'copy';
  path: string;
  /** Copy fallback: why worktree mode was not used (reported, not silent). */
  gitReason?: string;
  verified: true;
}

/**
 * Minimal, credential-free environment for git operations — mirrors
 * tests/fixtures/harness.ts sanitizedGitEnv (production keeps its own
 * copy; production never imports test code): system keys only, global/
 * system git config neutralized (no hooks/aliases/credential helpers/
 * gpgsign from the user's config), deterministic C-locale output, and
 * a deterministic credential-free identity. Caller GIT_* environment
 * and credential variables NEVER reach these operations.
 *
 * Exported for direct platform-parity testing (the win32 allow-list
 * arm must execute on every platform, not only on Windows).
 */
export function minimalGitEnv(): NodeJS.ProcessEnv {
  const allow = new Set(
    process.platform === 'win32'
      ? [
          'PATH',
          'PATHEXT',
          'SYSTEMROOT',
          'SYSTEMDRIVE',
          'COMSPEC',
          'TEMP',
          'TMP',
          'USERPROFILE',
          'HOMEDRIVE',
          'HOMEPATH',
        ]
      : ['PATH', 'HOME', 'TMPDIR'],
  );
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (allow.has(process.platform === 'win32' ? key.toUpperCase() : key)) {
      env[key] = value;
    }
  }
  const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return {
    ...env,
    GIT_AUTHOR_NAME: 'AI Command Center',
    GIT_AUTHOR_EMAIL: 'acc@example.invalid',
    GIT_COMMITTER_NAME: 'AI Command Center',
    GIT_COMMITTER_EMAIL: 'acc@example.invalid',
    GIT_CONFIG_GLOBAL: nullDevice,
    GIT_CONFIG_SYSTEM: nullDevice,
    GIT_CONFIG_NOSYSTEM: '1',
    LC_ALL: 'C',
  };
}

function gitAvailableCheck(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', env: minimalGitEnv() });
    return true;
  } catch {
    return false;
  }
}

/** Copy one snapshot entry's content from the live tree into the target. */
function syncEntry(root: string, targetDir: string, entry: SnapshotEntry): void {
  const relPath = entry.relPath;
  const target = join(targetDir, relPath);
  if (entry.identity.kind === 'directory') {
    mkdirSync(target, { recursive: true });
    return;
  }
  if (entry.identity.kind === 'file') {
    const live = join(root, relPath);
    if (!existsSync(live)) {
      // The live file vanished after capture: verification (re-hash)
      // will fail the materialization — do NOT fabricate content.
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    cpSync(live, target);
    return;
  }
  if (entry.identity.kind === 'link') {
    mkdirSync(dirname(target), { recursive: true });
    // A failed link materialization fails the WHOLE materialization
    // (never degrade silently — Windows may lack the privilege).
    symlinkSync(entry.identity.target ?? '', target);
    return;
  }
  // 'absent' / 'other': nothing to materialize.
}

/** Remove materialized content that is NOT in the snapshot (extra
 * checked-out files, deleted-live files, excluded content). The
 * worktree's own `.git` pointer file is preserved, and SNAPSHOT paths
 * (including directory entries) are never pruned — a directory the
 * snapshot expects must survive even if it becomes empty here. */
function pruneExtras(targetDir: string, snapshotPaths: Set<string>): void {
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir === '' ? targetDir : join(targetDir, relDir);
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch {
      continue;
    }
    for (const name of names) {
      const relPath = relDir === '' ? name : `${relDir}/${name}`;
      if (relPath === '.git') {
        continue; // the worktree pointer — git worktree metadata
      }
      const absPath = join(targetDir, relPath);
      const stats = lstatSync(absPath);
      if (stats.isDirectory()) {
        stack.push(relPath);
      } else if (!snapshotPaths.has(relPath)) {
        rmSync(absPath, { force: true });
      }
    }
  }
  // Second pass: remove directories that became empty (postfix order
  // via recursion on the remaining structure). Snapshot directories
  // are preserved — the snapshot expects them.
  const pruneEmpty = (relDir: string): void => {
    const absDir = relDir === '' ? targetDir : join(targetDir, relDir);
    let names: string[];
    try {
      names = readdirSync(absDir);
    } catch {
      return;
    }
    for (const name of names) {
      const relPath = relDir === '' ? name : `${relDir}/${name}`;
      const absPath = join(targetDir, relPath);
      if (lstatSync(absPath).isDirectory()) {
        pruneEmpty(relPath);
        if (snapshotPaths.has(relPath)) {
          continue; // the snapshot expects this directory
        }
        try {
          if (readdirSync(absPath).length === 0) {
            rmSync(absPath, { recursive: true, force: true });
          }
        } catch {
          // Raced with another remover: fine.
        }
      }
    }
  };
  pruneEmpty('');
}

/**
 * Verify the materialized tree against the snapshot: re-hash every
 * file, check link targets, confirm absent markers. A mismatch is a
 * typed 409 — the tree is NOT exposed to the worker.
 */
function verifyMaterialized(targetDir: string, entries: SnapshotEntry[]): void {
  for (const entry of entries) {
    const abs = join(targetDir, entry.relPath);
    const identity = entry.identity;
    if (identity.kind === 'absent') {
      if (existsSync(abs)) {
        throw snapshotVerifyError(entry.relPath, 'expected absent but present');
      }
      continue;
    }
    if (identity.kind === 'other') {
      continue; // not verifiable by content; recorded as-is
    }
    let stats;
    try {
      stats = lstatSync(abs);
    } catch {
      throw snapshotVerifyError(entry.relPath, 'missing from the materialized tree');
    }
    if (identity.kind === 'file') {
      if (!stats.isFile()) {
        throw snapshotVerifyError(entry.relPath, 'expected a file');
      }
      // F4 review P2 (gap 6): verify the COMPLETE supported identity —
      // content digest AND size AND executable metadata (the old check
      // verified bytes only; a materialized file with the wrong exec
      // bit or size passed).
      const { digest } = hashFile(abs);
      if (digest !== identity.digest) {
        throw snapshotVerifyError(entry.relPath, 'content digest mismatch');
      }
      if (identity.size !== undefined && stats.size !== identity.size) {
        throw snapshotVerifyError(entry.relPath, 'size mismatch');
      }
      const executableNow = (stats.mode & 0o111) !== 0;
      if (executableNow !== (identity.executable ?? false)) {
        throw snapshotVerifyError(entry.relPath, 'executable metadata mismatch');
      }
    } else if (identity.kind === 'directory') {
      if (!stats.isDirectory()) {
        throw snapshotVerifyError(entry.relPath, 'expected a directory');
      }
    } else if (identity.kind === 'link') {
      if (!stats.isSymbolicLink()) {
        throw snapshotVerifyError(entry.relPath, 'expected a symlink');
      }
      if (readlinkSync(abs) !== (identity.target ?? '')) {
        throw snapshotVerifyError(entry.relPath, 'link target mismatch');
      }
    }
  }
}

/**
 * Materialize the snapshot into the caller-owned private directory:
 * a detached git worktree synced to the snapshot (Git projects, when
 * git is available and the worktree verifies) or a REPORTED private
 * copy. The tree is verified before it is returned.
 */
export function materializeBaseline(
  root: string,
  entries: SnapshotEntry[],
  options: MaterializeOptions,
): MaterializeResult {
  const targetDir = resolve(options.targetDir);
  // The caller owns targetDir: recreate it (a previous materialization
  // must not leak into this one).
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });

  const gitAvailable = options.gitAvailable ?? gitAvailableCheck();
  if (options.gitDetected && gitAvailable) {
    try {
      materializeWorktree(root, entries, targetDir);
      return { mode: 'worktree', path: targetDir, verified: true };
    } catch (error) {
      // Any worktree failure (unborn HEAD, lock, filter, link privilege,
      // verification mismatch) falls back to the REPORTED private copy.
      rmSync(targetDir, { recursive: true, force: true });
      mkdirSync(targetDir, { recursive: true });
      const reason = error instanceof Error ? error.message : String(error);
      const copy = materializeCopy(root, entries, targetDir);
      return { mode: 'copy', path: targetDir, gitReason: reason, ...copy };
    }
  }
  const gitReason = options.gitDetected
    ? 'git executable unavailable'
    : 'project is not a Git repository';
  return { mode: 'copy', path: targetDir, gitReason, ...materializeCopy(root, entries, targetDir) };
}

function materializeCopy(
  root: string,
  entries: SnapshotEntry[],
  targetDir: string,
): { verified: true } {
  for (const entry of entries) {
    syncEntry(root, targetDir, entry);
  }
  verifyMaterialized(targetDir, entries);
  return { verified: true };
}

/**
 * Detached worktree materialization: `git worktree add --detach
 * --no-checkout`. F4 review P1 (gap 2): the service-owned
 * materialization must not run repository-configured external filters.
 * The previous command disabled hooks and LFS filters, but OTHER
 * repository-local filters (bound via .gitattributes and defined in the
 * repo's OWN .git/config — which the global/system config neutralization
 * cannot reach) still smudged during checkout. `--no-checkout` removes
 * the surface entirely: no checkout means no filters run. Nothing is
 * lost — the checkout content was redundant (the snapshot sync below
 * overwrites it and pruning removes the rest). Hooks stay disabled
 * (empty core.hooksPath) and LFS filters off as defense in depth.
 */
function materializeWorktree(root: string, entries: SnapshotEntry[], targetDir: string): void {
  const hooksDir = join(dirname(targetDir), '.acc-empty-hooks');
  mkdirSync(hooksDir, { recursive: true });
  try {
    execFileSync(
      'git',
      [
        '-c',
        `core.hooksPath=${hooksDir}`,
        '-c',
        'filter.lfs.process=',
        '-c',
        'filter.lfs.smudge=',
        '-c',
        'filter.lfs.clean=',
        '-c',
        'core.autocrlf=false',
        'worktree',
        'add',
        '--detach',
        '--no-checkout',
        targetDir,
        'HEAD',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: minimalGitEnv(),
        timeout: 120_000,
      },
    );
  } finally {
    rmSync(hooksDir, { recursive: true, force: true });
  }

  // Sync the snapshot content over the checkout (live files win — they
  // ARE the snapshot's source), prune extras, verify.
  for (const entry of entries) {
    syncEntry(root, targetDir, entry);
  }
  pruneExtras(targetDir, new Set(entries.map((entry) => entry.relPath)));
  verifyMaterialized(targetDir, entries);
}

// ---------------------------------------------------------------------------
// Persistence (reuses the F4.1 durable operation record)
// ---------------------------------------------------------------------------

export interface RecordSnapshotInput {
  runId: number;
  projectId: number;
  reservationId?: number;
  entries: SnapshotEntry[];
  capturedAt: string;
  mode: 'worktree' | 'copy';
  path: string;
  gitReason?: string;
}

/**
 * Persist a captured+materialized snapshot as a durable operation of
 * kind 'snapshot': intent -> paths (identity documents) -> started ->
 * completed, ATOMICALLY in one write transaction (the F4.1 stores
 * compose — the outermost transaction owns BEGIN/COMMIT/ROLLBACK, so a
 * failure anywhere rolls back the whole unit; F4 review P2, gap 10).
 */
export function recordSnapshot(
  app: AppDatabase,
  input: RecordSnapshotInput,
  deps: { now?: () => Date } = {},
): OperationRecord {
  // F4 review P2 (gap 10): the intent used to commit BEFORE the path
  // rows, so a path-recording error stranded an orphaned intent even
  // though recordSnapshot threw. Wrapping the whole flow in the outer
  // write transaction makes it all-or-nothing: any throw rolls back the
  // intent, the paths, and the status transitions together.
  return withWriteTransaction(app, () => {
    const operation = recordOperationIntent(
      app,
      {
        kind: 'snapshot',
        runId: input.runId,
        projectId: input.projectId,
        ...(input.reservationId !== undefined ? { reservationId: input.reservationId } : {}),
        authorizedInputIdentity: { kind: 'baseline_capture', capturedAt: input.capturedAt },
      },
      deps,
    );
    recordOperationPaths(
      app,
      operation.id,
      input.entries.map((entry) => ({
        relPath: entry.relPath,
        beforeIdentity: entry.identity,
      })),
    );
    markOperationStarted(app, operation.id, {
      ownerEvidence: { kind: 'service_instance', pid: process.pid },
    });
    return markOperationCompleted(
      app,
      operation.id,
      {
        output: {
          mode: input.mode,
          path: input.path,
          entryCount: input.entries.length,
          capturedAt: input.capturedAt,
          ...(input.gitReason !== undefined ? { gitReason: input.gitReason } : {}),
        },
        reconciliationStatus: 'verified',
      },
      deps,
    );
  });
}

export interface SnapshotRecord {
  operation: OperationRecord;
  entries: SnapshotEntry[];
}

/** Load a stored snapshot (operation kind must be 'snapshot'). */
export function getSnapshot(app: AppDatabase, operationId: string): SnapshotRecord {
  const operation = getOperation(app, operationId);
  if (operation.kind !== 'snapshot') {
    throw invalidOperationError(
      `operation ${operationId} is kind '${operation.kind}'; snapshots require kind 'snapshot'`,
    );
  }
  const entries: SnapshotEntry[] = [];
  // The operation's path rows carry the identity documents.
  const rows = app
    .statement<{ rel_path: string; before_identity: string | null }>(
      'SELECT rel_path, before_identity FROM operation_paths WHERE operation_id = ? ORDER BY id',
    )
    .all(operationId);
  for (const row of rows) {
    if (row.before_identity === null) {
      continue;
    }
    entries.push({
      relPath: row.rel_path,
      identity: JSON.parse(row.before_identity) as FileIdentity,
    });
  }
  return { operation, entries };
}

// ---------------------------------------------------------------------------
// Comparison (staleness basis)
// ---------------------------------------------------------------------------

export interface SnapshotComparison {
  /** Snapshot paths whose live identity changed. */
  changed: string[];
  /** Live eligible paths the snapshot does not know. */
  added: string[];
  /** Snapshot paths no longer present (or no longer of that kind). */
  removed: string[];
  comparedAt: string;
}

function identitiesEqual(a: FileIdentity, b: FileIdentity): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === 'file') {
    return a.digest === b.digest && a.size === b.size && a.executable === b.executable;
  }
  if (a.kind === 'link') {
    return a.target === b.target;
  }
  return true; // directory/other/absent: kind equality suffices
}

/**
 * Compare the stored snapshot against the current live state: the
 * staleness basis ("Capture a baseline ... Verify the resulting tree"
 * + the F6 recovery flow's "compare the approved snapshot with the
 * live tree"). The live re-capture uses the same race policy.
 */
export function compareSnapshotToLive(
  app: AppDatabase,
  operationId: string,
  root: string,
  deps: {
    now?: () => Date;
    exclusionRules?: readonly ExclusionRule[];
    caseSensitive?: boolean;
  } = {},
): SnapshotComparison {
  const snapshot = getSnapshot(app, operationId);
  const live = captureBaseline(root, {
    ...(deps.exclusionRules !== undefined ? { exclusionRules: deps.exclusionRules } : {}),
    ...(deps.caseSensitive !== undefined ? { caseSensitive: deps.caseSensitive } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });
  const liveByPath = new Map(live.entries.map((entry) => [entry.relPath, entry.identity]));
  const snapshotByPath = new Map(snapshot.entries.map((entry) => [entry.relPath, entry.identity]));

  const changed: string[] = [];
  const removed: string[] = [];
  for (const [relPath, identity] of snapshotByPath) {
    const liveIdentity = liveByPath.get(relPath);
    if (identity.kind === 'absent') {
      // An absent marker records the expectation that the path stays
      // ABSENT. If the live tree now has the path, the expectation is
      // violated — report it as changed. It is NOT "added" (the
      // snapshot already knew the path). Without this, a newly occupied
      // absent-marker path produced an EMPTY diff (F4 review P2, gap 3).
      if (liveIdentity !== undefined) {
        changed.push(relPath);
      }
      continue;
    }
    if (liveIdentity === undefined) {
      removed.push(relPath);
    } else if (!identitiesEqual(identity, liveIdentity)) {
      changed.push(relPath);
    }
  }
  const added: string[] = [];
  for (const relPath of liveByPath.keys()) {
    if (!snapshotByPath.has(relPath)) {
      added.push(relPath);
    }
  }
  return {
    changed: changed.sort(),
    added: added.sort(),
    removed: removed.sort(),
    comparedAt: (deps.now?.() ?? new Date()).toISOString(),
  };
}
