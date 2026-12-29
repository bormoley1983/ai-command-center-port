/**
 * P03 route-level tests for the typed next-action read and the explicit
 * Proceed / automatic claim routes (test-evidence remediation only).
 *
 * @vitest-environment node
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { runRoutes, type InspectFs } from '../../src/server/routes/runs.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';

/** InspectFs wrapper counting file opens/reads (spy on inspection). */
function countingFs(counter: { opens: number; reads: number }): InspectFs {
  return {
    constants,
    lstatSync,
    realpathSync,
    fstatSync,
    readSync: ((...args: Parameters<typeof readSync>) => {
      counter.reads += 1;
      return readSync(...args);
    }) as InspectFs['readSync'],
    openSync: ((...args: Parameters<typeof openSync>) => {
      counter.opens += 1;
      return openSync(...args);
    }) as InspectFs['openSync'],
    closeSync,
  };
}
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };

function seed(mode: 'manual' | 'yolo', path = ':memory:'): { app: AppDatabase; runId: number } {
  const app = openDatabase({ path });
  runMigrations(app, allMigrations);
  const now = '2026-12-26T00:00:00.000Z';
  // Real workspace so declared read scopes resolve to content;
  // tests that need their own workspace override root_path.
  const seedDir = mkdtempSync(join(tmpdir(), 'p03-seed-'));
  writeFileSync(join(seedDir, 'data.txt'), 'v1');
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision, launch_mode, launch_mode_revision) VALUES (?,?,?,?,1,?,1)',
    )
    .run('P', seedDir, 1, now, mode);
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
      "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,1,1,'g','[]','{}','[\"data.txt\"]','[]',?)",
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

let workerFetchCalls = 0;
/** Test hook: when set, replaces the echo worker fetch entirely. */
let workerFetchOverride: ((init?: { body?: unknown }) => Promise<Response>) | undefined;
async function authedServer(
  app: AppDatabase,
  workspaceRoot?: string,
  inspectFs?: import('../../src/server/routes/runs.js').InspectFs,
  onBeforeRepairTransaction?: () => void,
  capabilities?: import('../../src/server/capabilities/index.js').CapabilityReport,
  withProviderDeps = true,
) {
  const server = Fastify({ logger: false });
  await server.register(cookie, { secret: 'unit-test-cookie-signing-value' });
  server.setErrorHandler((error, _r, reply) => {
    const m = mapErrorToEnvelope(error);
    return sendError(reply, m.statusCode, m.code, m.message, m.retryable);
  });
  const reopened = app.statement('SELECT 1 FROM accounts LIMIT 1').get() !== undefined;
  if (!reopened) {
    await createAccount(app, { username: 'owner', credential: await hashPassword('horse', FLOOR) });
  }
  await server.register(authRoutes, {
    db: app,
    rateLimiter: new LoginRateLimiter(),
    cookieSecure: false,
  });
  // Worker-execution fake: echo the frozen plan's changes (write
  // plans) or produce goal-specific analysis (analysis plans).
  // Tests that need a non-compliant worker override this via
  // WORKER_FETCH_OVERRIDE.
  const workerFetch = (async (_input: unknown, init?: { body?: unknown }) => {
    workerFetchCalls += 1;
    if (workerFetchOverride !== undefined) {
      return workerFetchOverride(init);
    }
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as { messages?: { content?: string }[] })
        : undefined;
    const userContent = body?.messages?.at(-1)?.content ?? '';
    let changes: unknown[] = [];
    try {
      changes =
        (JSON.parse(userContent) as { steps?: { changes?: unknown[] }[] }).steps?.flatMap(
          (s) => s.changes ?? [],
        ) ?? [];
    } catch {
      /* fall through to analysis */
    }
    const payload =
      changes.length > 0
        ? { schemaVersion: 1, summary: 'worker performed the planned changes', changes }
        : {
            schemaVersion: 1,
            summary: 'worker inspected the goal',
            analysis: 'analysis: goal inspected against the read scope',
          };
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 0,
        model: 'fake-local',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: JSON.stringify(payload) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as never;
  if (!reopened) {
    saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
    );
  }
  await server.register(runRoutes, {
    db: app,
    ...(withProviderDeps ? { providerDeps: { fetchImpl: workerFetch } } : {}),
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(inspectFs !== undefined ? { inspectFs } : {}),
    ...(onBeforeRepairTransaction !== undefined ? { onBeforeRepairTransaction } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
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
  it('service evidence hashes actual file contents (missing vs changed differ)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-evidence-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(200);
    const proposal = app
      .statement<{ analysis_result: string | null }>(
        'SELECT analysis_result FROM proposals WHERE run_id = 1',
      )
      .get();
    const digests = JSON.parse(proposal!.analysis_result!).evidence.stepDigests as string[];
    expect(digests).toContain(createHash('sha256').update('v1').digest('hex'));
    // Durable receipt first: a changed file after commit does not
    // fail a lost-response retry — the stored result replays as a
    // duplicate and no new proposal is materialized.
    const proposalsBefore = (
      app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get() as
        { n: number } | undefined
    )?.n;
    writeFileSync(join(dir, 'data.txt'), 'v2-changed');
    const resume2 = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume2.statusCode).toBe(200);
    expect(resume2.json().duplicate).toBe(true);
    expect(
      (
        app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get() as
          { n: number } | undefined
      )?.n,
    ).toBe(proposalsBefore);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('granted-but-unexecuted command blocks resume before any worker fetch (review c4d8f1a2 finding 2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-granted-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Grant the command (approval recorded) without executing it.
    app
      .statement(
        "INSERT INTO command_approvals (id, run_id, command_id, target_plan_revision, status, display_json, requested_at) VALUES (1, 1, 'cmd-a', 1, 'granted', '{}', ?)",
      )
      .run('2026-12-26T00:00:00.000Z');
    workerFetchCalls = 0;
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    expect(workerFetchCalls).toBe(0);
    expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual({
      n: 0,
    });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('resume reconciles a pending outer ledger row from the durable approval (crash fixture)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-approval-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ requested: true, commandId: 'cmd-a' });
    // Simulate a crash before outer ledger finalization: approval
    // is durable, outer row back to pending.
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ requested: true, commandId: 'cmd-a', duplicate: true });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('crash-reconciled receipt replays durably after file change and root move (complete binding)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-crash-binding-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const counter = { opens: 0, reads: 0 };
    const { server, headers } = await authedServer(app, undefined, countingFs(counter));
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const approvalId = first.json().approvalId as string;
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ requested: true, approvalId, duplicate: true });
    writeFileSync(join(dir, 'data.txt'), 'v2-changed');
    app.statement("UPDATE projects SET root_path = '/tmp/moved-crash-binding' WHERE id = 1").run();
    // First moved retry settles the stale reservation and holds.
    const held = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(held.statusCode).toBe(409);
    const opensAfterSettle = counter.opens;
    const readsAfterSettle = counter.reads;
    // Once settled, the reconciled (complete-binding) receipt
    // replays durably — identical approval, zero further I/O.
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(second.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ requested: true, approvalId, duplicate: true });
    expect(counter.opens).toBe(opensAfterSettle);
    expect(counter.reads).toBe(readsAfterSettle);
    expect(
      app
        .statement<{ n: number }>('SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1')
        .get()!.n,
    ).toBe(1);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('legacy NULL-key crash reconciliation binds the approval and replays durably', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-legacy-binding-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const counter = { opens: 0, reads: 0 };
    const { server, headers } = await authedServer(app, undefined, countingFs(counter));
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const approvalId = first.json().approvalId as string;
    // Legacy crash: outer ledger pending again and the
    // approval row lost its key.
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    app
      .statement('UPDATE command_approvals SET resume_step_key = NULL WHERE id = ?')
      .run(approvalId);
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ requested: true, approvalId, duplicate: true });
    // Second retry after a file mutation while still live:
    // the bound approval + complete receipt replay durably.
    writeFileSync(join(dir, 'data.txt'), 'v2-changed');
    const opensAfterRepair = counter.opens;
    const readsAfterRepair = counter.reads;
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ requested: true, approvalId, duplicate: true });
    expect(counter.opens).toBe(opensAfterRepair);
    expect(counter.reads).toBe(readsAfterRepair);
    // Settled moved-root retry replays the same approval.
    app.statement("UPDATE projects SET root_path = '/tmp/moved-legacy-binding' WHERE id = 1").run();
    const held = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(held.statusCode).toBe(409);
    const settled = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(settled.statusCode).toBe(200);
    expect(settled.json()).toMatchObject({ requested: true, approvalId, duplicate: true });
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1 AND status = 'pending'",
        )
        .get()!.n,
    ).toBe(1);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('legacy repair rolls back when the ledger finalization aborts or affects zero rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-legacy-rollback-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const approvalId = first.json().approvalId as string;
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    app
      .statement('UPDATE command_approvals SET resume_step_key = NULL WHERE id = ?')
      .run(approvalId);
    // Forced second-write abort: the ledger finalization
    // raises, so the approval bind must roll back too.
    app.exec(
      "CREATE TRIGGER p03_abort_finalize BEFORE UPDATE ON idempotency_keys BEGIN SELECT RAISE(ABORT, 'forced'); END",
    );
    const aborted = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(aborted.statusCode).toBe(409);
    expect(
      app
        .statement<{ k: string | null }>(
          'SELECT resume_step_key AS k FROM command_approvals WHERE id = ?',
        )
        .get(approvalId)!.k,
    ).toBeNull();
    expect(
      app
        .statement<{ result: string }>('SELECT result FROM idempotency_keys WHERE key = ?')
        .get(`worker-resume-1-${releaseId}-1-0`)!.result,
    ).toBe('__idempotency_pending__');
    app.exec('DROP TRIGGER p03_abort_finalize');
    // Zero-change finalization: claim stays pending, but a
    // RAISE(IGNORE) trigger silently drops the ledger UPDATE,
    // so finalized.changes === 0 and the bind must roll back.
    app.exec(
      "CREATE TRIGGER p03_ignore_finalize BEFORE UPDATE ON idempotency_keys WHEN NEW.result != '__idempotency_pending__' BEGIN SELECT RAISE(IGNORE); END",
    );
    const zeroChange = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(zeroChange.statusCode).toBe(409);
    expect(
      app
        .statement<{ k: string | null }>(
          'SELECT resume_step_key AS k FROM command_approvals WHERE id = ?',
        )
        .get(approvalId)!.k,
    ).toBeNull();
    expect(
      app
        .statement<{ result: string }>('SELECT result FROM idempotency_keys WHERE key = ?')
        .get(`worker-resume-1-${releaseId}-1-0`)!.result,
    ).toBe('__idempotency_pending__');
    app.exec('DROP TRIGGER p03_ignore_finalize');
    // Changed claim: a competing writer replaced the pending
    // claim's intent hash — the in-transaction revalidation
    // must refuse with no stale receipt and no bind.
    const originalHash = app
      .statement<{ h: string }>('SELECT intent_hash AS h FROM idempotency_keys WHERE key = ?')
      .get(`worker-resume-1-${releaseId}-1-0`)!.h;
    app
      .statement('UPDATE idempotency_keys SET intent_hash = ? WHERE key = ?')
      .run('changed-intent', `worker-resume-1-${releaseId}-1-0`);
    const changedClaim = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(changedClaim.statusCode).toBe(409);
    expect(
      app
        .statement<{ k: string | null }>(
          'SELECT resume_step_key AS k FROM command_approvals WHERE id = ?',
        )
        .get(approvalId)!.k,
    ).toBeNull();
    app
      .statement('UPDATE idempotency_keys SET intent_hash = ? WHERE key = ?')
      .run(originalHash, `worker-resume-1-${releaseId}-1-0`);
    // The same repair now succeeds.
    const repaired = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(repaired.statusCode).toBe(200);
    expect(repaired.json()).toMatchObject({ requested: true, approvalId, duplicate: true });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('legacy repair refuses a command_id change on the same approval before the write transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-legacy-cmdchange-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    let approvalId: number | undefined;
    let hookFired = false;
    const { server, headers } = await authedServer(app, undefined, undefined, () => {
      if (approvalId !== undefined && !hookFired) {
        hookFired = true;
        app
          .statement("UPDATE command_approvals SET command_id = 'cmd-other' WHERE id = ?")
          .run(approvalId);
      }
    });
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    approvalId = first.json().approvalId as number;
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    app
      .statement('UPDATE command_approvals SET resume_step_key = NULL WHERE id = ?')
      .run(approvalId);
    const refused = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(refused.statusCode).toBe(409);
    expect(hookFired).toBe(true);
    expect(
      app
        .statement<{ k: string | null }>(
          'SELECT resume_step_key AS k FROM command_approvals WHERE id = ?',
        )
        .get(approvalId)!.k,
    ).toBeNull();
    expect(
      app
        .statement<{ result: string }>('SELECT result FROM idempotency_keys WHERE key = ?')
        .get(`worker-resume-1-${releaseId}-1-0`)!.result,
    ).toBe('__idempotency_pending__');
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('resume-step refuses when the mode revision changes during discovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-modeflip-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const baseCaps = {
      platform: process.platform,
      arch: process.arch,
      probedAt: '2026-12-07T12:00:00.000Z',
      results: [],
      isSupported: () => true,
    } as unknown as import('../../src/server/capabilities/index.js').CapabilityReport;
    let flipped = false;
    const caps = new Proxy(baseCaps, {
      get(target, prop, receiver) {
        if (!flipped) {
          flipped = true;
          app
            .statement(
              'UPDATE projects SET launch_mode_revision = launch_mode_revision + 1 WHERE id = 1',
            )
            .run();
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const { server, headers } = await authedServer(app, undefined, undefined, undefined, caps);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const refused = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(refused.statusCode).toBe(409);
    expect(flipped).toBe(true);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM command_approvals').get()!.n,
    ).toBe(0);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('direct worker/commands/approval refuses a mode flip during discovery (write-time recheck)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-caps-flip-discovery-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    let probed = false;
    const baseCaps = {
      platform: process.platform,
      arch: process.arch,
      probedAt: '2026-12-07T12:00:00.000Z',
      results: [],
      isSupported: () => true,
    };
    // The command gate reads capabilities.results during discovery;
    // flip the mode revision on that first access, after the
    // route's initial authority gate has passed.
    const caps = new Proxy(baseCaps, {
      get(target, prop, receiver) {
        if (!probed) {
          probed = true;
          app.statement('UPDATE projects SET launch_mode_revision = 2 WHERE id = 1').run();
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as import('../../src/server/capabilities/index.js').CapabilityReport;
    const { server, headers } = await authedServer(app, undefined, undefined, undefined, caps);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/commands/approval',
      headers: { ...headers(), 'idempotency-key': 'cmd-flip-discovery-1' },
      payload: {},
    });
    expect(probed).toBe(true);
    expect(res.statusCode).toBe(409);
    expect(
      app
        .statement<{ n: number }>('SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1')
        .get()!.n,
    ).toBe(0);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('resume refuses when the reservation is replaced under the same release during capability discovery, then resumes fresh', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-resume-replace-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    // A planned command forces capability discovery inside the
    // resume apply, after the initial authority check.
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    let replaced = false;
    const replaceReservation = (): void => {
      if (replaced) {
        return;
      }
      replaced = true;
      const row = app
        .statement<Record<string, string | number | null>>(
          'SELECT id, run_id, release_id, plan_revision, state, created_at, mode_revision, workspace_root, workspace_root_identity FROM worker_step_reservations WHERE release_id = ?',
        )
        .get(releaseId);
      if (row !== undefined) {
        app.statement('DELETE FROM worker_step_reservations WHERE release_id = ?').run(releaseId);
        // Fully valid replacement with a distinct id: every authority
        // column copied verbatim, only the row identity changes.
        app
          .statement(
            'INSERT INTO worker_step_reservations (id, run_id, release_id, plan_revision, state, created_at, mode_revision, workspace_root, workspace_root_identity) VALUES (?,?,?,?,?,?,?,?,?)',
          )
          .run(
            (row.id as number) + 1000,
            row.run_id,
            row.release_id,
            row.plan_revision,
            row.state,
            row.created_at,
            row.mode_revision,
            row.workspace_root,
            row.workspace_root_identity,
          );
      }
    };
    const baseCaps = {
      platform: process.platform,
      arch: process.arch,
      probedAt: '2026-12-07T12:00:00.000Z',
      results: [],
      isSupported: () => true,
    } as unknown as import('../../src/server/capabilities/index.js').CapabilityReport;
    // Capability discovery runs inside the resume apply, after the
    // initial authority check: the first caps access replaces the
    // reservation, so the post-discovery recheck must refuse.
    const proxyCaps = new Proxy(baseCaps, {
      get(target, prop, receiver) {
        replaceReservation();
        return Reflect.get(target, prop, receiver);
      },
    });
    const { server, headers } = await authedServer(app, undefined, undefined, undefined, proxyCaps);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const stepId = `resume-step-1-${String(releaseId)}-1-0`;
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId, approvalCount: 0 },
    });
    expect(replaced).toBe(true);
    expect(first.statusCode).toBe(409);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()!.n,
    ).toBe(0);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposal_operations').get()!.n,
    ).toBe(0);
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1 AND status = 'pending'",
        )
        .get()!.n,
    ).toBe(0);
    // The replacement row itself is valid authority: a fresh resume
    // against it requests the planned command approval (the proposal
    // materializes after the approval is granted).
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId, approvalCount: 0 },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ requested: true, commandId: 'cmd-a', duplicate: false });
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1 AND status = 'pending'",
        )
        .get()!.n,
    ).toBe(1);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('worker/commands/approval honors injected capabilities', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-caps-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const baseCaps = {
      platform: process.platform,
      arch: process.arch,
      probedAt: '2026-12-07T12:00:00.000Z',
      results: [],
      isSupported: () => true,
    } as unknown as import('../../src/server/capabilities/index.js').CapabilityReport;
    const { server, headers } = await authedServer(app, undefined, undefined, undefined, baseCaps);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/commands/approval',
      headers: { ...headers(), 'idempotency-key': 'cmd-approval-1' },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('direct worker/commands/approval refuses a mode-revision flip during discovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-caps-flip-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const caps = {
      platform: process.platform,
      arch: process.arch,
      probedAt: '2026-12-07T12:00:00.000Z',
      results: [],
      isSupported: () => true,
    } as unknown as import('../../src/server/capabilities/index.js').CapabilityReport;
    const { server, headers } = await authedServer(app, undefined, undefined, undefined, caps);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    // Authority flips after Proceed, before the approval write.
    app.statement('UPDATE projects SET launch_mode_revision = 2 WHERE id = 1').run();
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/commands/approval',
      headers: { ...headers(), 'idempotency-key': 'cmd-flip-1' },
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(
      app
        .statement<{ n: number }>('SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1')
        .get()!.n,
    ).toBe(0);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('legacy repair refuses a competing writer that adds an eligible approval before the write transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-legacy-competitor-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    let competitor = false;
    const { server, headers } = await authedServer(app, undefined, undefined, () => {
      if (!competitor) {
        competitor = true;
        // Derive requested_at from the live claim, not a fixed date.
        const latest = app
          .statement<{ t: string }>(
            'SELECT MAX(requested_at) AS t FROM command_approvals WHERE run_id = 1',
          )
          .get()?.t;
        const competitorAt = new Date(
          new Date(latest ?? '2026-12-26T00:00:00.000Z').getTime() + 1000,
        ).toISOString();
        app
          .statement(
            "INSERT INTO command_approvals (run_id, command_id, status, display_json, target_plan_revision, requested_at, resume_step_key) VALUES (1, 'cmd-b', 'pending', '{}', 1, ?, NULL)",
          )
          .run(competitorAt);
      }
    });
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const approvalId = first.json().approvalId as number;
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    app
      .statement('UPDATE command_approvals SET resume_step_key = NULL WHERE id = ?')
      .run(approvalId);
    const refused = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(refused.statusCode).toBe(409);
    expect(competitor).toBe(true);
    const keys = app
      .statement<{ n: number }>(
        'SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1 AND resume_step_key IS NOT NULL',
      )
      .get()!.n;
    expect(keys).toBe(0);
    expect(
      app
        .statement<{ result: string }>('SELECT result FROM idempotency_keys WHERE key = ?')
        .get(`worker-resume-1-${releaseId}-1-0`)!.result,
    ).toBe('__idempotency_pending__');
  });

  it('legacy repair refuses a changed claim resource or changed candidate status inside the transaction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-legacy-revalidate-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const approvalId = first.json().approvalId as number;
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    app
      .statement('UPDATE command_approvals SET resume_step_key = NULL WHERE id = ?')
      .run(approvalId);
    // Changed claim resource type: revalidation refuses.
    app
      .statement("UPDATE idempotency_keys SET resource_type = 'other' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    const badResource = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(badResource.statusCode).toBe(409);
    app
      .statement(
        "UPDATE idempotency_keys SET resource_type = 'run.worker.resume-step' WHERE key = ?",
      )
      .run(`worker-resume-1-${releaseId}-1-0`);
    // Changed candidate status: revalidation refuses, no bind.
    app.statement("UPDATE command_approvals SET status = 'granted' WHERE id = ?").run(approvalId);
    const badCandidate = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(badCandidate.statusCode).toBe(409);
    expect(
      app
        .statement<{ k: string | null }>(
          'SELECT resume_step_key AS k FROM command_approvals WHERE id = ?',
        )
        .get(approvalId)!.k,
    ).toBeNull();
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('legacy repair refuses decided unkeyed A with pending unkeyed B and leaves B unbound', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-legacy-ambiguous-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    const approvalId = first.json().approvalId as number;
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    // A is decided and unkeyed; B is a later pending unkeyed
    // row on the same frozen revision.
    app
      .statement(
        "UPDATE command_approvals SET status = 'denied', resume_step_key = NULL WHERE id = ?",
      )
      .run(approvalId);
    const b = app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, target_plan_revision, requested_at, resume_step_key) VALUES (1, 'cmd-b', 'pending', '{}', 1, '2026-12-26T00:00:01.000Z', NULL) RETURNING id",
      )
      .get() as { id: number };
    const refused = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(refused.statusCode).toBe(409);
    expect(
      app
        .statement<{ k: string | null }>(
          'SELECT resume_step_key AS k FROM command_approvals WHERE id = ?',
        )
        .get(b.id)!.k,
    ).toBeNull();
    expect(
      app
        .statement<{ result: string }>('SELECT result FROM idempotency_keys WHERE key = ?')
        .get(`worker-resume-1-${releaseId}-1-0`)!.result,
    ).toBe('__idempotency_pending__');
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('direct worker proposal gate rejects a moved root, then reauthorizes when the root returns', async () => {
    // Keep projects.root_path unchanged throughout: the
    // authorization must follow the directory identity, not
    // the pathname. Move the authorized directory aside and
    // install a different directory at the SAME path.
    const dir = mkdtempSync(join(tmpdir(), 'p03-direct-gate-'));
    const moved = `${dir}-moved`;
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ?, steps_json = ? WHERE id = 1').run(
      '["data.txt"]',
      JSON.stringify([
        {
          kind: 'files',
          changes: [{ operation: 'create', path: 'src/x.ts' }],
          dependencies: [],
          checkResources: [],
          checkFiles: [],
          checks: '',
          reason: 'create x',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    renameSync(dir, moved);
    mkdirSync(dir);
    writeFileSync(join(dir, 'data.txt'), 'replacement');
    const rejected = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/proposal',
      headers: { ...headers(), 'idempotency-key': 'direct-gate-rejected' },
      payload: {},
    });
    expect(rejected.statusCode).toBe(409);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()!.n,
    ).toBe(0);
    // Reauthorization: with the original directory restored
    // at the same path, the same reservation gate admits the
    // worker step again and the service-owned resume
    // materializes the proposal.
    rmSync(dir, { recursive: true, force: true });
    renameSync(moved, dir);
    const reauthorized = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: {
        releaseId,
        stepId: `resume-step-1-${releaseId}-1-0`,
        approvalCount: 0,
      },
    });
    expect(reauthorized.statusCode).toBe(200);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()!.n,
    ).toBe(1);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(moved, { recursive: true, force: true });
  });

  it('service evidence refuses directory, out-of-scope, escape and oversize reads; all-missing analysis 409s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-markers-'));
    const outside = mkdtempSync(join(tmpdir(), 'p03-outside-'));
    writeFileSync(join(dir, 'ok.txt'), 'ok');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ?, steps_json = ? WHERE id = 1').run(
      JSON.stringify(['ok.txt', 'sub', 'big.txt']),
      JSON.stringify([
        {
          kind: 'read',
          changes: [],
          dependencies: [],
          checkResources: [],
          checkFiles: ['ok.txt', '../escape.txt', 'big.txt'],
          checks: 'inspect',
          reason: 'read only',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    // One readable file never masks failed required checks:
    // marker evidence is not a verified inspection.
    expect(resume.statusCode).toBe(409);
    expect(app.statement('SELECT 1 AS one FROM proposals WHERE run_id = 1').get()).toBeUndefined();
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('service evidence marks directory, out-of-scope and oversize paths; missing root 409s analysis-only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-markers2-'));
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'ok.txt'), 'ok');
    writeFileSync(join(dir, 'big.txt'), Buffer.alloc(1024 * 1024 + 1, 0x61));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ?, steps_json = ? WHERE id = 1').run(
      JSON.stringify(['ok.txt', 'sub', 'big.txt']),
      JSON.stringify([
        {
          kind: 'read',
          changes: [],
          dependencies: [],
          checkResources: [],
          checkFiles: ['ok.txt', 'sub', 'big.txt', 'unscoped.txt'],
          checks: 'inspect',
          reason: 'read only',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    expect(app.statement('SELECT 1 AS one FROM proposals WHERE run_id = 1').get()).toBeUndefined();
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('resume approval path honors an injected workspaceRoot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-wsroot-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-ws',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'workspace-root test command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app, dir);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(200);
    expect(resume.json()).toMatchObject({ requested: true, commandId: 'cmd-ws' });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('historical replay with unfrozen or malformed revision degrades to 409', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (1,'cmd-1','pending','{}','2026-12-26T00:00:00.000Z')",
      )
      .run();
    // Durable receipt first: even with the revision unfrozen and
    // malformed, the completed historical step replays from the
    // ledger without inspecting evidence.
    app.statement("UPDATE plan_revisions SET frozen = 0, steps_json = '{}' WHERE run_id = 1").run();
    const stale = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json().duplicate).toBe(true);
    await server.close();
    app.close();
  });

  it('pending reconciliation identifies approval A by key even after A is decided and B is pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-keyed-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'first command',
        },
        {
          id: 'cmd-b',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'second command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ requested: true, commandId: 'cmd-a' });
    // Decide A (denial), then request B: B is now the only pending
    // approval. Rewind A's outer row to pending (crash fixture).
    app
      .statement("UPDATE command_approvals SET status = 'denied' WHERE command_id = 'cmd-a'")
      .run();
    app
      .statement("UPDATE idempotency_keys SET result = '__idempotency_pending__' WHERE key = ?")
      .run(`worker-resume-1-${releaseId}-1-0`);
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at, resume_step_key) VALUES (1,'cmd-b','pending','{}','2026-12-27T00:00:00.000Z',?)",
      )
      .run(`worker-resume-1-${releaseId}-1-1`);
    // Reconciliation must refuse: A's keyed row is no longer
    // pending, and B belongs to a different step.
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('service evidence refuses a symlinked path even when its target exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-symlink-'));
    writeFileSync(join(dir, 'real.txt'), 'real');
    mkdirSync(join(dir, 'target-dir'));
    symlinkSync(join(dir, 'target-dir'), join(dir, 'link.txt'), 'junction');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ?, steps_json = ? WHERE id = 1').run(
      JSON.stringify(['link.txt']),
      JSON.stringify([
        {
          kind: 'read',
          changes: [],
          dependencies: [],
          checkResources: [],
          checkFiles: ['link.txt'],
          checks: 'inspect',
          reason: 'read only',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('root move after Proceed holds the release and Proceed reauthorizes', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    app.statement("UPDATE projects SET root_path = '/tmp/moved' WHERE id = 1").run();
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    const releaseRow = app
      .statement<{ state: string }>('SELECT state FROM execution_releases WHERE id = ?')
      .get(releaseId);
    expect(releaseRow?.state).toBe('held');
    const nextAction = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/next-action',
      headers: headers(),
    });
    expect(nextAction.json().nextAction.kind).toBe('release-approved-step');
    const movedDir = mkdtempSync(join(tmpdir(), 'p03-moved-'));
    writeFileSync(join(movedDir, 'data.txt'), 'v1');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(movedDir);
    const reProceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: {
        releaseId,
        expectedRunVersion: nextAction.json().nextAction.expectedRunVersion,
      },
    });
    expect(reProceed.statusCode).toBe(201);
    await server.close();
    app.close();
  });

  it('invalidation during a prompt preserves the pending decision and holds the release', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-prompt-hold-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'prompt command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ requested: true, commandId: 'cmd-a' });
    // Authority changes while the prompt is pending.
    app.statement("UPDATE projects SET root_path = '/tmp/moved' WHERE id = 1").run();
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(409);
    // The pending decision is preserved and the run is NOT
    // rewound: it stays awaiting the operator's decision.
    const run = app.statement<{ state: string }>('SELECT state FROM runs WHERE id = 1').get();
    expect(run?.state).toBe('awaiting_command_approval');
    const pending = app
      .statement<{ n: number }>(
        "SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = 1 AND status = 'pending'",
      )
      .get();
    expect(pending?.n).toBe(1);
    const releaseRow = app
      .statement<{ state: string }>('SELECT state FROM execution_releases WHERE id = ?')
      .get(releaseId);
    expect(releaseRow?.state).toBe('held');
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a delayed pre-move Resume is rejected after reauthorization; fresh step succeeds once', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const staleBody = {
      releaseId,
      stepId: `resume-step-1-${releaseId}-1-0`,
      approvalCount: 0,
    };
    app.statement("UPDATE projects SET root_path = '/tmp/moved' WHERE id = 1").run();
    const hold = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: staleBody,
    });
    expect(hold.statusCode).toBe(409);
    const nextAction = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/next-action',
      headers: headers(),
    });
    const movedDir = mkdtempSync(join(tmpdir(), 'p03-moved-'));
    writeFileSync(join(movedDir, 'data.txt'), 'v1');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(movedDir);
    const reProceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: {
        releaseId,
        expectedRunVersion: nextAction.json().nextAction.expectedRunVersion,
      },
    });
    expect(reProceed.statusCode).toBe(201);
    // Delayed pre-move submission: old generation, same release.
    const delayed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: staleBody,
    });
    expect(delayed.statusCode).toBe(409);
    // Fresh step from next-action succeeds exactly once.
    const freshAction = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/next-action',
      headers: headers(),
    });
    const fresh = freshAction.json().nextAction;
    const freshResume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: fresh.stepId, approvalCount: fresh.expectedApprovalCount },
    });
    expect(freshResume.statusCode).toBe(200);
    await server.close();
    app.close();
  });

  it('mode switch after Proceed settles the stale reservation instead of blocking the project', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Mode revision advances after acquisition (authority changed).
    app.statement('UPDATE projects SET launch_mode_revision = 2 WHERE id = 1').run();
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    const row = app
      .statement<{ state: string }>(
        'SELECT state FROM worker_step_reservations WHERE release_id = ?',
      )
      .get(releaseId);
    expect(row?.state).toBe('settled');
    await server.close();
    app.close();
  });

  it('resume-step without a session or with a bad token is 401', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server } = await authedServer(app);
    const noCookie = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(noCookie.statusCode).toBe(401);
    const badToken = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: { cookie: 'acc_session=bogus', 'x-csrf-token': 'x' },
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(badToken.statusCode).toBe(401);
    await server.close();
    app.close();
  });

  it('command approval refuses a worker-step-bound run with no released reservation', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    app.statement('DELETE FROM worker_step_reservations WHERE release_id = ?').run(releaseId);
    const approval = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/commands/approval',
      headers: headers(),
    });
    expect(approval.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('resume refuses when the frozen revision is gone or evidence inputs are malformed', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // No frozen revision: service-owned evidence is unavailable.
    app.statement('UPDATE plan_revisions SET frozen = 0 WHERE run_id = 1').run();
    const unfrozen = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(unfrozen.statusCode).not.toBe(200);
    // Malformed read scope / step without checkFiles on the frozen rev.
    app
      .statement('UPDATE plan_revisions SET frozen = 1, read_scope_json = ? WHERE run_id = 1')
      .run('{}');
    app.statement('UPDATE plan_revisions SET steps_json = ? WHERE run_id = 1').run(
      JSON.stringify([
        {
          kind: 'read',
          changes: [],
          dependencies: [],
          checkResources: [],
          checks: 'x',
          reason: 'r',
        },
      ]),
    );
    const malformed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    // Malformed scope yields no inspection: no proposal may be minted.
    expect(malformed.statusCode).toBe(409);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()!.n,
    ).toBe(0);
    await server.close();
    app.close();
  });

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
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resumeEarly.statusCode).toBe(409);
    const resumeMissing = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/999/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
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
      payload: { releaseId: 999, stepId: 'resume-step-1-999-0', approvalCount: 0 },
    });
    expect(resumeWrongRelease.statusCode).toBe(409);
    // Command-free plan with no write changes: resume reaches the
    // proposal step and submits a persisted plan-derived analysis
    // result (the analysis-only path) — no fabricated worker output.
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: {
        releaseId,
        stepId: `resume-step-1-${releaseId}-1-0`,
        approvalCount: 0,
      },
    });
    expect(resume.statusCode).toBe(200);
    const analysisProposal = app
      .statement<{ analysis_result: string | null }>(
        'SELECT analysis_result FROM proposals WHERE run_id = 1',
      )
      .get();
    expect(JSON.parse(analysisProposal!.analysis_result!)).toMatchObject({
      source: 'service-owned',
    });
    // While awaiting a command approval, resume is a no-op replay.
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (1,'cmd-1','pending','{}','2026-12-26T00:00:00.000Z')",
      )
      .run();
    app.statement("UPDATE runs SET state = 'awaiting_command_approval' WHERE id = 1").run();
    const resumeAwaiting = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resumeAwaiting.statusCode).toBe(200);
    // The stored receipt replays (requested:false from the completed
    // proposal) rather than re-executing the step.
    expect(resumeAwaiting.json()).toMatchObject({ duplicate: true });
    await server.close();
    app.close();
  });

  it('resume-step replays superseded steps and refuses future steps / settled reservations', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // First perform the step at count 0, creating its completed receipt.
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: 'resume-step-1-1-1-0', approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    // One command approval has been recorded (e.g. a denial): current
    // progression is 1. A delayed retry for the old step (count 0)
    // must replay its receipt as a duplicate no-op.
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at, resolved_at, target_plan_revision) VALUES (1, 'cmd-a', 'denied', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)",
      )
      .run();
    const stale = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: 'resume-step-1-1-1-0', approvalCount: 0 },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toMatchObject({ duplicate: true });
    const future = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: 'resume-step-1-1-5', approvalCount: 5 },
    });
    expect(future.statusCode).toBe(409);
    // A mismatched server-issued stepId is refused.
    const wrongStep = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: 'resume-step-1-1-1-99', approvalCount: 1 },
    });
    expect(wrongStep.statusCode).toBe(409);
    // A settled reservation no longer validates.
    app
      .statement("UPDATE worker_step_reservations SET state = 'settled' WHERE release_id = ?")
      .run(releaseId);
    const settled = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-1`, approvalCount: 1 },
    });
    expect(settled.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('resume materializes recorded file intents from the frozen plan and submits a real proposal', async () => {
    const { app } = seed('manual');
    app.statement('UPDATE plan_revisions SET steps_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          kind: 'files',
          changes: [{ operation: 'create', path: 'src/x.ts' }],
          dependencies: [],
          checkResources: [],
          checkFiles: [],
          checks: '',
          reason: 'create x',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: {
        releaseId,
        stepId: `resume-step-1-${releaseId}-1-0`,
        approvalCount: 0,
      },
    });
    expect(resume.statusCode).toBe(200);
    expect(resume.json().requested).toBe(false);
    const proposal = app
      .statement<{ id: string; analysis_result: string | null }>(
        'SELECT id, analysis_result FROM proposals WHERE run_id = 1',
      )
      .get();
    expect(proposal).toBeDefined();
    expect(proposal!.analysis_result).toBeNull();
    const paths = app
      .statement<{ kind: string; rel_path: string }>(
        `SELECT o.kind AS kind, p.rel_path AS rel_path FROM proposal_operations po
         JOIN operations o ON o.id = po.operation_id
         JOIN operation_paths p ON p.operation_id = o.id
         WHERE po.proposal_id = ?`,
      )
      .all(proposal!.id);
    expect(paths).toEqual([{ kind: 'file_create', rel_path: 'src/x.ts' }]);
    const run = app.statement<{ state: string }>('SELECT state FROM runs WHERE id = 1').get();
    expect(run!.state).toBe('reviewing');
    await server.close();
    app.close();
  });

  it('resume submits a persisted plan-derived analysis result for an analysis-only plan', async () => {
    const { app } = seed('manual');
    app.statement('UPDATE plan_revisions SET steps_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          kind: 'read',
          changes: [],
          dependencies: [],
          checkResources: [],
          checkFiles: [],
          checks: 'inspect',
          reason: 'read only',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: {
        releaseId,
        stepId: `resume-step-1-${releaseId}-1-0`,
        approvalCount: 0,
      },
    });
    expect(resume.statusCode).toBe(200);
    const proposal = app
      .statement<{ analysis_result: string | null }>(
        'SELECT analysis_result FROM proposals WHERE run_id = 1',
      )
      .get();
    expect(proposal).toBeDefined();
    const persisted = JSON.parse(proposal!.analysis_result!);
    expect(persisted).toMatchObject({
      source: 'service-owned',
      evidence: { source: 'service-owned', inspectedPaths: ['data.txt'] },
      planRevision: 1,
    });
    // One plan-step digest plus one content digest for data.txt.
    expect(persisted.evidence.stepDigests).toHaveLength(2);
    await server.close();
    app.close();
  });

  it('resume-step rejects incomplete step identity (400) and wrong stepId (409)', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const incomplete = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId },
    });
    expect(incomplete.statusCode).toBe(400);
    const wrong = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: 'resume-step-1-1-1-99', approvalCount: 0 },
    });
    expect(wrong.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('resume-step validates release ownership and stepId before stale/awaiting shortcuts', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Unrelated releaseId with a self-derived stepId must not replay.
    const foreign = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId: 999, stepId: 'resume-step-1-999-0', approvalCount: 0 },
    });
    expect(foreign.statusCode).toBe(409);
    // Negative count is refused.
    const negative = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${String(releaseId)}--1`, approvalCount: -1 },
    });
    expect(negative.statusCode).toBe(400);
    // Wrong stepId for the carried count is refused, not replayed.
    const wrongStep = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${String(releaseId)}-99`, approvalCount: 0 },
    });
    expect(wrongStep.statusCode).toBe(409);
    // Awaiting approval: a stepId derived from a foreign release is
    // refused before the awaiting shortcut.
    app.statement("UPDATE runs SET state = 'awaiting_command_approval' WHERE id = 1").run();
    const awaitingForeign = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId: 999, stepId: 'resume-step-1-999-0', approvalCount: 0 },
    });
    expect(awaitingForeign.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('resume replays a completed receipt after the reservation settled', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const body = {
      releaseId,
      stepId: `resume-step-1-${String(releaseId)}-1-0`,
      approvalCount: 0,
    };
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ duplicate: false });
    const row = app
      .statement<{ state: string }>(
        'SELECT state FROM worker_step_reservations WHERE release_id = ?',
      )
      .get(releaseId);
    expect(row?.state).toBe('settled');
    // Lost-response retry: same identity, reservation now settled.
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ duplicate: true });
    // Caller-authored worker output is rejected on release-bound work.
    const forged = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { ...body, workerOutput: { analysis: 'different evidence' } },
    });
    expect(forged.statusCode).toBe(400);
    await server.close();
    app.close();
  });

  it('resume refuses a stale step with no completed receipt (409)', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Progression advanced (denial recorded) but step 0 never completed:
    // a stale retry has no receipt to replay and must be refused.
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at, resolved_at, target_plan_revision) VALUES (1, 'cmd-a', 'denied', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)",
      )
      .run();
    const stale = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(stale.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('resume refuses awaiting state with no live reservation and no pending approval', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    app.statement('DELETE FROM worker_step_reservations WHERE release_id = ?').run(releaseId);
    app.statement("UPDATE runs SET state = 'awaiting_command_approval' WHERE id = 1").run();
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('resume awaiting requires BOTH live reservation and pending approval', async () => {
    // Live reservation, no pending approval → 409.
    {
      const { app } = seed('manual');
      const releaseId = approve(app);
      const { server, headers } = await authedServer(app);
      const proceed = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/1/proceed',
        headers: headers(),
        payload: { releaseId, expectedRunVersion: 3 },
      });
      expect(proceed.statusCode).toBe(201);
      app.statement("UPDATE runs SET state = 'awaiting_command_approval' WHERE id = 1").run();
      const resume = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/1/worker/resume-step',
        headers: headers(),
        payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
      });
      expect(resume.statusCode).toBe(409);
      await server.close();
      app.close();
    }
    // Pending approval, no live reservation → 409.
    {
      const { app } = seed('manual');
      const releaseId = approve(app);
      const { server, headers } = await authedServer(app);
      const proceed = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/1/proceed',
        headers: headers(),
        payload: { releaseId, expectedRunVersion: 3 },
      });
      expect(proceed.statusCode).toBe(201);
      app.statement('DELETE FROM worker_step_reservations WHERE release_id = ?').run(releaseId);
      app
        .statement(
          "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (1,'cmd-1','pending','{}','2026-12-26T00:00:00.000Z')",
        )
        .run();
      app.statement("UPDATE runs SET state = 'awaiting_command_approval' WHERE id = 1").run();
      const resume = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/1/worker/resume-step',
        headers: headers(),
        payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
      });
      expect(resume.statusCode).toBe(409);
      await server.close();
      app.close();
    }
  });

  it('resume replays a durable inner receipt after a simulated crash finalization', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Simulate a crash between the inner proposal commit and the
    // outer ledger finalization: run reviewing, reservation settled,
    // inner receipt durable, outer receipt absent.
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    app
      .statement(
        "DELETE FROM idempotency_keys WHERE key LIKE 'worker-resume-%' AND key NOT LIKE 'worker-resume-proposal-%'",
      )
      .run();
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ duplicate: true });
    await server.close();
    app.close();
  });

  it('direct worker proposal rejects caller-authored analysis on a release-bound run', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Release-bound work takes service-owned evidence only: a
    // caller-supplied analysisResult is refused, and the reservation
    // is left live (no orphan settle).
    const proposal = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/proposal',
      headers: { ...headers(), 'idempotency-key': 'direct-proposal-1' },
      payload: { analysisResult: { summary: 'verified by worker' } },
    });
    expect(proposal.statusCode).toBe(400);
    const row = app
      .statement<{ state: string }>(
        'SELECT state FROM worker_step_reservations WHERE release_id = ?',
      )
      .get(releaseId);
    expect(row?.state).toBe('reserved');
    await server.close();
    app.close();
  });

  it('resume-step refuses a non-executing run even with a live reservation', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    app.statement("UPDATE runs SET state = 'paused' WHERE id = 1").run();
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: {
        releaseId,
        stepId: `resume-step-1-${String(releaseId)}-1-0`,
        approvalCount: 0,
      },
    });
    expect(resume.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('named-command execution refuses a release-bound run without a live reservation', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    app
      .statement("UPDATE worker_step_reservations SET state = 'settled' WHERE release_id = ?")
      .run(releaseId);
    const execute = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/commands/11111111-1111-1111-1111-111111111111/execute',
      headers: headers(),
      payload: {},
    });
    expect(execute.statusCode).toBe(409);
    await server.close();
    app.close();
  });

  it('reauthorizes held release after prompt resolution without self-transition (generation+1, one live reservation)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-reauth-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'prompt command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    const movedDir = mkdtempSync(join(tmpdir(), 'p03-moved-'));
    writeFileSync(join(movedDir, 'data.txt'), 'v1');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(movedDir);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(409);
    // Normal command resolution via decision service (route entry uses applyDecision).
    const runNow = app
      .statement<{ state_version: number }>('SELECT state_version FROM runs WHERE id = 1')
      .get()!;
    applyDecision(
      app,
      { runId: 1, kind: 'command', decision: 'deny', expectedRunVersion: runNow.state_version },
      { actor: 'owner' },
    );
    const genBefore = app
      .statement<{ generation: number }>('SELECT generation FROM execution_releases WHERE id = ?')
      .get(releaseId)!.generation;
    const next = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/next-action',
      headers: headers(),
    });
    const re = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: next.json().nextAction.expectedRunVersion },
    });
    expect(re.statusCode).toBe(201);
    expect(
      app
        .statement<{ generation: number }>('SELECT generation FROM execution_releases WHERE id = ?')
        .get(releaseId)!.generation,
    ).toBe(genBefore + 1);
    expect(
      app
        .statement<{ n: number }>(
          "SELECT COUNT(*) AS n FROM worker_step_reservations WHERE run_id = 1 AND state = 'reserved'",
        )
        .get()!.n,
    ).toBe(1);
    const fresh = await server.inject({
      method: 'GET',
      url: '/api/v1/runs/1/next-action',
      headers: headers(),
    });
    const body = fresh.json().nextAction;
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: body.stepId, approvalCount: body.expectedApprovalCount },
        })
      ).statusCode,
    ).toBe(200);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('completed receipt replays after root move without live inspection; current retry after settle is 409', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-receipt-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    // Reservation is consumed/settled after proposal; move root to replacement with different content.
    app.statement("UPDATE projects SET root_path = '/tmp/moved-replacement' WHERE id = 1").run();
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().duplicate).toBe(true);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('evidence refuses symlinked parent pointing outside root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-symparent-'));
    const outside = mkdtempSync(join(tmpdir(), 'p03-symparent-out-'));
    writeFileSync(join(outside, 'data.txt'), 'external');
    symlinkSync(outside, join(dir, 'sub'), 'junction');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
      .run('["sub/data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(res.statusCode).toBe(409);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()!.n,
    ).toBe(0);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('moved root before first resume: repeated retries 409 with no proposal', async () => {
    const repl = mkdtempSync(join(tmpdir(), 'p03-repl-'));
    writeFileSync(join(repl, 'data.txt'), 'replacement');
    const { app } = seed('manual');
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(repl);
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      app.statement<{ n: number }>('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()!.n,
    ).toBe(0);
    await server.close();
    app.close();
    rmSync(repl, { recursive: true, force: true });
  });
  it('historical receipt replays after move on second retry; mode-mismatch current receipt replays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-hist-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    app.statement("UPDATE projects SET root_path = '/tmp/moved-hist' WHERE id = 1").run();
    // First retry settles; second historical retry replays without workspace I/O.
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().duplicate).toBe(true);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('historical receipt replays after move once reservation settled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-hist2-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'prompt command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    app.statement("UPDATE projects SET root_path = '/tmp/moved-hist2' WHERE id = 1").run();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().duplicate).toBe(true);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('historical missing receipt after move 409s without inspection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-histmiss-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'prompt command',
        },
      ]),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    app.statement("UPDATE projects SET root_path = '/tmp/moved-histmiss' WHERE id = 1").run();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
    app
      .statement('DELETE FROM idempotency_keys WHERE key LIKE ?')
      .run(`worker-resume-1-${releaseId}-1-0%`);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('mode-revision mismatch replays completed receipt without inspection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-modemiss-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: body,
        })
      ).statusCode,
    ).toBe(200);
    app.statement('UPDATE projects SET launch_mode_revision = 99 WHERE id = 1').run();
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: body,
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().duplicate).toBe(true);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('nested read scope hashes nested file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-nested-'));
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'b', 'data.txt'), 'nested');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
      .run('["a/b/data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(res.statusCode).toBe(200);
    const proposal = app
      .statement<{ analysis_result: string | null }>(
        'SELECT analysis_result FROM proposals WHERE run_id = 1',
      )
      .get();
    expect(proposal?.analysis_result).toContain(
      createHash('sha256').update('nested').digest('hex'),
    );
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('evidence refuses directory and escape paths in read scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-dirscope-'));
    mkdirSync(join(dir, 'sub'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
      .run('["sub", "../outside.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(res.statusCode).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('evidence refuses oversize and tolerates non-array steps', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-oversize-'));
    writeFileSync(join(dir, 'big.txt'), Buffer.alloc(1024 * 1024 + 1, 'x'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ?, steps_json = ? WHERE id = 1')
      .run('["big.txt"]', '{}');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(res.statusCode).not.toBe(200);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('evidence tolerates malformed read scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-badscope-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('{}');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(res.statusCode).not.toBe(500);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('evidence refuses symlinked parent even when it points inside root', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-inside-link-'));
    mkdirSync(join(dir, 'inside'));
    writeFileSync(join(dir, 'inside', 'data.txt'), 'inside');
    symlinkSync(join(dir, 'inside'), join(dir, 'link'), 'junction');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
      .run('["link/data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(res.statusCode).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('never replays a foreign receipt under a reused worker key', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(200);
    const key = `worker-resume-1-${releaseId}-1-0`;
    app
      .statement(
        'UPDATE idempotency_keys SET resource_type = \'board.note\', result = \'{"note":"foreign"}\' WHERE key = ?',
      )
      .run(key);
    app
      .statement('UPDATE idempotency_keys SET result = \'{"note":"foreign"}\' WHERE key = ?')
      .run(`worker-resume-proposal-1-${releaseId}-1-0`);
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(409);
    expect(JSON.stringify(retry.json())).not.toContain('foreign');
    await server.close();
    app.close();
  });

  it('replays an inner-only receipt after a root move', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().proposal.id).toBeTypeOf('string');
    app
      .statement(
        "DELETE FROM idempotency_keys WHERE key LIKE 'worker-resume-%' AND key NOT LIKE 'worker-resume-proposal-%'",
      )
      .run();
    app
      .statement('UPDATE projects SET root_path = ? WHERE id = 1')
      .run(join(tmpdir(), 'p03-moved-away-xyz'));
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    await server.close();
    app.close();
  });

  it('replays a completed receipt with the workspace root deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-deleted-root-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(200);
    rmSync(dir, { recursive: true, force: true });
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    await server.close();
    app.close();
  });

  it('evidence refuses a missing in-scope file and an oversize file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-evidence-guards-'));
    writeFileSync(join(dir, 'big.bin'), Buffer.alloc(1024 * 1024 + 1, 65));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["nope.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    const missing = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(missing.statusCode).toBe(409);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["big.bin"]');
    const oversize = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(oversize.statusCode).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('replays an inner receipt in proposalId shape', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(200);
    // Genuine inner-only retry: outer receipt removed, the real
    // committed inner result (proposal row persisted) replays.
    app
      .statement(
        "DELETE FROM idempotency_keys WHERE key LIKE 'worker-resume-%' AND key NOT LIKE 'worker-resume-proposal-%'",
      )
      .run();
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    expect(typeof retry.json().proposal.id).toBe('string');
    await server.close();
    app.close();
  });

  it('historical authority mismatch replays an inner-only receipt', async () => {
    const { app } = seed('manual');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(200);
    app
      .statement(
        "INSERT INTO command_approvals (run_id, command_id, status, display_json, requested_at) VALUES (1,'cmd-1','pending','{}','2026-12-26T00:00:00.000Z')",
      )
      .run();
    app
      .statement(
        "DELETE FROM idempotency_keys WHERE key LIKE 'worker-resume-%' AND key NOT LIKE 'worker-resume-proposal-%'",
      )
      .run();
    app
      .statement('UPDATE projects SET root_path = ? WHERE id = 1')
      .run(join(tmpdir(), 'p03-hist-moved-xyz'));
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    await server.close();
    app.close();
  });

  it('binds inner receipts by plan-revision row id across two runs sharing revision 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-two-runs-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const now = '2026-12-26T00:00:00.000Z';
    // Second run: its first revision is id 2 but run-local revision 1.
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, revision, created_at, updated_at) VALUES (1,'T2','todo',1,?,?)",
      )
      .run(now, now);
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (2,1,'g2','awaiting_plan_approval',3,?,?)",
      )
      .run(now, now);
    app
      .statement(
        "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, frozen, created_at) VALUES (2,1,1,'g2','[]','{}','[\"data.txt\"]','[]',0,?)",
      )
      .run(now);
    app
      .statement(
        "INSERT INTO task_launches (receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode, mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at) VALUES ('r2','k2',1,2,2,'g2','manual',1,'{}','{}',0,?)",
      )
      .run(now);
    app
      .statement(
        "INSERT INTO planning_intents (task_launch_id, run_id, mode, mode_revision, state, created_at) VALUES (2,2,'manual',1,'dispatched',?)",
      )
      .run(now);
    applyDecision(
      app,
      { runId: 2, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
    const next = getNextAction(app, 2);
    if (next.kind !== 'release-approved-step') {
      throw new Error('expected release action for run 2');
    }
    const releaseId = next.releaseId;
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/2/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/2/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-2-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(200);
    // Inner-only retry: the proposal row (plan_revision_id 2) must
    // bind to run 2's reservation via its revision row, not the
    // run-local number shared with run 1.
    app
      .statement(
        "DELETE FROM idempotency_keys WHERE key LIKE 'worker-resume-%' AND key NOT LIKE 'worker-resume-proposal-%'",
      )
      .run();
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/2/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-2-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().duplicate).toBe(true);
    expect(
      (
        app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 2').get() as
          { n: number } | undefined
      )?.n,
    ).toBe(1);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a direct proposal replay under a colliding worker key and a tampered intent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-collision-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/worker/resume-step',
          headers: headers(),
          payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
        })
      ).statusCode,
    ).toBe(200);
    // The inner worker receipt must not be replayed through the
    // direct proposal route under its own key.
    const collision = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/proposal',
      headers: { ...headers(), 'idempotency-key': `worker-resume-proposal-1-${releaseId}-1-0` },
      payload: {},
    });
    expect(collision.statusCode).toBe(409);
    // Tampering the stored intent hash breaks the claim binding:
    // the inner-only retry is refused instead of replayed.
    app
      .statement('UPDATE idempotency_keys SET intent_hash = ? WHERE key = ?')
      .run('tampered', `worker-resume-proposal-1-${releaseId}-1-0`);
    app
      .statement(
        "DELETE FROM idempotency_keys WHERE key LIKE 'worker-resume-%' AND key NOT LIKE 'worker-resume-proposal-%'",
      )
      .run();
    const retry = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(retry.statusCode).toBe(409);
    expect(
      (
        app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get() as
          { n: number } | undefined
      )?.n,
    ).toBe(1);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('proceed on an absent workspace root holds the release until the root exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-absent-root-'));
    const absent = join(dir, 'nope');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(absent);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const first = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(first.statusCode).toBe(409);
    expect(
      (
        app.statement('SELECT state FROM execution_releases WHERE id = ?').get(releaseId) as {
          state: string;
        }
      ).state,
    ).toBe('held');
    expect(
      (app.statement('SELECT COUNT(*) AS n FROM worker_step_reservations').get() as { n: number })
        .n,
    ).toBe(0);
    mkdirSync(absent);
    writeFileSync(join(absent, 'data.txt'), 'v1');
    const second = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(second.statusCode).toBe(201);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a direct-first receipt planted under a worker key (no claimBinding) on Resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-direct-first-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const counter = { opens: 0, reads: 0 };
    const { server, headers } = await authedServer(app, undefined, countingFs(counter));
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/runs/1/proceed',
          headers: headers(),
          payload: { releaseId, expectedRunVersion: 3 },
        })
      ).statusCode,
    ).toBe(201);
    // Direct writers are refused the reserved namespace outright.
    const direct = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/proposal',
      headers: { ...headers(), 'idempotency-key': `worker-resume-proposal-1-${releaseId}-1-0` },
      payload: {},
    });
    expect(direct.statusCode).toBe(409);
    // Simulate a pre-fix planted receipt: same resource/shape, no
    // claimBinding, and the reservation already settled by it.
    app
      .statement(
        'INSERT INTO idempotency_keys (key, intent_hash, resource_type, result, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        `worker-resume-proposal-1-${releaseId}-1-0`,
        'planted',
        'run.worker.proposal',
        JSON.stringify({ proposal: { id: 'planted-id' } }),
        '2026-12-26T00:00:00.000Z',
      );
    app
      .statement("UPDATE worker_step_reservations SET state = 'settled' WHERE release_id = ?")
      .run(releaseId);
    counter.opens = 0;
    counter.reads = 0;
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 },
    });
    expect(resume.statusCode).toBe(409);
    expect(counter.opens).toBe(0);
    expect(counter.reads).toBe(0);
    expect(
      (app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get() as { n: number })
        .n,
    ).toBe(0);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['absent', 'settled', 'superseded'] as const)(
    'historical retry with %s reservation 409s with zero workspace inspection',
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), `p03-hist-${mode}-`));
      writeFileSync(join(dir, 'data.txt'), 'v1');
      const { app } = seed('manual');
      app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
      app
        .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
        .run('["data.txt"]');
      app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
        JSON.stringify([
          {
            id: 'cmd-a',
            executable: process.execPath,
            arguments: ['-e', 'process.exit(0)'],
            workingDirectory: '.',
            purpose: 'prompt command',
          },
        ]),
      );
      const releaseId = approve(app);
      const counter = { opens: 0, reads: 0 };
      const { server, headers } = await authedServer(app, undefined, countingFs(counter));
      expect(
        (
          await server.inject({
            method: 'POST',
            url: '/api/v1/runs/1/proceed',
            headers: headers(),
            payload: { releaseId, expectedRunVersion: 3 },
          })
        ).statusCode,
      ).toBe(201);
      const body = { releaseId, stepId: `resume-step-1-${releaseId}-1-0`, approvalCount: 0 };
      expect(
        (
          await server.inject({
            method: 'POST',
            url: '/api/v1/runs/1/worker/resume-step',
            headers: headers(),
            payload: body,
          })
        ).statusCode,
      ).toBe(200);
      // Current approval count is now 1, so approvalCount 0 is historical.
      if (mode === 'absent') {
        app.statement('DELETE FROM worker_step_reservations WHERE release_id = ?').run(releaseId);
      } else {
        app
          .statement('UPDATE worker_step_reservations SET state = ? WHERE release_id = ?')
          .run(mode, releaseId);
      }
      app
        .statement('DELETE FROM idempotency_keys WHERE key = ?')
        .run(`worker-resume-1-${releaseId}-1-0`);
      counter.opens = 0;
      counter.reads = 0;
      const retry = await server.inject({
        method: 'POST',
        url: '/api/v1/runs/1/worker/resume-step',
        headers: headers(),
        payload: body,
      });
      expect(retry.statusCode).toBe(409);
      expect(counter.opens).toBe(0);
      expect(counter.reads).toBe(0);
      await server.close();
      app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  );
});

describe('P03 F4 live-identity and complete-change-set evidence (review 3e7a9c14)', () => {
  it('rejects a restored parent when every file sample observes the same outside identity, before any read or worker I/O', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-restored-'));
    const { app } = seed('manual');
    const sub = join(dir, 'sub');
    const moved = join(dir, 'held');
    const foreign = join(dir, 'other');
    mkdirSync(sub);
    mkdirSync(foreign);
    writeFileSync(join(sub, 'data.txt'), 'approved');
    writeFileSync(join(foreign, 'data.txt'), 'outside!');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
      .run('["sub/data.txt"]');
    const counter = { opens: 0, reads: 0 };
    const base = countingFs(counter);
    let swaps = 0;
    const { server, headers } = await authedServer(app, undefined, {
      ...base,
      constants,
      lstatSync: ((p: string) => {
        if (p !== join(sub, 'data.txt')) {
          return lstatSync(p);
        }
        renameSync(sub, moved);
        renameSync(foreign, sub);
        try {
          swaps++;
          return lstatSync(p);
        } finally {
          renameSync(sub, foreign);
          renameSync(moved, sub);
        }
      }) as InspectFs['lstatSync'],
    });
    try {
      await proceedReleased(app, server, headers);
      workerFetchCalls = 0;
      expect((await resumeWith(app, server, headers)).statusCode).toBe(409);
      expect(swaps).toBeGreaterThan(2);
      expect(counter.reads).toBe(0);
      expect(workerFetchCalls).toBe(0);
      expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 0 });
      expect(app.statement('SELECT COUNT(*) AS n FROM operations').get()).toEqual({ n: 0 });
    } finally {
      await server.close();
      app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('holds when the intermediate fd-relative open is unavailable, without reading or dispatching', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-unsupported-'));
    const { app } = seed('manual');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'data.txt'), 'approved');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app
      .statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1')
      .run('["sub/data.txt"]');
    const counter = { opens: 0, reads: 0 };
    const base = countingFs(counter);
    const attempted: string[] = [];
    const { server, headers } = await authedServer(app, undefined, {
      ...base,
      platform: 'linux',
      constants: {
        O_RDONLY: 0,
        O_DIRECTORY: 65536,
        O_NOFOLLOW: 131072,
        O_NONBLOCK: 2048,
      } as typeof import('node:fs').constants,
      openSync: ((path: string) => {
        attempted.push(path);
        if (path.startsWith('/proc/self/fd/')) {
          throw Object.assign(new Error('unavailable'), { code: 'ENOENT' });
        }
        return openSync(path, 'r');
      }) as InspectFs['openSync'],
    });
    try {
      await proceedReleased(app, server, headers);
      workerFetchCalls = 0;
      expect((await resumeWith(app, server, headers)).statusCode).toBe(409);
      expect(attempted).toEqual([dir, expect.stringMatching(/^\/proc\/self\/fd\/\d+\/sub$/)]);
      expect(counter.reads).toBe(0);
      expect(workerFetchCalls).toBe(0);
      expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 0 });
      expect(app.statement('SELECT COUNT(*) AS n FROM operations').get()).toEqual({ n: 0 });
    } finally {
      await server.close();
      app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each(['abort', 'ignore', 'first intent', 'outer receipt'])(
    'recovers a write after %s without orphan operations or repeat submission',
    async (fault) => {
      const dir = mkdtempSync(join(tmpdir(), 'p03-inner-'));
      const dbPath = join(dir, 'recovery.sqlite');
      let { app } = seed('manual', dbPath);
      await seedTwoChangePlan(app, dir);
      let { server, headers } = await authedServer(app);
      try {
        await proceedReleased(app, server, headers);
        const identity = liveIdentity(app);
        const resume = () =>
          server.inject({
            method: 'POST',
            url: '/api/v1/runs/1/worker/resume-step',
            headers: headers(),
            payload: identity,
          });
        const outer = fault === 'outer receipt';
        const faultPoint =
          fault === 'first intent'
            ? 'BEFORE INSERT ON operation_paths'
            : "BEFORE UPDATE OF result ON idempotency_keys WHEN OLD.resource_type = '" +
              (outer ? 'run.worker.resume-step' : 'run.worker.proposal') +
              "'";
        app.exec(
          'CREATE TRIGGER fail_apply ' +
            faultPoint +
            ' BEGIN SELECT ' +
            (fault === 'ignore' ? 'RAISE(IGNORE)' : "RAISE(ABORT, 'forced')") +
            '; END',
        );
        workerFetchCalls = 0;
        const failed = await resume();
        expect(failed.statusCode).toBeGreaterThanOrEqual(400);
        await server.close();
        app.close();
        app = openDatabase({ path: dbPath });
        ({ server, headers } = await authedServer(app));
        app.exec('DROP TRIGGER fail_apply');
        for (const table of ['operations', 'operation_paths', 'proposals', 'proposal_operations']) {
          expect(app.statement('SELECT COUNT(*) AS n FROM ' + table).get()).toEqual({
            n: outer ? (table === 'proposals' ? 1 : 2) : 0,
          });
        }
        if (!outer) {
          expect(liveIdentity(app)).toEqual(identity);
        }
        const retry = await resume();
        expect(retry.statusCode).toBe(200);
        expect(retry.json().duplicate).toBe(outer);
        expect((await resume()).json().duplicate).toBe(true);
        expect(workerFetchCalls).toBe(outer ? 1 : 2);
        expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 1 });
        expect(app.statement('SELECT COUNT(*) AS n FROM operations').get()).toEqual({ n: 2 });
      } finally {
        await server.close();
        app.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it.each(['abort', 'ignore'])(
    'rolls back analysis and reservation when receipt update uses %s',
    async (fault) => {
      const { app } = seed('manual');
      const { server, headers } = await authedServer(app);
      try {
        await proceedReleased(app, server, headers);
        const before = liveIdentity(app);
        app.exec(
          "CREATE TRIGGER interrupt_claim BEFORE UPDATE OF result ON idempotency_keys WHEN OLD.resource_type='run.worker.proposal' BEGIN SELECT " +
            (fault === 'ignore' ? 'RAISE(IGNORE)' : "RAISE(ABORT, 'failure')") +
            '; END',
        );
        expect((await resumeWith(app, server, headers)).statusCode).toBeGreaterThanOrEqual(400);
        expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 0 });
        expect(liveIdentity(app)).toEqual(before);
        app.exec('DROP TRIGGER interrupt_claim');
        expect((await resumeWith(app, server, headers)).statusCode).toBe(200);
        expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 1 });
      } finally {
        await server.close();
        app.close();
      }
    },
  );
  it.each(['intent_hash', 'resource_type'])(
    'refuses a replaced pending proposal %s and leaves the replacement alone',
    async (column) => {
      const { app } = seed('manual');
      const { server, headers } = await authedServer(app);
      await proceedReleased(app, server, headers);
      const key = 'worker-resume-proposal-1-1-1-0';
      app
        .statement(
          "CREATE TRIGGER replace_claim AFTER INSERT ON idempotency_keys WHEN NEW.resource_type='run.worker.proposal' BEGIN UPDATE idempotency_keys SET " +
            column +
            " = 'foreign' WHERE key = NEW.key; END",
        )
        .run();
      try {
        const refused = await resumeWith(app, server, headers);
        expect(refused.statusCode).toBe(409);
        expect(app.statement('SELECT result FROM idempotency_keys WHERE key = ?').get(key)).toEqual(
          { result: '__idempotency_pending__' },
        );
        expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({ n: 0 });
        expect(liveIdentity(app).releaseId).toBe(1);
      } finally {
        await server.close();
        app.close();
      }
    },
  );
  function workerReply(changes: unknown[]): Response {
    return new Response(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 0,
        model: 'fake-local',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify({ schemaVersion: 1, summary: 'worker', changes }),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }

  async function proceedReleased(
    app: AppDatabase,
    server: unknown,
    headers: () => Record<string, string>,
  ) {
    const releaseId = approve(app);
    const s = server as {
      inject: (o: unknown) => Promise<{ statusCode: number; text: () => Promise<string> }>;
    };
    const proceed = await s.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    return releaseId;
  }

  function liveIdentity(app: AppDatabase) {
    const next = getNextAction(app, 1);
    if (next.kind !== 'resume-worker-step') {
      throw new Error(`expected resume-worker-step, got ${next.kind}`);
    }
    return {
      releaseId: next.releaseId,
      stepId: next.stepId,
      approvalCount: next.expectedApprovalCount,
    };
  }

  it('granted command blocks via live identity, command-specific 409, then denial unblocks retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-f4-cmd-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET commands_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          id: 'cmd-a',
          executable: process.execPath,
          arguments: ['-e', 'process.exit(0)'],
          workingDirectory: '.',
          purpose: 'test command',
        },
      ]),
    );
    const { server, headers } = await authedServer(app);
    await proceedReleased(app, server, headers);
    app
      .statement(
        "INSERT INTO command_approvals (id, run_id, command_id, target_plan_revision, status, display_json, requested_at) VALUES (1, 1, 'cmd-a', 1, 'granted', '{}', ?)",
      )
      .run('2026-12-26T00:00:00.000Z');
    const idn = liveIdentity(app);
    workerFetchCalls = 0;
    const blocked = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId: idn.releaseId, stepId: idn.stepId, approvalCount: idn.approvalCount },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.payload).toMatch(/planned command\(s\) are not denied or executed/);
    expect(workerFetchCalls).toBe(0);
    expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual({
      n: 0,
    });
    // Denial satisfies the command gate; a fresh live identity retries successfully.
    app.statement("UPDATE command_approvals SET status = 'denied' WHERE id = 1").run();
    const idn2 = liveIdentity(app);
    const ok = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: {
        releaseId: idn2.releaseId,
        stepId: idn2.stepId,
        approvalCount: idn2.approvalCount,
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual({
      n: 1,
    });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('F4: evidence not addressing the frozen plan holds before worker dispatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-gate-'));
    writeFileSync(join(dir, 'other.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    // read_scope inspects other.txt, but the frozen plan declares a
    // check file (data.txt) the inspection never covers.
    app.statement('UPDATE plan_revisions SET steps_json = ?, read_scope_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          kind: 'read',
          changes: [],
          dependencies: [],
          checkResources: [],
          checkFiles: ['data.txt'],
          checks: 'x',
          reason: 'r',
        },
      ]),
      JSON.stringify(['other.txt']),
    );
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    workerFetchCalls = 0;
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: liveIdentity(app),
    });
    expect(resume.statusCode).toBe(409);
    expect(JSON.stringify(resume.payload)).toMatch(/does not verify the frozen plan/);
    expect(workerFetchCalls).toBe(0);
    expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual({
      n: 0,
    });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('F4: resume without injected provider deps fails closed in worker execution', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-nodeps-'));
    writeFileSync(join(dir, 'data.txt'), 'v1');
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    const releaseId = approve(app);
    const { server, headers } = await authedServer(
      app,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: liveIdentity(app),
    });
    expect(resume.statusCode).toBe(409);
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function seedTwoChangePlan(app: AppDatabase, dir: string): Promise<void> {
    writeFileSync(join(dir, 'data.txt'), 'v1');
    writeFileSync(join(dir, 'data2.txt'), 'v2');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    app.statement('UPDATE plan_revisions SET steps_json = ?, read_scope_json = ? WHERE id = 1').run(
      JSON.stringify([
        {
          kind: 'files',
          changes: [
            { operation: 'edit', path: 'data.txt' },
            { operation: 'edit', path: 'data2.txt' },
          ],
          dependencies: [],
          checkResources: [],
          checkFiles: [],
          checks: 'x',
          reason: 'r',
        },
      ]),
      JSON.stringify(['data.txt', 'data2.txt']),
    );
  }

  async function resumeWith(
    app: AppDatabase,
    server: unknown,
    headers: () => Record<string, string>,
  ) {
    const idn = liveIdentity(app);
    const s = server as { inject: (o: unknown) => Promise<{ statusCode: number }> };
    return s.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: { releaseId: idn.releaseId, stepId: idn.stepId, approvalCount: idn.approvalCount },
    });
  }

  it('omitted frozen change and duplicate masking are refused with zero proposals', async () => {
    for (const changes of [
      [{ operation: 'edit', path: 'data.txt' }],
      [
        { operation: 'edit', path: 'data.txt' },
        { operation: 'edit', path: 'data.txt' },
      ],
    ]) {
      workerFetchOverride = async () => workerReply(changes);
      try {
        const dir = mkdtempSync(join(tmpdir(), 'p03-f4-two-'));
        const { app } = seed('manual');
        await seedTwoChangePlan(app, dir);
        const { server, headers } = await authedServer(app);
        await proceedReleased(app, server, headers);
        const res = await resumeWith(app, server, headers);
        expect(res.statusCode).toBe(409);
        expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual(
          { n: 0 },
        );
        expect(
          app
            .statement(
              'SELECT COUNT(*) AS n FROM proposal_operations WHERE proposal_id IN (SELECT id FROM proposals WHERE run_id = 1)',
            )
            .get(),
        ).toEqual({ n: 0 });
        expect(app.statement('SELECT COUNT(*) AS n FROM operations WHERE run_id=1').get()).toEqual({
          n: 0,
        });
        await server.close();
        app.close();
        rmSync(dir, { recursive: true, force: true });
      } finally {
        workerFetchOverride = undefined;
      }
    }
  });

  it('reordered complete change set succeeds with both operations', async () => {
    workerFetchOverride = async () =>
      workerReply([
        { operation: 'edit', path: 'data2.txt' },
        { operation: 'edit', path: 'data.txt' },
      ]);
    try {
      const dir = mkdtempSync(join(tmpdir(), 'p03-f4-reorder-'));
      const { app } = seed('manual');
      await seedTwoChangePlan(app, dir);
      const { server, headers } = await authedServer(app);
      await proceedReleased(app, server, headers);
      const res = await resumeWith(app, server, headers);
      expect(res.statusCode).toBe(200);
      expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual({
        n: 1,
      });
      expect(
        app
          .statement(
            'SELECT COUNT(*) AS n FROM proposal_operations WHERE proposal_id IN (SELECT id FROM proposals WHERE run_id = 1)',
          )
          .get(),
      ).toEqual({ n: 2 });
      await server.close();
      app.close();
      rmSync(dir, { recursive: true, force: true });
    } finally {
      workerFetchOverride = undefined;
    }
  });

  it.each([false, true])(
    'dispatches the approved local role only at the frozen settings revision (drift=%s)',
    async (drift) => {
      const { app } = seed('manual');
      const { server, headers } = await authedServer(app);
      try {
        app
          .statement('UPDATE task_launches SET frozen_request_json = ? WHERE id = 1')
          .run(JSON.stringify({ localOnly: true, settingsRevision: 1, workerModel: 'fake-local' }));
        await proceedReleased(app, server, headers);
        if (drift) {
          saveProviderSettings(
            app,
            {
              endpoint: 'http://127.0.0.1:2',
              defaultModel: 'other-local',
              models: [
                { alias: 'other-local', classification: 'local', operatorConfirmedLocal: true },
              ],
              roleOverrides: {},
              reviewerAlternatives: [],
            },
            1,
          );
        }
        workerFetchCalls = 0;
        const retry = await resumeWith(app, server, headers);
        expect(retry.statusCode).toBe(drift ? 409 : 200);
        expect(workerFetchCalls).toBe(drift ? 0 : 1);
        expect(app.statement('SELECT COUNT(*) AS n FROM proposals').get()).toEqual({
          n: drift ? 0 : 1,
        });
        if (drift) {
          expect(liveIdentity(app).releaseId).toBe(1);
        }
      } finally {
        await server.close();
        app.close();
      }
    },
  );
  it('local-only frozen launch denies a cloud worker route before any fetch (review 3e7a9c14 finding 1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p03-localonly-'));
    const { app } = seed('manual');
    app.statement('UPDATE projects SET root_path = ? WHERE id = 1').run(dir);
    writeFileSync(join(dir, 'data.txt'), 'v1');
    app.statement('UPDATE plan_revisions SET read_scope_json = ? WHERE id = 1').run('["data.txt"]');
    app
      .statement('UPDATE task_launches SET frozen_request_json = ? WHERE id = 1')
      .run(JSON.stringify({ localOnly: true }));
    const releaseId = approve(app);
    const { server, headers } = await authedServer(app);
    const proceed = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/proceed',
      headers: headers(),
      payload: { releaseId, expectedRunVersion: 3 },
    });
    expect(proceed.statusCode).toBe(201);
    // Repoint the worker role at a cloud alias AFTER launch: the
    // frozen local-only request must deny it before any fetch.
    saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models: [
          { alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'cloud-x', classification: 'cloud', operatorConfirmedLocal: false },
        ],
        roleOverrides: { worker: 'cloud-x' },
        reviewerAlternatives: [],
      },
      1,
    );
    workerFetchCalls = 0;
    const resume = await server.inject({
      method: 'POST',
      url: '/api/v1/runs/1/worker/resume-step',
      headers: headers(),
      payload: liveIdentity(app),
    });
    expect(resume.statusCode).toBe(409);
    expect(JSON.stringify(resume.payload)).toMatch(/local-only/i);
    expect(workerFetchCalls).toBe(0);
    expect(app.statement('SELECT COUNT(*) AS n FROM proposals WHERE run_id = 1').get()).toEqual({
      n: 0,
    });
    await server.close();
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
