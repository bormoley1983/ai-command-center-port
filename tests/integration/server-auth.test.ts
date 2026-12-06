/**
 * F1 server wiring tests (tests/integration/server-auth.test.ts).
 *
 * Covers createServer's database/auth resolution contract and the
 * end-to-end auth flow through the PRODUCTION wiring (Host/Origin hooks,
 * error handler, cookie plugin, auth routes):
 *
 * - default (db unset): the database at `dbPath` is opened + migrated and
 *   the auth routes serve a fresh install as 'no_account' (M0-01: "fresh
 *   local install boots with no existing account").
 * - `db: null`: auth routes are not registered (typed 404).
 * - shared instance: used as-is and NOT closed with the server.
 * - owned database: released on server.close() (the file reopens cleanly).
 * - full flow: account -> status (anonymous + CSRF) -> login ->
 *   authenticated -> logout -> anonymous, through createServer itself.
 *
 * F0 suites opt out with `db: null` (they predate the account store);
 * this suite is the F1 wiring evidence.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount, getAccount } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  hashPassword,
} from '../../src/server/auth/credentials.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const TEST_PASSWORD = 'correcthorsebattery';

let server: FastifyInstance | undefined;
let dir: string | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function tempDbPath(name: string): string {
  dir = mkdtempSync(join(tmpdir(), 'acc-server-auth-'));
  return join(dir, name);
}

describe('createServer database wiring', () => {
  it('opens + migrates the database at dbPath; a fresh install reports no_account', async () => {
    const dbPath = tempDbPath('service.db');
    server = await createServer({ clientDir: null, dbPath });

    const res = await server.inject({ method: 'GET', url: '/api/v1/session' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'no_account' });

    // The owned database carries the auth schema and no account yet.
    const check = openDatabase({ path: dbPath });
    try {
      expect(getAccount(check)).toBeUndefined();
    } finally {
      check.close();
    }
  });

  it('does not register the auth routes when db is null', async () => {
    server = await createServer({ clientDir: null, db: null });
    const res = await server.inject({ method: 'GET', url: '/api/v1/session' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'not_found' });
  });

  it('uses a shared db instance and leaves it open after server.close()', async () => {
    const db = openDatabase({ path: tempDbPath('shared.db') });
    runMigrations(db, allMigrations);
    server = await createServer({ clientDir: null, db });

    const res = await server.inject({ method: 'GET', url: '/api/v1/session' });
    expect(res.json()).toMatchObject({ status: 'no_account' });

    await server.close();
    server = undefined;
    // Caller-owned instance: still usable after the server closed.
    expect(getAccount(db)).toBeUndefined();
    db.close();
  });

  it('releases the owned database on server.close() (file reopens cleanly)', async () => {
    const dbPath = tempDbPath('owned.db');
    server = await createServer({ clientDir: null, dbPath });
    await server.close();
    server = undefined;

    const reopened = openDatabase({ path: dbPath });
    try {
      expect(getAccount(reopened)).toBeUndefined();
    } finally {
      reopened.close();
    }
  });
});

describe('full auth flow through the wired server (M0-01 API seed)', () => {
  it('anonymous + CSRF -> login -> authenticated -> logout -> anonymous', async () => {
    const db = openDatabase({ path: tempDbPath('flow.db') });
    runMigrations(db, allMigrations);
    // Host setup command equivalent: the single account exists.
    const credential = await hashPassword(TEST_PASSWORD, FLOOR);
    createAccount(db, { username: 'owner', credential });

    server = await createServer({
      clientDir: null,
      db,
      rateLimiter: new LoginRateLimiter(),
      cookieSecure: false,
      sessionDeps: {},
    });

    // Compact cookie jar (same contract as auth-routes.test.ts).
    const jar = new Map<string, string>();
    const merge = (res: { headers: Record<string, unknown> }): void => {
      const raw = res.headers['set-cookie'];
      const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      for (const entry of list) {
        const first = String(entry).split(';')[0] ?? '';
        const eq = first.indexOf('=');
        if (eq <= 0) {
          continue;
        }
        const name = first.slice(0, eq).trim();
        const value = first.slice(eq + 1).trim();
        if (value === '') {
          jar.delete(name);
        } else {
          jar.set(name, value);
        }
      }
    };
    const headers = (extra: Record<string, string> = {}): Record<string, string> => {
      const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      return cookie === '' ? extra : { cookie, ...extra };
    };

    // 1. Status probe: anonymous, CSRF cookie issued.
    const status1 = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headers(),
    });
    merge(status1);
    expect(status1.statusCode).toBe(200);
    expect(status1.json()).toMatchObject({ status: 'anonymous' });
    expect(jar.has(CSRF_COOKIE_NAME)).toBe(true);

    // 2. Login with the CSRF header echoed.
    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: TEST_PASSWORD },
      headers: headers({ 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    merge(login);
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ status: 'authenticated', username: 'owner' });
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(true);

    // 3. Authenticated status.
    const status2 = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headers(),
    });
    merge(status2);
    expect(status2.json()).toMatchObject({ status: 'authenticated', username: 'owner' });

    // 4. Logout.
    const logout = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headers({ 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    merge(logout);
    expect(logout.statusCode).toBe(204);

    // 5. Back to anonymous; the session row is gone.
    const status3 = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headers(),
    });
    merge(status3);
    expect(status3.json()).toMatchObject({ status: 'anonymous' });
    const sessions = db.statement<{ c: number }>('SELECT COUNT(*) AS c FROM sessions').get()!;
    expect(sessions.c).toBe(0);

    db.close();
  });
});
