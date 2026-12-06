/**
 * F2.3 board routes integration tests (tests/integration/board-routes.test.ts).
 *
 * Exercises the full HTTP contract through fastify.inject against a test
 * server wired like production (cookie plugin + error handler + auth
 * routes + board routes over a real migrated database):
 *
 * - every board route is session-guarded (401 without a valid session);
 * - every mutation is CSRF-gated (403) and requires an idempotency key;
 * - project registration through the API (201 + duplicate replay +
 *   409 conflicts), project detail (exclusions + capability snapshot);
 * - card create/update with the idempotency key + expected-revision
 *   contract (duplicate replay, typed 409s, lifecycle transitions);
 * - attempt start/finish + card history;
 * - cursor event polling (ordered pages, stable reconnect cursor,
 *   session username as the event actor).
 *
 * Credential material is REAL (scrypt at the calibration floor); clocks
 * are injected for determinism.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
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
import { boardRoutes } from '../../src/server/routes/board.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const TEST_PASSWORD = 'horse';
const USERNAME = 'owner';

type Jar = Map<string, string>;

interface InjectResult {
  statusCode: number;
  headers: Record<string, unknown>;
  json: () => Record<string, unknown>;
}

let app: AppDatabase;
let sandboxRoot: string;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-board-routes-'));
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

async function makeAccount(): Promise<void> {
  const credential = await hashPassword(TEST_PASSWORD, FLOOR);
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

async function buildServer(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  // Error handler BEFORE route registration (F0 ordering rule).
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(boardRoutes, { db: app });
  await server.ready();
  return server;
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
    payload: { username: USERNAME, password: TEST_PASSWORD },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`test sign-in failed: ${login.statusCode}`);
  }
  return jar;
}

/** A mutation request with cookie + CSRF + idempotency key headers. */
function mutationHeaders(
  jar: Jar,
  key: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers = headersWith(jar, {
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    ...extra,
  });
  if (key !== null) {
    headers['idempotency-key'] = key;
  }
  return headers;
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

/** Register a project through the API; returns the parsed project. */
async function registerProjectViaApi(
  server: FastifyInstance,
  jar: Jar,
  path: string,
  alias: string,
  key?: string,
): Promise<InjectResult> {
  return server.inject({
    method: 'POST',
    url: '/api/v1/projects',
    payload: { path, alias },
    headers: mutationHeaders(jar, key ?? randomUUID()),
  });
}

function makeProjectDir(name: string): string {
  const dir = join(sandboxRoot, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('session guard', () => {
  it('rejects every board route without a session (401)', async () => {
    await makeAccount();
    const server = await buildServer();
    const requests: Array<{ method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: unknown }> = [
      { method: 'GET', url: '/api/v1/projects' },
      { method: 'POST', url: '/api/v1/projects', payload: { path: sandboxRoot, alias: 'x' } },
      { method: 'GET', url: '/api/v1/cards' },
      { method: 'GET', url: '/api/v1/events' },
    ];
    for (const request of requests) {
      const res = await server.inject({
        method: request.method,
        url: request.url,
        payload: request.payload as never,
      });
      expectEnvelope(res, { status: 401, code: 'unauthorized' });
    }
    await server.close();
  });
});

describe('CSRF + idempotency gating', () => {
  it('rejects mutations without the CSRF pair (403)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: makeProjectDir('csrf'), alias: 'Csrf' },
      headers: headersWith(jar, { 'idempotency-key': randomUUID() }),
    });
    expectEnvelope(res, { status: 403, code: 'forbidden' });
    await server.close();
  });

  it('rejects mutations without an idempotency key (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: makeProjectDir('nokey'), alias: 'NoKey' },
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expectEnvelope(res, { status: 400, code: 'bad_request', messagePart: 'Idempotency key' });
    await server.close();
  });

  it('rejects every other mutation without an idempotency key (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await registerProjectViaApi(
      server,
      jar,
      makeProjectDir('nokey-all'),
      'NoKeyAll',
    );
    const projectId = (created.json() as { project: { id: number } }).project.id;
    const cardRes = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/cards`,
      payload: { title: 'Card' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const cardId = (cardRes.json() as { card: { id: number } }).card.id;
    const attemptRes = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${String(cardId)}/attempts`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    const attemptId = (attemptRes.json() as { attempt: { id: number } }).attempt.id;

    const csrf = { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' };
    const mutations: Array<{ method: 'POST' | 'PATCH'; url: string; payload?: unknown }> = [
      {
        method: 'POST',
        url: `/api/v1/projects/${String(projectId)}/cards`,
        payload: { title: 'X' },
      },
      {
        method: 'PATCH',
        url: `/api/v1/cards/${String(cardId)}`,
        payload: { title: 'X', expectedRevision: 1 },
      },
      { method: 'POST', url: `/api/v1/cards/${String(cardId)}/attempts` },
      {
        method: 'POST',
        url: `/api/v1/attempts/${String(attemptId)}/finish`,
        payload: { status: 'succeeded' },
      },
    ];
    for (const mutation of mutations) {
      const res = await server.inject({
        method: mutation.method,
        url: mutation.url,
        payload: mutation.payload as never,
        headers: headersWith(jar, csrf),
      });
      expectEnvelope(res, { status: 400, code: 'bad_request', messagePart: 'Idempotency key' });
    }
    await server.close();
  });
});

describe('POST /api/v1/projects', () => {
  it('registers a project (201) and replays duplicates (200)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const dir = makeProjectDir('proj');
    const key = randomUUID();

    const created = await registerProjectViaApi(server, jar, dir, 'My Project', key);
    expect(created.statusCode).toBe(201);
    const body = created.json() as { project: Record<string, unknown>; duplicate: boolean };
    expect(body.duplicate).toBe(false);
    expect(body.project.alias).toBe('My Project');
    expect(body.project.rootPath).toBe(realpathSync(dir));
    expect(body.project.gitDetected).toBe(false);
    expect(body.project.revision).toBe(1);

    // Same key + identical intent: the ORIGINAL result replays (200).
    const replay = await registerProjectViaApi(server, jar, dir, 'My Project', key);
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as { project: Record<string, unknown>; duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.project).toEqual(body.project);

    // Same key + DIFFERENT intent: typed 409.
    const conflict = await registerProjectViaApi(
      server,
      jar,
      makeProjectDir('other'),
      'Renamed',
      key,
    );
    expectEnvelope(conflict, { status: 409, code: 'conflict', messagePart: 'different intent' });
    await server.close();
  });

  it('rejects duplicate aliases and overlapping roots (409)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const parent = makeProjectDir('parent');
    const first = await registerProjectViaApi(server, jar, parent, 'Parent');
    expect(first.statusCode).toBe(201);

    const dupAlias = await registerProjectViaApi(server, jar, makeProjectDir('sibling'), 'Parent');
    expectEnvelope(dupAlias, { status: 409, code: 'conflict', messagePart: 'already registered' });

    const child = join(parent, 'child');
    mkdirSync(child, { recursive: true });
    const overlap = await registerProjectViaApi(server, jar, child, 'Child');
    expectEnvelope(overlap, { status: 409, code: 'conflict', messagePart: 'overlaps' });
    await server.close();
  });

  it('rejects malformed bodies (400 envelope)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: makeProjectDir('bad') }, // alias missing
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad_request');
    await server.close();
  });
});

describe('GET /api/v1/projects + detail', () => {
  it('lists registered projects', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    const empty = await server.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: headersWith(jar),
    });
    expect(empty.json()).toEqual({ projects: [] });

    await registerProjectViaApi(server, jar, makeProjectDir('listed'), 'Listed');
    const list = await server.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: headersWith(jar),
    });
    const body = list.json() as { projects: Array<{ alias: string }> };
    expect(body.projects.map((p) => p.alias)).toEqual(['Listed']);
    await server.close();
  });

  it('serves the project detail: exclusions + capability snapshot', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await registerProjectViaApi(server, jar, makeProjectDir('detail'), 'Detail');
    const id = (created.json() as { project: { id: number } }).project.id;

    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${String(id)}`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      project: { alias: string };
      exclusions: {
        static: Array<{ component: string }>;
        privateData: { component: string; reason: string };
      };
      capabilities: Array<{ id: string; status: string }>;
    };
    expect(body.project.alias).toBe('Detail');
    expect(body.exclusions.static.map((rule) => rule.component)).toContain('.git');
    expect(body.exclusions.privateData.reason).toBe('Application private data directory');
    const capabilityIds = body.capabilities.map((c) => c.id);
    expect(capabilityIds).toContain('tool.git');
    expect(capabilityIds).toContain('fs.canonical-identity');
    expect(capabilityIds).toContain('fs.case-sensitivity');

    // Unknown + malformed ids.
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/projects/999999',
      headers: headersWith(jar),
    });
    expectEnvelope(missing, { status: 404, code: 'not_found' });
    const malformed = await server.inject({
      method: 'GET',
      url: '/api/v1/projects/abc',
      headers: headersWith(jar),
    });
    expectEnvelope(malformed, { status: 400, code: 'bad_request', messagePart: 'Invalid id' });
    await server.close();
  });

  it('reports an unavailable root without recreating it (F2 review finding 5)', async () => {
    // The detail GET runs filesystem probes scoped to the registered
    // root. If the root was moved/deleted after registration, the GET
    // must report the workspace-scoped capabilities as unavailable and
    // must NOT recreate the directory (read-only contract).
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const dir = makeProjectDir('moved');
    const created = await registerProjectViaApi(server, jar, dir, 'Moved');
    const id = (created.json() as { project: { id: number } }).project.id;

    rmSync(dir, { recursive: true, force: true });

    const res = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${String(id)}`,
      headers: headersWith(jar),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      project: { alias: string };
      capabilities: Array<{ id: string; status: string; detail: string }>;
    };
    const fsCapabilities = body.capabilities.filter((c) => c.id.startsWith('fs.'));
    expect(fsCapabilities.length).toBeGreaterThan(0);
    for (const capability of fsCapabilities) {
      expect(capability.status).toBe('unproven');
      expect(capability.detail).toContain('moved or deleted');
    }
    // The directory stays absent — the detail GET never recreates it.
    expect(existsSync(dir)).toBe(false);
    await server.close();
  });
});

describe('cards through the API', () => {
  it('creates, replays, updates (stale -> 409) and lists', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await registerProjectViaApi(server, jar, makeProjectDir('cards'), 'Cards');
    const projectId = (created.json() as { project: { id: number } }).project.id;

    // Create (201) + idempotent replay (200, duplicate).
    const key = randomUUID();
    const cardRes = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/cards`,
      payload: { title: 'First card', details: 'body' },
      headers: mutationHeaders(jar, key),
    });
    expect(cardRes.statusCode).toBe(201);
    const cardBody = cardRes.json() as {
      card: { id: number; revision: number; status: string; area: string };
      duplicate: boolean;
    };
    expect(cardBody.duplicate).toBe(false);
    expect(cardBody.card.status).toBe('open');
    expect(cardBody.card.revision).toBe(1);
    expect(cardBody.card.area).toBe('default');

    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/cards`,
      payload: { title: 'First card', details: 'body' },
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { duplicate: boolean }).duplicate).toBe(true);
    expect((replay.json() as { card: { id: number } }).card.id).toBe(cardBody.card.id);

    // Update: happy path bumps the revision.
    const cardId = cardBody.card.id;
    const update = await server.inject({
      method: 'PATCH',
      url: `/api/v1/cards/${String(cardId)}`,
      payload: { title: 'Renamed', expectedRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(update.statusCode).toBe(200);
    expect((update.json() as { card: { revision: number; title: string } }).card).toMatchObject({
      revision: 2,
      title: 'Renamed',
    });

    // Stale expected revision: typed 409.
    const stale = await server.inject({
      method: 'PATCH',
      url: `/api/v1/cards/${String(cardId)}`,
      payload: { title: 'Stale', expectedRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expectEnvelope(stale, {
      status: 409,
      code: 'conflict',
      messagePart: 'expected revision 1, found 2',
    });

    // Invalid lifecycle transition: 400.
    const badTransition = await server.inject({
      method: 'PATCH',
      url: `/api/v1/cards/${String(cardId)}`,
      payload: { status: 'done', expectedRevision: 2 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expectEnvelope(badTransition, {
      status: 400,
      code: 'bad_request',
      messagePart: 'open -> done',
    });

    // Missing expectedRevision: 400 schema.
    const noRevision = await server.inject({
      method: 'PATCH',
      url: `/api/v1/cards/${String(cardId)}`,
      payload: { title: 'No revision' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(noRevision.statusCode).toBe(400);

    // Listing + filter.
    const all = await server.inject({
      method: 'GET',
      url: '/api/v1/cards',
      headers: headersWith(jar),
    });
    expect((all.json() as { cards: unknown[] }).cards).toHaveLength(1);
    const filtered = await server.inject({
      method: 'GET',
      url: `/api/v1/cards?projectId=${String(projectId)}`,
      headers: headersWith(jar),
    });
    expect((filtered.json() as { cards: unknown[] }).cards).toHaveLength(1);
    const otherProject = await server.inject({
      method: 'GET',
      url: '/api/v1/cards?projectId=999999',
      headers: headersWith(jar),
    });
    expect((otherProject.json() as { cards: unknown[] }).cards).toHaveLength(0);
    await server.close();
  });

  it('serves card detail with attempt history and 404s unknown cards', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await registerProjectViaApi(
      server,
      jar,
      makeProjectDir('detail-card'),
      'DetailCard',
    );
    const projectId = (created.json() as { project: { id: number } }).project.id;
    const cardRes = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/cards`,
      payload: { title: 'History card' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const cardId = (cardRes.json() as { card: { id: number } }).card.id;

    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${String(cardId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    expect((detail.json() as { attempts: unknown[] }).attempts).toEqual([]);

    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/cards/999999',
      headers: headersWith(jar),
    });
    expectEnvelope(missing, { status: 404, code: 'not_found' });
    await server.close();
  });
});

describe('attempts through the API', () => {
  it('starts and finishes attempts; double-finish is a typed 409', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await registerProjectViaApi(
      server,
      jar,
      makeProjectDir('attempts'),
      'Attempts',
    );
    const projectId = (created.json() as { project: { id: number } }).project.id;
    const cardRes = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/cards`,
      payload: { title: 'Work card' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const cardId = (cardRes.json() as { card: { id: number } }).card.id;

    const start = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${String(cardId)}/attempts`,
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(start.statusCode).toBe(201);
    const attempt = (start.json() as { attempt: { id: number; status: string } }).attempt;
    expect(attempt.status).toBe('running');

    const finish = await server.inject({
      method: 'POST',
      url: `/api/v1/attempts/${String(attempt.id)}/finish`,
      payload: { status: 'succeeded', resultSummary: 'green' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(finish.statusCode).toBe(200);
    expect(
      (finish.json() as { attempt: { status: string; resultSummary: string } }).attempt,
    ).toMatchObject({
      status: 'succeeded',
      resultSummary: 'green',
    });

    // Double finish: typed 409 (attempt not running).
    const double = await server.inject({
      method: 'POST',
      url: `/api/v1/attempts/${String(attempt.id)}/finish`,
      payload: { status: 'failed' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expectEnvelope(double, { status: 409, code: 'conflict', messagePart: 'not running' });

    // Invalid finish status: 400 schema enum.
    const badStatus = await server.inject({
      method: 'POST',
      url: `/api/v1/attempts/${String(attempt.id)}/finish`,
      payload: { status: 'bogus' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(badStatus.statusCode).toBe(400);

    // History shows the finished attempt.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${String(cardId)}`,
      headers: headersWith(jar),
    });
    const attempts = (detail.json() as { attempts: Array<{ status: string }> }).attempts;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.status).toBe('succeeded');

    // K5: the card list carries the latest outcome per card.
    const list = await server.inject({
      method: 'GET',
      url: '/api/v1/cards',
      headers: headersWith(jar),
    });
    const listed = (
      list.json() as { cards: Array<{ id: number; latestAttempt: { status: string } | null }> }
    ).cards;
    expect(listed).toHaveLength(1);
    expect(listed[0]!.latestAttempt).toMatchObject({ status: 'succeeded' });
    await server.close();
  });
});

describe('GET /api/v1/events (cursor polling)', () => {
  it('pages events by cursor with the session username as actor', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await registerProjectViaApi(server, jar, makeProjectDir('events'), 'Events');
    const projectId = (created.json() as { project: { id: number } }).project.id;
    await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/cards`,
      payload: { title: 'Eventful card' },
      headers: mutationHeaders(jar, randomUUID()),
    });

    const all = await server.inject({
      method: 'GET',
      url: '/api/v1/events',
      headers: headersWith(jar),
    });
    expect(all.statusCode).toBe(200);
    const body = all.json() as {
      events: Array<{ seq: number; type: string; actor: string; payload: Record<string, unknown> }>;
      nextCursor: number;
    };
    // project.registered + card.created.
    expect(body.events.map((e) => e.type)).toEqual(['project.registered', 'card.created']);
    expect(body.events.every((e) => e.actor === USERNAME)).toBe(true);
    expect(body.nextCursor).toBe(body.events[body.events.length - 1]!.seq);

    // Reconnect from the cursor: empty page, cursor unchanged.
    const resumed = await server.inject({
      method: 'GET',
      url: `/api/v1/events?after=${String(body.nextCursor)}`,
      headers: headersWith(jar),
    });
    const resumedBody = resumed.json() as { events: unknown[]; nextCursor: number };
    expect(resumedBody.events).toHaveLength(0);
    expect(resumedBody.nextCursor).toBe(body.nextCursor);

    // Limit + malformed query.
    const limited = await server.inject({
      method: 'GET',
      url: '/api/v1/events?limit=1',
      headers: headersWith(jar),
    });
    expect((limited.json() as { events: unknown[] }).events).toHaveLength(1);
    const malformed = await server.inject({
      method: 'GET',
      url: '/api/v1/events?after=abc',
      headers: headersWith(jar),
    });
    expect(malformed.statusCode).toBe(400);
    await server.close();
  });
});
