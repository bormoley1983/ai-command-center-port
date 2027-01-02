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
import { agentsTeamsRoutes } from '../../src/server/routes/agents-teams.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());
async function build() {
  await createAccount(app, {
    username: 'owner',
    credential: await hashPassword('horse', {
      n: CALIBRATION_LADDER[0]!,
      r: SCRYPT_R,
      p: SCRYPT_P,
    }),
  });
  // Server-authoritative recipient: assignment id 1 (template 1, project 1, enabled).
  app
    .statement(
      "INSERT INTO agent_templates (id, name, role, model, guidance, settings_json, revision, created_at, updated_at) VALUES (1, 'Reviewer', 'review', '', '', '{}', 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')",
    )
    .run();
  app
    .statement(
      "INSERT INTO agent_assignments (id, template_id, project_id, guidance_override, enabled, revision, created_at, updated_at) VALUES (1, 1, 1, NULL, 1, 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')",
    )
    .run();
  app
    .statement(
      "INSERT INTO agent_assignments (id, template_id, project_id, guidance_override, enabled, revision, created_at, updated_at) VALUES (2, 1, 2, NULL, 1, 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')",
    )
    .run();
  app
    .statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at, revision) VALUES (1, 'one', '/tmp/proj-one', 0, '2027-01-01T00:00:00Z', 1)",
    )
    .run();
  app
    .statement(
      "INSERT INTO projects (id, alias, root_path, git_detected, registered_at, revision) VALUES (2, 'two', '/tmp/proj-two', 0, '2027-01-01T00:00:00Z', 1)",
    )
    .run();
  app
    .statement(
      "INSERT INTO cards (id, project_id, area, title, details, status, revision, created_at, updated_at) VALUES (10, 1, 'default', 'Card ten', '', 'open', 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')",
    )
    .run();
  app
    .statement(
      "INSERT INTO cards (id, project_id, area, title, details, status, revision, created_at, updated_at) VALUES (11, 2, 'default', 'Card eleven', '', 'open', 1, '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')",
    )
    .run();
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
  await server.register(agentsTeamsRoutes, { db: app });
  await server.ready();
  const jar = new Map<string, string>();
  const collect = (res: { headers: Record<string, unknown> }) => {
    const raw = res.headers['set-cookie'];
    for (const e of raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]) {
      const [kv] = e.split(';');
      jar.set(kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1));
    }
  };
  const probe = await server.inject({ method: 'GET', url: '/api/v1/session' });
  collect(probe);
  const csrf = (JSON.parse(probe.body) as { csrfToken: string }).csrfToken;
  const login = await server.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: 'horse' },
    headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'x-csrf-token': csrf },
  });
  expect(login.statusCode).toBe(200);
  collect(login);
  const headers = (key = 'k1') => ({
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    'content-type': 'application/json',
    'idempotency-key': key,
  });
  return { server, headers };
}
describe('agents-teams routes', () => {
  it('guidance preview, team rejection, handoff idempotency, stale failure persisted', async () => {
    const { server, headers } = await build();
    const g = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/guidance/preview',
      payload: { template: 'Hi {{card.title}}', card: { title: 'X' } },
      headers: headers(),
    });
    expect(JSON.parse(g.body).text).toBe('Hi X');
    const badTeam = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/team/preview',
      payload: { mode: 'independent-review', reviewer: null },
      headers: headers(),
    });
    expect(badTeam.statusCode).toBeGreaterThanOrEqual(400);
    const payload = {
      recipientId: 1,
      sourceCard: 10,
      targetRevision: 1,
      brief: 'go',
    };
    const h = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload,
      headers: headers('h1'),
    });
    expect(h.statusCode).toBe(201);
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload,
      headers: headers('h1'),
    });
    expect(JSON.parse(replay.body).id).toBe(JSON.parse(h.body).id);
    const stale = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { ...payload, targetRevision: 2 },
      headers: headers('h2'),
    });
    expect(stale.statusCode).toBeGreaterThanOrEqual(400);
    const list = await server.inject({
      method: 'GET',
      url: '/api/v1/agents-teams/handoffs',
      headers: headers(),
    });
    expect(
      JSON.parse(list.body).handoffs.some(
        (x: { failure_reason?: string }) => x.failure_reason === 'stale-target',
      ),
    ).toBe(true);
  });
});

describe('agents-teams routes: guards and remaining endpoints', () => {
  it('rejects unauthenticated, no-CSRF and missing idempotency-key requests', async () => {
    const { server, headers } = await build();
    expect(
      (await server.inject({ method: 'GET', url: '/api/v1/agents-teams/handoffs' })).statusCode,
    ).toBeGreaterThanOrEqual(400);
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: {},
      headers: {
        cookie: headers().cookie,
        'content-type': 'application/json',
        'idempotency-key': 'x',
      },
    });
    expect(noCsrf.statusCode).toBeGreaterThanOrEqual(400);
    const noKey = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { recipientId: 1, sourceCard: 10, targetRevision: 1 },
      headers: {
        cookie: headers().cookie,
        'x-csrf-token': headers()['x-csrf-token'],
        'content-type': 'application/json',
      },
    });
    expect(noKey.statusCode).toBeGreaterThanOrEqual(400);
  });
  it('interchange, quota, valid team preview and started handoff', async () => {
    const { server, headers } = await build();
    const good = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/interchange/validate',
      payload: {
        raw: JSON.stringify({
          format: 'agent',
          version: 2,
          name: 'R',
          model: 'm',
          prompt: 'p',
          access: ['read'],
        }),
      },
      headers: headers(),
    });
    expect(good.statusCode).toBe(200);
    const badExport = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/interchange/validate',
      payload: { raw: 'nope' },
      headers: headers(),
    });
    expect(badExport.statusCode).toBeGreaterThanOrEqual(400);
    const noRaw = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/interchange/validate',
      payload: {},
      headers: headers(),
    });
    expect(noRaw.statusCode).toBeGreaterThanOrEqual(400);
    const quota = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/quota/decide',
      payload: { assistanceEnabled: false },
      headers: headers(),
    });
    expect(JSON.parse(quota.body).action).toBe('pause');
    const team = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/team/preview',
      payload: { mode: 'solo', worker: 'a1' },
      headers: headers(),
    });
    expect(JSON.parse(team.body).stopCondition).toBeTruthy();
    const h = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: {
        sourceCard: 10,
        recipientId: 1,
        targetRevision: 1,
        mode: 'started',
      },
      headers: headers('h9'),
    });
    expect(h.statusCode).toBe(201);
    expect(JSON.parse(h.body).status).toBe('started');
  });
});

describe('agents-teams routes: defensive fallbacks', () => {
  it('handles minimal payloads using defaults', async () => {
    const { server, headers } = await build();
    const h = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { recipientId: 1, sourceCard: 10, targetRevision: 1 },
      headers: headers('min1'),
    });
    expect(h.statusCode).toBe(201);
    expect(JSON.parse(h.body).status).toBe('saved');
    const bare = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { recipientId: 1, sourceCard: 10, targetRevision: 1 },
      headers: headers('min3'),
    });
    expect(bare.statusCode).toBe(201);
    const fail = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { recipientId: 1, sourceCard: 10, targetRevision: 2 },
      headers: headers('min2'),
    });
    expect(fail.statusCode).toBeGreaterThanOrEqual(400);
    const team = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/team/preview',
      payload: { mode: 'quota-based' },
      headers: headers(),
    });
    expect(team.statusCode).toBe(200);
  });
});

describe('agents-teams routes: review remediation', () => {
  it('rejects idempotency-key reuse with a different body (409)', async () => {
    const { server, headers } = await build();
    const payload = {
      recipientId: 1,
      sourceCard: 10,
      targetRevision: 1,
    };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload,
          headers: headers('dup'),
        })
      ).statusCode,
    ).toBe(201);
    const reuse = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { ...payload, brief: 'different' },
      headers: headers('dup'),
    });
    expect(reuse.statusCode).toBe(409);
  });
  it('requires CSRF and valid body shapes on preview endpoints', async () => {
    const { server, headers } = await build();
    const noCsrf = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/guidance/preview',
      payload: { template: 'x', card: {} },
      headers: { cookie: headers().cookie, 'content-type': 'application/json' },
    });
    expect(noCsrf.statusCode).toBeGreaterThanOrEqual(400);
    const arrayBody = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/quota/decide',
      payload: [],
      headers: headers(),
    });
    expect(arrayBody.statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/guidance/preview',
          payload: { card: {} },
          headers: headers(),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/guidance/preview',
          payload: { template: 'x', card: [] },
          headers: headers(),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/team/preview',
          payload: { mode: 'nope' },
          headers: headers(),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/quota/decide',
          payload: {},
          headers: headers(),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/interchange/validate',
          payload: { raw: 42 },
          headers: headers(),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: [],
          headers: headers('arr'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
  });
});

describe('agents-teams routes: DB-authoritative recipients', () => {
  it('rejects unknown recipient and invalid initial mode from authoritative state', async () => {
    const { server, headers } = await build();
    const unknown = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { recipientId: 999, sourceCard: 10, targetRevision: 1 },
      headers: headers('db1'),
    });
    expect(unknown.statusCode).toBeGreaterThanOrEqual(400);
    const wrongProject = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { recipientId: 2, sourceCard: 10, targetRevision: 1 },
      headers: headers('db2'),
    });
    expect(wrongProject.statusCode).toBeGreaterThanOrEqual(400);
    const badMode = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: {
        recipientId: 1,
        sourceCard: 10,
        targetRevision: 1,
        mode: 'completed',
      },
      headers: headers('db3'),
    });
    expect(badMode.statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe('agents-teams routes: attempt-3 review findings', () => {
  it('rejects nested credentials in interchange/validate and 422 on malformed guidance maps', async () => {
    const { server, headers } = await build();
    const nested = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/interchange/validate',
      payload: {
        raw: JSON.stringify({ format: 'agent', version: 2, access: [{ token: 'secret' }] }),
      },
      headers: headers(),
    });
    expect(nested.statusCode).toBeGreaterThanOrEqual(400);
    const badOverride = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/guidance/preview',
      payload: { template: 'x', card: {}, overrides: { template: 42 } },
      headers: headers(),
    });
    expect(badOverride.statusCode).toBe(422);
    const badDefaults = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/guidance/preview',
      payload: { template: 'x', card: {}, defaults: 'nope' },
      headers: headers(),
    });
    expect(badDefaults.statusCode).toBe(422);
    const badCardValue = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/guidance/preview',
      payload: { template: 'x', card: { title: 42 } },
      headers: headers(),
    });
    expect(badCardValue.statusCode).toBe(422);
  });
  it('replays 201 after recipient disabled, dedupes invalid rows, 409 on changed invalid payload', async () => {
    const { server, headers } = await build();
    const payload = { sourceCard: 10, recipientId: 1, targetRevision: 1, brief: 'go' };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload,
          headers: headers('rep1'),
        })
      ).statusCode,
    ).toBe(201);
    app.statement('UPDATE agent_assignments SET enabled = 0 WHERE id = 1').run();
    const replay = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload,
      headers: headers('rep1'),
    });
    expect(replay.statusCode).toBe(201);
    const changedInvalid = await server.inject({
      method: 'POST',
      url: '/api/v1/agents-teams/handoffs',
      payload: { ...payload, brief: 'other' },
      headers: headers('rep1'),
    });
    expect(changedInvalid.statusCode).toBe(409);
    // Repeated identical invalid submissions record only one failure row.
    const invalid = { sourceCard: 10, recipientId: 1, targetRevision: 99 };
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: invalid,
          headers: headers('rep2'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: invalid,
          headers: headers('rep2'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    const list = await server.inject({
      method: 'GET',
      url: '/api/v1/agents-teams/handoffs',
      headers: headers(),
    });
    const rows = JSON.parse(list.body).handoffs as Array<{ failure_reason?: string }>;
    expect(rows.filter((r) => r.failure_reason === 'stale-target')).toHaveLength(1);
  });
  it('requires targetRevision, rejects stale/concurrent revisions and bad source cards', async () => {
    const { server, headers } = await build();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: { sourceCard: 10, recipientId: 1 },
          headers: headers('rev1'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: { sourceCard: 999, recipientId: 1, targetRevision: 1 },
          headers: headers('rev2'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: { sourceCard: 11, recipientId: 1, targetRevision: 1 },
          headers: headers('rev3'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    app.statement('UPDATE agent_assignments SET revision = 2 WHERE id = 1').run();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: { sourceCard: 10, recipientId: 1, targetRevision: 1 },
          headers: headers('rev4'),
        })
      ).statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/handoffs',
          payload: { sourceCard: 10, recipientId: 1, targetRevision: 2 },
          headers: headers('rev5'),
        })
      ).statusCode,
    ).toBe(201);
  });
});

describe('agents-teams routes: handoff shape validation branches', () => {
  it('rejects each malformed handoff shape with 422', async () => {
    const { server, headers } = await build();
    const cases: Array<Record<string, unknown>> = [
      { recipientId: 0, sourceCard: 10, targetRevision: 1 },
      { recipientId: 'x', sourceCard: 10, targetRevision: 1 },
      { recipientId: 1, sourceCard: 0, targetRevision: 1 },
      { recipientId: 1, sourceCard: 10, targetRevision: -1 },
      { recipientId: 1, sourceCard: 10, targetRevision: 'x' },
      { recipientId: 1, sourceCard: 10, targetRevision: 1, brief: 42 },
      { recipientId: 1, sourceCard: 10, targetRevision: 1, mode: 'draft' },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/agents-teams/handoffs',
        payload: cases[i],
        headers: headers(`shape${i}`),
      });
      expect(res.statusCode, JSON.stringify(cases[i])).toBe(422);
    }
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/guidance/preview',
          payload: { template: 'x', card: {}, overrides: 'nope' },
          headers: headers(),
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/agents-teams/guidance/preview',
          payload: { template: 'x', card: {}, defaults: [] },
          headers: headers(),
        })
      ).statusCode,
    ).toBe(422);
  });
});
