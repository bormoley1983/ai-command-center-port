/**
 * Canonical filesystem identity (F2, technical specification "accounts and
 * board": "Register an existing accessible directory using its canonical
 * filesystem identity. Reject duplicates, overlapping registered roots, and
 * aliases of the application's private data directory.").
 *
 * Canonical identity = the absolute, symlink/junction-resolved path returned
 * by `realpathSync`. The F0 capability probe `fs.canonical-identity` proves
 * on the live filesystem that realpath resolves link aliases to the same
 * canonical path; this module builds the registration rules on that fact.
 *
 * Comparison rules:
 * - POSIX: exact string equality after realpath (paths are case-sensitive).
 * - Windows: case-insensitive comparison. The filesystem is
 *   case-insensitive, so `C:\Dev\Foo` and `c:\dev\foo` name the same
 *   directory; realpath returns the on-disk casing, but comparison must not
 *   depend on which spelling a caller typed.
 *
 * Overlap = equality, or one path being a path-COMPONENT-wise prefix of the
 * other (`/a/b` overlaps `/a/b/c` but not `/a/bc` — component boundaries are
 * respected, never raw string prefixes).
 *
 * Platform behaviour is read from `process.platform` at call time so tests
 * can fake the platform (the cross-platform parity rule: never gate
 * coverage-critical behaviour on the host OS).
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** True when path comparison must ignore case (Windows filesystems). */
function caseInsensitive(): boolean {
  return process.platform === 'win32';
}

/**
 * Resolve a user-supplied path to its canonical identity: absolute,
 * symlink/junction-resolved. Throws the underlying filesystem error (e.g.
 * ENOENT) when the path does not exist — callers map errors to the typed
 * workspace error vocabulary.
 */
export function canonicalizePath(input: string): string {
  return realpathSync(resolve(input));
}

/**
 * Normalize a canonical path for comparison (separators + case).
 *
 * Separator normalization is PLATFORM-AWARE (F2 review P3): a backslash
 * is a separator only on Windows. On POSIX a literal backslash is a
 * valid path character, so `a\b` and `a/b` are DISTINCT paths —
 * normalizing backslashes there would compare distinct paths as equal.
 * Case folding stays tied to the platform rule below.
 */
function normalized(path: string, caseSensitive?: boolean): string {
  // `caseSensitive` pins the volume rule explicitly (caller-resolved
  // effective policy, e.g. preflight's guard); undefined keeps the
  // platform default.
  if (caseSensitive ?? !caseInsensitive()) {
    return path;
  }
  return path.replace(/\\/g, '/').toLowerCase();
}

/** Split a normalized path into its components (drops empty segments). */
function components(path: string, caseSensitive?: boolean): string[] {
  return normalized(path, caseSensitive)
    .split('/')
    .filter((part) => part !== '');
}

/**
 * True when `a` and `b` denote the same directory (component-wise equality
 * under the platform's case rules).
 */
export function pathsEqual(a: string, b: string, caseSensitive?: boolean): boolean {
  const ca = components(a, caseSensitive);
  const cb = components(b, caseSensitive);
  if (ca.length !== cb.length) {
    return false;
  }
  return ca.every((part, index) => part === cb[index]);
}

/** True when one path is a component-wise prefix of the other (or equal). */
function isPrefixOrEqual(shorter: string[], longer: string[]): boolean {
  if (shorter.length > longer.length) {
    return false;
  }
  return shorter.every((part, index) => part === longer[index]);
}

/**
 * True when two paths denote the same directory or one CONTAINS the other
 * (the containment case is what makes registering a parent or child of an
 * already-registered root an overlap).
 */
export function pathsOverlap(a: string, b: string, caseSensitive?: boolean): boolean {
  const ca = components(a, caseSensitive);
  const cb = components(b, caseSensitive);
  return isPrefixOrEqual(ca, cb) || isPrefixOrEqual(cb, ca);
}
