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
import { catalogueRoutes } from '../../src/server/routes/agent-catalogue.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const mkProj = (alias: string) =>
  registerProject(app, { path: mkdtempSync(join(tmpdir(), 'cat-')), alias }, { actor: 'owner' });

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
  await server.register(catalogueRoutes, { db: app });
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
  if (login.statusCode !== 200) {
    throw new Error(`login ${login.statusCode}`);
  }
  collect(login);
  const headers = (key = 'k1') => ({
    cookie: [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
    'content-type': 'application/json',
    'idempotency-key': key,
  });
  return { server, headers };
}
const B = '/api/v1/agent-catalogue';
describe('agent catalogue routes', () => {
  it('CRUD, revision binding, CSRF, idempotency, effective settings, transfer, removal', async () => {
    const { server, headers } = await build();
    const p1 = mkProj('one');
    const p2 = mkProj('two');
    const noCsrf = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'X', role: 'r' },
      headers: {
        cookie: headers().cookie,
        'content-type': 'application/json',
        'idempotency-key': 'a',
      },
    });
    expect(noCsrf.statusCode).toBe(403);
    const created = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: {
        name: 'Reviewer',
        role: 'review',
        model: 'm1',
        guidance: 'Be strict',
        settings: { temp: 0.2 },
      },
      headers: headers('c1'),
    });
    expect(created.statusCode).toBe(201);
    const t = JSON.parse(created.body).template;
    expect(t.revision).toBe(1);
    const replay = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: {
        name: 'Reviewer',
        role: 'review',
        model: 'm1',
        guidance: 'Be strict',
        settings: { temp: 0.2 },
      },
      headers: headers('c1'),
    });
    expect(replay.statusCode).toBe(201);
    expect(JSON.parse(replay.body).template.id).toBe(t.id);
    const conflict = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'Other', role: 'r' },
      headers: headers('c1'),
    });
    expect(conflict.statusCode).toBe(409);
    const stale = await server.inject({
      method: 'PUT',
      url: `${B}/templates/${t.id}`,
      payload: {
        name: 'Reviewer',
        role: 'review',
        guidance: 'New',
        settings: { temp: 0.2 },
        expectedRevision: 99,
      },
      headers: headers('u1'),
    });
    expect(stale.statusCode).toBe(409);
    const updated = await server.inject({
      method: 'PUT',
      url: `${B}/templates/${t.id}`,
      payload: {
        name: 'Reviewer',
        role: 'review',
        guidance: 'New',
        settings: { temp: 0.2 },
        expectedRevision: 1,
      },
      headers: headers('u2'),
    });
    expect(JSON.parse(updated.body).template.revision).toBe(2);
    const assign = await server.inject({
      method: 'POST',
      url: `${B}/assignments`,
      payload: { templateId: t.id, projectId: p1.id, guidanceOverride: 'Project rules' },
      headers: headers('as1'),
    });
    expect(assign.statusCode).toBe(201);
    const a = JSON.parse(assign.body).assignment;
    const eff = await server.inject({
      method: 'GET',
      url: `${B}/effective?templateId=${t.id}&projectId=${p1.id}`,
      headers: { cookie: headers().cookie },
    });
    expect(JSON.parse(eff.body).effective).toMatchObject({
      guidance: 'Project rules',
      settings: { temp: 0.2 },
      assigned: true,
    });
    const unassigned = await server.inject({
      method: 'GET',
      url: `${B}/effective?templateId=${t.id}&projectId=${p2.id}`,
      headers: { cookie: headers().cookie },
    });
    expect(JSON.parse(unassigned.body).effective.assigned).toBe(false);
    const transfer = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${a.id}/transfer`,
      payload: { toProjectId: p2.id, expectedRevision: 1, confirm: true },
      headers: headers('tr1'),
    });
    expect(JSON.parse(transfer.body).assignment.projectId).toBe(p2.id);
    const unconfirmed = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${a.id}/remove`,
      payload: { expectedRevision: 2, confirm: false },
      headers: headers('rm0'),
    });
    expect(unconfirmed.statusCode).toBe(400);
    const removed = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${a.id}/remove`,
      payload: { expectedRevision: 2, confirm: true },
      headers: headers('rm1'),
    });
    expect(removed.statusCode).toBe(204);
    const tmplRemoveBlocked = await server.inject({
      method: 'POST',
      url: `${B}/templates/${t.id}/remove`,
      payload: { expectedRevision: 2, confirm: true },
      headers: headers('trm0'),
    });
    expect(tmplRemoveBlocked.statusCode).toBe(204);
    const list = await server.inject({
      method: 'GET',
      url: `${B}/templates`,
      headers: { cookie: headers().cookie },
    });
    expect(JSON.parse(list.body).templates).toEqual([]);
  });
  it('template removal blocked while assigned unless cascade', async () => {
    const { server, headers } = await build();
    const p1 = mkProj('one');
    const t = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'T', role: 'r' },
          headers: headers('c1'),
        })
      ).body,
    ).template;
    await server.inject({
      method: 'POST',
      url: `${B}/assignments`,
      payload: { templateId: t.id, projectId: p1.id },
      headers: headers('a1'),
    });
    const blocked = await server.inject({
      method: 'POST',
      url: `${B}/templates/${t.id}/remove`,
      payload: { expectedRevision: 1, confirm: true },
      headers: headers('r1'),
    });
    expect(blocked.statusCode).toBe(409);
    const cascaded = await server.inject({
      method: 'POST',
      url: `${B}/templates/${t.id}/remove`,
      payload: { expectedRevision: 1, confirm: true, cascade: true },
      headers: headers('r2'),
    });
    expect(cascaded.statusCode).toBe(204);
  });

  it('validation, duplicate, not-found, missing-confirm and idempotency conflicts', async () => {
    const { server, headers } = await build();
    const p1 = mkProj('one');
    const p2 = mkProj('two');
    const badSettings = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'X', role: 'r', settings: [] },
      headers: headers('b1'),
    });
    expect(badSettings.statusCode).toBe(400);
    const noKey = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'X', role: 'r' },
      headers: { cookie: headers().cookie, 'x-csrf-token': headers()['x-csrf-token'] },
    });
    expect(noKey.statusCode).toBe(400);
    const made = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'Dup', role: 'r' },
          headers: headers('d1'),
        })
      ).body,
    ).template;
    const dup = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'dup', role: 'r' },
      headers: headers('d2'),
    });
    expect(dup.statusCode).toBe(409);
    const replayDiff = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'Other', role: 'r' },
      headers: headers('d1'),
    });
    expect(replayDiff.statusCode).toBe(409);
    const missing = await server.inject({
      method: 'PUT',
      url: `${B}/templates/999`,
      payload: { name: 'x', role: 'r', expectedRevision: 1 },
      headers: headers('m1'),
    });
    expect(missing.statusCode).toBe(404);
    const badProj = await server.inject({
      method: 'POST',
      url: `${B}/assignments`,
      payload: { templateId: made.id, projectId: 999 },
      headers: headers('m2'),
    });
    expect(badProj.statusCode).toBe(404);
    const asg = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/assignments`,
          payload: { templateId: made.id, projectId: p1.id },
          headers: headers('m3'),
        })
      ).body,
    ).assignment;
    const dupAsg = await server.inject({
      method: 'POST',
      url: `${B}/assignments`,
      payload: { templateId: made.id, projectId: p1.id },
      headers: headers('m4'),
    });
    expect(dupAsg.statusCode).toBe(409);
    const noConfirm = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${asg.id}/remove`,
      payload: { expectedRevision: 1 },
      headers: headers('m5'),
    });
    expect(noConfirm.statusCode).toBe(400);
    const sameTransfer = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${asg.id}/transfer`,
      payload: { toProjectId: p1.id, expectedRevision: 1, confirm: true },
      headers: headers('m6'),
    });
    expect(sameTransfer.statusCode).toBe(409);
    const effMissing = await server.inject({
      url: `${B}/effective?templateId=999&projectId=${p1.id}`,
      headers: { cookie: headers().cookie },
    });
    expect(effMissing.statusCode).toBe(404);
    const eff = JSON.parse(
      (
        await server.inject({
          url: `${B}/effective?templateId=${made.id}&projectId=${p2.id}`,
          headers: { cookie: headers().cookie },
        })
      ).body,
    ).effective;
    expect(eff.assigned).toBe(false);
    expect(headers('k1')['idempotency-key']).toBeTruthy();
    const staleRemove = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${asg.id}/remove`,
      payload: { expectedRevision: 99, confirm: true },
      headers: headers('m7'),
    });
    expect(staleRemove.statusCode).toBe(409);
    const staleTemplate = await server.inject({
      method: 'PUT',
      url: `${B}/templates/${made.id}`,
      payload: { name: 'Dup', role: 'r', expectedRevision: 99 },
      headers: headers('m8'),
    });
    expect(staleTemplate.statusCode).toBe(409);
  });
  it('unauthenticated access is rejected', async () => {
    const { server } = await build();
    const res = await server.inject({ url: `${B}/templates` });
    expect(res.statusCode).toBe(401);
  });

  it('covers remaining validation and transfer collision branches', async () => {
    const { server, headers } = await build();
    const p1 = mkProj('one');
    const p2 = mkProj('two');
    const missingRole = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'X' },
      headers: headers('v1'),
    });
    expect(missingRole.statusCode).toBe(400);
    const badModel = await server.inject({
      method: 'POST',
      url: `${B}/templates`,
      payload: { name: 'X', role: 'r', model: 5 },
      headers: headers('v2'),
    });
    expect(badModel.statusCode).toBe(400);
    const badId = await server.inject({
      url: `${B}/templates/abc`,
      headers: { cookie: headers().cookie },
    });
    expect(badId.statusCode).toBe(400);
    const effBad = await server.inject({
      url: `${B}/effective`,
      headers: { cookie: headers().cookie },
    });
    expect(effBad.statusCode).toBe(400);
    const t1 = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'One', role: 'r' },
          headers: headers('v3'),
        })
      ).body,
    ).template;
    const t2 = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'Two', role: 'r' },
          headers: headers('v4'),
        })
      ).body,
    ).template;
    const noRev = await server.inject({
      method: 'PUT',
      url: `${B}/templates/${t1.id}`,
      payload: { name: 'One', role: 'r' },
      headers: headers('v5'),
    });
    expect(noRev.statusCode).toBe(400);
    const dupRename = await server.inject({
      method: 'PUT',
      url: `${B}/templates/${t2.id}`,
      payload: { name: 'one', role: 'r', expectedRevision: 1 },
      headers: headers('v6'),
    });
    expect(dupRename.statusCode).toBe(409);
    const a1 = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/assignments`,
          payload: { templateId: t1.id, projectId: p1.id, guidanceOverride: 'custom' },
          headers: headers('v7'),
        })
      ).body,
    ).assignment;
    expect(a1.guidanceOverride).toBe('custom');
    const badOverride = await server.inject({
      method: 'POST',
      url: `${B}/assignments`,
      payload: { templateId: t1.id, projectId: p2.id, guidanceOverride: 7 },
      headers: headers('v8'),
    });
    expect(badOverride.statusCode).toBe(400);
    const a2 = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/assignments`,
          payload: { templateId: t1.id, projectId: p2.id },
          headers: headers('v9'),
        })
      ).body,
    ).assignment;
    const missingProjectTransfer = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${a1.id}/transfer`,
      payload: { toProjectId: 999, expectedRevision: 1, confirm: true },
      headers: headers('v10'),
    });
    expect(missingProjectTransfer.statusCode).toBe(404);
    const collision = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${a1.id}/transfer`,
      payload: { toProjectId: p2.id, expectedRevision: 1, confirm: true },
      headers: headers('v11'),
    });
    expect(collision.statusCode).toBe(409);
    const missingAsg = await server.inject({
      method: 'POST',
      url: `${B}/assignments/999/remove`,
      payload: { expectedRevision: 1, confirm: true },
      headers: headers('v12'),
    });
    expect(missingAsg.statusCode).toBe(404);
    const removed = await server.inject({
      method: 'POST',
      url: `${B}/assignments/${a2.id}/remove`,
      payload: { expectedRevision: 1, confirm: true },
      headers: headers('v13'),
    });
    expect(removed.statusCode).toBe(204);
    const removedTemplate = await server.inject({
      method: 'POST',
      url: `${B}/templates/${t2.id}/remove`,
      payload: { expectedRevision: 1, confirm: true },
      headers: headers('v14'),
    });
    expect(removedTemplate.statusCode).toBe(204);
  });

  it('removal replay returns 204 again and key cannot be reused for another payload', async () => {
    const { server, headers } = await build();
    const p1 = mkProj('one');
    const t = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'R', role: 'r' },
          headers: headers('rp1'),
        })
      ).body,
    ).template;
    const a = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/assignments`,
          payload: { templateId: t.id, projectId: p1.id },
          headers: headers('rp2'),
        })
      ).body,
    ).assignment;
    const remove = {
      method: 'POST',
      url: `${B}/assignments/${a.id}/remove`,
      payload: { expectedRevision: 1, confirm: true },
    };
    expect((await server.inject({ ...remove, headers: headers('rp3') })).statusCode).toBe(204);
    expect((await server.inject({ ...remove, headers: headers('rp3') })).statusCode).toBe(204);
    const reuse = await server.inject({
      ...remove,
      payload: { expectedRevision: 2, confirm: true },
      headers: headers('rp3'),
    });
    expect(reuse.statusCode).toBe(409);
    const removeTemplate = {
      method: 'POST',
      url: `${B}/templates/${t.id}/remove`,
      payload: { expectedRevision: 1, confirm: true },
    };
    expect((await server.inject({ ...removeTemplate, headers: headers('rp4') })).statusCode).toBe(
      204,
    );
    expect((await server.inject({ ...removeTemplate, headers: headers('rp4') })).statusCode).toBe(
      204,
    );
  });
  it('deleted ids are not reused, so stale revision-1 removal cannot hit a replacement', async () => {
    const { server, headers } = await build();
    const t1 = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'First', role: 'r' },
          headers: headers('id1'),
        })
      ).body,
    ).template;
    expect(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates/${t1.id}/remove`,
          payload: { expectedRevision: 1, confirm: true },
          headers: headers('id2'),
        })
      ).statusCode,
    ).toBe(204);
    const t2 = JSON.parse(
      (
        await server.inject({
          method: 'POST',
          url: `${B}/templates`,
          payload: { name: 'Second', role: 'r' },
          headers: headers('id3'),
        })
      ).body,
    ).template;
    expect(t2.id).toBeGreaterThan(t1.id);
    const stale = await server.inject({
      method: 'POST',
      url: `${B}/templates/${t2.id}/remove`,
      payload: { expectedRevision: 1, confirm: true },
      headers: headers('id4'),
    });
    // replacement is revision 1 too, but stale tab would target old id; old id must be gone
    expect(
      (
        await server.inject({
          url: `${B}/templates/${t1.id}`,
          headers: { cookie: headers().cookie },
        })
      ).statusCode,
    ).toBe(404);
    expect(stale.statusCode).toBe(204); // explicit removal of replacement by its own id succeeds
  });
});
