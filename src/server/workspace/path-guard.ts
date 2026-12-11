/**
 * Workspace path identity guard (F4.3a — the M0-05 security core).
 *
 * Technical specification ("Workspace and command policy"): "Require
 * handle-backed containment checks or equivalent demonstrated protection
 * for ancestors and final targets. Cover Windows drive changes, device
 * paths, alternate streams, reserved names and case collisions, as well
 * as POSIX case-sensitive paths. If safe mutation cannot be established,
 * block that operation." + M0-05: "Operations with unverifiable path
 * identity pause or fail before mutation."
 *
 * The guard RESOLVES a tool-supplied relative path against a workspace
 * root and establishes its identity facts BEFORE any operation touches
 * the filesystem. It never mutates anything — refusals are the "fail
 * before mutation" half of M0-05; the tool layer maps refusals to typed
 * errors (400 shape / 403 identity-security).
 *
 * Handle-backed equivalence: true handle-backed checks (opening ancestor
 * handles and verifying through them) are OS-specific; the spec allows
 * "or equivalent demonstrated protection". The equivalent implemented
 * here: a component-wise walk that REALPATH-RESOLVES every existing
 * ancestor and re-checks containment against the canonical root — an
 * ancestor symlink/junction swap resolves OUTSIDE the canonical root
 * and is refused ('link-swap') before the final target is touched. The
 * F0 `fs.canonical-identity` probe demonstrates alias resolution on the
 * live filesystem (the "demonstrated" half).
 *
 * Refusal vocabulary (PathRefusalReason):
 * - shape (400-class): empty, absolute (drive change), device-path
 *   (UNC / \\.\ namespace), alternate-stream (Windows ADS),
 *   reserved-name (Windows CON/PRN/AUX/NUL/COM1-9/LPT1-9),
 *   traversal (..),
 *   not-found (mustExist), case-collision.
 * - identity/security (403-class): protected-path (exclusion components
 *   — control directories, generated caches), link-swap (ancestor
 *   resolves outside the canonical root), outside-root (final target
 *   resolves outside), symlink, reparse-point, hard-link (multiply
 *   linked file — nlink > 1), special-file (FIFO/socket/device).
 *
 * The guard is root-agnostic: it protects whatever root it is given
 * (the live project root OR a materialized worktree/copy — the worker
 * operates in the materialized workspace). Private-data protection is
 * a REGISTRATION + SNAPSHOT concern (registration rejects any
 * project/private-data overlap; snapshots exclude app-private
 * artifacts) — a materialized workspace legitimately lives inside app
 * private storage, so the guard must NOT refuse its own root.
 */
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_EXCLUSIONS, isExcluded, type ExclusionRule } from './exclusions.js';
import { pathsEqual } from './identity.js';

export type PathRefusalReason =
  // --- shape (400-class) ---
  | 'empty'
  | 'absolute'
  | 'device-path'
  | 'alternate-stream'
  | 'reserved-name'
  | 'traversal'
  | 'not-found'
  | 'case-collision'
  // --- identity / security (403-class) ---
  | 'protected-path'
  | 'link-swap'
  | 'outside-root'
  | 'symlink'
  | 'reparse-point'
  | 'hard-link'
  | 'special-file'
  | 'identity-race';

export interface PathGuard {
  /** Canonical (realpath-resolved) workspace root. */
  root: string;
  /** True when the filesystem distinguishes case (POSIX). */
  caseSensitive: boolean;
  /** Exclusion policy enforced as protected components. */
  exclusionRules: readonly ExclusionRule[];
}

export interface PathGuardOptions {
  /** Override the platform case-sensitivity default (tests / probes). */
  caseSensitive?: boolean;
  /** Override the exclusion policy (tests). */
  exclusionRules?: readonly ExclusionRule[];
}

export interface ResolvedToolPath {
  ok: true;
  /** Canonical absolute path (realpath when it exists; root-joined when not). */
  absPath: string;
  /** Normalized project-root-relative path (forward slashes). */
  relPath: string;
  exists: boolean;
  isFile: boolean;
  isDirectory: boolean;
  /** Link count (files — multiply linked files are refused). */
  nlink?: number;
  /** Mode bits (for the operation record; apply preserves supported bits). */
  mode?: number;
  /** Size in bytes (files). */
  size?: number;
  /**
   * Device + inode identity of the verified target (existing files and
   * directories). Callers MUST verify an opened handle against these
   * facts before reading through it (F4 review #4, P1): the guard
   * establishes identity facts at resolve time; the caller must not
   * merely REOPEN the pathname afterwards — a concurrent replacement
   * could swap the target between verification and access. Handle-
   * relative access (open once, verify the fd's identity, operate
   * through the fd) is the protection; where it is unavailable the
   * operation fails closed.
   */
  dev?: number;
  ino?: number;
}

export interface PathRefusal {
  ok: false;
  reason: PathRefusalReason;
  detail: string;
}

export type ResolveToolPathResult = ResolvedToolPath | PathRefusal;

/** Windows reserved names (case-insensitive, extension-insensitive). */
const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

/** True when the platform's filesystems are case-insensitive. */
function platformCaseSensitive(): boolean {
  return process.platform !== 'win32';
}

/**
 * Build a guard for a workspace root. The root is canonicalized
 * (realpath) at construction — the containment basis for every
 * resolution.
 */
export function createPathGuard(root: string, options: PathGuardOptions = {}): PathGuard {
  return {
    root: realpathSync(root),
    caseSensitive: options.caseSensitive ?? platformCaseSensitive(),
    exclusionRules: options.exclusionRules ?? DEFAULT_EXCLUSIONS,
  };
}

function refusal(reason: PathRefusalReason, detail: string): PathRefusal {
  return { ok: false, reason, detail };
}

/** Normalized components of a path (forward slashes, case per platform). */
function normalizedComponents(path: string, caseSensitive: boolean): string[] {
  const unified = path.replace(/\\/g, '/');
  const parts = unified.split('/').filter((part) => part !== '' && part !== '.');
  return caseSensitive ? parts : parts.map((part) => part.toLowerCase());
}

/** True when `path` is the root or lies under it (component-wise). */
function isUnderRoot(root: string, path: string, caseSensitive: boolean): boolean {
  if (pathsEqual(root, path)) {
    return true;
  }
  const rootParts = normalizedComponents(root, caseSensitive);
  const pathParts = normalizedComponents(path, caseSensitive);
  if (rootParts.length > pathParts.length) {
    return false;
  }
  return rootParts.every((part, index) => part === pathParts[index]);
}

/** Strip a trailing extension for reserved-name checks ('CON.txt' -> 'CON'). */
function nameWithoutExtension(component: string): string {
  const dot = component.lastIndexOf('.');
  return dot <= 0 ? component : component.slice(0, dot);
}

/**
 * Resolve a tool-supplied relative path against the guard's root and
 * establish its identity facts. Refusals are returned as results (the
 * tool layer maps them to typed errors); nothing is mutated.
 */
export function resolveToolPath(
  guard: PathGuard,
  relPath: string,
  options: { mustExist?: boolean } = {},
): ResolveToolPathResult {
  // --- shape checks (pure string, before any filesystem access) -------
  const trimmed = relPath.trim();
  if (trimmed === '') {
    return refusal('empty', 'path must not be empty');
  }
  // Device/UNC namespace BEFORE the leading-slash absolute check
  // ('//./host/share' starts with '/' but is a device path, not an
  // absolute local path).
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return refusal(
      'device-path',
      `UNC/device paths (including the \\\\.\\ device namespace) are refused: ${relPath}`,
    );
  }
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/')) {
    return refusal('absolute', `absolute paths and drive changes are refused: ${relPath}`);
  }
  const isWindows = process.platform === 'win32';
  const parts = trimmed.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) {
    return refusal('empty', 'path must not be empty');
  }
  for (const part of parts) {
    if (part === '..') {
      return refusal('traversal', `parent traversal is refused: ${relPath}`);
    }
    if (isWindows && part.includes(':')) {
      return refusal('alternate-stream', `alternate data streams are refused: ${relPath}`);
    }
    if (isWindows && WINDOWS_RESERVED_NAMES.has(nameWithoutExtension(part).toUpperCase())) {
      return refusal('reserved-name', `reserved device name is refused: ${relPath}`);
    }
  }

  // --- protected components (exclusion policy) --------------------------
  const normalizedRel = parts.join('/');
  if (isExcluded(normalizedRel, guard.exclusionRules, { caseSensitive: guard.caseSensitive })) {
    return refusal('protected-path', `path contains an excluded (protected) component: ${relPath}`);
  }

  // --- containment walk (handle-backed equivalent) ----------------------
  // Resolve every EXISTING ANCESTOR against the canonical root; an
  // ancestor that realpath-resolves outside the root is a link swap and
  // is refused BEFORE the final target is touched. The FINAL component
  // is deliberately NOT walked: it must reach the kind checks below as
  // itself (a final symlink/reparse is refused even when its target is
  // inside the root). `current` ends at the deepest existing resolved
  // ancestor.
  let current = guard.root;
  // When the walk breaks at a MISSING ancestor, every component from
  // that point on is "remaining" (they live under the missing ancestor);
  // when it completes, only the final component remains.
  let remainingIndex = parts.length - 1;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const candidate = join(current, parts[index]!);
    if (!existsSync(candidate)) {
      remainingIndex = index;
      break;
    }
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      return refusal('outside-root', `ancestor could not be resolved: ${candidate}`);
    }
    if (!isUnderRoot(guard.root, real, guard.caseSensitive)) {
      return refusal(
        'link-swap',
        `ancestor resolves outside the workspace root (link/junction swap): ${candidate} -> ${real}`,
      );
    }
    current = real;
  }
  // The final candidate is built from the LAST RESOLVED ancestor plus
  // every remaining component: every ancestor below `current` is
  // canonical, so a difference between realpath(final) and final can
  // only come from the FINAL component itself (a link/reparse node) —
  // never from ancestor spelling.
  const finalCandidate = join(current, ...parts.slice(remainingIndex));

  // --- case collisions (case-insensitive filesystems) -------------------
  if (!guard.caseSensitive) {
    const parent = dirname(finalCandidate);
    const finalName = parts[parts.length - 1]!;
    if (existsSync(parent)) {
      let entries: string[];
      try {
        entries = readdirSync(parent);
      } catch {
        entries = [];
      }
      const lowerFinal = finalName.toLowerCase();
      for (const entry of entries) {
        if (entry !== finalName && entry.toLowerCase() === lowerFinal) {
          return refusal(
            'case-collision',
            `case-insensitive collision with existing entry '${entry}': ${relPath}`,
          );
        }
      }
    }
  }

  // --- final target identity ---------------------------------------------
  let stats;
  try {
    stats = lstatSync(finalCandidate);
  } catch {
    if (options.mustExist === true) {
      return refusal('not-found', `path does not exist: ${relPath}`);
    }
    return {
      ok: true,
      absPath: finalCandidate,
      relPath: normalizedRel,
      exists: false,
      isFile: false,
      isDirectory: false,
    };
  }

  if (stats.isSymbolicLink()) {
    // Symlinks (node reports Windows junctions as symbolic links too)
    // are refused as operation targets.
    return refusal(
      'symlink',
      `symbolic links / reparse points are refused as operation targets: ${relPath}`,
    );
  }
  if (stats.isFile() && stats.nlink > 1) {
    return refusal(
      'hard-link',
      `multiply linked files are refused (nlink ${String(stats.nlink)}): ${relPath}`,
    );
  }
  if (!stats.isFile() && !stats.isDirectory()) {
    return refusal('special-file', `special files (FIFO/socket/device) are refused: ${relPath}`);
  }

  // Final-component link/reparse detection (belt-and-suspenders): with
  // canonical ancestors, realpath(final) differing from final (beyond
  // the platform's case rules) means the FINAL component resolved
  // through a link/reparse node node did not flag as a symlink.
  let realFinal: string;
  try {
    realFinal = realpathSync(finalCandidate);
  } catch {
    return refusal('outside-root', `final target could not be resolved: ${finalCandidate}`);
  }
  if (!pathsEqual(finalCandidate, realFinal)) {
    return refusal(
      'reparse-point',
      `final target resolves through a link/reparse node: ${finalCandidate} -> ${realFinal}`,
    );
  }
  if (!isUnderRoot(guard.root, realFinal, guard.caseSensitive)) {
    return refusal(
      'outside-root',
      `final target resolves outside the workspace root: ${finalCandidate} -> ${realFinal}`,
    );
  }

  const facts = stats.isFile() ? statSync(finalCandidate) : stats;
  // Identity facts for handle-verified access (F4 review #4, P1): the
  // caller verifies an opened handle against these before reading
  // through it — never reopen the pathname after verification.
  return {
    ok: true,
    absPath: realFinal,
    relPath: normalizedRel,
    exists: true,
    isFile: stats.isFile(),
    isDirectory: stats.isDirectory(),
    ...(stats.isFile() ? { nlink: stats.nlink, size: facts.size } : {}),
    ...(stats.isFile() || stats.isDirectory() ? { dev: stats.dev, ino: stats.ino } : {}),
    mode: stats.mode,
  };
}
