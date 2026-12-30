import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { createCard } from '../../src/server/board/cards.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { authRoutes } from '../../src/server/routes/auth.js';
import { conversationRoutes } from '../../src/server/routes/conversation.js';
import { attachmentRoutes } from '../../src/server/routes/attachments.js';
import { LoginRateLimiter } from '../../src/server/auth/rate-limit.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import { mapErrorToEnvelope, sendError } from '../../src/server/errors.js';
import { cleanupStagedAttachments, listAttachments } from '../../src/server/attachments/store.js';
import { uploadAttachment } from '../../src/server/attachments/store.js';

let app: AppDatabase;
let root: string;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'p08-att-'));
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});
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
  await server.register(conversationRoutes, { db: app });
  await server.register(attachmentRoutes, { db: app, sessionDeps: {} });
  await server.ready();
  const jar = new Map<string, string>();
  const collect = (res: { headers: Record<string, unknown> }) => {
    const raw = res.headers['set-cookie'];
    const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
    for (const e of list) {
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
  return {
    server,
    cookie: () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    csrf: () => jar.get(CSRF_COOKIE_NAME) ?? '',
  };
}
const png = (): Buffer => {
  const b = Buffer.alloc(33);
  Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  ]).copy(b);
  b.writeUInt32BE(2, 16);
  b.writeUInt32BE(3, 20);
  return b;
};

describe('attachments', () => {
  it('uploads, previews stored bytes, removes staged, and survives relist (reconnect/switch)', async () => {
    const project = registerProject(app, { path: root, alias: 'p' }, { actor: 'owner' });
    const card = createCard(app, { projectId: project.id, title: 'T' }, { actor: 'owner' });
    const { server, cookie, csrf } = await build();
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}`,
        })
      ).statusCode,
    ).toBe(401);
    const up = (bytes: Buffer, name: string, mediaType: string) =>
      server.inject({
        method: 'POST',
        url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}&name=${encodeURIComponent(name)}&mediaType=${encodeURIComponent(mediaType)}`,
        headers: {
          cookie: cookie(),
          'x-csrf-token': csrf(),
          'content-type': 'application/octet-stream',
        },
        payload: bytes,
      });
    const r1 = await up(png(), 'pic.png', 'text/plain'); // deceptive declared type
    expect(r1.statusCode).toBe(201);
    const att = (
      r1.json() as { attachment: { id: number; mediaType: string; size: number; state: string } }
    ).attachment;
    expect(att).toMatchObject({ mediaType: 'image/png', size: 33, state: 'staged' });
    const preview = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/attachments/${att.id}?projectId=${project.id}`,
      headers: { cookie: cookie() },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.headers['content-type']).toBe('image/png');
    expect(preview.headers['x-content-type-options']).toBe('nosniff');
    expect(preview.headers['content-length']).toBe('33');
    expect(preview.body).toContain('IHDR');
    // duplicate bytes idempotent
    expect(
      ((await up(png(), 'pic.png', 'image/png')).json() as { attachment: { id: number } })
        .attachment.id,
    ).toBe(att.id);
    // executable rejected
    expect(
      (await up(Buffer.from([0x4d, 0x5a, 1]), 'run.exe', 'application/octet-stream')).statusCode,
    ).toBe(400);
    const list = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}`,
      headers: { cookie: cookie() },
    });
    expect((list.json() as { attachments: unknown[] }).attachments).toHaveLength(1);
    const del = await server.inject({
      method: 'DELETE',
      url: `/api/v1/cards/${card.id}/attachments/${att.id}?projectId=${project.id}`,
      headers: { cookie: cookie(), 'x-csrf-token': csrf() },
    });
    expect(del.statusCode).toBe(200);
    expect(
      listAttachments(app, { user: 'owner', projectId: project.id, cardId: card.id }),
    ).toHaveLength(0);
    // unknown format stored, not inline preview
    const bin = await up(Buffer.from([1, 2, 3]), 'data.bin', 'application/octet-stream');
    const binAtt = (bin.json() as { attachment: { id: number; inlinePreview: boolean } })
      .attachment;
    expect(binAtt.inlinePreview).toBe(false);
    const binPreview = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${card.id}/attachments/${binAtt.id}?projectId=${project.id}`,
      headers: { cookie: cookie() },
    });
    expect(binPreview.headers['content-type']).toBe('application/octet-stream');
    expect(binPreview.headers['content-disposition']).toContain('attachment');
  });
  it('attaches to intended task exactly once and builds attachment-only brief', async () => {
    const project = registerProject(app, { path: root, alias: 'p' }, { actor: 'owner' });
    const card = createCard(app, { projectId: project.id, title: 'T' }, { actor: 'owner' });
    const { server, cookie, csrf } = await build();
    const up = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}&name=note.txt`,
      headers: {
        cookie: cookie(),
        'x-csrf-token': csrf(),
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('hello'),
    });
    const id = (up.json() as { attachment: { id: number } }).attachment.id;
    const post = () =>
      server.inject({
        method: 'POST',
        url: `/api/v1/cards/${card.id}/messages`,
        headers: { cookie: cookie(), 'x-csrf-token': csrf(), 'idempotency-key': 'att-1' },
        payload: { projectId: project.id, body: '', deliveryKind: 'queued', attachmentIds: [id] },
      });
    const first = await post();
    expect(first.statusCode).toBe(201);
    const body = first.json() as {
      message: { body: string };
      requiresConfirmation: boolean;
      attachments: { id: number; state: string }[];
    };
    expect(body.requiresConfirmation).toBe(true);
    expect(body.message.body).toContain('confirm what should be analyzed');
    expect(body.attachments).toMatchObject([{ id, state: 'attached' }]);
    const second = await post(); // same idempotency key
    expect(second.statusCode).toBe(200);
    expect(
      listAttachments(app, { user: 'owner', projectId: project.id, cardId: card.id })[0]?.state,
    ).toBe('attached');
    // staged cleanup expires old unattached uploads only
    const fresh = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}&name=fresh.txt`,
      headers: {
        cookie: cookie(),
        'x-csrf-token': csrf(),
        'content-type': 'application/octet-stream',
      },
      payload: Buffer.from('fresh'),
    });
    expect(fresh.statusCode).toBe(201);
    expect(cleanupStagedAttachments(app, 0, new Date(Date.now() + 1000))).toBe(1);
  });

  it('accepts uploads above 1 MiB, rejects above 10 MiB with reduction guidance, and blocks reusing an attached file', async () => {
    const project = registerProject(app, { path: root, alias: 'p' }, { actor: 'owner' });
    const card = createCard(app, { projectId: project.id, title: 'T' }, { actor: 'owner' });
    const { server, cookie, csrf } = await build();
    const up = (bytes: Buffer, name: string) =>
      server.inject({
        method: 'POST',
        url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}&name=${encodeURIComponent(name)}`,
        headers: {
          cookie: cookie(),
          'x-csrf-token': csrf(),
          'content-type': 'application/octet-stream',
        },
        payload: bytes,
      });
    const big = await up(Buffer.alloc(2 * 1024 * 1024, 'a'), 'big.txt');
    expect(big.statusCode).toBe(201);
    const tooBig = await up(Buffer.alloc(10 * 1024 * 1024 + 1, 'a'), 'huge.txt');
    expect(tooBig.statusCode).toBe(413);
    expect(tooBig.body).toMatch(/Reduce/);
    // attach the big file once, then reuse with a new idempotency key
    const id = (big.json() as { attachment: { id: number } }).attachment.id;
    const post = (key: string) =>
      server.inject({
        method: 'POST',
        url: `/api/v1/cards/${card.id}/messages`,
        headers: { cookie: cookie(), 'x-csrf-token': csrf(), 'idempotency-key': key },
        payload: {
          projectId: project.id,
          body: 'see file',
          deliveryKind: 'queued',
          attachmentIds: [id],
        },
      });
    expect((await post('reuse-1')).statusCode).toBe(201);
    expect((await post('reuse-2')).statusCode).toBe(400);
    expect(
      app.statement('SELECT COUNT(*) AS n FROM conversation_queued_messages').get() as {
        n: number;
      },
    ).toMatchObject({ n: 1 });
    // cleanup deletes the row (and its BLOB), not just the state flag
    const staged = uploadAttachment(app, {
      user: 'owner',
      projectId: project.id,
      cardId: card.id,
      displayName: 'old.txt',
      bytes: new Uint8Array([1, 2, 3]),
    });
    expect(cleanupStagedAttachments(app, 0, new Date(Date.now() + 1000))).toBe(1);
    expect(app.statement('SELECT * FROM attachments WHERE id = ?').get(staged.id)).toBeUndefined();
  });

  it('rejects bad ids, missing query params, bad CSRF and missing name; accepts non-octet bodies via fallback', async () => {
    const project = registerProject(app, { path: root, alias: 'p' }, { actor: 'owner' });
    const card = createCard(app, { projectId: project.id, title: 'T' }, { actor: 'owner' });
    const { server, cookie, csrf } = await build();
    // parseId: non-numeric and zero card ids
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/cards/abc/attachments',
          headers: { cookie: cookie() },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: '/api/v1/cards/0/attachments?projectId=1',
          headers: { cookie: cookie() },
        })
      ).statusCode,
    ).toBe(400);
    // parseQueryInt: missing and non-numeric projectId
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/attachments`,
          headers: { cookie: cookie() },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/attachments?projectId=x`,
          headers: { cookie: cookie() },
        })
      ).statusCode,
    ).toBe(400);
    // assertCsrf: bad token on DELETE
    expect(
      (
        await server.inject({
          method: 'DELETE',
          url: `/api/v1/cards/${card.id}/attachments/1?projectId=${project.id}`,
          headers: { cookie: cookie(), 'x-csrf-token': 'bogus' },
        })
      ).statusCode,
    ).toBe(403);
    const post = async (url: string, headers: Record<string, string>, payload: Buffer | object) =>
      await server.inject({ method: 'POST', url, headers, payload });
    // assertCsrf: missing header entirely (non-string path)
    expect(
      (
        await server.inject({
          method: 'DELETE',
          url: `/api/v1/cards/${card.id}/attachments/1?projectId=${project.id}`,
          headers: { cookie: cookie() },
        })
      ).statusCode,
    ).toBe(403);
    // empty name
    expect(
      (
        await post(
          `/api/v1/cards/${card.id}/attachments?projectId=${project.id}&name=`,
          { cookie: cookie(), 'x-csrf-token': csrf(), 'content-type': 'application/octet-stream' },
          Buffer.from('x'),
        )
      ).statusCode,
    ).toBe(400);
    // missing name

    expect(
      (
        await post(
          `/api/v1/cards/${card.id}/attachments?projectId=${project.id}`,
          { cookie: cookie(), 'x-csrf-token': csrf(), 'content-type': 'application/octet-stream' },
          Buffer.from('x'),
        )
      ).statusCode,
    ).toBe(400);
    // non-octet body falls back to UTF-8 string conversion
    const jsonBody = await post(
      `/api/v1/cards/${card.id}/attachments?projectId=${project.id}&name=note.txt`,
      { cookie: cookie(), 'x-csrf-token': csrf(), 'content-type': 'application/json' },
      { text: 'hello' },
    );
    expect(jsonBody.statusCode).toBe(201);
  });
  it('returns 401 when the session account credential is gone', async () => {
    const project = registerProject(app, { path: root, alias: 'p' }, { actor: 'owner' });
    const card = createCard(app, { projectId: project.id, title: 'T' }, { actor: 'owner' });
    const { server, cookie } = await build();
    // Remove only the credential row (no FK dependents) so the session
    // stays valid but loadCredentialByAccountId finds nothing.
    app
      .statement(
        "DELETE FROM credentials WHERE account_id = (SELECT id FROM accounts WHERE username = 'owner')",
      )
      .run();
    expect(
      (
        await server.inject({
          method: 'GET',
          url: `/api/v1/cards/${card.id}/attachments?projectId=${project.id}`,
          headers: { cookie: cookie() },
        })
      ).statusCode,
    ).toBe(401);
  });
});
