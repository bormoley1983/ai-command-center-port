/**
 * F6-3 review finding 1 — guarded, bounded, verified-handle reads of the
 * LIVE workspace bytes.
 *
 * `createResolutionProposal` and `buildConflictReport` must read the
 * current on-disk content of a proposal path WITHOUT trusting a raw
 * `existsSync`/`readFileSync`/`statSync` on a joined path: a proposal path
 * whose file or ancestor was replaced by a symlink could otherwise read
 * outside the project (copying those bytes into a merge proposal or
 * exposing their digest), a FIFO could block the synchronous server, and a
 * large file would be read in full.
 *
 * This helper composes the two established primitives:
 * - the F4.3a workspace path guard (`createPathGuard` / `resolveToolPath`)
 *   for containment and refusal of escapes, ancestor/final symlinks,
 *   reparse points, hard links, special files, protected paths and case
 *   collisions — establishing the target's identity facts (dev/ino) at
 *   resolve time; and
 * - the F6-1 verified-handle capture pattern (preflight `liveIdentity`):
 *   open ONCE with O_NOFOLLOW (+ O_NONBLOCK on POSIX so a substituted FIFO
 *   cannot block), fstat the handle, verify its dev/ino against the
 *   guard-resolved facts (a swap between resolve and capture fails closed),
 *   enforce a pre-read size bound, and read through the fd.
 *
 * Every unsafe, swapped, oversized or unreadable outcome is a TYPED
 * fail-closed result — the caller never receives unverified bytes and never
 * blocks on a special file.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { PathGuard } from './path-guard.js';
import { resolveToolPath } from './path-guard.js';

/**
 * Pre-read size bound (bytes). A live file above this bound is REFUSED
 * before any bytes are read (its size is established by the handle's
 * fstat), so a large or growing file can never be loaded in full by the
 * synchronous server. Mirrors the F5-1 delivery-bound discipline.
 */
export const LIVE_READ_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The typed live-capture outcome. Exactly one status per call:
 * - `ok`: bytes captured and verified through the handle;
 * - `absent`: the guard resolved the target as not existing (a create
 *   target) — NO bytes, a benign absent state;
 * - `refused`: a guard refusal (escape, ancestor/final link, reparse,
 *   hard link, special file, protected path, case collision, not-a-file);
 * - `too-large`: the target exceeds the pre-read bound (refused BEFORE read);
 * - `identity-race`: the handle's dev/ino differs from the guard-resolved
 *   facts, or the guard observed an existing target that is gone at capture
 *   (a swap/removal between resolve and capture) — fail closed;
 * - `uncapturable`: any other open/read failure (fail closed).
 */
export type LiveCapture =
  | { status: 'ok'; bytes: Buffer; digest: string; size: number; executable: boolean }
  | { status: 'absent' }
  | { status: 'refused'; reason: string }
  | { status: 'too-large'; size: number }
  | { status: 'identity-race' }
  | { status: 'uncapturable'; reason: string };

function errnoCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? ((error as { code?: unknown }).code as string | undefined)
    : undefined;
}

/**
 * Capture the live content of `relPath` under `guard` through a verified,
 * bounded handle. Never throws for a filesystem condition — every outcome
 * is a typed `LiveCapture`. `options.maxBytes` overrides the default bound.
 */
export function captureLiveFile(
  guard: PathGuard,
  relPath: string,
  options: { maxBytes?: number } = {},
): LiveCapture {
  const maxBytes = options.maxBytes ?? LIVE_READ_MAX_BYTES;

  // 1. Guard resolve: containment + identity facts. Refuses escapes,
  //    ancestor/final links, reparse points, hard links, special files,
  //    protected paths and case collisions BEFORE any bytes are touched.
  const resolved = resolveToolPath(guard, relPath);
  if (!resolved.ok) {
    return { status: 'refused', reason: resolved.detail };
  }
  if (!resolved.exists) {
    // The guard resolved the target as absent (a create target). Benign.
    return { status: 'absent' };
  }
  if (!resolved.isFile) {
    // A directory (or other non-file) at the target is not readable content.
    return { status: 'refused', reason: `path is not a regular file: ${relPath}` };
  }

  // 2. Verified-handle capture: open ONCE, fstat, verify identity against
  //    the guard-resolved facts, enforce the bound, read through the fd.
  let fd: number | null = null;
  try {
    // O_NONBLOCK (F6-1 round-9): on POSIX a FIFO substituted for the final
    // path AFTER the guard walk would otherwise block a plain O_RDONLY open
    // indefinitely waiting for a writer (O_NOFOLLOW does not prevent this),
    // hanging the synchronous server. With O_NONBLOCK the open returns
    // immediately and the fstat below refuses the special file. Windows has
    // no FIFOs and ignores the flag for regular files, so it is POSIX-only.
    fd = openSync(
      resolved.absPath,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        (process.platform === 'win32' ? 0 : constants.O_NONBLOCK),
    );
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      // Not a regular file at capture (swapped for a special file/link):
      // fail closed, never read through it.
      return { status: 'refused', reason: `path is not a regular file at capture: ${relPath}` };
    }
    if (
      resolved.dev !== undefined &&
      resolved.ino !== undefined &&
      (stats.dev !== resolved.dev || stats.ino !== resolved.ino)
    ) {
      // The target was replaced between guard resolution and capture
      // (replace-by-rename / symlink swap): fail closed instead of reading
      // through the swapped object.
      return { status: 'identity-race' };
    }
    if (stats.size > maxBytes) {
      // Refused BEFORE reading: a large or growing file is never loaded in
      // full by the synchronous server.
      return { status: 'too-large', size: stats.size };
    }
    // F6-3 N4: BOUNDED read through the verified handle. Node's
    // readFileSync(fd) consumes to EOF (the `length` option is ignored for
    // descriptor reads), so a file GROWN by another process after the fstat
    // above would still be read in full — past the bound — and the reported
    // size would not match the bytes actually hashed. Read through the
    // descriptor with an explicit readSync loop capped at `stats.size + 1`
    // bytes (one sentinel byte past the fstat snapshot; the pre-read check
    // above guarantees stats.size <= maxBytes, so the read can never exceed
    // maxBytes + 1 regardless of growth). The sentinel detects any growth,
    // and the read length is re-checked against the fstat snapshot so an
    // object that changed between fstat and read (grew or shrank) fails
    // closed instead of returning a capture whose size/metadata do not
    // describe the hashed bytes.
    const buffer = Buffer.allocUnsafe(stats.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
      if (chunk === 0) {
        // EOF: the object stopped at (or shrank below) the fstat snapshot.
        break;
      }
      bytesRead += chunk;
    }
    const bytes = bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
    if (bytesRead > maxBytes) {
      // The file grew past the bound after fstat (the sentinel byte is
      // present): refuse rather than expose an over-bound capture.
      return { status: 'too-large', size: bytesRead };
    }
    if (bytesRead !== stats.size) {
      // The object changed between fstat and read (grew or shrank within the
      // bound): the size/metadata no longer describe the captured bytes, so
      // fail closed rather than return an inconsistent capture.
      return { status: 'identity-race' };
    }
    return {
      status: 'ok',
      bytes,
      digest: createHash('sha256').update(bytes).digest('hex'),
      size: stats.size,
      executable: (stats.mode & 0o111) !== 0,
    };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') {
      // The guard observed an EXISTING target, but the pathname is gone at
      // capture: the object changed (or an ancestor was swapped) between
      // resolution and capture. Fail closed — never accept an observed
      // replacement/removal as a benign absent state.
      return { status: 'identity-race' };
    }
    if (code === 'ELOOP' || code === 'EPERM') {
      // Symlink substitution (O_NOFOLLOW) or platform refusal: fail closed.
      return { status: 'refused', reason: `symlink substitution or platform refusal: ${relPath}` };
    }
    // Any other open/read failure: fail closed as uncapturable.
    return {
      status: 'uncapturable',
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best effort close */
      }
    }
  }
}
