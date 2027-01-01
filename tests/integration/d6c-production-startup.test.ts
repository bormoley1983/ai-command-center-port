/**
 * D6c production startup/recovery: exercise createServer (the real
 * wiring) across a stop and restart — drain a subsequent run, settle
 * it through a real lifecycle transition, reconcile and confirm
 * through HTTP, then restart and prove the gate, drafts, identity
 * and launch counts survive with no duplicate launch.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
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
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { createServer } from '../../src/server/index.js';
import { transitionRun } from '../../src/server/runs/store.js';
import { claimPlanningIntent } from '../../src/server/launch/store.js';

type Jar = Map<string, string>;

function removeDir(dir: string): void {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Windows SQLite handles release asynchronously; retry briefly.
    }
  }
}

function collect(jar: Jar, res: { headers: Record<string, unknown> }): void {
  const raw = res.headers['set-cookie'];
  for (const e of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
    const [kv] = e.split(';');
    jar.set(kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1));
  }
}

async function login(server: FastifyInstance, csrf: string): Promise<Jar> {
  const jar: Jar = new Map([[CSRF_COOKIE_NAME, csrf]]);
  const res = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: 'horse' },
    headers: { cookie: `${CSRF_COOKIE_NAME}=${csrf}`, 'x-csrf-token': csrf },
  });
  expect(res.statusCode).toBe(200);
  collect(jar, res);
  return jar;
}

function headersFor(jar: Jar): Record<string, string> {
  return {
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
  };
}

async function csrfOf(server: FastifyInstance): Promise<string> {
  const probe = await server.inject({ method: 'GET', url: '/api/v1/session' });
  return (JSON.parse(probe.body) as { csrfToken: string }).csrfToken;
}

describe('D6c production startup recovery', () => {
  it('drains, reconciles and confirms through the real server, then restarts cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-prod-'));
    const dbPath = join(dir, 'app.sqlite');
    try {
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
        "INSERT INTO execution_releases (id, run_id, plan_revision, mode, mode_revision, state, created_at) VALUES (1, 1, 1, 'manual', 1, 'held', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO worker_step_reservations (run_id, release_id, plan_revision, state, created_at) VALUES (1, 1, 1, 'reserved', '2026-01-01T00:00:00.000Z')",
      ).run();
      db.prepare(
        "INSERT INTO conversation_drafts (user, project_id, card_id, purpose, body, revision, updated_at) VALUES ('owner', 1, 1, 'd6c-board', '{\"newGoal\":\"keep me\"}', 1, '2026-01-01T00:00:00.000Z')",
      ).run();

      const server = await createServer({
        clientDir: null,
        db,
        rateLimiter: new LoginRateLimiter(),
        cookieSecure: false,
        sessionDeps: {},
      });
      const jar = await login(server, await csrfOf(server));
      // Subsequent run: drain during it; reconcile blocked by live lease.
      const drain = await server.inject({
        method: 'POST',
        url: '/api/v1/host/drain',
        remoteAddress: '127.0.0.1',
        headers: headersFor(jar),
        payload: { confirm: true, reason: 'production stop' },
      });
      expect(drain.statusCode).toBe(201);
      const drainId = (JSON.parse(drain.body) as { drain: { id: number } }).drain.id;
      const blocked = await server.inject({
        method: 'POST',
        url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
        headers: headersFor(jar),
        payload: {},
      });
      expect(blocked.statusCode).toBe(409);
      // Settle through a real transition and release the lease.
      const v = (
        db.prepare('SELECT state_version AS v FROM runs WHERE id=1').get() as { v: number }
      ).v;
      transitionRun(db, 1, { to: 'rejected', expectedStateVersion: v }, { actor: 'owner' });
      db.prepare("UPDATE worker_step_reservations SET state='released' WHERE run_id=1").run();
      expect(
        (
          await server.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
            headers: headersFor(jar),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await server.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/confirm-shutdown`,
            headers: headersFor(jar),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      // Gate stays closed after confirmation.
      expect(() => claimPlanningIntent(db, 42, { actor: 'owner' })).toThrow(/drain/i);
      await server.close();
      db.close();

      // Restart through the owned-dbPath path.
      const restarted: FastifyInstance = await createServer({
        clientDir: null,
        dbPath,
        rateLimiter: new LoginRateLimiter(),
        cookieSecure: false,
        sessionDeps: {},
      });
      const jar2 = await login(restarted, await csrfOf(restarted));
      const work = await restarted.inject({
        method: 'GET',
        url: '/api/v1/host/active-work',
        headers: headersFor(jar2),
      });
      const parsed = JSON.parse(work.body) as {
        latestDrain: { id: number; status: string; recoveryInstructions: string } | null;
      };
      expect(parsed.latestDrain?.id).toBe(drainId);
      expect(parsed.latestDrain?.status).toBe('confirmed');
      expect(parsed.latestDrain?.recoveryInstructions).toMatch(/Do not launch a replacement/);
      // Draft and identity survive the restart.
      const draft = await restarted.inject({
        method: 'GET',
        url: '/api/v1/cards/1/drafts/d6c-board?projectId=1',
        headers: headersFor(jar2),
      });
      expect((JSON.parse(draft.body) as { draft: { body: string } }).draft.body).toContain(
        'keep me',
      );
      // Release the gate through HTTP; no duplicate launch occurred.
      expect(
        (
          await restarted.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/release-gate`,
            headers: headersFor(jar2),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      const check: AppDatabase = openDatabase({ path: dbPath });
      expect(
        check.prepare('SELECT COUNT(*) AS n FROM planning_intents').get() as { n: number },
      ).toMatchObject({ n: 0 });
      expect(
        check.prepare('SELECT COUNT(*) AS n FROM worker_handoffs').get() as { n: number },
      ).toMatchObject({ n: 0 });
      expect(claimPlanningIntent(check, 42, { actor: 'owner' })).toBeNull();
      check.close();
      await restarted.close();
    } finally {
      removeDir(dir);
    }
  });

  it('surfaces an uncertain invocation with recovery instructions after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-prod-uncertain-'));
    const dbPath = join(dir, 'app.sqlite');
    try {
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
      const server = await createServer({
        clientDir: null,
        db,
        rateLimiter: new LoginRateLimiter(),
        cookieSecure: false,
        sessionDeps: {},
      });
      const jar = await login(server, await csrfOf(server));
      const drain = await server.inject({
        method: 'POST',
        url: '/api/v1/host/drain',
        remoteAddress: '127.0.0.1',
        headers: headersFor(jar),
        payload: { confirm: true, reason: 'uncertain stop' },
      });
      const drainId = (JSON.parse(drain.body) as { drain: { id: number } }).drain.id;
      // Backdate the proof deadline so the next read expires it.
      db.prepare(
        "UPDATE host_drain_requests SET proof_deadline='2026-01-01T00:00:00.000Z' WHERE id=?",
      ).run(drainId);
      const work = await server.inject({
        method: 'GET',
        url: '/api/v1/host/active-work',
        headers: headersFor(jar),
      });
      const parsed = JSON.parse(work.body) as {
        latestDrain: { id: number; status: string; recoveryInstructions: string } | null;
      };
      expect(parsed.latestDrain?.status).toBe('uncertain');
      expect(parsed.latestDrain?.recoveryInstructions).toMatch(/Do not launch a replacement/);
      await server.close();
      db.close();
    } finally {
      removeDir(dir);
    }
  });

  it('pauses an eligible assistance invocation during drain and dispatches it once after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-prod-invoke-'));
    const dbPath = join(dir, 'app.sqlite');
    const stateDir = join(dir, 's3s4');
    try {
      // Pre-seed an effective route grant for destination 'ext'.
      const { mkdirSync } = await import('node:fs');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'assistance.json'),
        JSON.stringify({
          revokedDestinations: [],
          grants: [
            {
              destination: 'ext',
              role: 'reviewer',
              dataClasses: ['diagnosis'],
              triggers: ['stall'],
              localOnlyCeiling: false,
              maxRoundsPerSegment: 1,
            },
          ],
          pending: {},
          audit: [],
          roundsUsed: {},
          usedReceiptIds: [],
          outages: {},
          dispatchLeases: {},
          retryCounts: {},
        }),
      );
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
      const counts = { provider: 0, deliver: 0 };
      const assistanceOpts = {
        config: { assistanceEnabled: true, budgetReader: () => 1 },
        provider: async (m: { id: string }) => {
          counts.provider += 1;
          return `reviewed:${m.id}`;
        },
        deliverToLocalWorker: async () => {
          counts.deliver += 1;
          return 'r1';
        },
        verifyReceipt: () => true,
      };
      const dispatch = (server: FastifyInstance, jar: Jar) =>
        server.inject({
          method: 'POST',
          url: '/api/v1/routing/dispatch',
          headers: headersFor(jar),
          payload: {
            request: {
              id: 'h-eligible',
              planSegment: 'seg',
              preset: 'local-with-assistance',
              trigger: 'stall',
              destination: 'ext',
              dataClasses: ['diagnosis'],
              budgetRemaining: 1,
              role: 'reviewer',
            },
          },
        });
      const server = await createServer({
        clientDir: null,
        db,
        rateLimiter: new LoginRateLimiter(),
        cookieSecure: false,
        sessionDeps: {},
        s3s4StateDir: stateDir,
        s3s4Assistance: assistanceOpts,
      });
      const tab1 = await login(server, await csrfOf(server));
      const tab2 = await login(server, await csrfOf(server));
      // Close one tab from two sessions: detach only.
      expect(
        (
          await server.inject({
            method: 'POST',
            url: '/api/v1/host/viewer-detach',
            headers: headersFor(tab1),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      // Sign out tab 2 during the pending command question.
      expect(
        (
          await server.inject({
            method: 'DELETE',
            url: '/api/v1/session',
            headers: headersFor(tab2),
          })
        ).statusCode,
      ).toBe(204);
      const jar = await login(server, await csrfOf(server));
      // Subsequent run: drain it, then an eligible invocation pauses
      // with zero provider or delivery effects.
      const drain = await server.inject({
        method: 'POST',
        url: '/api/v1/host/drain',
        remoteAddress: '127.0.0.1',
        headers: headersFor(jar),
        payload: { confirm: true, reason: 'production stop' },
      });
      const drainId = (JSON.parse(drain.body) as { drain: { id: number } }).drain.id;
      const duringDrain = await dispatch(server, jar);
      expect(duringDrain.statusCode).toBe(200);
      expect(JSON.parse(duringDrain.body)).toMatchObject({ status: 'paused' });
      expect(counts.provider).toBe(0);
      expect(counts.deliver).toBe(0);
      // Settle the run through a real transition; reconcile and confirm.
      const v = (
        db.prepare('SELECT state_version AS v FROM runs WHERE id=1').get() as { v: number }
      ).v;
      transitionRun(db, 1, { to: 'rejected', expectedStateVersion: v }, { actor: 'owner' });
      db.prepare("UPDATE worker_step_reservations SET state='released' WHERE run_id=1").run();
      expect(
        (
          await server.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/reconcile`,
            headers: headersFor(jar),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await server.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/confirm-shutdown`,
            headers: headersFor(jar),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      // Same-instance release is refused.
      expect(
        (
          await server.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/release-gate`,
            headers: headersFor(jar),
            payload: {},
          })
        ).statusCode,
      ).toBe(409);
      await server.close();
      db.close();
      // Restart: fresh login, ownership and grants preserved, recovery
      // instructions visible, then release and dispatch exactly once.
      const restarted: FastifyInstance = await createServer({
        clientDir: null,
        dbPath,
        rateLimiter: new LoginRateLimiter(),
        cookieSecure: false,
        sessionDeps: {},
        s3s4StateDir: stateDir,
        s3s4Assistance: assistanceOpts,
      });
      const jar2 = await login(restarted, await csrfOf(restarted));
      const work = await restarted.inject({
        method: 'GET',
        url: '/api/v1/host/active-work',
        headers: headersFor(jar2),
      });
      const parsed = JSON.parse(work.body) as {
        latestDrain: { status: string; recoveryInstructions: string } | null;
        activeWork: { pendingCommandDecisions: number };
      };
      expect(parsed.latestDrain?.status).toBe('confirmed');
      expect(parsed.latestDrain?.recoveryInstructions).toMatch(/Do not launch a replacement/);
      expect(parsed.activeWork.pendingCommandDecisions).toBe(1);
      expect(
        (
          await restarted.inject({
            method: 'POST',
            url: `/api/v1/host/drain/${String(drainId)}/release-gate`,
            headers: headersFor(jar2),
            payload: {},
          })
        ).statusCode,
      ).toBe(200);
      const after = await dispatch(restarted, jar2);
      expect(after.statusCode).toBe(200);
      expect(JSON.parse(after.body)).toMatchObject({ status: 'dispatched', receiptId: 'r1' });
      expect(counts.provider).toBe(1);
      expect(counts.deliver).toBe(1);
      await restarted.close();
    } finally {
      removeDir(dir);
    }
  });
});
