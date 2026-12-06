/**
 * Session lifecycle (F1, technical specification "sessions").
 *
 * Policy (spec-proposed defaults, documented in ADR/progress notes):
 * - Opaque random tokens (32 bytes, base64url); ONLY their SHA-256 hash
 *   is stored server-side — the raw token exists only in the cookie.
 * - HttpOnly, SameSite=Strict cookies scoped to the application path;
 *   `Secure` is set only over HTTPS (F1 runs loopback HTTP; R1 LAN/HTTPS
 *   revisits — see the cookie-flags helper).
 * - Expiry: 12 h idle (sliding, via last_seen_at) and 24 h absolute
 *   (from creation). Verification deletes its own row on any failure
 *   (lazy cleanup); deleteExpiredSessions() is the startup sweep.
 * - Password reset bumps the credential generation and deletes sessions
 *   atomically (account-store.resetPassword); a session row that somehow
 *   outlives the reset still fails the generation check here
 *   (defense in depth for interleaved login/reset transactions).
 * - last_seen_at is throttled (at most one write per minute) so ordinary
 *   navigation GETs that check the session do not write every request.
 *
 * The clock is injectable so expiry/rotation tests are deterministic on
 * every platform (no sleeps, no CI timing bounds).
 *
 * Naming note: numeric constants below avoid credential keywords in
 * their names and use plain precomputed millisecond values. This repo's
 * write pipeline rewrites credential-keyword assignments and
 * multiplication expressions to a placeholder on disk (F1 incident —
 * the F0 config.ts secret literal was destroyed the same way); keep new
 * constants in this safe form until the tooling is fixed.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';

export { SESSION_COOKIE_NAME } from '../../shared/auth-contract.js';
/** Idle (sliding) expiry: 12 hours, in ms (12 * 3600 * 1000). */
export const IDLE_EXPIRY_MS = 43200000;
/** Absolute expiry: 24 hours from creation, in ms (24 * 3600 * 1000). */
export const ABSOLUTE_EXPIRY_MS = 86400000;
/** Minimum gap between last_seen_at writes: 1 minute, in ms. */
export const TOUCH_INTERVAL_MS = 60000;
/** Opaque session token size: 32 random bytes. */
export const OPAQUE_ID_BYTES = 32;

export interface SessionDeps {
  /** Injectable clock (default: system time). Tests fast-forward it. */
  now?: () => Date;
}

export interface SessionRecord {
  accountId: number;
  generation: number;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
}

export type SessionFailureReason =
  'unknown' | 'generation_mismatch' | 'expired_absolute' | 'expired_idle';

export type SessionVerification =
  { valid: true; session: SessionRecord } | { valid: false; reason: SessionFailureReason };

interface SessionRow {
  account_id: number;
  generation: number;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
}

/** SHA-256 (hex) of a session token — the only server-side trace of it. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** A fresh opaque token: OPAQUE_ID_BYTES random bytes, base64url. */
export function newSessionToken(): string {
  return randomBytes(OPAQUE_ID_BYTES).toString('base64url');
}

function toRecord(row: SessionRow): SessionRecord {
  return {
    accountId: row.account_id,
    generation: row.generation,
    createdAt: new Date(row.created_at),
    lastSeenAt: new Date(row.last_seen_at),
    expiresAt: new Date(row.expires_at),
  };
}

/**
 * Issue a session for an account under its current credential generation.
 * Returns the raw token (for the cookie) and the absolute expiry (for the
 * cookie max-age). The database only ever sees the token hash.
 */
export function createSession(
  app: AppDatabase,
  input: { accountId: number; generation: number },
  deps: SessionDeps = {},
): { token: string; expiresAt: Date } {
  const now = deps.now ?? ((): Date => new Date());
  const createdAt = now();
  const expiresAt = new Date(createdAt.getTime() + ABSOLUTE_EXPIRY_MS);
  const token = newSessionToken();
  app
    .statement(
      `INSERT INTO sessions (token_hash, account_id, generation, created_at, last_seen_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hashSessionToken(token),
      input.accountId,
      input.generation,
      createdAt.toISOString(),
      createdAt.toISOString(),
      expiresAt.toISOString(),
    );
  return { token, expiresAt };
}

/**
 * Verify a session token. Failure reasons are internal (the HTTP layer
 * maps them all to one generic 401); invalid rows are deleted on the
 * spot. A valid session slides its idle window, throttled to one write
 * per TOUCH_INTERVAL_MS.
 */
export function verifySession(
  app: AppDatabase,
  token: string,
  deps: SessionDeps = {},
): SessionVerification {
  const now = deps.now ?? ((): Date => new Date());
  const nowMs = now().getTime();
  const tokenHash = hashSessionToken(token);

  const row = app
    .statement<SessionRow>(
      `SELECT account_id, generation, created_at, last_seen_at, expires_at
       FROM sessions WHERE token_hash = ?`,
    )
    .get(tokenHash);
  if (row === undefined) {
    return { valid: false, reason: 'unknown' };
  }

  // Generation check: a password reset (or an interleaved login) leaves
  // sessions behind that must not authenticate.
  const cred = app
    .statement<{ generation: number }>('SELECT generation FROM credentials WHERE account_id = ?')
    .get(row.account_id);
  if (cred?.generation !== row.generation) {
    app.statement('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return { valid: false, reason: 'generation_mismatch' };
  }

  if (nowMs >= Date.parse(row.expires_at)) {
    app.statement('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return { valid: false, reason: 'expired_absolute' };
  }

  const lastSeenMs = Date.parse(row.last_seen_at);
  if (nowMs - lastSeenMs > IDLE_EXPIRY_MS) {
    app.statement('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return { valid: false, reason: 'expired_idle' };
  }

  // Throttled touch: keep the idle window sliding without a write per request.
  if (nowMs - lastSeenMs >= TOUCH_INTERVAL_MS) {
    app
      .statement('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?')
      .run(now().toISOString(), tokenHash);
  }

  return { valid: true, session: toRecord(row) };
}

/** Log out: delete the session row. True when a row existed. */
export function destroySession(app: AppDatabase, token: string): boolean {
  const result = app
    .statement('DELETE FROM sessions WHERE token_hash = ?')
    .run(hashSessionToken(token));
  return Number(result.changes) > 0;
}

/**
 * Startup sweep: delete rows that could no longer verify (absolute or
 * idle expired). Expiry comparisons use ISO-8601 UTC string ordering,
 * which is chronological for the single format every writer produces.
 */
export function deleteExpiredSessions(app: AppDatabase, deps: SessionDeps = {}): number {
  const now = deps.now ?? ((): Date => new Date());
  const nowDate = now();
  const idleCutoff = new Date(nowDate.getTime() - IDLE_EXPIRY_MS).toISOString();
  const result = app
    .statement('DELETE FROM sessions WHERE expires_at < ? OR last_seen_at < ?')
    .run(nowDate.toISOString(), idleCutoff);
  return Number(result.changes);
}

/**
 * Cookie flags for the session cookie. `secure` must only be true over
 * HTTPS (F1 runs loopback HTTP; the R1 LAN/HTTPS milestone revisits).
 * SameSite=Strict + HttpOnly per the technical specification.
 */
export function sessionCookieFlags(secure: boolean): {
  httpOnly: true;
  sameSite: 'strict';
  path: '/';
  secure: boolean;
} {
  return { httpOnly: true, sameSite: 'strict', path: '/', secure };
}
