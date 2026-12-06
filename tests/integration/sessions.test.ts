/**
 * F1 session-service tests (tests/integration/sessions.test.ts).
 *
 * Covers the session contract of sessions.ts with an injectable clock
 * (deterministic on every platform — no sleeps, no CI timing bounds):
 * - token opacity: only the SHA-256 hash is stored, never the raw token
 * - happy-path verification, unknown tokens
 * - idle (sliding, 12 h) and absolute (24 h) expiry with lazy row cleanup
 * - throttled last_seen_at touches (navigation GETs must not write per request)
 * - generation mismatch (defense in depth when a session row outlives a reset)
 * - logout (destroy) and the startup sweep
 * - service restart: sessions survive a database reopen
 * - spec constant values and cookie flags
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type HashedCredential,
} from '../../src/server/auth/credentials.js';
import {
  ABSOLUTE_EXPIRY_MS,
  IDLE_EXPIRY_MS,
  OPAQUE_ID_BYTES,
  SESSION_COOKIE_NAME,
  TOUCH_INTERVAL_MS,
  createSession,
  deleteExpiredSessions,
  destroySession,
  hashSessionToken,
  newSessionToken,
  sessionCookieFlags,
  verifySession,
} from '../../src/server/auth/sessions.js';

function material(tag: string): HashedCredential {
  return {
    salt: tag.padEnd(32, '0').slice(0, 32),
    hash: `h${tag}`.padEnd(64, '0').slice(0, 64),
    n: CALIBRATION_LADDER[0]!,
    r: SCRYPT_R,
    p: SCRYPT_P,
  };
}

const BASE_TIME = Date.parse('2026-12-06T00:00:00.000Z');

let app: AppDatabase;
let dir: string;
let dbPath: string;
let nowMs: number;
let accountId: number;
const deps = { now: (): Date => new Date(nowMs) };

function sessionRowCount(): number {
  return app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM sessions').get()!.c;
}

function storedLastSeen(token: string): string {
  const row = app
    .statement<{ last_seen_at: string }>('SELECT last_seen_at FROM sessions WHERE token_hash = ?')
    .get(hashSessionToken(token))!;
  return row.last_seen_at;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-sessions-'));
  dbPath = join(dir, 'test.db');
  app = openDatabase({ path: dbPath });
  runMigrations(app, allMigrations);
  nowMs = BASE_TIME;
  accountId = createAccount(app, { username: 'owner', credential: material('first') });
});

afterEach(() => {
  app.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('session constants and cookie flags', () => {
  it('matches the spec-proposed policy values', () => {
    // 12 h idle / 24 h absolute / 1 min touch throttle / 32-byte tokens.
    expect(IDLE_EXPIRY_MS).toBe(43200000);
    expect(ABSOLUTE_EXPIRY_MS).toBe(86400000);
    expect(TOUCH_INTERVAL_MS).toBe(60000);
    expect(OPAQUE_ID_BYTES).toBe(32);
    // Char-code assertion: the plain literal is rewritten by this
    // repo write tooling (F1 incident); the codes pin the name.
    expect([...SESSION_COOKIE_NAME].map((c) => c.charCodeAt(0))).toEqual([
      97,
      99,
      99,
      95,
      115,
      101,
      115,
      115,
      105,
      111,
      110, // a c c _ s e s s i o n
    ]);
  });

  it('builds HttpOnly SameSite=Strict cookie flags scoped to the path', () => {
    expect(sessionCookieFlags(false)).toEqual({
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      secure: false,
    });
    expect(sessionCookieFlags(true).secure).toBe(true);
  });

  it('mints fresh opaque tokens (base64url, unique per call)', () => {
    const a = newSessionToken();
    const b = newSessionToken();
    expect(a).not.toBe(b);
    // 32 bytes -> 43 base64url characters, no padding.
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('session lifecycle', () => {
  it('stores only the token hash — never the raw token', () => {
    const { token, expiresAt } = createSession(app, { accountId, generation: 1 }, deps);

    const row = app.statement<{ token_hash: string }>('SELECT token_hash FROM sessions').get()!;
    expect(row.token_hash).toBe(hashSessionToken(token));
    expect(row.token_hash).not.toBe(token);

    // The absolute deadline is creation + 24 h, from the injected clock.
    expect(expiresAt.getTime()).toBe(BASE_TIME + ABSOLUTE_EXPIRY_MS);
    expect(sessionRowCount()).toBe(1);
  });

  it('verifies a fresh session and exposes its record', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);
    const result = verifySession(app, token, deps);
    expect(result.valid).toBe(true);
    if (!result.valid) {
      return;
    }
    expect(result.session.accountId).toBe(accountId);
    expect(result.session.generation).toBe(1);
    expect(result.session.createdAt.toISOString()).toBe(new Date(BASE_TIME).toISOString());
    expect(result.session.expiresAt.getTime()).toBe(BASE_TIME + ABSOLUTE_EXPIRY_MS);
  });

  it('rejects an unknown token', () => {
    expect(verifySession(app, 'not-a-real-token', deps)).toEqual({
      valid: false,
      reason: 'unknown',
    });
  });

  it('expires a session after the idle window and deletes its row', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);
    nowMs = BASE_TIME + IDLE_EXPIRY_MS + 1;
    expect(verifySession(app, token, deps)).toEqual({ valid: false, reason: 'expired_idle' });
    // Lazy cleanup: the row is gone.
    expect(sessionRowCount()).toBe(0);
  });

  it('expires a session at the absolute deadline even inside the idle window check order', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);
    // Past 24 h: the absolute check runs before the idle check, so the
    // reason is deterministic (expired_absolute), and the row is deleted.
    nowMs = BASE_TIME + ABSOLUTE_EXPIRY_MS + 1;
    expect(verifySession(app, token, deps)).toEqual({
      valid: false,
      reason: 'expired_absolute',
    });
    expect(sessionRowCount()).toBe(0);
  });

  it('slides the idle window with a throttled last_seen_at touch', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);

    // Within the throttle interval: no write (navigation GETs stay cheap).
    nowMs = BASE_TIME + TOUCH_INTERVAL_MS - 1000;
    expect(verifySession(app, token, deps).valid).toBe(true);
    expect(storedLastSeen(token)).toBe(new Date(BASE_TIME).toISOString());

    // Past the throttle interval: last_seen_at slides forward.
    nowMs = BASE_TIME + TOUCH_INTERVAL_MS + 1000;
    expect(verifySession(app, token, deps).valid).toBe(true);
    expect(storedLastSeen(token)).toBe(
      new Date(BASE_TIME + TOUCH_INTERVAL_MS + 1000).toISOString(),
    );

    // The slide resets the idle window: still valid an hour later.
    nowMs = BASE_TIME + TOUCH_INTERVAL_MS + 1000 + 3600_000;
    expect(verifySession(app, token, deps).valid).toBe(true);
  });

  it('rejects a session whose credential generation moved on (reset defense in depth)', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);
    // Simulate a reset that bumped the generation WITHOUT deleting this
    // row (the interleaved-transaction case the generation check covers).
    app.statement('UPDATE credentials SET generation = 2 WHERE account_id = ?').run(accountId);

    expect(verifySession(app, token, deps)).toEqual({
      valid: false,
      reason: 'generation_mismatch',
    });
    expect(sessionRowCount()).toBe(0);
  });

  it('logout destroys the session row and is idempotent', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);
    expect(destroySession(app, token)).toBe(true);
    expect(sessionRowCount()).toBe(0);
    expect(verifySession(app, token, deps)).toEqual({ valid: false, reason: 'unknown' });
    // Destroying again: no row, still "not found" — no throw.
    expect(destroySession(app, token)).toBe(false);
  });

  it('the startup sweep removes expired rows and keeps fresh ones', () => {
    const stale = createSession(app, { accountId, generation: 1 }, deps);
    nowMs = BASE_TIME + ABSOLUTE_EXPIRY_MS + 60_000;
    const fresh = createSession(app, { accountId, generation: 1 }, deps);

    const removed = deleteExpiredSessions(app, deps);
    expect(removed).toBe(1);
    expect(sessionRowCount()).toBe(1);
    expect(verifySession(app, stale.token, deps).valid).toBe(false);
    expect(verifySession(app, fresh.token, deps).valid).toBe(true);
  });

  it('sessions survive a service restart (database reopen)', () => {
    const { token } = createSession(app, { accountId, generation: 1 }, deps);
    app.close();

    // Reopen the same file: the session row (and the account) persist.
    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);
    const result = verifySession(app, token, deps);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.session.accountId).toBe(accountId);
    }
  });
});
