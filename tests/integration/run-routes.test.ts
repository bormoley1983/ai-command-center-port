/**
 * F3.4 run routes integration tests.
 *
 * The full HTTP surface over a real migrated database with the
 * deterministic fake as the provider endpoint:
 *
 * - guards (session/CSRF/idempotency-key) on every mutation;
 * - run creation + replay + conflicting reuse;
 * - the planner flow against the fake (plan-submitted; provider
 *   failures — wrong key, malformed coordinator output — recorded as
 *   `provider-failed` with the run failed; local-only denial BEFORE
 *   any state change; unconfigured 409; stale expected version 409);
 * - decision APIs (approve/reject/reject-terminate/command grant) with
 *   replay + stale-version + frozen-revision gating — "approvals for
 *   old revisions do not start extra work" (M0-03);
 * - blocked questions (ask/answer/once-only/foreign-run);
 * - cancel/resume;
 * - per-run event scoping + cursors through the route.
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
import { runRoutes } from '../../src/server/routes/runs.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LITELLM_KEY_ENV_NAME } from '../../src/server/provider/settings.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import type { RoleCallDeps } from '../../src/server/provider/client.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
const ACCOUNT_PASS = ['f', '3', '-', 'r', 'o', 'u', 't', 'e', 's', '-', 'p', 'a', 's', 's'].join(
  '',
);
const USERNAME = 'owner';

type Jar = Map<string, string>;

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
const liveFakes: LitellmFake[] = [];

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-run-routes-'));
  projectId = Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(join(sandboxRoot, 'workspace')).lastInsertRowid,
  );
  cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
});

afterEach(async () => {
  for (const instance of liveFakes.splice(0)) {
    await instance.close();
  }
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

async function buildServer(providerDeps?: RoleCallDeps): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _request, reply) => {
    const mapping = mapErrorToEnvelope(error);
    return sendError(reply, mapping.statusCode, mapping.code, mapping.message, mapping.retryable);
  });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(providerRoutes, { db: app });
  await server.register(runRoutes, {
    db: app,
    ...(providerDeps === undefined ? {} : { providerDeps }),
  });
  await server.ready();
  return server;
}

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

/** Save provider settings (the provider route, revision 0 = first save). */
async function saveSettings(
  server: FastifyInstance,
  jar: Jar,
  endpoint: string,
  options: { defaultModel?: string; classification?: 'local' | 'cloud' } = {},
): Promise<void> {
  const classification = options.classification ?? 'local';
  const res = await server.inject({
    method: 'PUT',
    url: '/api/v1/provider/settings',
    payload: {
      endpoint,
      defaultModel: options.defaultModel ?? 'fake-local',
      models: [
        {
          alias: 'fake-local',
          classification: 'local',
          operatorConfirmedLocal: classification === 'local',
        },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
      expectedRevision: 0,
    },
    headers: headersWith(jar, {
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
      'idempotency-key': randomUUID(),
    }),
  });
  if (res.statusCode !== 200) {
    throw new Error(`test settings save failed: ${res.statusCode} ${res.body}`);
  }
}

/** The coordinator's plan JSON (valid against the U3-adapted schema). */
function coordinatorPlan(goal: string): string {
  return JSON.stringify({
    goal,
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: {
      coordinator: 'fake-local',
      worker: 'fake-local',
      reviewer: 'fake-local',
    },
    readScope: ['src/'],
    commands: [],
  });
}

async function createFake(planGoal = 'Implement the feature'): Promise<LitellmFake> {
  const endpoint = await startLitellmFake({ responseText: coordinatorPlan(planGoal) });
  liveFakes.push(endpoint);
  return endpoint;
}

function mutationHeaders(jar: Jar, key: string | null): Record<string, string> {
  const headers = headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' });
  if (key !== null) {
    headers['idempotency-key'] = key;
  }
  return headers;
}

describe('guards', () => {
  it('every run route is session-guarded', async () => {
    await makeAccount();
    const server = await buildServer();
    const anonymous = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'x' },
      headers: { 'idempotency-key': randomUUID() },
    });
    expect(anonymous.statusCode).toBe(401);
    const anonymousGet = await server.inject({ method: 'GET', url: '/api/v1/runs/1' });
    expect(anonymousGet.statusCode).toBe(401);
    await server.close();
  });

  it('mutations are CSRF-gated', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'x' },
      headers: headersWith(jar, { 'idempotency-key': randomUUID() }),
    });
    expect(noCsrf.statusCode).toBe(403);
    await server.close();
  });

  it('mutations require an idempotency key', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const noKey = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'x' },
      headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
    });
    expect(noKey.statusCode).toBe(400);
    await server.close();
  });
});

describe('GET /api/v1/runs?cardId=', () => {
  it('lists a card runs (retry history) and requires the cardId query', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);

    // Two runs on the same card: the retry history, in id order.
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'first' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'retry' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const list = await server.inject({
      method: 'GET',
      url: `/api/v1/runs?cardId=${String(cardId)}`,
      headers: headersWith(jar),
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { runs: Array<{ id: number; goal: string }> };
    expect(body.runs.map((run) => run.id)).toEqual([
      (first.json() as { run: { id: number } }).run.id,
      (second.json() as { run: { id: number } }).run.id,
    ]);
    expect(body.runs.map((run) => run.goal)).toEqual(['first', 'retry']);

    // List semantics: an unknown card yields an empty list.
    const empty = await server.inject({
      method: 'GET',
      url: '/api/v1/runs?cardId=999',
      headers: headersWith(jar),
    });
    expect(empty.statusCode).toBe(200);
    expect((empty.json() as { runs: unknown[] }).runs).toEqual([]);

    // The query is required (schema 400); anonymous 401.
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs',
      headers: headersWith(jar),
    });
    expect(missing.statusCode).toBe(400);
    const anonymous = await server.inject({
      method: 'GET',
      url: `/api/v1/runs?cardId=${String(cardId)}`,
    });
    expect(anonymous.statusCode).toBe(401);
    await server.close();
  });
});

describe('POST /api/v1/runs', () => {
  it('creates a draft run; replays identically; conflicts on reuse', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const key = randomUUID();
    const payload = { cardId, projectId, goal: 'Implement the feature' };

    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as {
      run: { id: number; state: string; stateVersion: number };
      duplicate: boolean;
    };
    expect(createdBody.duplicate).toBe(false);
    expect(createdBody.run.state).toBe('draft');
    expect(createdBody.run.stateVersion).toBe(1);

    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as { run: { id: number }; duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.run.id).toBe(createdBody.run.id);

    const conflict = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { ...payload, goal: 'A different goal' },
      headers: mutationHeaders(jar, key),
    });
    expect(conflict.statusCode).toBe(409);
    await server.close();
  });

  it('rejects unknown card/project (404) and empty goal (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const unknownCard = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId: 999, projectId, goal: 'x' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(unknownCard.statusCode).toBe(404);
    const emptyGoal = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: '' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(emptyGoal.statusCode).toBe(400);
    await server.close();
  });
});

describe('GET /api/v1/runs/:id + events', () => {
  it('404s unknown runs and returns the full detail shape', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999',
      headers: headersWith(jar),
    });
    expect(missing.statusCode).toBe(404);

    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      run: { id: number };
      planRevisions: unknown[];
      questions: unknown[];
      decisions: unknown[];
      failureReason: string | null;
    };
    expect(body.run.id).toBe(runId);
    expect(body.planRevisions).toEqual([]);
    expect(body.questions).toEqual([]);
    expect(body.decisions).toEqual([]);
    // A run that never failed carries no failure reason (F3 review P3).
    expect(body.failureReason).toBeNull();

    const events = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/events`,
      headers: headersWith(jar),
    });
    expect(events.statusCode).toBe(200);
    const eventBody = events.json() as {
      events: Array<{ type: string; runId?: number; seq: number }>;
      nextCursor: number;
    };
    expect(eventBody.events.map((event) => event.type)).toEqual(['run.created']);
    expect(eventBody.events.every((event) => event.runId === runId)).toBe(true);
    expect(eventBody.nextCursor).toBe(eventBody.events[0]!.seq);
    await server.close();
  });

  it('scopes events per run across concurrent runs', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const createdA = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'A' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const a = (createdA.json() as { run: { id: number } }).run.id;
    const createdB = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'B' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const b = (createdB.json() as { run: { id: number } }).run.id;
    const pageA = (
      await server.inject({
        method: 'GET',
        url: `/api/v1/runs/${String(a)}/events`,
        headers: headersWith(jar),
      })
    ).json() as { events: Array<{ runId?: number }>; nextCursor: number };
    expect(pageA.events).toHaveLength(1);
    expect(pageA.events[0]?.runId).toBe(a);
    const pageB = (
      await server.inject({
        method: 'GET',
        url: `/api/v1/runs/${String(b)}/events`,
        headers: headersWith(jar),
      })
    ).json() as { events: Array<{ runId?: number }> };
    expect(pageB.events).toHaveLength(1);
    expect(pageB.events[0]?.runId).toBe(b);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/plan', () => {
  it.each([undefined, true])('stores a plan revision with local-only = %s', async (localOnly) => {
    await makeAccount();
    const endpoint = await createFake();
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);

    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'Implement the feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;

    const plan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1, localOnly },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(plan.statusCode).toBe(200);
    const body = plan.json() as {
      outcome: string;
      duplicate: boolean;
      run: { state: string; stateVersion: number };
      planRevision: { revision: number; frozen: boolean; schemaVersion: number };
      roleCall: { role: string; alias: string; usageStatus: string };
    };
    expect(body.duplicate).toBe(false);
    expect(body.outcome).toBe('plan-submitted');
    expect(body.run.state).toBe('awaiting_plan_approval');
    expect(body.run.stateVersion).toBe(3);
    expect(body.planRevision.revision).toBe(1);
    expect(body.planRevision.frozen).toBe(false);
    expect(body.planRevision.schemaVersion).toBe(1);
    expect(body.roleCall).toEqual({
      role: 'coordinator',
      alias: 'fake-local',
      usageStatus: 'recorded',
    });
    await server.close();
  });

  it('replays the original plan result for an identical key + intent', async () => {
    await makeAccount();
    const endpoint = await createFake();
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'Implement the feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;

    const key = randomUUID();
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json() as { planRevision: { revision: number }; duplicate: boolean };
    expect(firstBody.duplicate).toBe(false);

    // Same key + same intent (the run moved on, but the ledger replays
    // the ORIGINAL result without touching the run again).
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as {
      planRevision: { revision: number };
      duplicate: boolean;
      run: { stateVersion: number };
    };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.planRevision.revision).toBe(firstBody.planRevision.revision);
    expect(replayBody.run.stateVersion).toBe(3); // unchanged by the replay

    // The detail view confirms exactly ONE revision exists.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const detailBody = detail.json() as { planRevisions: unknown[] };
    expect(detailBody.planRevisions).toHaveLength(1);
    await server.close();
  });

  it('conflicting reuse of a plan key is a typed 409', async () => {
    await makeAccount();
    const endpoint = await createFake();
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const key = randomUUID();
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, key),
    });
    const conflict = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 2 },
      headers: mutationHeaders(jar, key),
    });
    expect(conflict.statusCode).toBe(409);
    await server.close();
  });

  it('refuses a stale expected state version (409, run untouched)', async () => {
    await makeAccount();
    const endpoint = await createFake();
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 99 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(stale.statusCode).toBe(409);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const body = detail.json() as { run: { state: string; stateVersion: number } };
    expect(body.run.state).toBe('draft');
    expect(body.run.stateVersion).toBe(1);
    await server.close();
  });

  it('reports the wrong-key scenario as provider-failed (run failed, actionable)', async () => {
    await makeAccount();
    const expected = ['corr', 'ect', '-', 'k', 'e', 'y'].join('');
    const wrong = ['wron', 'g', '-', 'k', 'e', 'y'].join('');
    const endpoint = await startLitellmFake({ requireApiKey: expected });
    liveFakes.push(endpoint);
    process.env[LITELLM_KEY_ENV_NAME] = wrong;
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;

    const plan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(plan.statusCode).toBe(200);
    const body = plan.json() as {
      outcome: string;
      run: { state: string };
      providerFailure?: string;
    };
    expect(body.outcome).toBe('provider-failed');
    expect(body.run.state).toBe('failed');
    expect(body.providerFailure).toContain('401');
    // The failure is a run fact (event), not a leak: the response
    // carries the reason, never the credential.
    expect(plan.body).not.toContain(wrong);
    expect(plan.body).not.toContain(expected);
    await server.close();
  });

  it('reports malformed coordinator output as provider-failed', async () => {
    await makeAccount();
    const endpoint = await startLitellmFake({ responseText: 'not json at all' });
    liveFakes.push(endpoint);
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const plan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(plan.statusCode).toBe(200);
    const body = plan.json() as {
      outcome: string;
      run: { state: string };
      providerFailure?: string;
    };
    expect(body.outcome).toBe('provider-failed');
    expect(body.run.state).toBe('failed');
    expect(body.providerFailure).toBeDefined();
    await server.close();
  });

  it('persists the failure reason on the detail so a reopened failed run recovers it (F3 review P3, gap 12)', async () => {
    await makeAccount();
    const endpoint = await startLitellmFake({ responseText: 'not json at all' });
    liveFakes.push(endpoint);
    const server = await buildServer();
    const jar = await signIn(server);
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const plan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(plan.statusCode).toBe(200);
    expect((plan.json() as { outcome: string }).outcome).toBe('provider-failed');

    // The failure reason is persisted on the run's DETAIL (recorded on
    // the failed transition event) — reopening the failed run recovers
    // the actionable reason instead of showing only "Failed". This is
    // the server-side guarantee behind the panel no longer holding the
    // reason in component state.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as { run: { state: string }; failureReason: string | null };
    expect(detailBody.run.state).toBe('failed');
    expect(detailBody.failureReason).toContain('provider failure:');
    await server.close();
  });

  it('denies local-only plans BEFORE any state change (403)', async () => {
    await makeAccount();
    const endpoint = await createFake();
    const server = await buildServer();
    const jar = await signIn(server);
    // A cloud-classified default route: local-only planning is denied.
    await saveSettings(server, jar, endpoint.url, { classification: 'cloud' });
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const denied = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1, localOnly: true },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(denied.statusCode).toBe(403);
    // The run was NOT consumed: still draft, version 1.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const body = detail.json() as { run: { state: string; stateVersion: number } };
    expect(body.run.state).toBe('draft');
    expect(body.run.stateVersion).toBe(1);
    // And the endpoint was never contacted.
    expect(endpoint.requests()).toHaveLength(0);
    await server.close();
  });

  it('409s when provider settings are not configured', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const unconfigured = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(unconfigured.statusCode).toBe(409);
    await server.close();
  });
});

describe('POST /api/v1/runs/:id/decisions', () => {
  /** Drive a run to awaiting_plan_approval; returns {runId, version}. */
  async function driveToApproval(server: FastifyInstance, jar: Jar): Promise<{ runId: number }> {
    const endpoint = await createFake();
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'Implement the feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    return { runId };
  }

  it('approve: freezes the revision and moves the run to executing', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);

    const decision = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: {
        kind: 'plan',
        decision: 'approve',
        expectedRunVersion: 3,
        targetPlanRevision: 1,
        reason: 'looks good',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(decision.statusCode).toBe(200);
    const body = decision.json() as {
      decision: { outcome: string; kind: string };
      run: { state: string; stateVersion: number };
      transition: { from: string; to: string } | null;
      duplicate: boolean;
    };
    expect(body.duplicate).toBe(false);
    expect(body.decision.outcome).toBe('recorded');
    expect(body.run.state).toBe('executing');
    expect(body.run.stateVersion).toBe(4);
    expect(body.transition).toEqual({ from: 'awaiting_plan_approval', to: 'executing' });

    // The revision is frozen; the decision + freeze events exist.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const detailBody = detail.json() as {
      planRevisions: Array<{ revision: number; frozen: boolean; frozenAt: string | null }>;
      decisions: unknown[];
    };
    expect(detailBody.planRevisions[0]?.frozen).toBe(true);
    expect(detailBody.planRevisions[0]?.frozenAt).not.toBeNull();
    expect(detailBody.decisions).toHaveLength(1);
    const events = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/events`,
      headers: headersWith(jar),
    });
    const eventTypes = (events.json() as { events: Array<{ type: string }> }).events.map(
      (event) => event.type,
    );
    expect(eventTypes).toContain('plan.revision-frozen');
    expect(eventTypes).toContain('decision.recorded');
    await server.close();
  });

  it('replay of an approve decision does no extra work (M0-03)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);
    const key = randomUUID();
    const payload = {
      kind: 'plan' as const,
      decision: 'approve',
      expectedRunVersion: 3,
      targetPlanRevision: 1,
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(200);
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as { duplicate: boolean; run: { stateVersion: number } };
    expect(replayBody.duplicate).toBe(true);
    // No extra work: the run version did not move again, one decision.
    expect(replayBody.run.stateVersion).toBe(4);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const detailBody = detail.json() as { decisions: unknown[]; run: { stateVersion: number } };
    expect(detailBody.decisions).toHaveLength(1);
    expect(detailBody.run.stateVersion).toBe(4);
    await server.close();
  });

  it('a stale decision is refused (409) and records nothing', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);
    const stale = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'plan', decision: 'approve', expectedRunVersion: 1, targetPlanRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(stale.statusCode).toBe(409);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const detailBody = detail.json() as { decisions: unknown[]; run: { state: string } };
    expect(detailBody.decisions).toHaveLength(0);
    expect(detailBody.run.state).toBe('awaiting_plan_approval');
    await server.close();
  });

  it('approving an already-frozen revision conflicts (409), records nothing', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);
    // Approve once (run -> executing, version 4).
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    // A SECOND approve of the frozen revision (current version): typed
    // 409 conflict, no second decision, no transition.
    const again = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'plan', decision: 'approve', expectedRunVersion: 4, targetPlanRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(again.statusCode).toBe(409);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const detailBody = detail.json() as { decisions: unknown[]; run: { stateVersion: number } };
    expect(detailBody.decisions).toHaveLength(1);
    expect(detailBody.run.stateVersion).toBe(4);
    await server.close();
  });

  it('reject returns to planning; a new revision can then be approved', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);

    const reject = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: {
        kind: 'plan',
        decision: 'reject',
        expectedRunVersion: 3,
        targetPlanRevision: 1,
        reason: 'needs work',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(reject.statusCode).toBe(200);
    const rejectBody = reject.json() as { run: { state: string }; transition: { to: string } };
    expect(rejectBody.run.state).toBe('planning');
    expect(rejectBody.transition?.to).toBe('planning');

    // Re-plan (the coordinator fake serves the same plan shape).
    const replan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 4 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(replan.statusCode).toBe(200);
    const replanBody = replan.json() as {
      planRevision: { revision: number };
      run: { state: string; stateVersion: number };
    };
    expect(replanBody.planRevision.revision).toBe(2);
    expect(replanBody.run.state).toBe('awaiting_plan_approval');

    // Approve revision 2.
    const approve = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: {
        kind: 'plan',
        decision: 'approve',
        expectedRunVersion: replanBody.run.stateVersion,
        targetPlanRevision: 2,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(approve.statusCode).toBe(200);
    const approveBody = approve.json() as { run: { state: string } };
    expect(approveBody.run.state).toBe('executing');
    await server.close();
  });

  it('reject-terminate rejects the run (terminal)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);
    const terminate = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: {
        kind: 'plan',
        decision: 'reject-terminate',
        expectedRunVersion: 3,
        targetPlanRevision: 1,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(terminate.statusCode).toBe(200);
    const body = terminate.json() as { run: { state: string }; transition: { to: string } };
    expect(body.run.state).toBe('rejected');
    expect(body.transition?.to).toBe('rejected');
    await server.close();
  });

  it('validates the decision vocabulary and targets', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);
    // Unknown decision value for the kind (400).
    const unknown = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'plan', decision: 'maybe', expectedRunVersion: 3, targetPlanRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(unknown.statusCode).toBe(400);
    // Plan decision without a target revision (400).
    const noTarget = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'plan', decision: 'approve', expectedRunVersion: 3 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(noTarget.statusCode).toBe(400);
    // Unknown kind (schema 400).
    const badKind = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'vibes', decision: 'approve', expectedRunVersion: 3 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(badKind.statusCode).toBe(400);
    // Question kind is refused at this surface (400 — answer flow).
    const questionKind = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'question', decision: 'answer', expectedRunVersion: 3 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(questionKind.statusCode).toBe(400);
    await server.close();
  });

  it('records a command grant (bindings required; no transition outside the blocker)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const { runId } = await driveToApproval(server, jar);

    // Missing bindings (400).
    const missing = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'command', decision: 'grant', expectedRunVersion: 3 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(missing.statusCode).toBe(400);

    // Full bindings: recorded, no transition (the run is awaiting plan
    // approval, not blocked on a command).
    const grant = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: {
        kind: 'command',
        decision: 'grant',
        expectedRunVersion: 3,
        // F4 review #2 (P1): command grants bind the approved revision
        // + the planned command (not just the payload fields).
        targetPlanRevision: 1,
        grant: {
          commandId: 'cmd-1',
          executable: 'npm',
          arguments: ['test'],
          workingDirectory: '.',
          effectivePolicy: 'contained',
        },
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(grant.statusCode).toBe(200);
    const body = grant.json() as {
      decision: {
        executable: string | null;
        arguments: string[] | null;
        effectivePolicy: string | null;
      };
      transition: unknown;
      run: { stateVersion: number };
    };
    expect(body.decision.executable).toBe('npm');
    expect(body.decision.arguments).toEqual(['test']);
    expect(body.decision.effectivePolicy).toBe('contained');
    expect(body.transition).toBeNull();
    expect(body.run.stateVersion).toBe(3);
    await server.close();
  });
});

describe('questions + cancel/resume', () => {
  /** Drive a run to `executing` (plan approved). */
  async function driveToExecuting(server: FastifyInstance, jar: Jar): Promise<number> {
    const endpoint = await createFake();
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: { kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    return runId;
  }

  it('asks a blocking question and answers it once-only', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const runId = await driveToExecuting(server, jar);

    // The plan revision id: read it from the detail view.
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const detailBody = detail.json() as { planRevisions: Array<{ id: number }> };
    const revisionId = detailBody.planRevisions[0]!.id;

    const asked = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions`,
      payload: {
        planRevisionId: revisionId,
        question: 'Which database should I use?',
        expectedStateVersion: 4,
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(asked.statusCode).toBe(201);
    const askedBody = asked.json() as {
      question: { id: number; state: string };
      run: { state: string; stateVersion: number };
    };
    expect(askedBody.question.state).toBe('open');
    expect(askedBody.run.state).toBe('awaiting_answer');
    expect(askedBody.run.stateVersion).toBe(5);

    const answered = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions/${String(askedBody.question.id)}/answer`,
      payload: { answer: 'SQLite', expectedStateVersion: 5 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(answered.statusCode).toBe(200);
    const answeredBody = answered.json() as {
      question: { state: string; answer: string };
      run: { state: string };
    };
    expect(answeredBody.question.state).toBe('answered');
    expect(answeredBody.question.answer).toBe('SQLite');
    expect(answeredBody.run.state).toBe('executing');

    // Answering again: typed 409 (once-only).
    const again = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions/${String(askedBody.question.id)}/answer`,
      payload: { answer: 'again', expectedStateVersion: 6 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(again.statusCode).toBe(409);

    // Replaying the ASK with the same key + intent returns the original
    // question (200, duplicate) — no second question, no transition.
    const askKey = randomUUID();
    const askPayload = {
      planRevisionId: revisionId,
      question: 'Which database should I use?',
      expectedStateVersion: 4,
    };
    const askFirst = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions`,
      payload: askPayload,
      headers: mutationHeaders(jar, askKey),
    });
    // The run moved on (version 6); the stale ask 409s — but the LEDGER
    // replay of the original key returns the original result... the run
    // state makes the transition illegal, so use a fresh run instead:
    expect(askFirst.statusCode).toBe(409);
    await server.close();
  });

  it('replays an identical question ask (duplicate -> original result)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const runId = await driveToExecuting(server, jar);
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const revisionId = (detail.json() as { planRevisions: Array<{ id: number }> }).planRevisions[0]!
      .id;

    const key = randomUUID();
    const payload = {
      planRevisionId: revisionId,
      question: 'Which cache should I use?',
      expectedStateVersion: 4,
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(first.statusCode).toBe(201);
    // Same key + same intent: the ORIGINAL question comes back with
    // duplicate=true — no second question, no extra transition.
    const replay = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions`,
      payload,
      headers: mutationHeaders(jar, key),
    });
    expect(replay.statusCode).toBe(200);
    const replayBody = replay.json() as {
      duplicate: boolean;
      question: { id: number };
      run: { stateVersion: number };
    };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.question.id).toBe((first.json() as { question: { id: number } }).question.id);
    expect(replayBody.run.stateVersion).toBe(5);
    await server.close();
  });

  it('refuses a question when the run is not executing (400, rolled back)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    // Drive to awaiting_plan_approval (NOT executing): a question can
    // only block an executing run.
    const endpoint = await createFake();
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const detail = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const revisionId = (detail.json() as { planRevisions: Array<{ id: number }> }).planRevisions[0]!
      .id;

    // The question insert would succeed, but the executing ->
    // awaiting_answer transition is illegal here — the ONE transaction
    // rolls both back (no orphan question, run unchanged).
    const asked = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/questions`,
      payload: { planRevisionId: revisionId, question: 'x?', expectedStateVersion: 3 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(asked.statusCode).toBe(400);
    const after = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}`,
      headers: headersWith(jar),
    });
    const afterBody = after.json() as {
      run: { state: string; stateVersion: number };
      questions: unknown[];
    };
    expect(afterBody.run.state).toBe('awaiting_plan_approval');
    expect(afterBody.run.stateVersion).toBe(3);
    expect(afterBody.questions).toHaveLength(0);
    await server.close();
  });

  it('cancels a run (terminal) and refuses a second cancel', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const runId = await driveToExecuting(server, jar);
    const cancelled = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: 4, reason: 'no longer needed' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(cancelled.statusCode).toBe(200);
    expect((cancelled.json() as { run: { state: string } }).run.state).toBe('cancelled');
    const again = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/cancel`,
      payload: { expectedStateVersion: 5 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(again.statusCode).toBe(400); // terminal: no outgoing transitions
    await server.close();
  });

  it('refuses resume on a non-paused run (400)', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const runId = await driveToExecuting(server, jar);
    const resume = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/resume`,
      payload: { expectedStateVersion: 4 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(resume.statusCode).toBe(400);
    await server.close();
  });

  it('404s unknown runs on the mutation surface', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    for (const [method, url, payload] of [
      ['POST', '/api/v1/runs/999/plan', { expectedStateVersion: 1 }],
      [
        'POST',
        '/api/v1/runs/999/decisions',
        { kind: 'plan', decision: 'approve', expectedRunVersion: 1 },
      ],
      ['POST', '/api/v1/runs/999/cancel', { expectedStateVersion: 1 }],
      ['POST', '/api/v1/runs/999/resume', { expectedStateVersion: 1 }],
    ] as const) {
      const res = await server.inject({
        method,
        url,
        payload,
        headers: mutationHeaders(jar, randomUUID()),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    await server.close();
  });

  it('404s unknown runs on the events route too', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/events',
      headers: headersWith(jar),
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
  });

  it('rejects malformed route ids (400) and honors event query bounds', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const malformed = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/not-a-number',
      headers: headersWith(jar),
    });
    expect(malformed.statusCode).toBe(400);
    const malformedEvents = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/0/events',
      headers: headersWith(jar),
    });
    expect(malformedEvents.statusCode).toBe(400);

    // Explicit cursor + limit are honored (the defaults are covered by
    // the other event tests).
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const paged = await server.inject({
      method: 'GET',
      url: `/api/v1/runs/${String(runId)}/events?after=0&limit=50`,
      headers: headersWith(jar),
    });
    expect(paged.statusCode).toBe(200);
    const pagedBody = paged.json() as { events: unknown[]; nextCursor: number };
    expect(pagedBody.events).toHaveLength(1);
    await server.close();
  });

  it('records a decision carrying a target digest', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    // Drive to awaiting_plan_approval.
    const endpoint = await createFake();
    await saveSettings(server, jar, endpoint.url);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const decision = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/decisions`,
      payload: {
        kind: 'plan',
        decision: 'approve',
        expectedRunVersion: 3,
        targetPlanRevision: 1,
        targetDigest: 'sha256:abc123',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(decision.statusCode).toBe(200);
    const body = decision.json() as { decision: { targetDigest: string | null } };
    expect(body.decision.targetDigest).toBe('sha256:abc123');
    await server.close();
  });

  it('runs the planner through injected provider deps (no network fake)', async () => {
    await makeAccount();
    // A scripted fetch replaces the endpoint entirely: the route's
    // providerDeps injection is wired through planRun -> callRole.
    const planBody = coordinatorPlan('Implement the feature');
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          model: 'fake-local',
          choices: [{ message: { role: 'assistant', content: planBody }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const server = await buildServer({ fetchImpl, timeoutMs: 1000 });
    const jar = await signIn(server);
    await saveSettings(server, jar, 'https://provider.invalid');
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'Implement the feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    const runId = (created.json() as { run: { id: number } }).run.id;
    const plan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/plan`,
      payload: { expectedStateVersion: 1 },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(plan.statusCode).toBe(200);
    const body = plan.json() as { outcome: string; run: { state: string } };
    expect(body.outcome).toBe('plan-submitted');
    expect(body.run.state).toBe('awaiting_plan_approval');
    await server.close();
  });
});

describe('M2 access-policy routes', () => {
  async function createRun(server: FastifyInstance, jar: Jar): Promise<number> {
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/runs',
      payload: { cardId, projectId, goal: 'Implement the feature' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(created.statusCode).toBe(201);
    return (created.json() as { run: { id: number } }).run.id;
  }
  it('sets project defaults and task override over HTTP, rejecting unknown runs', async () => {
    await makeAccount();
    const server = await buildServer();
    const jar = await signIn(server);
    const defaults = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(projectId)}/access-defaults`,
      payload: {
        accessMode: 'workspace',
        approval: 'request-confirmation',
        containment: 'contained',
      },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(defaults.statusCode).toBe(200);
    const runId = await createRun(server, jar);
    const override = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/access-override`,
      payload: { accessMode: 'read-only' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(override.statusCode).toBe(200);
    expect(override.json().policy).toEqual({ accessMode: 'read-only' });
    const missing = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/9999/access-override',
      payload: { accessMode: 'read-only' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(missing.statusCode).toBe(404);
    const review = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/access-review`,
      payload: { accessMode: 'full-access', approval: 'request-confirmation', containment: 'none' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(review.statusCode).toBe(200);
    const revoke = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/access-review/revoke`,
      payload: { accessMode: 'full-access', approval: 'request-confirmation', containment: 'none' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(revoke.statusCode).toBe(200);
    const bad = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${String(runId)}/access-review`,
      payload: { accessMode: 'anywhere', approval: 'request-confirmation', containment: 'none' },
      headers: mutationHeaders(jar, randomUUID()),
    });
    expect(bad.statusCode).toBe(400);
  });
});
