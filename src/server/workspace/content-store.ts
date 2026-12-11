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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { privateDataDirFor } from './registration.js';
import { privateDataDirectoryError } from './errors.js';

export interface StoredContent {
  /** sha256 hex digest of the stored bytes. */
  digest: string;
  /** Absolute path of the stored object (private storage). */
  path: string;
  /** Size in bytes. */
  size: number;
}

export interface ContentStoreOptions {
  /** Explicit private-data directory override (tests; production derives it). */
  privateDataDir?: string;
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
  mkdirSync(dir, { recursive: true });
  if (!existsSync(path)) {
    // Atomic: write to a unique temp file, then rename into place. A
    // crash mid-write leaves the previous object (or nothing) intact —
    // never a half-written content object.
    const tmp = `${path}.tmp-${randomUUID()}`;
    writeFileSync(tmp, bytes, { flag: 'wx' });
    renameSync(tmp, path);
  }
  return { digest, path, size: bytes.byteLength };
}

/**
 * Read proposed content back (F6's application step). A missing object
 * is an infrastructure error (the digest was recorded at intent time,
 * so its absence means private storage was damaged).
 */
export function readProposedContent(stored: Pick<StoredContent, 'path'>): Buffer {
  return readFileSync(stored.path);
}
