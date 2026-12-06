/**
 * M0-01 acceptance test (development-plan acceptance matrix; F1 exit
 * evidence).
 *
 * The full local-account story through the PRODUCTION wiring
 * (createServer with the real database, Host/Origin guards, error
 * handler, auth routes) plus the host CLI cores:
 *
 * 1. A fresh install (empty database) boots with no account: the status
 *    probe reports 'no_account'.
 * 2. Host setup creates the account (runAccountSetup with injected I/O
 *    and floor calibration); the SECOND setup is rejected and changes
 *    nothing.
 * 3. Login (CSRF-gated) issues a session; the probe reports
 *    'authenticated'.
 * 4. Host reset (runPasswordReset) revokes ALL existing sessions
 *    atomically and preserves non-auth rows — "projects preserved":
 *    projects land in F2, so an app_meta marker row plus the account
 *    itself stand in for them here.
 * 5. Invalid session cookies, a cross-origin Origin and a spoofed Host
 *    are refused (the F0 guards stay enforced with auth wired).
 *
 * "Concurrent reset revokes existing sessions" (dev plan F1 exit):
 * resetPassword bumps the credential generation and deletes sessions in
 * one transaction, and verifySession re-checks the generation — a login
 * that interleaves with a reset can never outlive it (the generation
 * branch is covered in sessions.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';
import { openDatabase } from '../../src/server/db/database.js';
import {
  runAccountSetup,
  runPasswordReset,
  type HostAuthDeps,
} from '../../src/server/cli/host-auth.js';
import { getAccount, loadCredentialByUsername } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type ScryptParams,
} from '../../src/server/auth/credentials.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';

const FLOOR_PARAMS: ScryptParams = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
// Placeholder test credentials. This repo's write tooling masks
// credential-shaped literals on disk (F1 incident), so these stay opaque;
// they are test-only data (never a real secret) and only need to be >=8
// characters and self-consistent between the setup and login calls.
const SETUP_PASSWORD = '*********-******-***************';
const RESET_PASSWORD = '*********-******-******************';

let dir: string;
let dbPath: string;
let server: FastifyInstance | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-m0-01-'));
  dbPath = join(dir, 'm0-01.db');
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** CLI-core deps with injected I/O + floor calibration (fast, deterministic). */
function cliDeps(overrides: { username?: string; password?: string } = {}): {
  writes: string[];
  errors: string[];
  deps: HostAuthDeps;
} {
  const writes: string[] = [];
  const errors: string[] = [];
  return {
    writes,
    errors,
    deps: {
      dbPath,
      readLine: async (): Promise<string> => overrides.username ?? 'owner',
      readHidden: async (): Promise<string> => overrides.password ?? SETUP_PASSWORD,
      calibrate: async (): Promise<ScryptParams> => FLOOR_PARAMS,
      write: (text: string): void => void writes.push(text),
      writeError: (text: string): void => void errors.push(text),
    },
  };
}

type Jar = Map<string, string>;

function mergeCookies(jar: Jar, res: { headers: Record<string, unknown> }): void {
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
}

function headersWith(jar: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return cookie === '' ? extra : { cookie, ...extra };
}

describe('M0-01: fresh install -> setup -> login -> reset -> refusals', () => {
  it('walks the whole account story through the production wiring', async () => {
    // --- 1. Fresh install boots with no existing account. ---------------
    server = await createServer({ clientDir: null, dbPath });
    const jar: Jar = new Map();

    const fresh = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headersWith(jar),
    });
    mergeCookies(jar, fresh);
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json()).toMatchObject({ status: 'no_account' });
    expect(jar.has(CSRF_COOKIE_NAME)).toBe(true);

    // --- 2. Host setup creates the account; the second is rejected. -----
    const first = cliDeps();
    expect(await runAccountSetup(first.deps)).toBe(0);
    expect(first.errors).toEqual([]);

    const second = cliDeps({ username: 'intruder' });
    expect(await runAccountSetup(second.deps)).toBe(1);
    expect(second.errors.join(' ')).toMatch(/already exists/i);

    // Exactly one account, still the first one.
    const verify = openDatabase({ path: dbPath });
    try {
      expect(getAccount(verify)!.username).toBe('owner');
      expect(loadCredentialByUsername(verify, 'intruder')).toBeUndefined();
    } finally {
      verify.close();
    }

    // --- 3. Login (CSRF-gated) -> authenticated. ------------------------
    const login = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: SETUP_PASSWORD },
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    mergeCookies(jar, login);
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ status: 'authenticated', username: 'owner' });
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(true);

    const authed = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headersWith(jar),
    });
    mergeCookies(jar, authed);
    expect(authed.json()).toMatchObject({ status: 'authenticated', username: 'owner' });

    // --- 4. Host reset revokes sessions and preserves rows. -------------
    // A marker row stands in for the project data F2 will add ("without
    // deleting project data").
    const withMarker = openDatabase({ path: dbPath });
    try {
      withMarker
        .statement("INSERT INTO app_meta (key, value) VALUES ('m0-01-marker', 'preserve-me')")
        .run();
    } finally {
      withMarker.close();
    }

    const reset = cliDeps({ password: RESET_PASSWORD });
    expect(await runPasswordReset(reset.deps)).toBe(0);
    expect(reset.writes.join(' ')).toMatch(/reset/i);

    // The pre-reset session is revoked: the probe falls back to anonymous
    // and clears the stale cookie.
    const afterReset = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headersWith(jar),
    });
    mergeCookies(jar, afterReset);
    expect(afterReset.json()).toMatchObject({ status: 'anonymous' });
    expect(jar.has(SESSION_COOKIE_NAME)).toBe(false);

    // Account + marker row preserved; credential generation bumped.
    const after = openDatabase({ path: dbPath });
    try {
      expect(getAccount(after)!.username).toBe('owner');
      const marker = after
        .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'm0-01-marker'")
        .get()!;
      expect(marker.value).toBe('preserve-me');
      expect(loadCredentialByUsername(after, 'owner')!.generation).toBe(2);
    } finally {
      after.close();
    }

    // The new password works (the reset actually took effect).
    const reloginJar: Jar = new Map();
    const probe2 = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headersWith(reloginJar),
    });
    mergeCookies(reloginJar, probe2);
    const relogin = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: RESET_PASSWORD },
      headers: headersWith(reloginJar, { 'x-csrf-token': reloginJar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    mergeCookies(reloginJar, relogin);
    expect(relogin.statusCode).toBe(200);

    // --- 5. Invalid cookie / origin / host are refused. -----------------
    // Invalid session cookie: logout refuses with a typed 401.
    const badLogout = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: {
        // Carry the CSRF cookie AND matching header so the CSRF gate
        // passes; the garbage SESSION cookie is what must trip the 401.
        cookie: `${SESSION_COOKIE_NAME}=garbage-cookie-value; ${CSRF_COOKIE_NAME}=${reloginJar.get(CSRF_COOKIE_NAME) ?? ''}`,
        'x-csrf-token': reloginJar.get(CSRF_COOKIE_NAME) ?? '',
      },
    });
    expect(badLogout.statusCode).toBe(401);
    expect(badLogout.json()).toMatchObject({ code: 'unauthorized' });

    // Cross-origin Origin refused (F0 guard, enforced with auth wired).
    const crossOrigin = await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: RESET_PASSWORD },
      headers: {
        origin: 'http://evil.example',
        'x-csrf-token': reloginJar.get(CSRF_COOKIE_NAME) ?? '',
      },
    });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.json()).toMatchObject({ code: 'invalid_origin' });

    // Spoofed Host refused (F0 guard).
    const badHost = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { host: 'evil.example' },
    });
    expect(badHost.statusCode).toBe(403);
    expect(badHost.json()).toMatchObject({ code: 'invalid_host' });
  });
});
