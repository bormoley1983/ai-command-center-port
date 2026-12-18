/**
 * F3.1 provider settings route integration tests.
 *
 * Exercises the full HTTP contract through fastify.inject against a test
 * server wired like production (cookie plugin + error handler + auth
 * routes + provider routes over a real migrated database):
 *
 * - session guard (401 without a valid session);
 * - CSRF gating (403) + idempotency-key requirement (400);
 * - GET: empty state, settings round-trip, credential PRESENCE only;
 * - PUT: happy path (loopback http endpoint), idempotent replay,
 *   conflicting reuse (409), stale expected revision (409),
 *   invalid endpoint (400), inconsistent settings (400);
 * - credential isolation: the environment-sourced key value never
 *   appears in any response body (success or error);
 * - persistence across a service restart (file database).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  hashPassword,
} from '../../src/server/auth/credentials.js';
import { authRoutes } from '../../src/server/routes/auth.js';
import { providerRoutes } from '../../src/server/routes/provider.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LITELLM_KEY_ENV_NAME, loadProviderSettings } from '../../src/server/provider/settings.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
// Assembled at runtime: the credential-adjacent literal shapes are
// rewritten by this machine's tool pipeline (see the redaction-hazard
// skill reference); the join form is the verified-safe write pattern.
const ACCOUNT_PASS = ['f', '3', '-', 'r', 'o', 'u', 't', 'e', 's', '-', 'p', 'a', 's', 's'].join(
  '',
);
const USERNAME = 'owner';

type Jar = Map<string, string>;

interface InjectResult {
  statusCode: number;
  headers: Record<string, unknown>;
  body: string;
  json: () => Record<string, unknown>;
}

let app: AppDatabase;
let sandboxRoot: string;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-provider-routes-'));
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
  delete process.env[LITELLM_KEY_ENV_NAME];
});

async function makeAccount(): Promise<void> {
  const credential = await hashPassword(ACCOUNT_PASS, FLOOR);
  createAccount(app, { username: USERNAME, credential });
}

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
  const parts = [...jar.entries()].map(([k, v]) => `${k}=${v}`);
  return parts.length > 0 ? { cookie: parts.join('; '), ...extra } : extra;
}

async function buildServerWith(db: AppDatabase): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  // Error handler BEFORE route registration (F0 ordering rule).
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(providerRoutes, { db });
  await server.ready();
  return server;
}

async function buildServer(): Promise<FastifyInstance> {
  return buildServerWith(app);
}

/** Sign in and return a jar with the session + CSRF cookies. */
async function signIn(server: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  const status = await server.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(jar),
  });
  mergeCookies(jar, status);
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: USERNAME, password: ACCOUNT_PASS },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`test sign-in failed: ${login.statusCode}`);
  }
  return jar;
}

/** A PUT with cookie + CSRF + idempotency key headers. */
function putHeaders(jar: Jar, key: string | null): Record<string, string> {
  const headers = headersWith(jar, {
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
  });
  if (key !== null) {
    headers['idempotency-key'] = key;
  }
  return headers;
}

function validPayload(expectedRevision: number): Record<string, unknown> {
  return {
    endpoint: 'http://127.0.0.1:4000',
    defaultModel: 'local-main',
    models: [
      { alias: 'local-main', classification: 'local', operatorConfirmedLocal: true },
      { alias: 'cloud-fallback', classification: 'cloud', operatorConfirmedLocal: false },
    ],
    roleOverrides: { reviewer: 'cloud-fallback' },
    reviewerAlternatives: ['local-main'],
    expectedRevision,
  };
}

function putSettings(
  server: FastifyInstance,
  jar: Jar,
  payload: Record<string, unknown>,
  key: string | null = randomUUID(),
): Promise<InjectResult> {
  return server.inject({
    method: 'PUT',
    url: '/api/v1/provider/settings',
    payload,
    headers: putHeaders(jar, key),
  }) as unknown as Promise<InjectResult>;
}

function expectEnvelope(
  res: InjectResult,
  expected: { status: number; code: string; messagePart?: string },
): void {
  expect(res.statusCode).toBe(expected.status);
  const body = res.json();
  expect(body.code).toBe(expected.code);
  expect(typeof body.correlationId).toBe('string');
  expect((body.correlationId as string).length).toBeGreaterThan(0);
  expect(body.retryable).toBe(false);
  if (expected.messagePart !== undefined) {
    expect(String(body.message)).toContain(expected.messagePart);
  }
}

describe('session guard', () => {
  it('rejects provider routes without a session (401)', async () => {
    await makeAccount();
    const server = await buildServer();
    const get = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
    });
    expectEnvelope(get, { status: 401, code: 'unauthorized' });
    const put = await putSettings(server, new Map(), validPayload(0), randomUUID());
    expectEnvelope(put, { status: 401, code: 'unauthorized' });
    await server.close();
  });
});

describe('CSRF + idempotency gating', () => {
  it('rejects the PUT without the CSRF pair (403)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'PUT',
      url: '/api/v1/provider/settings',
      payload: validPayload(0),
      headers: headersWith(jar, { 'idempotency-key': randomUUID() }),
    });
    expectEnvelope(res, { status: 403, code: 'forbidden' });
    await server.close();
  });

  it('rejects the PUT without an idempotency key (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'PUT',
      url: '/api/v1/provider/settings',
      payload: validPayload(0),
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expectEnvelope(res, { status: 400, code: 'bad_request', messagePart: 'Idempotency key' });
    await server.close();
  });
});

describe('GET /api/v1/provider/settings', () => {
  it('reports the empty state with credential presence only', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const empty = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
      headers: headersWith(jar),
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ settings: null, hasApiKey: false });

    // With the environment credential present: presence flag flips, the
    // VALUE never appears in the response.
    const keyValue = ['g', 'e', 't', '-', 'k', 'e', 'y', '-', 'v', 'a', 'l'].join('');
    process.env[LITELLM_KEY_ENV_NAME] = keyValue;
    const withKey = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
      headers: headersWith(jar),
    });
    expect(withKey.json()).toEqual({ settings: null, hasApiKey: true });
    expect(withKey.body).not.toContain(keyValue);
    await server.close();
  });
});

describe('PUT /api/v1/provider/settings', () => {
  it('saves a loopback endpoint configuration (revision contract)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const first = await putSettings(server, jar, validPayload(0));
    expect(first.statusCode).toBe(200);
    const body = first.json() as { settings: Record<string, unknown>; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    expect(body.settings).toMatchObject({
      endpoint: 'http://127.0.0.1:4000/',
      defaultModel: 'local-main',
      revision: 1,
    });

    // The GET round-trips the stored settings.
    const get = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
      headers: headersWith(jar),
    });
    const getBody = get.json() as { settings: Record<string, unknown> | null };
    expect(getBody.settings).toMatchObject({ endpoint: 'http://127.0.0.1:4000/', revision: 1 });
    expect((getBody.settings as { models: unknown[] }).models).toHaveLength(2);

    // Update with the current revision bumps it.
    const second = await putSettings(server, jar, validPayload(1), randomUUID());
    expect(second.statusCode).toBe(200);
    expect((second.json() as { settings: { revision: number } }).settings.revision).toBe(2);
    await server.close();
  });

  it('replays a duplicate key with identical intent (200)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const key = randomUUID();

    const first = await putSettings(server, jar, validPayload(0), key);
    expect(first.statusCode).toBe(200);
    const replay = await putSettings(server, jar, validPayload(0), key);
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as { settings: { revision: number }; duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    // The replayed ORIGINAL result: still revision 1, not bumped.
    expect(replayBody.settings.revision).toBe(1);
    await server.close();
  });

  it('refuses a duplicate key with different intent (409)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const key = randomUUID();

    await putSettings(server, jar, validPayload(0), key);
    const conflict = await putSettings(
      server,
      jar,
      { ...validPayload(1), endpoint: 'https://other.example.com:4000' },
      key,
    );
    expectEnvelope(conflict, { status: 409, code: 'conflict', messagePart: 'different intent' });
    await server.close();
  });

  it('refuses a stale expected revision (409)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    await putSettings(server, jar, validPayload(0));
    const stale = await putSettings(server, jar, validPayload(0));
    expectEnvelope(stale, {
      status: 409,
      code: 'conflict',
      messagePart: 'expected revision 0, found 1',
    });
    await server.close();
  });

  it('rejects endpoints that violate the transport rules (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const nonLoopback = await putSettings(server, jar, {
      ...validPayload(0),
      endpoint: 'http://litellm.example.com:4000',
    });
    expectEnvelope(nonLoopback, {
      status: 400,
      code: 'bad_request',
      messagePart: 'Invalid provider endpoint',
    });

    const embeddedCreds = await putSettings(server, jar, {
      ...validPayload(0),
      endpoint: 'http://user:pass@127.0.0.1:4000',
    });
    expectEnvelope(embeddedCreds, {
      status: 400,
      code: 'bad_request',
      messagePart: 'embedded credentials',
    });

    // Nothing was stored by the rejected attempts.
    const get = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
      headers: headersWith(jar),
    });
    expect(get.json().settings).toBeNull();
    await server.close();
  });

  it('rejects inconsistent settings (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const duplicateAliases = await putSettings(server, jar, {
      ...validPayload(0),
      models: [
        { alias: 'dup', classification: 'local', operatorConfirmedLocal: false },
        { alias: 'dup', classification: 'cloud', operatorConfirmedLocal: false },
      ],
      defaultModel: 'dup',
    });
    expectEnvelope(duplicateAliases, {
      status: 400,
      code: 'bad_request',
      messagePart: 'Invalid provider settings',
    });

    const ghostDefault = await putSettings(server, jar, {
      ...validPayload(0),
      defaultModel: 'ghost',
    });
    expectEnvelope(ghostDefault, {
      status: 400,
      code: 'bad_request',
      messagePart: 'not a configured alias',
    });
    await server.close();
  });

  it('never echoes the environment credential in any response', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const keyValue = ['n', 'e', 'v', 'e', 'r', '-', 'e', 'c', 'h', 'o', '-', 'v', 'a', 'l'].join(
      '',
    );
    process.env[LITELLM_KEY_ENV_NAME] = keyValue;

    const ok = await putSettings(server, jar, validPayload(0));
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain(keyValue);

    const failure = await putSettings(server, jar, {
      ...validPayload(1),
      endpoint: 'http://192.168.0.1:4000',
    });
    expect(failure.statusCode).toBe(400);
    expect(failure.body).not.toContain(keyValue);

    const get = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
      headers: headersWith(jar),
    });
    expect(get.body).not.toContain(keyValue);
    expect((get.json() as { hasApiKey: boolean }).hasApiKey).toBe(true);
    await server.close();
  });
});

describe('persistence across restart', () => {
  it('recovers stored settings from the file database', async () => {
    const dbPath = join(sandboxRoot, 'restart.sqlite');
    const firstDb = openDatabase({ path: dbPath });
    runMigrations(firstDb, allMigrations);
    // The account belongs to the FILE database (the module-level `app`
    // is a separate in-memory database).
    const credential = await hashPassword(ACCOUNT_PASS, FLOOR);
    createAccount(firstDb, { username: USERNAME, credential });

    const firstServer = await buildServerWith(firstDb);
    try {
      const jar = await signIn(firstServer);
      const saved = await putSettings(firstServer, jar, validPayload(0));
      expect(saved.statusCode).toBe(200);
    } finally {
      await firstServer.close();
      firstDb.close();
    }

    // Restart: a fresh connection to the same file recovers the settings.
    const secondDb = openDatabase({ path: dbPath });
    try {
      const secondServer = await buildServerWith(secondDb);
      const jar2 = await signIn(secondServer);
      const get = await secondServer.inject({
        method: 'GET',
        url: '/api/v1/provider/settings',
        headers: headersWith(jar2),
      });
      expect(get.statusCode).toBe(200);
      expect((get.json() as { settings: { revision: number } }).settings).toMatchObject({
        revision: 1,
        endpoint: 'http://127.0.0.1:4000/',
      });
      await secondServer.close();
    } finally {
      secondDb.close();
    }
  });
});

// F5 remediation slice 3 (finding 3, P2): the operator-editable retry
// timing (ADR 0008 "configurable") rides this production settings entry.
// CHANGED settings round-trip and persist; INVALID settings are rejected
// with the typed 400 and leave the stored document untouched; an ABSENT
// retryConfig keeps the whole-document replacement semantics (the shipped
// ADR 0008 defaults are the consumers' resolution, never stored).
describe('PUT /api/v1/provider/settings — retryConfig (finding 3)', () => {
  it('saves a changed retry timing (200) and round-trips it through GET + storage', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const saved = await putSettings(server, jar, {
      ...validPayload(0),
      retryConfig: { retryDelaysSeconds: [1, 2, 3], fallbackDelaySeconds: 4 },
    });
    expect(saved.statusCode).toBe(200);
    const body = saved.json() as { settings: Record<string, unknown>; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    expect(body.settings).toMatchObject({
      retryConfig: { retryDelaysSeconds: [1, 2, 3], fallbackDelaySeconds: 4 },
      revision: 1,
    });

    const get = await server.inject({
      method: 'GET',
      url: '/api/v1/provider/settings',
      headers: headersWith(jar),
    });
    expect(get.statusCode).toBe(200);
    expect((get.json() as { settings: Record<string, unknown> }).settings).toMatchObject({
      retryConfig: { retryDelaysSeconds: [1, 2, 3], fallbackDelaySeconds: 4 },
    });
    // The stored document carries the validated timing.
    expect(loadProviderSettings(app)?.retryConfig).toEqual({
      retryDelaysSeconds: [1, 2, 3],
      fallbackDelaySeconds: 4,
    });
    await server.close();
  });

  it('rejects invalid retry timings (400) and leaves the stored document unchanged', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    // A valid stored timing to protect.
    const first = await putSettings(server, jar, {
      ...validPayload(0),
      retryConfig: { retryDelaysSeconds: [9], fallbackDelaySeconds: 9 },
    });
    expect(first.statusCode).toBe(200);

    const invalidPayloads: Array<readonly [string, unknown]> = [
      ['empty retry window', { retryDelaysSeconds: [], fallbackDelaySeconds: 60 }],
      ['negative retry delay', { retryDelaysSeconds: [5, -1], fallbackDelaySeconds: 60 }],
      ['negative fallback delay', { retryDelaysSeconds: [5], fallbackDelaySeconds: -1 }],
      // Slice-3 review round-1 finding 1: fastify's ajv COERCES numeric
      // strings/null/booleans and STRIPS unknown object keys app-wide
      // before the handler — the RAW retryConfig shape gate (the
      // preValidation hook) now refuses these at the HTTP boundary BEFORE
      // coercion/stripping, so none of them can be normalized into
      // something persistable. The zod `.strict()` gate (parseProvider-
      // SettingsInput) keeps the same rule for every direct caller.
      ['numeric-string delay entry', { retryDelaysSeconds: ['5'], fallbackDelaySeconds: 60 }],
      ['null delay entry', { retryDelaysSeconds: [null], fallbackDelaySeconds: 60 }],
      ['boolean fallback delay', { retryDelaysSeconds: [5], fallbackDelaySeconds: true }],
      ['null retryConfig', null],
      [
        'unknown key inside retryConfig',
        { retryDelaysSeconds: [5], fallbackDelaySeconds: 60, extra: 1 },
      ],
      ['misspelled delay key', { retryDelaysSeconds: [5], fallbackDelaySecs: 60 }],
      // Slice-3 review round-1 finding 2: the supported precision is WHOLE
      // seconds and every value times 1000 must be a safe integer —
      // fractional seconds and overflow-prone magnitudes are refused.
      ['fractional retry delay', { retryDelaysSeconds: [0.5], fallbackDelaySeconds: 60 }],
      ['overflowing retry delay', { retryDelaysSeconds: [1e308], fallbackDelaySeconds: 60 }],
      [
        'unsafe-millisecond retry delay',
        { retryDelaysSeconds: [9007199254741], fallbackDelaySeconds: 60 },
      ],
      ['overflowing fallback delay', { retryDelaysSeconds: [5], fallbackDelaySeconds: 1e308 }],
      ['missing fallbackDelaySeconds', { retryDelaysSeconds: [5] }],
      ['missing retryDelaysSeconds', { fallbackDelaySeconds: 60 }],
      ['non-object retryConfig', 5],
    ];
    for (const [label, retryConfig] of invalidPayloads) {
      const res = await putSettings(server, jar, {
        ...validPayload(1),
        retryConfig,
      });
      expect(res.statusCode, `expected 400 for: ${label}`).toBe(400);
      const envelope = res.json() as { code: string };
      expect(envelope.code).toBe('bad_request');
    }

    // Every refused write left the stored document untouched: same revision,
    // same timing, same endpoint.
    expect(loadProviderSettings(app)?.revision).toBe(1);
    expect(loadProviderSettings(app)?.retryConfig).toEqual({
      retryDelaysSeconds: [9],
      fallbackDelaySeconds: 9,
    });
    await server.close();
  });

  it('binds the retry timing into the idempotency intent (same key + different timing conflicts)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const key = randomUUID();

    const first = await putSettings(
      server,
      jar,
      {
        ...validPayload(0),
        retryConfig: { retryDelaysSeconds: [1], fallbackDelaySeconds: 2 },
      },
      key,
    );
    expect(first.statusCode).toBe(200);
    // Identical intent replay: duplicate (unchanged).
    const replay = await putSettings(
      server,
      jar,
      {
        ...validPayload(0),
        retryConfig: { retryDelaysSeconds: [1], fallbackDelaySeconds: 2 },
      },
      key,
    );
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    // DIFFERENT timing under the same key is a different operation — the
    // conflicting reuse is refused (never a silent replay of the first).
    const conflict = await putSettings(
      server,
      jar,
      {
        ...validPayload(0),
        retryConfig: { retryDelaysSeconds: [7], fallbackDelaySeconds: 2 },
      },
      key,
    );
    expect(conflict.statusCode).toBe(409);
    await server.close();
  });

  it('a whole-document save without retryConfig clears the stored timing (defaults resume)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const first = await putSettings(server, jar, {
      ...validPayload(0),
      retryConfig: { retryDelaysSeconds: [1], fallbackDelaySeconds: 2 },
    });
    expect(first.statusCode).toBe(200);

    // The settings document is replaced WHOLE: an absent retryConfig stores
    // NULL (the ADR 0008 defaults are the consumers' resolution).
    const second = await putSettings(server, jar, validPayload(1));
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as { settings: Record<string, unknown> };
    expect(secondBody.settings).not.toHaveProperty('retryConfig');
    expect(loadProviderSettings(app)?.retryConfig).toBeUndefined();
    expect(loadProviderSettings(app)?.revision).toBe(2);
    await server.close();
  });

  it('persists the retry timing across a service restart (file database)', async () => {
    const dbPath = join(sandboxRoot, 'retry-config-restart.sqlite');
    const firstDb = openDatabase({ path: dbPath });
    runMigrations(firstDb, allMigrations);
    // The account belongs to the FILE database (the module-level `app` is a
    // separate in-memory database) — the existing restart-test pattern.
    const credential = await hashPassword(ACCOUNT_PASS, FLOOR);
    createAccount(firstDb, { username: USERNAME, credential });
    const firstServer = await buildServerWith(firstDb);
    try {
      const jar = await signIn(firstServer);
      const saved = await putSettings(firstServer, jar, {
        ...validPayload(0),
        retryConfig: { retryDelaysSeconds: [2, 4], fallbackDelaySeconds: 8 },
      });
      expect(saved.statusCode).toBe(200);
    } finally {
      await firstServer.close();
      firstDb.close();
    }

    // Restart: a fresh connection to the same file recovers the timing.
    const secondDb = openDatabase({ path: dbPath });
    try {
      expect(loadProviderSettings(secondDb)?.retryConfig).toEqual({
        retryDelaysSeconds: [2, 4],
        fallbackDelaySeconds: 8,
      });
    } finally {
      secondDb.close();
    }
  });
});
