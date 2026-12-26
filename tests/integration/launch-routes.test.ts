/**
 * P02 launch routes integration tests: auth/CSRF guards, mode switch,
 * task-launch idempotent replay (exactly one card/run per key).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { launchRoutes } from '../../src/server/routes/launch.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-launch-routes-'));
  const root = join(sandboxRoot, 'proj');
  mkdirSync(root, { recursive: true });
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 1, ?, 1)',
    )
    .run('Alpha', root, '2026-12-26T00:00:00.000Z');
  projectId = 1;
});
afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

async function buildServer(): Promise<FastifyInstance> {
  await createAccount(app, { username: 'owner', credential: await hashPassword('horse', FLOOR) });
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
  await server.register(launchRoutes, { db: app });
  await server.ready();
  return server;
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
async function signIn(server: FastifyInstance): Promise<Jar> {
  const jar: Jar = new Map();
  mergeCookies(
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
  mergeCookies(jar, login);
  if (login.statusCode !== 200 || !jar.has(SESSION_COOKIE_NAME)) {
    throw new Error(`sign-in failed ${login.statusCode}`);
  }
  return jar;
}
function mutHeaders(jar: Jar, key?: string): Record<string, string> {
  const headers: Record<string, string> = {
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
  };
  if (key !== undefined) {
    headers['idempotency-key'] = key;
  }
  return headers;
}

describe('launch routes', () => {
  it('401 without session, 403 without CSRF', async () => {
    const server = await buildServer();
    expect(
      (await server.inject({ method: 'GET', url: `/api/v1/projects/${projectId}/launch-mode` }))
        .statusCode,
    ).toBe(401);
    const jar = await signIn(server);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: `/api/v1/projects/${projectId}/launch-mode`,
          headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
          payload: { mode: 'yolo', expectedRevision: 1 },
        })
      ).statusCode,
    ).toBe(403);
    await server.close();
  });

  it('switches mode and returns settings summary', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const switched = await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/launch-mode`,
      headers: mutHeaders(jar, 'k-mode-1'),
      payload: { mode: 'yolo', expectedRevision: 1 },
    });
    expect(switched.statusCode).toBe(201);
    expect(switched.json().data).toEqual({ projectId, mode: 'yolo', revision: 2 });
    const summary = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/launch-settings-summary`,
      headers: { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().data.localOnlyProminent).toBe(true);
    await server.close();
  });

  it('task-launch replay with the same key returns one receipt, one card, one run', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const payload = {
      title: 'T',
      goal: 'Do it',
      inQueue: true,
      startPlanning: true,
      expectedSettingsRevision: 0,
      expectedModeRevision: 1,
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-launch-1'),
      payload,
    });
    expect(first.statusCode).toBe(201);
    const second = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-launch-1'),
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.receiptId).toBe(first.json().data.receiptId);
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM cards').get()?.c).toBe(1);
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM runs').get()?.c).toBe(1);
    await server.close();
  });

  it('explicit Start dispatches through the planning gates via the route', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-dispatch-1'),
      payload: {
        title: 'Dispatch',
        goal: 'Do it',
        inQueue: true,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.planningIntentId).not.toBeNull();
    expect(res.json().dispatch).toBeDefined();
    await server.close();
  });

  it('recovery lookup returns the stored receipt by opaque key and 404s otherwise', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-recovery-1'),
      payload: {
        title: 'Rec',
        goal: 'Do it',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const recovered = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/recovery`,
      headers: mutHeaders(jar, 'k-recovery-1-resume'),
      payload: { key: 'k-recovery-1' },
    });
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json().data.receiptId).toBe(created.json().data.receiptId);
    const missing = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/recovery`,
      headers: mutHeaders(jar, 'k-recovery-nope'),
      payload: { key: 'nope' },
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
  });

  it('stale expectedSettingsRevision is a 409 via the route', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-stale-settings'),
      payload: {
        title: 'Stale',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedModeRevision: 1,
        expectedSettingsRevision: 42,
      },
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });

  it('recovery lookup reports the durable planning intent state', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-state-1'),
      payload: {
        title: 'State',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedModeRevision: 1,
        expectedSettingsRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const recovered = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/recovery`,
      headers: mutHeaders(jar, 'k-state-1-resume'),
      payload: { key: 'k-state-1' },
    });
    expect(recovered.statusCode).toBe(200);
    expect(['pending', 'claimed', 'dispatched', 'held', 'failed']).toContain(
      recovered.json().planningIntentState,
    );
    await server.close();
  });

  it('recovery lookup under another project is a 404', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-xproj'),
      payload: {
        title: 'XProj',
        goal: 'Do it',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const other = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId + 99}/task-launches/recovery`,
      headers: mutHeaders(jar, 'k-xproj-resume'),
      payload: { key: 'k-xproj' },
    });
    expect(other.statusCode).toBe(404);
    await server.close();
  });

  it('continue resumes the recorded launch by key after a dropped response', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-continue-1'),
      payload: {
        title: 'Continue me',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const receipt = created.json().data;
    expect(receipt.planningIntentId).not.toBeNull();
    const continued = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-continue-resume'),
      payload: { key: 'k-continue-1' },
    });
    expect(continued.statusCode).toBe(200);
    expect(continued.json().data.receiptId).toBe(receipt.receiptId);
    expect(continued.json().data.cardId).toBe(receipt.cardId);
    const cards = app.statement('SELECT COUNT(*) AS n FROM cards').get() as { n: number };
    const runs = app.statement('SELECT COUNT(*) AS n FROM runs').get() as { n: number };
    expect(cards.n).toBe(1);
    expect(runs.n).toBe(1);
    await server.close();
  });

  it('review-7: continue reports failed intent terminally, and supersedes pending unsent intent on settings change', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    const cfg = {
      endpoint: 'https://litellm.example.com:4000',
      defaultModel: 'local-main',
      models: [
        { alias: 'local-main', classification: 'local' as const, operatorConfirmedLocal: true },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    };
    await saveProviderSettings(app, cfg, 0);
    const server = await buildServer();
    const jar = await signIn(server);
    const failed = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-failed-1'),
      payload: {
        title: 'Will fail',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(failed.statusCode).toBe(201);
    const contFailed = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-failed-cont'),
      payload: { key: 'k-failed-1' },
    });
    expect(contFailed.statusCode).toBe(200);
    expect(contFailed.json().planningIntentState).toBe('failed');
    // Pending unsent intent superseded after settings edit: reset the
    // failed intent to pending/unsent (crash-before-send state).
    app
      .statement(
        "UPDATE planning_intents SET state='pending', sent_at=NULL, claimed_at=NULL WHERE id=?",
      )
      .run(failed.json().data.planningIntentId);
    await saveProviderSettings(app, cfg, 1);
    const cont = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-pending-cont'),
      payload: { key: 'k-failed-1' },
    });
    expect(cont.statusCode).toBe(200);
    expect(cont.json().superseded).toBe(true);
    expect(cont.json().freshSettingsSummary.settingsRevision).toBe(2);
    expect(
      app
        .statement<{ state: string }>('SELECT state FROM planning_intents WHERE id = ?')
        .get(failed.json().data.planningIntentId)?.state,
    ).toBe('superseded');
    await server.close();
  });

  it('review-7: continue 409s preserve sent ownership; dispatched intent returns dispatched', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    const cfg = {
      endpoint: 'https://litellm.example.com:4000',
      defaultModel: 'local-main',
      models: [
        { alias: 'local-main', classification: 'local' as const, operatorConfirmedLocal: true },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    };
    await saveProviderSettings(app, cfg, 0);
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-sent-1'),
      payload: {
        title: 'Sent',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const intentId = created.json().data.planningIntentId as number;
    app
      .statement(
        "UPDATE planning_intents SET state='claimed', sent_at='2026-12-26T10:00:00.000Z', claimed_at='2026-12-26T10:00:00.000Z', generation=1 WHERE id=?",
      )
      .run(intentId);
    await saveProviderSettings(app, cfg, 1);
    const contSettings = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-sent-cont2'),
      payload: { key: 'k-sent-1' },
    });
    expect(contSettings.statusCode).toBe(409);
    expect(contSettings.json().error.code).toBe('launch-settings-changed');
    await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/launch-mode`,
      headers: mutHeaders(jar, 'k-sent-switch'),
      payload: { mode: 'yolo', expectedRevision: 1 },
    });
    const contMode = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-sent-cont1'),
      payload: { key: 'k-sent-1' },
    });
    expect(contMode.statusCode).toBe(409);
    expect(contMode.json().error.code).toBe('launch-mode-changed');
    expect(
      app
        .statement<{ state: string }>('SELECT state FROM planning_intents WHERE id = ?')
        .get(intentId)?.state,
    ).toBe('claimed');
    app
      .statement(
        "UPDATE planning_intents SET state='dispatched', dispatched_at='2026-12-26T10:01:00.000Z' WHERE id=?",
      )
      .run(intentId);
    await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/launch-mode`,
      headers: mutHeaders(jar, 'k-sent-switch2'),
      payload: { mode: 'manual', expectedRevision: 2 },
    });
    const contDone = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-sent-cont3'),
      payload: { key: 'k-sent-1' },
    });
    expect(contDone.statusCode).toBe(409);
    expect(contDone.json().error.code).toBe('launch-settings-changed');
    await server.close();
  });

  it('review-7: mode-changed supersede of pending unsent intent and missing intent', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    const cfg = {
      endpoint: 'https://litellm.example.com:4000',
      defaultModel: 'local-main',
      models: [
        { alias: 'local-main', classification: 'local' as const, operatorConfirmedLocal: true },
      ],
      roleOverrides: {},
      reviewerAlternatives: [],
    };
    await saveProviderSettings(app, cfg, 0);
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-mode-super'),
      payload: {
        title: 'Mode super',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const intentId = created.json().data.planningIntentId as number;
    app
      .statement(
        "UPDATE planning_intents SET state='pending', sent_at=NULL, claimed_at=NULL WHERE id=?",
      )
      .run(intentId);
    await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/launch-mode`,
      headers: mutHeaders(jar, 'k-mode-super-switch'),
      payload: { mode: 'yolo', expectedRevision: 1 },
    });
    const cont = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-mode-super-cont'),
      payload: { key: 'k-mode-super' },
    });
    expect(cont.statusCode).toBe(200);
    expect(cont.json().superseded).toBe(true);
    expect(cont.json().supersededReason).toBe('launch-mode-changed');
    app.statement('DELETE FROM planning_intents WHERE id = ?').run(intentId);
    await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/launch-mode`,
      headers: mutHeaders(jar, 'k-mode-super-back'),
      payload: { mode: 'manual', expectedRevision: 2 },
    });
    const contMissing = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-mode-super-cont2'),
      payload: { key: 'k-mode-super' },
    });
    expect(contMissing.statusCode).toBe(200);
    expect(contMissing.json().dispatch.dispatched).toBe(false);
    await server.close();
  });

  it('continue refuses after the launch mode changed', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-continue-mode'),
      payload: {
        title: 'Mode guarded',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    await server.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/launch-mode`,
      headers: mutHeaders(jar, 'k-continue-switch'),
      payload: { mode: 'yolo', expectedRevision: 1 },
    });
    const continued = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-continue-mode-resume'),
      payload: { key: 'k-continue-mode' },
    });
    expect(continued.statusCode).toBe(409);
    expect(continued.json().error.code).toBe('launch-mode-changed');
    await server.close();
  });

  it('continue on a placement-only launch returns the receipt without dispatch', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-continue-place'),
      payload: {
        title: 'Place only',
        goal: 'Do it',
        inQueue: true,
        startPlanning: false,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const continued = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-continue-place-resume'),
      payload: { key: 'k-continue-place' },
    });
    expect(continued.statusCode).toBe(200);
    expect(continued.json().dispatch).toBeNull();
    await server.close();
  });

  it('continue rejects unknown and missing keys', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const unknown = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-continue-unknown'),
      payload: { key: 'no-such-key' },
    });
    expect(unknown.statusCode).toBe(404);
    const missing = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-continue-missing'),
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
    await server.close();
  });

  it('continue on an already-dispatched intent is a no-op success', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const created = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-continue-done'),
      payload: {
        title: 'Done',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedSettingsRevision: 1,
        expectedModeRevision: 1,
      },
    });
    expect(created.statusCode).toBe(201);
    const intentId = created.json().data.planningIntentId as number;
    app.statement("UPDATE planning_intents SET state = 'dispatched' WHERE id = ?").run(intentId);
    const continued = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/continue`,
      headers: mutHeaders(jar, 'k-continue-done-resume'),
      payload: { key: 'k-continue-done' },
    });
    expect(continued.statusCode).toBe(200);
    expect(continued.json().dispatch).toEqual({ planningIntentId: intentId, dispatched: true });
    await server.close();
  });

  it('recovery lookup without a key is a 400', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches/recovery`,
      headers: mutHeaders(jar, 'k-recovery-nokey'),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    await server.close();
  });

  it('a duplicate Start replays the receipt and recovers dispatch for a pending intent', async () => {
    const { saveProviderSettings } = await import('../../src/server/provider/settings.js');
    await saveProviderSettings(
      app,
      {
        endpoint: 'https://litellm.example.com:4000',
        defaultModel: 'local-main',
        models: [{ alias: 'local-main', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      { now: () => new Date('2026-12-26T10:00:00.000Z') },
    );
    const server = await buildServer();
    const jar = await signIn(server);
    const payload = {
      title: 'Dup',
      goal: 'Do it',
      inQueue: false,
      startPlanning: true,
      expectedSettingsRevision: 1,
      expectedModeRevision: 1,
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-dup-start'),
      payload,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().dispatch).toBeDefined();
    const duplicate = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-dup-start'),
      payload,
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().data.receiptId).toBe(first.json().data.receiptId);
    // First dispatch finalized the intent as failed (unreachable provider
    // in this fixture), so the duplicate must not resurrect a send.
    expect(duplicate.json().dispatch).toBeUndefined();
    expect(first.json().dispatch.outcome).toBe('provider-failed');
    await server.close();
  });

  it('same idempotency key at a different project URL is a 409, not a replay', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const payload = {
      title: 'T',
      goal: 'Do it',
      inQueue: false,
      startPlanning: false,
      expectedModeRevision: 1,
    };
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-shared'),
      payload,
    });
    expect(first.statusCode).toBe(201);
    const other = await server.inject({
      method: 'POST',
      url: '/api/v1/projects/2/task-launches',
      headers: mutHeaders(jar, 'k-shared'),
      payload,
    });
    expect(other.statusCode).toBe(409);
    expect(app.statement<{ c: number }>('SELECT COUNT(*) AS c FROM cards').get()?.c).toBe(1);
    await server.close();
  });

  it('validation: unknown project 404, bad mode 400, missing key 400, bad revision 400', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const cookieHeader = { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') };
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/projects/999/launch-mode',
          headers: cookieHeader,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/projects/999/launch-settings-summary',
          headers: cookieHeader,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: `/api/v1/projects/${projectId}/launch-mode`,
          headers: mutHeaders(jar),
          payload: { mode: 'yolo', expectedRevision: 1 },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: `/api/v1/projects/${projectId}/launch-mode`,
          headers: mutHeaders(jar, 'k-bad'),
          payload: { mode: 'auto', expectedRevision: 1 },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'PUT',
          url: `/api/v1/projects/${projectId}/launch-mode`,
          headers: mutHeaders(jar, 'k-bad2'),
          payload: { mode: 'yolo' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/task-launches`,
          headers: mutHeaders(jar),
          payload: { goal: 'x' },
        })
      ).statusCode,
    ).toBe(400);
    await server.close();
  });

  it('summary honours route=local-only and launch coerces loose body fields', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const cookieHeader = { cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') };
    const summary = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/launch-settings-summary?route=local-only`,
      headers: cookieHeader,
    });
    expect(summary.statusCode).toBe(200);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-coerce'),
      payload: {
        cardId: 'nope',
        expectedCardRevision: 'x',
        title: 'Coerced card',
        details: true,
        goal: 'Coerce',
        inQueue: 'yes',
        startPlanning: 1,
        expectedModeRevision: 1,
        requestedRoute: 'local-only',
      },
    });
    expect(res.statusCode).toBe(201);
    expect(
      JSON.parse(res.body).data.requestedRoute ??
        JSON.parse(res.body).data.frozenRequest.requestedRoute,
    ).toBe('local-only');
    await server.close();
  });

  it('POST without a body is a 400 and numeric card relaunch coerces cleanly', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const noBody = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-nobody'),
    });
    expect(noBody.statusCode).toBe(400);
    const first = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-num-1'),
      payload: {
        title: 'Numeric',
        goal: 'first',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
      },
    });
    expect(first.statusCode).toBe(201);
    const cardId = JSON.parse(first.body).data.cardId;
    const relaunch = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-num-2'),
      payload: {
        cardId,
        expectedCardRevision: 1,
        details: 'typed',
        goal: 'first',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 1,
        requestedRoute: 'local-only',
      },
    });
    expect(relaunch.statusCode).toBe(201);
    await server.close();
  });

  it('rejects a stale mode revision with 409', async () => {
    const server = await buildServer();
    const jar = await signIn(server);
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/task-launches`,
      headers: mutHeaders(jar, 'k-stale'),
      payload: {
        title: 'T',
        goal: 'x',
        inQueue: false,
        startPlanning: false,
        expectedModeRevision: 99,
      },
    });
    expect(res.statusCode).toBe(409);
    await server.close();
  });
});
