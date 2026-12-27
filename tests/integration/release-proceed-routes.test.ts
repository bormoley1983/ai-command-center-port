/**
 * P03 route-level tests for the typed next-action read and the explicit
 * Proceed / automatic claim routes (test-evidence remediation only).
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { applyDecision } from '../../src/server/runs/planner.js';
import { getNextAction } from '../../src/server/launch/release.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  hashPassword,
} from '../../src/server/auth/credentials.js';
import { authRoutes } from '../../src/server/routes/auth.js';
import { runRoutes } from '../../src/server/routes/runs.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };

function seed(mode: 'manual' | 'yolo'): { app: AppDatabase; runId: number } {
  const app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  const now = '2026-12-26T00:00:00.000Z';
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision, launch_mode, launch_mode_revision) VALUES (?,?,?,?,1,?,1)',
    )
    .run('P', '/tmp/p', 1, now, mode);
  app
    .statement(
      "INSERT INTO cards (project_id, title, status, revision, created_at, updated_at) VALUES (1,'T','todo',1,?,?)",
    )
    .run(now, now);
  app
    .statement(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g','awaiting_plan_approval',3,?,?)",
    )
    .run(now, now);
  app
    .statement(
      "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,1,1,'g','[]','{}','{}','[]',?)",
    )
    .run(now);
  app
    .statement(
      "INSERT INTO task_launches (receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode, mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at) VALUES ('r1','k',1,1,1,'g',?,1,'{}','{}',0,?)",
    )
    .run(mode, now);
  app
    .statement(
      "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (1,1,?,1,'dispatched',?)",
    )
    .run(mode, now);
  return { app, runId: 1 };
}

function approve(app: AppDatabase): number {
  applyDecision(
    app,
    { runId: 1, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
    { actor: 'owner' },
  );
  const next = getNextAction(app, 1);
  if (next.kind !== 'release-approved-step') {
    throw new Error('expected release action');
  }
  return next.releaseId;
}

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
    if (v === '') {
      jar.delete(n);
    } else {
      jar.set(n, v);
    }
  }
}

async function authedServer(app: AppDatabase) {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _r, reply) => {
    const m = mapErrorToEnvelope(error);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  await createAccount(app, { username: 'owner', credential: await hashPassword('horse', FLOOR) });
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  await server.register(runRoutes, {
    db: app,
    providerDeps: { fetchImpl: (async () => new Response('{}', { status: 200 })) as never },
  });
  await server.ready();
  const jar: Jar = new Map();
  merge(jar, await server.inject({ method: 'GET', url: '/api/v1/session' }));
  merge(
    jar,
    await server.inject({
      method: 'POST',
      url: '/api/v1/session',
      payload: { username: 'owner', password: 'horse' },
      headers: {
        cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
      },
    }),
  );
  const headers = () => ({
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
  });
  return { server, headers };
}

describe('P03 next-action / proceed / release-claim routes', () => {
  it('next-action read returns the release action; unknown run 404s', async () => {
    const { app } = seed('manual');
    approve(app);
    const { server, headers } = await authedServer(app);
    const ok = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/next-action',
      headers: headers(),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().nextAction.kind).toBe('release-approved-step');
    expect(ok.json().release.state).toBe('held');
    const missing = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/999/next-action',
      headers: headers(),
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
    app.close();
  });

  it('proceed releases (201), is idempotent (200), rejects stale version (409), unknown run 404', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const stale = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 99 },
    });
    expect(stale.statusCode).toBe(409);
    const released = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(released.statusCode).toBe(201);
    expect(released.json().duplicate).toBe(false);
    const again = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 4 },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().duplicate).toBe(true);
    const missing = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 1 },
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
    app.close();
  });

  it('release-claim claims a pending YOLO release (201), refuses non-claimable (409), unknown run 404', async () => {
    const { app } = seed('yolo');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const claimed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/release-claim',
      headers: headers(),
      payload: { releaseId },
    });
    expect(claimed.statusCode).toBe(201);
    const notClaimable = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/release-claim',
      headers: headers(),
      payload: { releaseId },
    });
    expect(notClaimable.statusCode).toBe(409);
    const missing = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/release-claim',
      headers: headers(),
      payload: { releaseId },
    });
    expect(missing.statusCode).toBe(404);
    await server.close();
    app.close();
  });

  it('worker steps refuse unreleased reservations; resume-step binds release id (attempt-3)', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proposalEarly = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/proposal',
      headers: headers(),
      payload: {},
    });
    expect(proposalEarly.statusCode).toBe(409);
    const resumeEarly = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId },
    });
    expect(resumeEarly.statusCode).toBe(409);
    const resumeMissing = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/worker/resume-step',
      headers: headers(),
      payload: { releaseId },
    });
    expect(resumeMissing.statusCode).toBe(404);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resumeWrongRelease = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId: 999 },
    });
    expect(resumeWrongRelease.statusCode).toBe(409);
    // Command-free plan with no operations: resume reaches the
    // proposal step and surfaces the empty-patch error honestly
    // (no fabricated analysisResult).
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId },
    });
    expect(resume.statusCode).toBe(400);
    // While awaiting a command approval, resume is a no-op replay.
    app.statement("UPDATE runs SET state = 'awaiting_command_approval' WHERE id = 1").run();
    const resumeAwaiting = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId },
    });
    expect(resumeAwaiting.statusCode).toBe(200);
    expect(resumeAwaiting.json()).toMatchObject({ requested: true, duplicate: true });
    await server.close();
    app.close();
  });
});
