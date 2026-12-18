/**
 * F5-5 slice 5 — service-lifecycle cleanup (e2e).
 *
 * Round-1 review P1: "Wire bounded cleanup into the service lifecycle and
 * verify automatic processing and retry after a real service restart
 * without directly calling the reconciler from the test."
 *
 * This test drives the REAL service factory (createServer): lifetime 1
 * sets up the fixture and commits the scoped deletion through the HTTP
 * API (preview -> delete), leaving a pending cleanup intent; the service
 * is then really closed and a SECOND service instance is created on the
 * same database — its startup pass (lifecycle-wired, index.ts) processes
 * the intent automatically. The assertions read the intent state through
 * the status API/DB — the reconciler is NEVER called directly.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import { createSession, SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { storeProposedContent } from '../../src/server/workspace/content-store.js';
import { createServer } from '../../src/server/index.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);

let dir: string;
let wsDir: string;
let dbPath: string;
let projectId: number;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-retention-e2e-'));
  // The project workspace must live OUTSIDE the database's private-data
  // directory (dirname(dbPath)) — registration rejects overlap.
  wsDir = mkdtempSync(join(tmpdir(), 'acc-retention-e2e-ws-'));
  dbPath = join(dir, 'app.db');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(wsDir, { recursive: true, force: true });
});

function makeSession(app: AppDatabase): string {
  const accountId = createAccount(app, {
    username: 'owner',
    credential: { salt: 'aa', hash: 'bb', n: 1, r: 1, p: 1 },
  });
  const session = createSession(app, { accountId, generation: 1 });
  return `${SESSION_COOKIE_NAME}=${session.token}`;
}

/** The fixture: a terminal run whose operation path identities reference
 *  the published content object (the production identity shape). */
function seedFixture(app: AppDatabase): void {
  projectId = registerProject(
    app,
    { path: wsDir, alias: 'e2e-retention' },
    { actor: 'test', now: NOW },
  ).id;
  const cardId = Number(
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?)",
      )
      .run(projectId, 'e2e-card', NOW_ISO, NOW_ISO).lastInsertRowid,
  );
  const runId = Number(
    app
      .statement(
        'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(cardId, projectId, 'e2e-goal', 'accepted', NOW_ISO, NOW_ISO).lastInsertRowid,
  );
  const planRevisionId = Number(
    app
      .statement(
        'INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (?, 1, 1, ?, ?, ?, ?, ?, ?)',
      )
      .run(runId, 'g', '[]', '{}', '[]', '[]', NOW_ISO).lastInsertRowid,
  );
  app
    .statement(
      'INSERT INTO proposals (id, run_id, project_id, plan_revision_id, base_digest, proposal_digest, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      'e2e-prop',
      runId,
      projectId,
      planRevisionId,
      'base-binding',
      'proposal-binding',
      NOW_ISO,
      NOW_ISO,
    );
  app
    .statement(
      "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'file_edit', ?, ?, ?)",
    )
    .run('e2e-op', runId, projectId, NOW_ISO);
  // Production content publication FIRST (the digest is the sha256 of
  // the bytes — never pre-choosable); the object ages out of the grace
  // window so the startup pass processes it deterministically.
  const stored = storeProposedContent(app, 'bytes-e2e');
  const past = new Date(Date.parse(NOW_ISO) - 10 * 60_000);
  utimesSync(stored.path, past, past);
  // Age the publication claim too — a fresh claim grace-defers; the
  // startup pass must process the object deterministically.
  app
    .statement(
      'UPDATE retention_content_claims SET created_at = ?, updated_at = ? WHERE digest = ?',
    )
    .run(past.toISOString(), past.toISOString(), stored.digest);
  app
    .statement(
      'INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity) VALUES (?, ?, ?, ?)',
    )
    .run(
      'e2e-op',
      'file.txt',
      JSON.stringify({ kind: 'absent' }),
      JSON.stringify({
        kind: 'file',
        digest: stored.digest,
        size: 9,
        mode: 420,
        executable: false,
      }),
    );
}

function intentStatus(app: AppDatabase): { status: string; attempts: number } {
  return app
    .statement('SELECT status, attempts FROM retention_cleanup_intents ORDER BY id DESC LIMIT 1')
    .get() as { status: string; attempts: number };
}

describe('retention cleanup — service lifecycle (e2e)', () => {
  it('processes the pending intent automatically at service startup after a real restart', async () => {
    // --- Lifetime 1: setup + the deletion through the real HTTP API ------
    const app1 = openDatabase({ path: dbPath });
    runMigrations(app1, allMigrations);
    const cookie1 = makeSession(app1);
    let server1: FastifyInstance = await createServer({
      db: app1,
      sessionDeps: { now: NOW },
    });
    await server1.ready();
    seedFixture(app1);

    // CSRF handshake + the preview token through the API.
    const sessionRes = await server1.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: { cookie: cookie1 },
    });
    expect(sessionRes.statusCode).toBe(200);
    const csrfCookie = (sessionRes.headers['set-cookie'] as string[] | string | undefined)
      ? Array.isArray(sessionRes.headers['set-cookie'])
        ? sessionRes.headers['set-cookie']
        : [sessionRes.headers['set-cookie'] as string]
      : [];
    const csrf = csrfCookie
      .map((entry) => String(entry).split(';')[0] ?? '')
      .find((entry) => entry.startsWith(`${CSRF_COOKIE_NAME}=`))
      ?.slice(`${CSRF_COOKIE_NAME}=`.length);
    expect(csrf).toBeTruthy();

    const previewRes = await server1.inject({
      method: 'GET',
      url: `/api/v1/projects/${projectId}/retention/preview`,
      headers: { cookie: cookie1 },
    });
    expect(previewRes.statusCode).toBe(200);
    const token = (previewRes.json().preview as { token: string }).token;

    const deleteRes = await server1.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/retention/delete`,
      payload: { token },
      headers: {
        // The CSRF pair: the cookie AND the matching header (the guard
        // verifies both).
        cookie: `${cookie1}; ${CSRF_COOKIE_NAME}=${csrf ?? ''}`,
        'x-csrf-token': csrf ?? '',
        'idempotency-key': 'e2e-delete',
      },
    });
    expect(deleteRes.statusCode).toBe(200);
    // The deletion committed with a PENDING cleanup intent (the interval
    // pass is 60s — it must not fire during the test).
    expect(intentStatus(app1)).toMatchObject({ status: 'pending', attempts: 0 });

    // --- The real restart: close lifetime 1, create lifetime 2 -----------
    await server1.close();
    app1.close();

    const app2 = openDatabase({ path: dbPath });
    const server2: FastifyInstance = await createServer({
      db: app2,
      sessionDeps: { now: NOW },
    });
    await server2.ready(); // the startup pass ran inside createServer

    // Automatic processing — NO direct reconciler call: the intent is
    // completed (the scope's objects are preserved by their own retained
    // operation references) and the completed event is durable.
    expect(intentStatus(app2)).toMatchObject({ status: 'completed' });
    const completedEvents = app2
      .statement("SELECT COUNT(*) AS c FROM events WHERE type = 'retention.deletion_completed'")
      .get() as { c: number };
    expect(Number(completedEvents.c)).toBe(1);

    // Incomplete cleanup stays surfaced through the status API.
    const statusRes = await server2.inject({
      method: 'GET',
      url: '/api/v1/retention/cleanup-intents',
      headers: { cookie: cookie1 },
    });
    expect(statusRes.statusCode).toBe(200);
    const intents = (statusRes.json() as { intents: Array<Record<string, unknown>> }).intents;
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ projectId, status: 'completed' });

    await server2.close();
    app2.close();
  });
});
