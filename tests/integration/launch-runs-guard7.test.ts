import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { runRoutes } from '../../src/server/routes/runs.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { createTaskLaunch } from '../../src/server/launch/store.js';

const FLOOR = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
let app: AppDatabase;
let sandboxRoot: string;
let projectId = 1;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-runs-guard-'));
  const root = join(sandboxRoot, 'proj');
  mkdirSync(root, { recursive: true });
  app
    .statement(
      'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 1, ?, 1)',
    )
    .run('Alpha', root, '2026-12-26T00:00:00.000Z');
});
afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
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
    if (v === '') {
      jar.delete(n);
    } else {
      jar.set(n, v);
    }
  }
}
describe('review-7 ordinary plan route durable ownership', () => {
  it('persisted sent claim blocks ordinary plan with zero provider calls', async () => {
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
      projectId,
      {
        title: 'Guarded',
        goal: 'Do it',
        inQueue: false,
        startPlanning: true,
        expectedModeRevision: 1,
        expectedSettingsRevision: 1,
      },
      { actor: 'owner' },
    );
    expect(receipt.planningIntentId).not.toBeNull();
    app
      .statement(
        "UPDATE planning_intents SET state='claimed', claimed_at='2026-12-26T10:00:00.000Z', sent_at='2026-12-26T10:00:01.000Z', generation=1 WHERE id=?",
      )
      .run(receipt.planningIntentId);
    // Live planning state: run already moved to planning by the claim.
    app.statement("UPDATE runs SET state='planning' WHERE id = ?").run(receipt.runId);
    let providerCalls = 0;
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
      providerDeps: {
        fetchImpl: (async () => {
          providerCalls++;
          return new Response('{}', { status: 200 });
        }) as never,
      },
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
    const res = await server.inject({
      method: 'POST',
      url: `/api/v1/runs/${receipt.runId}/plan`,
      headers: {
        cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
        'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
        'idempotency-key': 'ordinary-plan-1',
      },
      payload: {
        expectedStateVersion: (
          app
            .statement<{ state_version: number }>('SELECT state_version FROM runs WHERE id = ?')
            .get(receipt.runId) as { state_version: number }
        ).state_version,
        localOnly: true,
      },
    });
    expect(res.statusCode).toBe(409);
    expect(providerCalls).toBe(0);
    await server.close();
  });
});
