/**
 * Review-8: launch-created run replan after rejection, and real-route
 * failed-launch retry on new / previously-revised cards.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
import { launchRoutes } from '../../src/server/routes/launch.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { createTaskLaunch, getPlanningIntent } from '../../src/server/launch/store.js';
import { dispatchPlanningIntent } from '../../src/server/launch/dispatcher.js';
import { updateCard } from '../../src/server/board/cards.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import type { RoleCallDeps } from '../../src/server/provider/client.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
let app: AppDatabase;
let root: string;
const fakes: LitellmFake[] = [];
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'acc-review8-'));
  mkdirSync(join(root, 'proj'), { recursive: true });
  app
    .statement(
      "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('Alpha', ?, 1, '2026-12-26T00:00:00.000Z', 1)",
    )
    .run(join(root, 'proj'));
});
afterEach(async () => {
  for (const f of fakes.splice(0)) {
    await f.close();
  }
  app.close();
  rmSync(root, { recursive: true, force: true });
});
type Jar = Map<string, string>;
function merge(jar: Jar, res: { headers: Record<string, unknown> }) {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const e of list) {
    const f = String(e).split(';')[0] ?? '';
    const i = f.indexOf('=');
    if (i <= 0) {
      continue;
    }
    const n = f.slice(0, i).trim();
    const v = f.slice(i + 1).trim();
    if (!v) {
      jar.delete(n);
    } else {
      jar.set(n, v);
    }
  }
}
async function build(providerDeps?: RoleCallDeps): Promise<FastifyInstance> {
  await createAccount(app, { username: 'owner', credential: await hashPassword('horse', FLOOR) });
  const s = Fastify({ logger: false });
  await s.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  s.setErrorHandler((e, _r, reply) => {
    const m = mapErrorToEnvelope(e);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await s.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await s.register(providerRoutes, { db: app });
  await s.register(runRoutes, { db: app, ...(providerDeps ? { providerDeps } : {}) });
  await s.register(launchRoutes, { db: app });
  await s.ready();
  return s;
}
async function signIn(server: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  merge(
    jar,
    await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    }),
  );
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: 'horse' },
    headers: {
      cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    },
  });
  merge(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`sign-in ${login.statusCode}`);
  }
  return jar;
}
function headers(jar: Jar, key?: string): Record<string, string> {
  const h: Record<string, string> = {
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
  };
  if (key) {
    h['idempotency-key'] = key;
  }
  return h;
}
function planJson(goal: string): string {
  return JSON.stringify({
    goal,
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x',
      },
    ],
    roleAssignments: { coordinator: 'fake-local', worker: 'fake-local', reviewer: 'fake-local' },
    readScope: ['src/'],
    commands: [],
  });
}
async function saveSettings(server: FastifyInstance, jar: Jar, endpoint: string, rev: number) {
  const res = await server.inject({
    method: 'PUT',
    url: '/api/v1/provider/settings',
    payload: {
      endpoint,
      defaultModel: 'fake-local',
      models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
      roleOverrides: {},
      reviewerAlternatives: [],
      expectedRevision: rev,
    },
    headers: headers(jar, randomUUID()),
  });
  if (res.statusCode !== 200) {
    throw new Error(`settings ${res.statusCode} ${res.body}`);
  }
}
describe('review-8 launch replan after rejection', () => {
  it('dispatched launch intent allows version-checked replan to revision 2 with one more coordinator call', async () => {
    const fake = await startLitellmFake({ responseText: planJson('Launch plan') });
    fakes.push(fake);
    let calls = 0;
    const providerDeps: RoleCallDeps = {
      fetchImpl: (async (...a: Parameters<typeof fetch>) => {
        calls++;
        return fetch(...a);
      }) as typeof fetch,
    };
    const server = await build(providerDeps);
    const jar = await signIn(server);
    await saveSettings(server, jar, fake.url, 0);
    const receipt = createTaskLaunch(
      app,
      1,
      {
        title: 'Launch',
        goal: 'Launch plan',
        inQueue: true,
        startPlanning: true,
        expectedModeRevision: 1,
        expectedSettingsRevision: 1,
      },
      { actor: 'owner' },
    );
    expect(receipt.planningIntentId).not.toBeNull();
    const dispatched = await dispatchPlanningIntent(app, receipt.planningIntentId!, {
      actor: 'owner',
      fetchImpl: providerDeps.fetchImpl,
    });
    expect(dispatched?.dispatched).toBe(true);
    expect(getPlanningIntent(app, receipt.planningIntentId!)?.state).toBe('dispatched');
    expect(calls).toBe(1);
    const detail = (
      await server.inject({
        method: 'GET',
        url: `/api/v1/runs/${receipt.runId}`,
        headers: headers(jar),
      })
    ).json() as { run: { stateVersion: number } };
    const reject = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${receipt.runId}/decisions`,
      payload: {
        kind: 'plan',
        decision: 'reject',
        expectedRunVersion: detail.run.stateVersion,
        targetPlanRevision: 1,
      },
      headers: headers(jar, randomUUID()),
    });
    expect(reject.statusCode).toBe(200);
    const afterReject = (
      await server.inject({
        method: 'GET',
        url: `/api/v1/runs/${receipt.runId}`,
        headers: headers(jar),
      })
    ).json() as { run: { state: string; stateVersion: number } };
    expect(afterReject.run.state).toBe('planning');
    const replan = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${receipt.runId}/plan`,
      payload: { expectedStateVersion: afterReject.run.stateVersion },
      headers: headers(jar, randomUUID()),
    });
    expect(replan.statusCode).toBe(200);
    expect((replan.json() as { planRevision: { revision: number } }).planRevision.revision).toBe(2);
    expect(calls).toBe(2);
    await server.close();
  });
});
describe('review-8 real-route failed retry', () => {
  async function launch(server: FastifyInstance, jar: Jar, payload: Record<string, unknown>) {
    return server.inject({
      method: 'POST',
      url: '/api/v1/projects/1/task-launches',
      payload,
      headers: headers(jar, randomUUID()),
    });
  }
  it('new card: provider failure then retry with current revision creates new run, one fresh intent', async () => {
    const bad = await startLitellmFake({ responseText: 'not json' });
    fakes.push(bad);
    const server = await build();
    const jar = await signIn(server);
    await saveSettings(server, jar, bad.url, 0);
    const first = await launch(server, jar, {
      title: 'New card',
      goal: 'Do new',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: 1,
    });
    expect(first.statusCode).toBe(201);
    const r1 = first.json() as {
      data: { cardId: number; runId: number };
      dispatch: { outcome: string };
    };
    expect(r1.dispatch.outcome).toBe('provider-failed');
    const good = await startLitellmFake({ responseText: planJson('Do new') });
    fakes.push(good);
    await saveSettings(server, jar, good.url, 1);
    const retry = await launch(server, jar, {
      cardId: r1.data.cardId,
      expectedCardRevision: 1,
      goal: 'Do new',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: 2,
    });
    expect(retry.statusCode).toBe(201);
    const r2 = retry.json() as {
      data: { cardId: number; runId: number };
      dispatch: { outcome: string };
    };
    expect(r2.data.cardId).toBe(r1.data.cardId);
    expect(r2.data.runId).not.toBe(r1.data.runId);
    expect(r2.dispatch.outcome).toBe('plan-submitted');
    const intents = app
      .statement<{ c: number }>('SELECT COUNT(*) AS c FROM planning_intents WHERE run_id = ?')
      .get(r2.data.runId) as { c: number };
    expect(intents.c).toBe(1);
    await server.close();
  });
  it('previously revised card: retry uses revision 3, not 0', async () => {
    const bad = await startLitellmFake({ responseText: 'not json' });
    fakes.push(bad);
    const server = await build();
    const jar = await signIn(server);
    await saveSettings(server, jar, bad.url, 0);
    const cardId = Number(
      app
        .statement(
          "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1, 'default', 'Old', '', 'open', 1, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z')",
        )
        .run().lastInsertRowid,
    );
    updateCard(app, cardId, { expectedRevision: 1, title: 'Old v2' }, { actor: 'owner' });
    updateCard(app, cardId, { expectedRevision: 2, title: 'Old v3' }, { actor: 'owner' });
    const first = await launch(server, jar, {
      cardId,
      expectedCardRevision: 3,
      goal: 'Old goal',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: 1,
    });
    expect(first.statusCode).toBe(201);
    expect((first.json() as { dispatch: { outcome: string } }).dispatch.outcome).toBe(
      'provider-failed',
    );
    const good = await startLitellmFake({ responseText: planJson('Old goal') });
    fakes.push(good);
    await saveSettings(server, jar, good.url, 1);
    const stale = await launch(server, jar, {
      cardId,
      expectedCardRevision: 0,
      goal: 'Old goal',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: 2,
    });
    expect(stale.statusCode).toBe(409);
    // The first launch queued the card, bumping it past 3: retry must use
    // the live revision, not the pre-launch or 0 revision.
    const liveRevision = (
      app
        .statement<{ revision: number }>('SELECT revision FROM cards WHERE id = ?')
        .get(cardId) as { revision: number }
    ).revision;
    expect(liveRevision).toBeGreaterThan(3);
    const retry = await launch(server, jar, {
      cardId,
      expectedCardRevision: liveRevision,
      goal: 'Old goal',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: 2,
    });
    expect(retry.statusCode).toBe(201);
    expect((retry.json() as { data: { runId: number } }).data.runId).not.toBe(
      (first.json() as { data: { runId: number } }).data.runId,
    );
    await server.close();
  });
});

describe('review-9 replan requires rejected-plan marker', () => {
  it('dispatched + sent planning run without rejection is blocked after restart with zero coordinator calls', async () => {
    saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
    );
    const receipt = createTaskLaunch(
      app,
      1,
      {
        title: 'In flight',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedModeRevision: 1,
        expectedSettingsRevision: 1,
      },
      { actor: 'owner' },
    );
    app
      .statement(
        "UPDATE planning_intents SET state='dispatched', claimed_at='2026-12-26T10:00:00.000Z', sent_at='2026-12-26T10:00:01.000Z', generation=1 WHERE id=?",
      )
      .run(receipt.planningIntentId);
    app.statement("UPDATE runs SET state='planning' WHERE id = ?").run(receipt.runId);
    let calls = 0;
    const server = await build({
      fetchImpl: (async () => {
        calls++;
        return new Response('{}', { status: 200 });
      }) as never,
    });
    const jar = await signIn(server);
    const version = (
      app
        .statement<{ state_version: number }>('SELECT state_version FROM runs WHERE id = ?')
        .get(receipt.runId) as { state_version: number }
    ).state_version;
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${receipt.runId}/plan`,
      payload: { expectedStateVersion: version },
      headers: headers(jar, randomUUID()),
    });
    expect(res.statusCode).toBe(409);
    expect(calls).toBe(0);
    await server.close();
  });
});
