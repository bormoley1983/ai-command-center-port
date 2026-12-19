/**
 * Proposed-content store (F4.5).
 *
 * Technical specification ("Run and provider contracts", Proposed
 * change record): "content digests and supported metadata for base and
 * proposal ... Keep snapshots in private storage."
 *
 * A write PROPOSAL must survive from intent to application (F6) with
 * its exact bytes: the content the worker proposed is stored
 * CONTENT-ADDRESSD in the app's PRIVATE storage directory
 * (`<privateDataDir>/proposal-content/<sha256>`), never in the
 * database and never in the project workspace. The durable operation
 * record carries the digest (the intended after identity); F6 reads
 * the bytes back from here to apply them.
 *
 * Properties:
 * - Content-addressed: identical content -> identical path; an existing
 *   object is never rewritten (atomic write via temp+rename for new
 *   objects — a crash mid-write leaves the previous object intact).
 * - Private: the directory lives under the app's private data dir
 *   (registration already rejects any project/private-data overlap),
 *   so proposed content is never reachable through a project root.
 * - Fail-closed: an in-memory database (no private dir) without an
 *   explicit override is a typed error — proposals are never stored
 *   anywhere else.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { privateDataDirFor } from './registration.js';
import { privateDataDirectoryError } from './errors.js';

export interface StoredContent {
  /** sha256 hex digest of the stored bytes. */
  digest: string;
  /** Absolute path of the stored object (private storage). */
  path: string;
  /** Size in bytes. */
  size: number;
  /**
   * True when THIS call wrote the object. Content-addressed dedup reuse of an
   * already-present object is false. F6-3 review c03fdf6e P1-2: a caller that
   * publishes inside a SQLite write transaction uses this to compensating-clean
   * the files it created if the transaction later rolls back (the filesystem is
   * not covered by the DB transaction).
   */
  created: boolean;
}

export interface ContentStoreOptions {
  /** Explicit private-data directory override (tests; production derives it). */
  privateDataDir?: string;
}

/**
 * Read stored content by digest (F6-2 S3: the engine resolves planned
 * postimage bytes and re-verifies staged preimages through this). Absence
 * means private storage damage and fails closed inside readProposedContent.
 */
export function readStoredContent(
  app: AppDatabase,
  digest: string,
  options: ContentStoreOptions = {},
): Buffer {
  return readProposedContent({ path: join(proposedContentDir(app, options), digest) });
}

function privateBase(app: AppDatabase, options: ContentStoreOptions): string {
  const base = options.privateDataDir ?? privateDataDirFor(app) ?? undefined;
  if (base === undefined) {
    throw privateDataDirectoryError();
  }
  return base;
}

/** The private content directory for a database (fail-closed without one). */
export function proposedContentDir(app: AppDatabase, options: ContentStoreOptions = {}): string {
  return join(privateBase(app, options), 'proposal-content');
}

/**
 * True when `child` is `parent` or resolves under it (a path-separator
 * boundary — `..` escapes or an absolute child are NOT under the parent).
 * Both inputs must already be canonical (realpath-resolved) so the comparison
 * is not fooled by spelling/casing.
 */
function isUnderCanonical(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Store proposed content (content-addressed, atomic). Returns the
 * digest + path for the intended-after identity document.
 */
export function storeProposedContent(
  app: AppDatabase,
  content: string | Buffer,
  options: ContentStoreOptions = {},
): StoredContent {
  const dir = proposedContentDir(app, options);
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  const path = join(dir, digest);
  // F5-5 slice 5 round-2 (P1 — the reuse race): persist the protection
  // claim BEFORE the object is visible to cleanup — for the write path
  // AND the reuse path (content-addressed dedup never rewrites an
  // existing object, so a reused object's mtime never changes and the
  // grace window alone could not protect it). The claim is REFRESHED on
  // conflict (a reuse signals an active publisher). Cleanup defers
  // actively-claimed digests until registration releases the claim
  // (recordOperationPaths) or the claim ages out of the grace window.
  claimContent(app, digest);
  mkdirSync(dir, { recursive: true });
  // F6-3 review c03fdf6e P1-2: track whether THIS call created the object so a
  // caller inside a write transaction can compensating-clean it on rollback.
  // Computed under the BEGIN IMMEDIATE write lock, so no concurrent publisher
  // can interleave between the check and the write.
  const created = !existsSync(path);
  if (created) {
    // Atomic: write to a unique temp file, then rename into place. A
    // crash mid-write leaves the previous object (or nothing) intact —
    // never a half-written content object.
    const tmp = `${path}.tmp-${randomUUID()}`;
    writeFileSync(tmp, bytes, { flag: 'wx' });
    renameSync(tmp, path);
  }
  return { digest, path, size: bytes.byteLength, created };
}

/**
 * Persist (or refresh) the protection claim for a content digest — the
 * publisher-side half of the reuse-race fix (F5-5 slice 5 round-2). The
 * claim protects the object from cleanup until registration releases it
 * or it ages out of the grace window (the reference check always
 * protects — the claim never un-protects a referenced object).
 */
export function claimContent(app: AppDatabase, digest: string): void {
  const nowIso = new Date().toISOString();
  withWriteTransaction(app, () => {
    app
      .statement(
        `INSERT INTO retention_content_claims (digest, status, created_at, updated_at)
         VALUES (?, 'claimed', ?, ?)
         ON CONFLICT(digest) DO UPDATE SET
           status = 'claimed',
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .run(digest, nowIso, nowIso);
  });
}

/**
 * Read proposed content back (F6's application step). A missing object
 * is an infrastructure error (the digest was recorded at intent time,
 * so its absence means private storage was damaged).
 */
export function readProposedContent(stored: Pick<StoredContent, 'path'>): Buffer {
  return readFileSync(stored.path);
}

/** A validated sha256 hex digest — never an untrusted path component. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface BoundedContentRead {
  /** The read bytes (at most `maxBytes`). */
  bytes: Buffer;
  /** True when the stored object exceeded the bound (only the prefix read). */
  truncated: boolean;
}

/**
 * The shared bounded, handle-based content-store read (extracted from the
 * F5-1 verified-content path — F5-2 review round 2 P2-A/P2-B).
 *
 * - CONTAINMENT: the digest MUST be a validated sha256 hex string — a
 *   semantically invalid identity can never become a path component that
 *   resolves outside the store directory.
 * - GUARDED OPEN (round-3 P2-2): the final component is lstat-checked —
 *   symbolic links / reparse points (node reports Windows junctions as
 *   symlinks) and non-regular files are REFUSED — and the opened handle is
 *   verified against the lstat identity (dev/ino), so a path swap between
 *   the check and the open is refused (no check-then-open race). Reads go
 *   only through the verified handle.
 * - BOUNDED: the object size is stat-checked and at most `maxBytes` are
 *   read through the handle — an oversized object is NEVER fully read
 *   (the prefix is returned with `truncated: true`; the full bytes stay
 *   private for the verified application path).
 * - FAILURES THROW (missing object, missing private directory, invalid
 *   digest, symlink/reparse point, non-regular file, path swap, incomplete
 *   read): the caller decides the marker — this function never delivers
 *   bytes it could not bound and verify.
 *
 * Digest/size/UTF-8 VERIFICATION of the delivered bytes is the caller's
 * step (the reviewer-evidence path verifies with its own typed outcomes;
 * the fix-cycle delivery verifies before serving).
 */
/**
 * The node:fs readSync signature (injectable seam for deterministic
 * short-read testing; the default is the real readSync).
 */
export type ContentReadImpl = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
) => number;

export function readBoundedContentBytes(
  app: AppDatabase,
  digest: string,
  maxBytes: number,
  options: ContentStoreOptions = {},
  // Testability seam: the read implementation (defaults to the real
  // node:fs readSync). Injecting a stub lets the short-read / incomplete-
  // read defensive paths be exercised deterministically (a real regular
  // file never short-reads before EOF, and the loop is capped at the
  // stat-checked size).
  readImpl: ContentReadImpl = readSync,
): BoundedContentRead {
  if (!SHA256_HEX.test(digest)) {
    throw new Error(`content digest is not a sha256 hex string: ${digest.slice(0, 64)}`);
  }
  // Physical containment (F5-2 review round 4 P2): the STORE DIRECTORY
  // (`proposal-content`) must resolve UNDER the canonical private data root.
  // A directory junction/symlink AT the store directory escaping the root is
  // REFUSED BEFORE the leaf is touched (the workspace guard's
  // ancestor-resolution pattern, path-guard.ts:251) — resolving the store
  // directory to its canonical form and opening the leaf THROUGH it keeps a
  // linked store directory from serving out-of-store bytes.
  const base = privateBase(app, options);
  const realBase = realpathSync(base);
  const storeDir = join(base, 'proposal-content');
  let realStore: string;
  try {
    realStore = realpathSync(storeDir);
  } catch {
    throw new Error(`the content store directory is not resolvable: ${storeDir}`);
  }
  if (!isUnderCanonical(realStore, realBase)) {
    throw new Error(
      `the content store directory escapes the private data root (link/junction): ` +
        `${storeDir} -> ${realStore}`,
    );
  }
  const path = join(realStore, digest);
  // Guarded leaf open (F5-2 review round 3 P2-2): the repository's
  // containment pattern (path-guard) applied to the content leaf — lstat the
  // final component and REFUSE symbolic links / reparse points (node reports
  // Windows junctions as symlinks) and non-regular files, THEN open and
  // verify the opened handle against the lstat identity (dev/ino) so a path
  // swap between the two is refused (no check-then-open race). Read only
  // through the verified handle — never reopen the pathname.
  const lstats = lstatSync(path);
  if (lstats.isSymbolicLink()) {
    throw new Error(`content object is a symbolic link / reparse point (refused): ${digest}`);
  }
  if (!lstats.isFile()) {
    throw new Error(`content object is not a regular file (refused): ${digest}`);
  }
  // F6-3 P1-A: open the leaf with O_NOFOLLOW and (on POSIX) O_NONBLOCK so a
  // FIFO / socket / symlink swapped in BETWEEN the lstat above and this open
  // can never block the synchronous event loop (a FIFO open without
  // O_NONBLOCK blocks until a writer appears) or be followed (a symlink open
  // without O_NOFOLLOW resolves through the link). The open fails closed
  // (ELOOP / ENXIO) on such a swap, and the fstat identity check below still
  // refuses a regular-file swap that somehow succeeds. This mirrors the
  // safe-read capture guard (workspace/safe-read.ts). O_NONBLOCK is a no-op
  // on a regular file, so the normal path is unaffected.
  const handle = openSync(
    path,
    constants.O_RDONLY |
      constants.O_NOFOLLOW |
      (process.platform === 'win32' ? 0 : constants.O_NONBLOCK),
  );
  try {
    const stats = fstatSync(handle);
    if (!stats.isFile() || stats.dev !== lstats.dev || stats.ino !== lstats.ino) {
      throw new Error(`content object identity mismatch — path swap refused: ${digest}`);
    }
    const readBytes = Math.min(stats.size, maxBytes);
    const buffer = Buffer.alloc(readBytes);
    let offset = 0;
    while (offset < readBytes) {
      const bytesRead = readImpl(handle, buffer, offset, readBytes - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    if (offset !== readBytes) {
      throw new Error(`the stored content object could not be read completely (digest ${digest})`);
    }
    return { bytes: buffer, truncated: stats.size > maxBytes };
  } finally {
    closeSync(handle);
  }
}

/**
 * Default bound for a verified stored-content read (F6-3 N3): the same
 * 8 MiB ceiling the safe-read capture path uses, so a resolution preview /
 * merge input can never pull an unbounded object into memory.
 */
export const DEFAULT_CONTENT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Verified, bounded read of a proposal-content object by digest (F6-3 N3).
 *
 * Unlike `readStoredContent` (a raw, UNBOUNDED `readFileSync` that joins the
 * caller-supplied digest onto the store path), this reader is the fail-closed
 * path for bytes that are about to be EXPOSED (a conflict-report preview) or
 * FED TO A MERGE:
 * - the digest is validated as a sha256 hex string (never an untrusted path
 *   component that could resolve out of the store);
 * - symbolic links / reparse points and non-regular files are refused and the
 *   opened handle is verified against the lstat identity (no check-then-open
 *   swap race);
 * - the read is bounded to `maxBytes` and an OVERSIZED object is REFUSED (a
 *   truncated prefix is never returned as if it were the whole object);
 * - the delivered bytes are VERIFIED to hash to the recorded digest before
 *   they are returned, so a corrupted or replaced object fails closed instead
 *   of leaking out-of-store / wrong bytes.
 *
 * Any failure (missing object, invalid digest, link/non-regular, path swap,
 * oversized, digest mismatch, incomplete read) THROWS — the caller decides the
 * fail-closed marker (the conflict report maps a throw to a `not-stored` /
 * unavailable side, never to bytes it could not verify).
 */
export function readVerifiedStoredContent(
  app: AppDatabase,
  digest: string,
  options: ContentStoreOptions = {},
  maxBytes: number = DEFAULT_CONTENT_MAX_BYTES,
): Buffer {
  const result = readBoundedContentBytes(app, digest, maxBytes, options);
  if (result.truncated) {
    throw new Error(
      `stored content object exceeds the ${String(maxBytes)}-byte verified-read bound (digest ${digest})`,
    );
  }
  const actual = createHash('sha256').update(result.bytes).digest('hex');
  if (actual !== digest) {
    throw new Error(
      `stored content object does not match its recorded digest (expected ${digest}, found ${actual})`,
    );
  }
  return result.bytes;
}
