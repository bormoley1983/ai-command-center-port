/**
 * F5-4 slice 7 — the metrics API (integration).
 *
 * Covered: the auth boundary (401 without/with-invalid session cookies,
 * 200 with a session), the read-only CSRF posture (GETs need no CSRF
 * token — no mutation machinery exists on this surface), strict query
 * validation (unknown params, array values, empty values and
 * unparseable bounds -> typed 400), each filter through the API
 * (project/time/outcome; model accepted — durable usage is honestly
 * MISSING so its narrowing is unit-covered), reconciliation THROUGH
 * the API (project = sum of tasks, global = sum of projects), the
 * flow-issues report (rows + filters) and the GET-only surface.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import cookiePlugin from '@fastify/cookie';
import { metricsRoutes } from '../../src/server/routes/metrics.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { freezePlanRevision, transitionRun } from '../../src/server/runs/store.js';
import { submitRunProposal } from '../../src/server/commands/orchestration.js';
import { dispatchReviewerReview } from '../../src/server/review/dispatch.js';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createServer } from '../../src/server/index.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import { createSession, SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { createRun } from '../../src/server/runs/store.js';
import { savePlanRevision } from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';

let app: AppDatabase;
let server: FastifyInstance;
let dir: string;
let sandboxRoot: string;
let cookie = '';
const DEPS = { actor: 'test-owner', now: (): Date => new Date('2026-12-14T00:00:00.000Z') };

const T1 = '2026-12-14T06:00:00.000Z';
const T2 = '2026-12-14T12:00:00.000Z';

let projectSeq = 0;
function insertProjectCard(): { projectId: number; cardId: number } {
  projectSeq += 1;
  const projectId = Number(
    app
      .statement(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('api-${projectSeq}', ?, 0, '2026-12-14T00:00:00.000Z', 1)`,
      )
      .run(join(sandboxRoot, `ws-${projectSeq}`)).lastInsertRowid,
  );
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')",
      )
      .run(projectId).lastInsertRowid,
  );
  return { projectId, cardId };
}

function newRun(cardId: number, projectId: number, goal: string): number {
  return createRun(app, { cardId, projectId, goal }, DEPS).id;
}

function insertTransition(
  runId: number,
  from: string,
  to: string,
  at: string,
  eventId: string,
): void {
  app
    .statement(
      `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
       VALUES (?, 'run.transitioned', 1, ?, 'test-owner', NULL, ?, ?)`,
    )
    .run(eventId, at, runId, JSON.stringify({ runId, from, to }));
}

function insertEvent(
  runId: number | null,
  type: string,
  at: string,
  eventId: string,
  payload: unknown,
): void {
  app
    .statement(
      `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
       VALUES (?, ?, 1, ?, 'test-owner', NULL, ?, ?)`,
    )
    .run(eventId, type, at, runId, typeof payload === 'string' ? payload : JSON.stringify(payload));
}

function insertInvocation(
  runId: number,
  projectId: number,
  id: string,
  model: string,
  status = 'completed',
): { proposalId: string; revisionId: number } {
  const plan: PlanRevisionInput = {
    goal: 'g',
    steps: [],
    roleAssignments: { coordinator: 'c', worker: 'w', reviewer: 'r' },
    readScope: [],
    commands: [],
  };
  const revisionId = savePlanRevision(app, { runId, plan }, DEPS).id;
  const proposalId = `proposal-${runId}-${id}`;
  app
    .statement(
      `INSERT INTO proposals
         (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest,
          snapshot_operation_id, analysis_result, cycle_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'approved', 'base', 'digest', NULL, NULL, 0, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')`,
    )
    .run(proposalId, runId, projectId, revisionId);
  app
    .statement(
      `INSERT INTO reviewer_invocations
         (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias,
          route_model, route_classification, operator_confirmed_local, settings_revision,
          probe_evidence, status, failure_code, failure_reason, result, dispatched_at,
          terminal_at, service_instance)
       VALUES (?, ?, ?, 'digest', ?, 'reviewer', 'fake-local', ?, 'local', 1, 1, NULL, ?, ?, NULL, NULL, '2026-12-14T01:00:00.000Z', ?, 'test')`,
    )
    .run(
      id,
      runId,
      proposalId,
      revisionId,
      model,
      status,
      status === 'completed' ? '2026-12-14T02:00:00.000Z' : null,
    );
  return { proposalId, revisionId };
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'acc-metrics-api-'));
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-metrics-api-ws-'));
  app = openDatabase({ path: join(dir, 'test.db') });
  runMigrations(app, allMigrations);
  const accountId = createAccount(app, {
    username: 'owner',
    credential: { salt: 'aa', hash: 'bb', n: 1, r: 1, p: 1 },
  });
  const session = createSession(app, { accountId, generation: 1 });
  cookie = `${SESSION_COOKIE_NAME}=${session.token}`;
  server = await createServer({
    db: app,
    sessionDeps: { now: (): Date => new Date('2026-12-14T12:00:00.000Z') },
  });
  await server.ready();

  // Fixtures: two projects, three runs (one accepted for the outcome
  // filter), transitions/events/invocations, and flow-issue events.
  const p1 = insertProjectCard();
  const p2 = insertProjectCard();
  const runA = newRun(p1.cardId, p1.projectId, 'run a');
  const runB = newRun(p1.cardId, p1.projectId, 'run b');
  const runC = newRun(p2.cardId, p2.projectId, 'run c');
  app.statement('UPDATE runs SET created_at = ? WHERE id = ?').run(T1, runA);
  app.statement('UPDATE runs SET created_at = ? WHERE id = ?').run(T1, runB);
  app.statement('UPDATE runs SET created_at = ? WHERE id = ?').run(T2, runC);
  insertTransition(runA, 'draft', 'executing', '2026-12-14T06:30:00.000Z', 'ev-a1');
  insertTransition(runB, 'draft', 'executing', '2026-12-14T07:00:00.000Z', 'ev-b1');
  insertTransition(runB, 'executing', 'accepted', '2026-12-14T08:00:00.000Z', 'ev-b2');
  app.statement("UPDATE runs SET state = 'accepted' WHERE id = ?").run(runB);
  insertEvent(runA, 'review.recorded', '2026-12-14T09:00:00.000Z', 'ev-a2', {
    outcome: 'approved',
  });
  insertEvent(runA, 'reviewer.retry.scheduled', '2026-12-14T09:30:00.000Z', 'ev-a3', {
    attemptNumber: 1,
  });
  insertEvent(runB, 'review.recorded', '2026-12-14T08:30:00.000Z', 'ev-b3', {
    outcome: 'changes_requested',
  });
  insertInvocation(runA, p1.projectId, 'inv-a1', 'model-x');
  insertInvocation(runB, p1.projectId, 'inv-b1', 'model-y');
  insertInvocation(runC, p2.projectId, 'inv-c1', 'model-x');
  // Durable usage evidence (version 27): inv-a1 recorded USD, inv-b1
  // recorded EUR, inv-c1 NO row (legacy -> missing).
  app
    .statement(
      `INSERT INTO invocation_usage
         (invocation_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at)
       VALUES ('inv-a1', 'recorded', 100, 50, 150, 0.05, 'USD', '2026-12-14T03:00:00.000Z')`,
    )
    .run();
  app
    .statement(
      `INSERT INTO invocation_usage
         (invocation_id, status, prompt_tokens, completion_tokens, total_tokens, cost, currency, recorded_at)
       VALUES ('inv-b1', 'recorded', 10, 0, 10, 3, 'EUR', '2026-12-14T03:00:00.000Z')`,
    )
    .run();
  insertEvent(runA, 'flow_issue.opened', '2026-12-14T10:00:00.000Z', 'ev-f1', {
    runId: runA,
    flowIssueId: 1,
    type: 'reviewer_outage',
    status: 'open',
  });
  insertEvent(runA, 'flow_issue.resolved', '2026-12-14T11:00:00.000Z', 'ev-f2', {
    runId: runA,
    flowIssueId: 1,
    type: 'reviewer_outage',
    status: 'resolved',
    resolution: 'recovered',
  });
});

afterAll(async () => {
  await server.close();
  app.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(sandboxRoot, { recursive: true, force: true });
});

type InjectResult = Awaited<ReturnType<FastifyInstance['inject']>>;

function get(url: string, withCookie = true): Promise<InjectResult> {
  return server.inject({
    method: 'GET',
    url,
    headers: withCookie ? { cookie } : {},
  });
}

describe('metrics API — auth boundary', () => {
  it('401 without a session cookie (no anonymous reads of operational metrics)', async () => {
    const res = await get('/api/v1/metrics/projection', false);
    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.code).toBe('unauthorized'); // the F0 flat error envelope
  });

  it('401 with an invalid session cookie', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/api/v1/metrics/projection',
      headers: { cookie: `${SESSION_COOKIE_NAME}=not-a-valid-token` },
    });
    expect(res.statusCode).toBe(401);
  });

  it('200 with a session — and NO CSRF token (read-only GET surface; CSRF guards mutations, of which there are none)', async () => {
    const res = await get('/api/v1/metrics/projection');
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-csrf-token']).toBeUndefined();
  });

  it('the surface is GET-only (POST is not registered -> 404)', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/metrics/projection',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('metrics API — projection + reconciliation through the API', () => {
  it('returns the task/project/global views reconciling at every level', async () => {
    const res = await get('/api/v1/metrics/projection');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tasks).toHaveLength(3);
    expect(body.projects).toHaveLength(2);
    // Reconciliation: project = sum of its tasks; global = sum of projects.
    for (const project of body.projects) {
      const tasks = body.tasks.filter(
        (t: { projectId: string }) => t.projectId === project.projectId,
      );
      expect(project.runCount).toBe(tasks.length);
      expect(project.activeMs).toBe(
        tasks.reduce((s: number, t: { time: { activeMs: number } }) => s + t.time.activeMs, 0),
      );
      expect(project.elapsedMs).toBe(
        tasks.reduce((s: number, t: { time: { elapsedMs: number } }) => s + t.time.elapsedMs, 0),
      );
      expect(project.counts.reviewCycles).toBe(
        tasks.reduce(
          (s: number, t: { counts: { reviewCycles: number } }) => s + t.counts.reviewCycles,
          0,
        ),
      );
      expect(project.costs.unknownCount).toBe(
        tasks.reduce(
          (s: number, t: { costs: { unknownCount: number } }) => s + t.costs.unknownCount,
          0,
        ),
      );
    }
    expect(body.global.runCount).toBe(
      body.projects.reduce((s: number, p: { runCount: number }) => s + p.runCount, 0),
    );
    expect(body.global.activeMs).toBe(
      body.projects.reduce((s: number, p: { activeMs: number }) => s + p.activeMs, 0),
    );
    expect(body.global.counts.reviewCycles).toBe(
      body.projects.reduce(
        (s: number, p: { counts: { reviewCycles: number } }) => s + p.counts.reviewCycles,
        0,
      ),
    );
    // Durable usage: inv-a1 (USD) + inv-b1 (EUR) recorded; inv-c1 legacy
    // -> honestly MISSING (unknown, never zero-as-fact).
    expect(body.global.costs.knownCount).toBe(2);
    expect(body.global.costs.unknownCount).toBe(1);
    expect(body.global.costs.currencies).toEqual([
      { currency: 'EUR', total: 3, knownCount: 1, unknownCount: 0 },
      { currency: 'USD', total: 0.05, knownCount: 1, unknownCount: 0 },
    ]);
    // Token totals flow through the API (M0-10 over distinct invocations).
    expect(body.global.tokens.prompt).toEqual({ total: 110, knownCount: 2, unknownCount: 1 });
    expect(body.global.tokens.completion.total).toBe(50);
    expect(body.global.tokens.total.total).toBe(160);
  });
});

describe('metrics API — filters', () => {
  it('projectId selects one project', async () => {
    const res = await get('/api/v1/metrics/projection?projectId=1');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.projects).toHaveLength(1);
    expect(body.projects[0].projectId).toBe('1');
    expect(body.tasks.every((t: { projectId: string }) => t.projectId === '1')).toBe(true);
    expect(body.global.runCount).toBe(2);
  });

  it('the time window filters by creation time (half-open [from, to))', async () => {
    const res = await get(`/api/v1/metrics/projection?from=2026-12-14T00:00:00.000Z&to=${T2}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // runA created T1, runB T1 (createRun clock), runC T2 -> two tasks.
    expect(body.tasks).toHaveLength(2); // runA + runB (T1); runC (T2) excluded by exclusive `to`
    expect(body.dimensions).toBeDefined();
    expect(body.dimensions.timeZone).toBe('UTC');
    // Open runs extend to the real clock, so day clipping spans many
    // days; the first bucket is the creation day.
    expect(body.dimensions.days.length).toBeGreaterThanOrEqual(1);
    expect(body.dimensions.days[0]!.date).toBe('2026-12-14');
    expect(body.dimensions.hours.length).toBeGreaterThanOrEqual(1);
    // No cache evidence in the durable usage tables -> cache stays null.
    expect(body.dimensions.byModel.every((m: { cache: unknown }) => m.cache === null)).toBe(true);
  });

  it('time window selects runs by interval overlap, not creation', async () => {
    // runA/runB created T1 (06:00Z) and are open, so their elapsed
    // intervals extend past the window; a window after creation must
    // still select them.
    const res = await get(
      '/api/v1/metrics/projection?from=2026-12-14T07:00:00.000Z&to=2026-12-14T08:00:00.000Z',
    );
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tasks.map((task: { runId: string }) => task.runId).sort()).toEqual(['1', '2']);
  });

  it('adjacent windows clip elapsed and attribute receipts once', async () => {
    const day1 = (
      await get(
        '/api/v1/metrics/projection?from=2026-12-14T06:00:00.000Z&to=2026-12-14T07:00:00.000Z',
      )
    ).json();
    const day2 = (
      await get(
        '/api/v1/metrics/projection?from=2026-12-14T07:00:00.000Z&to=2026-12-14T08:00:00.000Z',
      )
    ).json();
    const combined = (
      await get(
        '/api/v1/metrics/projection?from=2026-12-14T06:00:00.000Z&to=2026-12-14T08:00:00.000Z',
      )
    ).json();
    // Each run contributes exactly one clipped hour per window.
    expect(day1.tasks.map((task: { time: { elapsedMs: number } }) => task.time.elapsedMs)).toEqual([
      3600000, 3600000,
    ]);
    expect(day2.tasks.map((task: { time: { elapsedMs: number } }) => task.time.elapsedMs)).toEqual([
      3600000, 3600000,
    ]);
    expect(day1.global.elapsedMs + day2.global.elapsedMs).toBe(combined.global.elapsedMs);
    // No receipts recorded inside either window -> no double-counted tokens.
    expect(day1.global.tokens.prompt.total).toBeNull();
    expect(day2.global.tokens.prompt.total).toBeNull();
    expect(day1.dimensions.byModel).toEqual([]); // receipts at 03:00Z are outside both adjacent windows
    expect(day1.dimensions.byAgent).toEqual([]);
    expect(day2.dimensions.byModel).toEqual([]);
    expect(day1.dimensions.days).toHaveLength(1);
    expect(day1.dimensions.days[0].elapsedMs).toBe(7200000);
  });

  it('outcome matches terminal-state evidence only', async () => {
    const res = await get('/api/v1/metrics/projection?outcome=accepted');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tasks).toHaveLength(1); // only runB is accepted
    const res2 = await get('/api/v1/metrics/projection?outcome=failed');
    expect(res2.json().tasks).toHaveLength(0); // none failed; no fabrication
  });

  it('the model filter narrows invocation contributors — costs/tokens narrow to the model; runs/time/events stay intact', async () => {
    const baseline = (await get('/api/v1/metrics/projection')).json();
    // model-x: inv-a1 (recorded USD) + inv-c1 (legacy missing).
    const mx = (await get('/api/v1/metrics/projection?model=model-x')).json();
    expect(mx.tasks).toHaveLength(3); // runs never dropped by the model filter
    expect(mx.global.costs.knownCount).toBe(1);
    expect(mx.global.costs.unknownCount).toBe(1); // inv-c1 legacy missing
    expect(mx.global.costs.currencies).toEqual([
      { currency: 'USD', total: 0.05, knownCount: 1, unknownCount: 0 },
    ]);
    expect(mx.global.tokens.prompt).toEqual({ total: 100, knownCount: 1, unknownCount: 1 });
    // model-y: inv-b1 (recorded EUR) only.
    const my = (await get('/api/v1/metrics/projection?model=model-y')).json();
    expect(my.global.costs.knownCount).toBe(1);
    expect(my.global.costs.unknownCount).toBe(0);
    expect(my.global.costs.currencies).toEqual([
      { currency: 'EUR', total: 3, knownCount: 1, unknownCount: 0 },
    ]);
    // A nonexistent model: NO invocation contributors, but run/time/event
    // metrics stay intact (they are not invocation evidence).
    const none = (await get('/api/v1/metrics/projection?model=model-zzz')).json();
    expect(none.global.costs).toEqual({ currencies: [], knownCount: 0, unknownCount: 0 });
    expect(none.global.tokens.prompt).toEqual({ total: null, knownCount: 0, unknownCount: 0 });
    expect(none.tasks).toHaveLength(3);
    expect(none.global.counts).toEqual(baseline.global.counts);
    // The real-clock server's open-run times advance between requests;
    // the filter must not STRUCTURALLY change them (a dropped run would
    // shift active/elapsed time by minutes, not clock skew).
    expect(Math.abs(none.global.activeMs - baseline.global.activeMs)).toBeLessThanOrEqual(30000); // seconds of real-clock drift, not minutes of structural change
    expect(Math.abs(none.global.elapsedMs - baseline.global.elapsedMs)).toBeLessThanOrEqual(30000); // seconds of real-clock drift, not minutes of structural change
  });

  it('filters combine', async () => {
    const res = await get('/api/v1/metrics/projection?projectId=1&outcome=accepted');
    expect(res.statusCode).toBe(200);
    expect(res.json().tasks).toHaveLength(1);
  });

  it('an unparseable date bound is a typed 400 (never silently ignored)', async () => {
    const res = await get('/api/v1/metrics/projection?from=yesterday');
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('bad_request');
  });

  it('unknown / array / empty parameters are refused (strict contract)', async () => {
    expect((await get('/api/v1/metrics/projection?colour=blue')).statusCode).toBe(400);
    expect((await get('/api/v1/metrics/projection?projectId=1&projectId=2')).statusCode).toBe(400);
    expect((await get('/api/v1/metrics/projection?model=')).statusCode).toBe(400);
  });
});

describe('metrics API — route registration contract', () => {
  it('the routes accept an injected clock (deterministic as-of derivation)', async () => {
    const testServer = Fastify();
    try {
      await testServer.register(cookiePlugin);
      await testServer.register(metricsRoutes, {
        db: app,
        now: (): Date => new Date('2026-12-14T12:00:00.000Z'),
      });
      await testServer.ready();
      const res = await testServer.inject({
        method: 'GET',
        url: '/api/v1/metrics/projection',
        headers: { cookie },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      // The injected as-of bounds every open run's elapsed at 12:00.
      const runA = body.tasks.find((t: { runId: string }) => t.runId === '1');
      expect(runA).toBeDefined();
      expect(runA.time.elapsedMs).toBeLessThanOrEqual(
        Date.parse('2026-12-14T12:00:00.000Z') - Date.parse('2026-12-14T06:00:00.000Z'),
      );
      const fi = await testServer.inject({
        method: 'GET',
        url: '/api/v1/metrics/flow-issues',
        headers: { cookie },
      });
      expect(fi.statusCode).toBe(200);
    } finally {
      await testServer.close();
    }
  });
});

describe('metrics API — flow-issues report', () => {
  it('401 without a session', async () => {
    const res = await get('/api/v1/metrics/flow-issues', false);
    expect(res.statusCode).toBe(401);
  });

  it('returns the resolved issue with its resolution evidence', async () => {
    const res = await get('/api/v1/metrics/flow-issues');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.issues).toHaveLength(1);
    expect(body.issues[0]).toMatchObject({
      type: 'reviewer_outage',
      status: 'resolved',
      resolution: 'recovered',
      openedAt: '2026-12-14T10:00:00.000Z',
      resolvedAt: '2026-12-14T11:00:00.000Z',
    });
  });

  it('the project filter uses the run->project attribution', async () => {
    const res = await get('/api/v1/metrics/flow-issues?projectId=1');
    expect(res.json().issues).toHaveLength(1);
    const res2 = await get('/api/v1/metrics/flow-issues?projectId=2');
    expect(res2.json().issues).toHaveLength(0); // no issues on project 2; nothing fabricated
  });

  it('the time window uses the opening-or-resolution evidence', async () => {
    const res = await get('/api/v1/metrics/flow-issues?from=2026-12-14T11:30:00.000Z');
    expect(res.json().issues).toHaveLength(0); // opened 10:00, resolved 11:00 — both before the bound
    const res2 = await get('/api/v1/metrics/flow-issues?to=2026-12-14T10:30:00.000Z');
    expect(res2.json().issues).toHaveLength(1); // opening 10:00 within the window
  });

  it('an unparseable bound is a typed 400', async () => {
    const res = await get('/api/v1/metrics/flow-issues?from=soon');
    expect(res.statusCode).toBe(400);
  });
});

describe('metrics API — retry-wait exclusion through the API (exact values)', () => {
  const WAIT_NOW = '2026-12-14T12:00:00.000Z';
  let waitServer: FastifyInstance;
  let wProjectId = 0;
  let w1Id = 0;
  let w2Id = 0;
  let w3Id = 0;

  function insertDispatchedEvent(
    scheduleId: number,
    runId: number,
    at: string,
    eventId: string,
  ): void {
    app
      .statement(
        `INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload)
         VALUES (?, 'reviewer.retry.dispatched', 1, ?, 'test-owner', NULL, ?, ?)`,
      )
      .run(eventId, at, runId, JSON.stringify({ runId, scheduleId }));
  }

  beforeAll(async () => {
    // Fixtures: three runs on one project, each with a persisted retry
    // schedule. W1: reviewing open, PENDING wait (open window). W2:
    // reviewing closed at 09:00 by a manual transition to executing,
    // DISPATCHED wait bounded by its durable dispatch event (08:30).
    // W3: reviewing open, schedule created 08:00, DISPATCHED 08:30
    // (event) and SETTLED 09:00 with a nonzero provider duration — the
    // later settle must NOT move the boundary (the 08:30-09:00 execution
    // was active reviewer work).
    const w = insertProjectCard();
    wProjectId = w.projectId;
    w1Id = newRun(w.cardId, w.projectId, 'wait run 1');
    app
      .statement('UPDATE runs SET created_at = ? WHERE id = ?')
      .run('2026-12-14T05:00:00.000Z', w1Id);
    insertTransition(w1Id, 'draft', 'reviewing', '2026-12-14T07:00:00.000Z', 'ev-w1');
    const w1inv = insertInvocation(w1Id, w.projectId, 'inv-w1', 'model-x');
    app
      .statement(
        `INSERT INTO reviewer_retry_schedule
           (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number, phase,
            route_alias, route_model, route_classification, operator_confirmed_local, settings_revision,
            next_attempt_at, status, created_at, updated_at, settled_at)
         VALUES (?, ?, 'digest', ?, 'reviewer', 1, 'retry', 'fake-local', 'model-x', 'local', 1, 1, ?, 'scheduled', '2026-12-14T08:00:00.000Z', '2026-12-14T08:00:00.000Z', NULL)`,
      )
      .run(
        w1Id,
        w1inv.proposalId,
        w1inv.revisionId,
        Number(Date.parse('2026-12-14T09:00:00.000Z')),
      );

    w2Id = newRun(w.cardId, w.projectId, 'wait run 2');
    app
      .statement('UPDATE runs SET created_at = ? WHERE id = ?')
      .run('2026-12-14T05:00:00.000Z', w2Id);
    insertTransition(w2Id, 'draft', 'reviewing', '2026-12-14T07:00:00.000Z', 'ev-w2a');
    insertTransition(w2Id, 'reviewing', 'executing', '2026-12-14T09:00:00.000Z', 'ev-w2b');
    const w2inv = insertInvocation(w2Id, w.projectId, 'inv-w2', 'model-x');
    const w2ScheduleId = Number(
      app
        .statement(
          `INSERT INTO reviewer_retry_schedule
             (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number, phase,
              route_alias, route_model, route_classification, operator_confirmed_local, settings_revision,
              next_attempt_at, status, created_at, updated_at, settled_at)
           VALUES (?, ?, 'digest', ?, 'worker', 1, 'retry', 'fake-local', 'model-x', 'local', 1, 1, ?, 'dispatched', '2026-12-14T08:00:00.000Z', '2026-12-14T08:30:00.000Z', NULL)`,
        )
        .run(
          w2Id,
          w2inv.proposalId,
          w2inv.revisionId,
          Number(Date.parse('2026-12-14T08:30:00.000Z')),
        ).lastInsertRowid,
    );
    insertDispatchedEvent(w2ScheduleId, w2Id, '2026-12-14T08:30:00.000Z', 'ev-w2-disp');

    w3Id = newRun(w.cardId, w.projectId, 'wait run 3');
    app
      .statement('UPDATE runs SET created_at = ? WHERE id = ?')
      .run('2026-12-14T05:00:00.000Z', w3Id);
    insertTransition(w3Id, 'draft', 'reviewing', '2026-12-14T07:00:00.000Z', 'ev-w3');
    const w3inv = insertInvocation(w3Id, w.projectId, 'inv-w3', 'model-x');
    const w3ScheduleId = Number(
      app
        .statement(
          `INSERT INTO reviewer_retry_schedule
             (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number, phase,
              route_alias, route_model, route_classification, operator_confirmed_local, settings_revision,
              next_attempt_at, status, created_at, updated_at, settled_at)
           VALUES (?, ?, 'digest', ?, 'worker', 1, 'retry', 'fake-local', 'model-x', 'local', 1, 1, ?, 'settled', '2026-12-14T08:00:00.000Z', '2026-12-14T09:00:00.000Z', '2026-12-14T09:00:00.000Z')`,
        )
        .run(
          w3Id,
          w3inv.proposalId,
          w3inv.revisionId,
          Number(Date.parse('2026-12-14T08:30:00.000Z')),
        ).lastInsertRowid,
    );
    insertDispatchedEvent(w3ScheduleId, w3Id, '2026-12-14T08:30:00.000Z', 'ev-w3-disp');

    waitServer = Fastify();
    await waitServer.register(cookiePlugin);
    await waitServer.register(metricsRoutes, {
      db: app,
      now: (): Date => new Date(WAIT_NOW),
    });
    await waitServer.ready();
  });

  afterAll(async () => {
    await waitServer.close();
  });

  it('pending/dispatched/settled waits exclude only the backoff; exact values + reconciliation', async () => {
    const res = await waitServer.inject({
      method: 'GET',
      url: `/api/v1/metrics/projection?projectId=${wProjectId}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // W1 (pending wait [08:00, open->now]): review active = 07:00->08:00
    // = 60m; elapsed = 05:00->12:00 = 420m; PARTIAL (open reviewing run —
    // no durable interruption evidence exists, so the partial/unknown
    // treatment is preserved).
    const w1task = body.tasks.find((t: { runId: string }) => t.runId === String(w1Id));
    expect(w1task.time.activeMs).toBe(60 * 60 * 1000);
    expect(w1task.time.elapsedMs).toBe(420 * 60 * 1000);
    expect(w1task.time.partial).toBe(true);
    // W2 (dispatch-event boundary 08:30): review active = 07:00->08:00
    // (60m) + 08:30->09:00 (30m) = 90m; executing 09:00->now = 180m
    // RETAINED (a later phase's time is real work, not backoff); total
    // 270m; elapsed 420m; PARTIAL (open executing).
    const w2task = body.tasks.find((t: { runId: string }) => t.runId === String(w2Id));
    expect(w2task.time.activeMs).toBe(270 * 60 * 1000);
    expect(w2task.time.elapsedMs).toBe(420 * 60 * 1000);
    expect(w2task.time.partial).toBe(true);
    // W3 (dispatched 08:30, SETTLED 09:00): the boundary stays the
    // dispatch event — review active = 07:00->08:00 (60m) +
    // 08:30->now (210m) = 270m; the 08:30-09:00 retry execution was
    // ACTIVE work and is NOT excluded. elapsed 420m; PARTIAL.
    const w3task = body.tasks.find((t: { runId: string }) => t.runId === String(w3Id));
    expect(w3task.time.activeMs).toBe(270 * 60 * 1000);
    expect(w3task.time.elapsedMs).toBe(420 * 60 * 1000);
    expect(w3task.time.partial).toBe(true);
    // Scope reconciliation: project active = sum of tasks; all partial.
    const project = body.projects[0]!;
    expect(project.projectId).toBe(String(wProjectId));
    expect(project.activeMs).toBe((60 + 270 + 270) * 60 * 1000);
    expect(project.partialRunCount).toBe(3);
    expect(
      body.tasks.reduce(
        (sum: number, t: { time: { activeMs: number } }) => sum + t.time.activeMs,
        0,
      ),
    ).toBe(project.activeMs);
  });
});

describe('metrics API — refused review result keeps the observed usage (real fake-provider dispatch)', () => {
  let fake: LitellmFake | undefined;

  afterAll(async () => {
    await fake?.close();
  });

  it('invalid reviewer content + VALID usage: the invocation is a recorded review failure whose known totals count exactly once through the API', async () => {
    fake = await startLitellmFake({
      responseText: 'this is not JSON at all',
      usageMode: 'reported-cost',
    });
    saveProviderSettings(
      app,
      {
        endpoint: fake.url,
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
      DEPS,
    );
    // The full production chain to `reviewing`.
    const proj = insertProjectCard();
    let run = createRun(
      app,
      { cardId: proj.cardId, projectId: proj.projectId, goal: 'refused' },
      DEPS,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'planning', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    const revision = savePlanRevision(app, { runId: run.id, plan: refusalPlan() }, DEPS);
    freezePlanRevision(app, run.id, revision.revision, DEPS);
    run = transitionRun(
      app,
      run.id,
      { to: 'awaiting_plan_approval', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    run = transitionRun(
      app,
      run.id,
      { to: 'executing', expectedStateVersion: run.stateVersion },
      DEPS,
    );
    submitRunProposal(app, run.id, { analysisResult: { summary: 'analysis' } }, DEPS);

    const result = await dispatchReviewerReview(app, run.id, {}, DEPS);
    expect(result.status).toBe('failed');
    expect(result.invocation.failureCode).toBe('invalid_output');

    // The consumed usage is persisted as the recorded verdict.
    expect(
      app
        .statement(
          'SELECT status, cost, currency, prompt_tokens, completion_tokens, total_tokens FROM invocation_usage WHERE invocation_id = ?',
        )
        .get(result.invocation.id),
    ).toMatchObject({
      status: 'recorded',
      cost: 0.02,
      currency: 'USD',
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
    });

    // The metrics API counts it EXACTLY ONCE with known totals.
    const res = await get(`/api/v1/metrics/projection?projectId=${proj.projectId}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const task = body.tasks.find((t: { runId: string }) => t.runId === String(run.id));
    expect(task).toBeDefined();
    expect(task.tokens.prompt).toEqual({ total: 10, knownCount: 1, unknownCount: 0 });
    expect(task.tokens.completion.total).toBe(5);
    expect(task.tokens.total.total).toBe(15);
    expect(task.costs.currencies).toEqual([
      { currency: 'USD', total: 0.02, knownCount: 1, unknownCount: 0 },
    ]);
  });
});

function refusalPlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'test',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src'],
    commands: [],
  };
}
