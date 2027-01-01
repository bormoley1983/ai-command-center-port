/**
 * D6c acceptance (integration): two sessions, sign-out during a pending
 * command question, then a drain during a subsequent run. Verifies
 * drafts, identity, pending grants, existing leases and recovery
 * instructions, and that a clean drain reconciles while an uncertain
 * one stays gated.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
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
import { lifecycleRoutes } from '../../src/server/routes/lifecycle.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { conversationRoutes } from '../../src/server/routes/conversation.js';
import { claimPlanningIntent } from '../../src/server/launch/store.js';
import { transitionRun } from '../../src/server/runs/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { schedulerTick } from '../../src/server/team/scheduler.js';
import {
  confirmShutdown,
  createDrainRequest,
  reconcileDrain,
  refreshDrainProof,
} from '../../src/server/lifecycle/store.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());

async function login(
  server: ReturnType<typeof Fastify>,
  csrf: string,
): Promise<Map<string, string>> {
  const jar = new Map<string, string>([[CSRF_COOKIE_NAME, csrf]]);
  const collect = (res: { headers: Record<string, unknown> }) => {
    const raw = res.headers['set-cookie'];
    for (const e of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
      const [kv] = e.split(';');
      jar.set(kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1));
    }
  };
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: 'horse' },
    headers: { cookie: `${CSRF_COOKIE_NAME}=${csrf}`, 'x-csrf-token': csrf },
  });
  expect(res.statusCode).toBe(200);
  collect(res);
  return jar;
}

describe('D6c acceptance journey', () => {
  it('two sessions: sign out during a pending command question preserves grant, draft and lease', async () => {
    await createAccount(app, {
      username: 'owner',
      credential: await hashPassword('horse', {
        n: CALIBRATION_LADDER[0]!,
        r: SCRYPT_R,
        p: SCRYPT_P,
      }),
    });
    const server = Fastify({ logger: false });
    await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
    server.setErrorHandler((e, _r, reply) => {
      const m = mapErrorToEnvelope(e);
      return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
    });
    await server.register(authRoutes, {
      db: app,
      rateLimiter: new LoginRateLimiter(),
      cookieSecure: false,
    });
    await server.register(lifecycleRoutes, { db: app });
    await server.ready();
    const probe = await server.inject({ method: 'GET', url: '/api/v1/session' });
    const csrf = (JSON.parse(probe.body) as { csrfToken: string }).csrfToken;
    const tab1 = await login(server, csrf);
    const tab2 = await login(server, csrf);
    const headersFor = (jar: Map<string, string>) => ({
      cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    });

    // Fixture: project/card/run with a pending command approval (grant
    // awaiting decision), a live lease, and a server draft.
    app
      .prepare(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'p', '/tmp/p', 0, '2026-01-01T00:00:00.000Z')",
      )
      .run();
    app
      .prepare(
        "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (1, 1, 't', 'backlog', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    app
      .prepare(
        "INSERT INTO runs (id, card_id, project_id, goal, state, created_at, updated_at) VALUES (1, 1, 1, 'g', 'awaiting_plan_approval', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    app
      .prepare(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (1, 'cmd-1', 'pending', '{}', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    app
      .prepare(
        "INSERT INTO execution_releases (id, run_id, plan_revision, mode, mode_revision, state, created_at) VALUES (1, 1, 1, 'manual', 1, 'held', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    app
      .prepare(
        "INSERT INTO worker_step_reservations (run_id, release_id, plan_revision, state, created_at) VALUES (1, 1, 1, 'reserved', '2026-01-01T00:00:00.000Z')",
      )
      .run();
    app
      .prepare(
        "INSERT INTO conversation_drafts (user, project_id, card_id, purpose, body, revision, updated_at) VALUES ('owner', 1, 1, 'd6c-board', '{\"newGoal\":\"keep me\"}', 1, '2026-01-01T00:00:00.000Z')",
      )
      .run();

    const work = await server.inject({
      method: 'GET',
      url: '/api/v1/host/active-work',
      headers: headersFor(tab1),
    });
    const parsed = JSON.parse(work.body) as {
      activeWork: {
        activeRuns: number;
        activeLeases: number;
        pendingCommandDecisions: number;
        drafts: number;
      };
    };
    expect(parsed.activeWork.activeRuns).toBe(1);
    expect(parsed.activeWork.activeLeases).toBe(1);
    expect(parsed.activeWork.pendingCommandDecisions).toBe(1);
    expect(parsed.activeWork.drafts).toBe(1);

    // Sign out tab 1 only: tab 2 still sees the pending grant and draft.
    const out = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headersFor(tab1),
    });
    expect(out.statusCode).toBe(204);
    const after = await server.inject({
      method: 'GET',
      url: '/api/v1/host/active-work',
      headers: headersFor(tab2),
    });
    expect(
      (JSON.parse(after.body) as { activeWork: { pendingCommandDecisions: number } }).activeWork
        .pendingCommandDecisions,
    ).toBe(1);
    expect(
      app.prepare("SELECT body FROM conversation_drafts WHERE user='owner'").get() as {
        body?: string;
      },
    ).toMatchObject({ body: expect.stringContaining('keep me') });
    expect(
      app.prepare('SELECT state FROM worker_step_reservations WHERE run_id=1').get() as {
        state?: string;
      },
    ).toMatchObject({ state: 'reserved' });

    // Subsequent run: drain with a live lease cannot reconcile.
    const drain = await server.inject({
      method: 'POST',
      url: '/api/v1/host/drain',
      remoteAddress: '127.0.0.1',
      headers: headersFor(tab2),
      payload: { confirm: true, reason: 'restart during run' },
    });
    expect(drain.statusCode).toBe(201);
    const drainId = (JSON.parse(drain.body) as { drain: { id: number } }).drain.id;
    const reconcile = await server.inject({
      method: 'POST',
      url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
      headers: headersFor(tab2),
      payload: {},
    });
    expect(reconcile.statusCode).toBe(409);
    expect((JSON.parse(reconcile.body) as { message?: string }).message).toMatch(
      /active runs|live leases/,
    );
    // Scheduler claims are gated while draining (entry-point check).
    await expect(schedulerTick(app, {} as never, 999, {} as never)).resolves.toBeUndefined();
    await server.close();
  });

  it('clean stop reconciles only after work settles; uncertain drain exposes recovery', () => {
    const drain = createDrainRequest(app, {
      requestedBy: 'owner',
      reason: 'clean stop',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(drain.status).toBe('draining');
    expect(() => confirmShutdown(app, drain.id, new Date('2026-01-01T00:00:01.000Z'))).toThrow(
      /reconcile active work first/,
    );
    expect(reconcileDrain(app, drain.id, new Date('2026-01-01T00:00:01.000Z'))?.status).toBe(
      'reconciled',
    );
    expect(confirmShutdown(app, drain.id, new Date('2026-01-01T00:00:02.000Z'))?.status).toBe(
      'confirmed',
    );
    const uncertain = createDrainRequest(app, {
      requestedBy: 'owner',
      reason: 'uncertain',
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    const expired = refreshDrainProof(app, uncertain.id, new Date('2026-01-01T00:01:00.000Z'));
    expect(expired?.status).toBe('uncertain');
    expect(expired?.recoveryInstructions).toMatch(/Do not launch a replacement/);
  });

  it('two sessions: close one tab, sign out, drain a subsequent run, stop and reopen the database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acc-d6c-reopen-'));
    const dbPath = join(dir, 'app.sqlite');
    const buildServer = async (db: AppDatabase) => {
      const server = Fastify({ logger: false });
      await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
      server.setErrorHandler((e, _r, reply) => {
        const m = mapErrorToEnvelope(e);
        return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
      });
      await server.register(authRoutes, {
        db,
        rateLimiter: new LoginRateLimiter(),
        cookieSecure: false,
      });
      await server.register(lifecycleRoutes, { db });
      await server.register(conversationRoutes, { db });
      await server.ready();
      return server;
    };
    const db = openDatabase({ path: dbPath });
    runMigrations(db, allMigrations);
    await createAccount(db, {
      username: 'owner',
      credential: await hashPassword('horse', {
        n: CALIBRATION_LADDER[0]!,
        r: SCRYPT_R,
        p: SCRYPT_P,
      }),
    });
    db.prepare(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'p', '/tmp/p', 0, '2026-01-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO cards (id, project_id, title, status, created_at, updated_at) VALUES (1, 1, 't', 'backlog', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO runs (id, card_id, project_id, goal, state, created_at, updated_at) VALUES (1, 1, 1, 'g', 'awaiting_plan_approval', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (1, 'cmd-1', 'pending', '{}', '2026-01-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO execution_releases (id, run_id, plan_revision, mode, mode_revision, state, created_at) VALUES (1, 1, 1, 'manual', 1, 'held', '2026-01-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO worker_step_reservations (run_id, release_id, plan_revision, state, created_at) VALUES (1, 1, 1, 'reserved', '2026-01-01T00:00:00.000Z')",
    ).run();
    db.prepare(
      "INSERT INTO conversation_drafts (user, project_id, card_id, purpose, body, revision, updated_at) VALUES ('owner', 1, 1, 'd6c-board', '{\\\"newGoal\\\":\\\"keep me\\\"}', 1, '2026-01-01T00:00:00.000Z')",
    ).run();

    let server = await buildServer(db);
    const probe = await server.inject({ method: 'GET', url: '/api/v1/session' });
    const csrf = (JSON.parse(probe.body) as { csrfToken: string }).csrfToken;
    const tab1 = await login(server, csrf);
    const tab2 = await login(server, csrf);
    const headersFor = (jar: Map<string, string>) => ({
      cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
      'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    });
    // Close tab 1: viewer detach only — work and identity of tab 2 survive.
    const detached = await server.inject({
      method: 'POST',
      url: '/api/v1/host/viewer-detach',
      headers: headersFor(tab1),
      payload: {},
    });
    expect(detached.statusCode).toBe(200);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/host/active-work',
          headers: headersFor(tab2),
        })
      ).statusCode,
    ).toBe(200);
    // Sign out tab 2 during the pending command question.
    const out = await server.inject({
      method: 'DELETE',
      url: '/api/v1/session',
      headers: headersFor(tab2),
    });
    expect(out.statusCode).toBe(204);
    // Fresh login (identity revalidation) and drain during the run.
    const tab3 = await login(server, csrf);
    const drain = await server.inject({
      method: 'POST',
      url: '/api/v1/host/drain',
      remoteAddress: '127.0.0.1',
      headers: headersFor(tab3),
      payload: { confirm: true, reason: 'stop during subsequent run' },
    });
    expect(drain.statusCode).toBe(201);
    const drainId = (JSON.parse(drain.body) as { drain: { id: number } }).drain.id;
    // Service stop: close server and database, then reopen the same file.
    await server.close();
    db.close();
    const reopened = openDatabase({ path: dbPath });
    runMigrations(reopened, allMigrations);
    server = await buildServer(reopened);
    const probe2 = await server.inject({ method: 'GET', url: '/api/v1/session' });
    const csrf2 = (JSON.parse(probe2.body) as { csrfToken: string }).csrfToken;
    const fresh = await login(server, csrf2);
    const work = await server.inject({
      method: 'GET',
      url: '/api/v1/host/active-work',
      headers: headersFor(fresh),
    });
    const parsed = JSON.parse(work.body) as {
      activeWork: { activeRuns: number; pendingCommandDecisions: number; drafts: number };
      latestDrain: { id: number; status: string; recoveryInstructions: string } | null;
    };
    expect(parsed.activeWork.pendingCommandDecisions).toBe(1);
    expect(parsed.latestDrain?.id).toBe(drainId);
    expect(parsed.latestDrain?.recoveryInstructions).toMatch(/Do not launch a replacement/);
    // Draft restored through the normal conversation entry point.
    const draft = await server.inject({
      method: 'GET',
      url: '/api/v1/cards/1/drafts/d6c-board?projectId=1',
      headers: headersFor(fresh),
    });
    expect((JSON.parse(draft.body) as { draft: { body: string } }).draft.body).toContain('keep me');
    // Lease retained; reconcile blocked; claim gates live after reopen.
    expect(
      reopened.prepare('SELECT state FROM worker_step_reservations WHERE run_id=1').get() as {
        state?: string;
      },
    ).toMatchObject({ state: 'reserved' });
    const reconcile = await server.inject({
      method: 'POST',
      url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
      headers: headersFor(fresh),
      payload: {},
    });
    expect(reconcile.statusCode).toBe(409);
    expect(() => claimPlanningIntent(reopened, 42, { actor: 'owner' })).toThrow(/drain/i);
    await expect(schedulerTick(reopened, {} as never, 999, {} as never)).resolves.toBeUndefined();
    // Settle work via a real lifecycle transition (awaiting_plan_approval
    // -> rejected), not a synthetic state UPDATE, then release the lease.
    const runRow = reopened.prepare('SELECT state_version AS v FROM runs WHERE id=1').get() as {
      v: number;
    };
    transitionRun(
      reopened,
      1,
      { to: 'rejected', expectedStateVersion: runRow.v },
      { actor: 'owner' },
    );
    reopened.prepare("UPDATE worker_step_reservations SET state='released' WHERE run_id=1").run();
    const rec = await server.inject({
      method: 'POST',
      url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
      headers: headersFor(fresh),
      payload: {},
    });
    expect(rec.statusCode).toBe(200);
    const confirmed = await server.inject({
      method: 'POST',
      url: `/api/v1/host/drain/${String(drainId)}/confirm-shutdown`,
      headers: headersFor(fresh),
      payload: {},
    });
    expect(confirmed.statusCode).toBe(200);
    // No duplicate launch, tool or file mutation: no new claims or
    // handoffs were created and persisted work is unchanged.
    expect(
      reopened.prepare('SELECT COUNT(*) AS n FROM planning_intents').get() as { n: number },
    ).toMatchObject({ n: 0 });
    expect(
      reopened.prepare('SELECT COUNT(*) AS n FROM worker_handoffs').get() as { n: number },
    ).toMatchObject({ n: 0 });
    expect(
      reopened.prepare('SELECT state FROM execution_releases WHERE id=1').get() as {
        state?: string;
      },
      // The real rejected transition supersedes the held release.
    ).toMatchObject({ state: 'superseded' });
    expect(
      reopened.prepare("SELECT body FROM conversation_drafts WHERE user='owner'").get() as {
        body?: string;
      },
    ).toMatchObject({ body: expect.stringContaining('keep me') });
    await server.close();
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
