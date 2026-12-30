import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import {
  placeRetentionHold,
  previewRetentionSurfaces,
  recoverRetentionSurfaces,
  removeRetentionSurfaces,
  purgeRetentionTombstones,
  releaseRetentionHold,
} from '../../src/server/retention/surfaces.js';

const NOW_ISO = '2026-12-15T00:00:00.000Z';
const NOW = (): Date => new Date(NOW_ISO);
let app: AppDatabase;
let root: string;
let seq = 0;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'acc-surfaces-'));
  seq = 0;
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});
function newProject(): number {
  seq += 1;
  const dir = join(root, `p-${seq}`);
  mkdirSync(dir, { recursive: true });
  return registerProject(app, { path: dir, alias: `s-${seq}` }, { actor: 'test', now: NOW }).id;
}
function newCard(projectId: number): number {
  seq += 1;
  return Number(
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, ?, 'todo', ?, ?)",
      )
      .run(projectId, `card-${seq}`, NOW_ISO, NOW_ISO).lastInsertRowid,
  );
}
function seed(projectId: number, cardId: number): void {
  seq += 1;
  app
    .statement(
      "INSERT INTO conversation_entries (card_id, project_id, seq, kind, body, client_intent, created_at) VALUES (?, ?, 1, 'user', 'hello', ?, ?)",
    )
    .run(cardId, projectId, `intent-${seq}`, NOW_ISO);
  app
    .statement(
      "INSERT INTO conversation_queued_messages (user, card_id, project_id, seq, body, delivery_kind, status, client_intent, created_at) VALUES ('alice', ?, ?, 1, 'queued text', 'queued', 'delivered', ?, ?)",
    )
    .run(cardId, projectId, `q-${seq}`, NOW_ISO);
  app
    .statement(
      "INSERT INTO conversation_queued_messages (user, card_id, project_id, seq, body, delivery_kind, status, client_intent, created_at) VALUES ('alice', ?, ?, 2, 'live text', 'queued', 'claimed', ?, ?)",
    )
    .run(cardId, projectId, `q2-${seq}`, NOW_ISO);
  app
    .statement(
      "INSERT INTO conversation_drafts (user, project_id, card_id, purpose, body, revision, updated_at) VALUES ('alice', ?, ?, 'compose', 'private draft', 1, ?)",
    )
    .run(projectId, cardId, NOW_ISO);
  const attId = Number(
    app
      .statement(
        "INSERT INTO attachments (user, project_id, card_id, display_name, media_type, kind, size, sha256, bytes, state, created_at) VALUES ('alice', ?, ?, 'note.txt', 'text/plain', 'text', 4, 'abc', ?, 'staged', ?)",
      )
      .run(projectId, cardId, Buffer.from('data'), NOW_ISO).lastInsertRowid,
  );
  app
    .statement(
      "INSERT INTO attachments (user, project_id, card_id, display_name, media_type, kind, size, sha256, bytes, state, created_at) VALUES ('alice', ?, ?, 'other.txt', 'text/plain', 'text', 4, 'def', ?, 'attached', ?)",
    )
    .run(projectId, cardId, Buffer.from('data'), NOW_ISO);
  expect(attId).toBeGreaterThan(0);
}

describe('R2 retention surfaces', () => {
  it('previews messages, queued, drafts and attachments with holds/exclusions and a bound token', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    const preview = previewRetentionSurfaces(app, pid, NOW);
    expect(preview.affected.conversation_entries).toBe(1);
    expect(preview.affected.conversation_queued_messages).toBe(1);
    expect(preview.excluded.map((e) => e.category)).toContain('live_queued_messages');
    expect(preview.affected.attachments).toBe(1); // staged only, attached excluded
    expect(preview.affected.attachment_links).toBe(0);
    expect(preview.drafts.privateDrafts).toBe(1);
    expect(preview.drafts.included).toBe(false);
    expect(preview.token).toContain(':');
    expect(app.statement('SELECT COUNT(*) c FROM conversation_entries').get()).toEqual({ c: 1 });
  });

  it('removes recoverably, recovers, and permanent deletion is a separate purge', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    const preview = previewRetentionSurfaces(app, pid, NOW);
    const result = removeRetentionSurfaces(app, pid, preview.token, { actor: 'test', now: NOW });
    expect(result.removed.conversation_entries).toBe(1);
    expect(app.statement('SELECT COUNT(*) c FROM conversation_entries').get()).toEqual({ c: 0 });
    expect(app.statement('SELECT COUNT(*) c FROM conversation_drafts').get()).toEqual({ c: 1 }); // drafts kept
    const recovered = recoverRetentionSurfaces(app, pid, result.batchId, {
      actor: 'test',
      now: NOW,
    });
    expect(recovered.restored.conversation_entries).toBe(1);
    expect(app.statement('SELECT COUNT(*) c FROM conversation_entries').get()).toEqual({ c: 1 });
    const preview2 = previewRetentionSurfaces(app, pid, NOW);
    const result2 = removeRetentionSurfaces(app, pid, preview2.token, { actor: 'test', now: NOW });
    const purged = purgeRetentionTombstones(app, pid, { actor: 'test', now: NOW, permanent: true });
    expect(purged.purged).toBeGreaterThan(0);
    expect(() =>
      recoverRetentionSurfaces(app, pid, result2.batchId, { actor: 'test', now: NOW }),
    ).toThrow();
  });

  it('holds block removal and release restores it; stale token rejected', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    const hold = placeRetentionHold(app, pid, 'conversation_entries', { actor: 'test', now: NOW });
    const preview = previewRetentionSurfaces(app, pid, NOW);
    expect(preview.held).toContain('conversation_entries');
    expect(() =>
      removeRetentionSurfaces(app, pid, preview.token, { actor: 'test', now: NOW }),
    ).toThrow(/hold/i);
    releaseRetentionHold(app, pid, hold.id, { actor: 'test', now: NOW });
    const preview2 = previewRetentionSurfaces(app, pid, NOW);
    expect(preview2.held).toEqual([]);
    // tamper: insert another entry -> token stale
    seq += 1;
    app
      .statement(
        "INSERT INTO conversation_entries (card_id, project_id, seq, kind, body, client_intent, created_at) VALUES (?, ?, 2, 'user', 'new', ?, ?)",
      )
      .run(card, pid, `extra-${seq}`, NOW_ISO);
    expect(() =>
      removeRetentionSurfaces(app, pid, preview2.token, { actor: 'test', now: NOW }),
    ).toThrow(/stale/i);
  });

  it('guards: invalid surface, double release, unknown batch, non-permanent purge, expired/malformed tokens', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    expect(() => placeRetentionHold(app, pid, 'nope', { actor: 'test', now: NOW })).toThrow(
      /Invalid/,
    );
    const hold = placeRetentionHold(app, pid, 'attachments', { actor: 'test', now: NOW });
    releaseRetentionHold(app, pid, hold.id, { actor: 'test', now: NOW });
    expect(() => releaseRetentionHold(app, pid, hold.id, { actor: 'test', now: NOW })).toThrow(
      /404|not found/i,
    );
    expect(() =>
      recoverRetentionSurfaces(app, pid, 'missing-batch', { actor: 'test', now: NOW }),
    ).toThrow();
    expect(
      purgeRetentionTombstones(app, pid, { actor: 'test', now: NOW, permanent: false }),
    ).toEqual({ projectId: pid, purged: 0 });
    const preview = previewRetentionSurfaces(app, pid, NOW);
    expect(() =>
      removeRetentionSurfaces(app, pid, 'bad-token', { actor: 'test', now: NOW }),
    ).toThrow(/Malformed/);
    expect(() =>
      removeRetentionSurfaces(app, pid, preview.token, {
        actor: 'test',
        now: () => new Date('2027-01-01T00:00:00.000Z'),
      }),
    ).toThrow(/expired/i);
    expect(() => previewRetentionSurfaces(app, 99999, NOW)).toThrow();
    const futurePreview = previewRetentionSurfaces(
      app,
      pid,
      () => new Date('2026-12-16T00:00:00.000Z'),
    );
    expect(() =>
      removeRetentionSurfaces(app, pid, futurePreview.token, { actor: 'test', now: NOW }),
    ).toThrow(/future/i);
  });

  it('recovers attachment bytes byte-for-byte (BLOB round-trip)', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    const preview = previewRetentionSurfaces(app, pid, NOW);
    const result = removeRetentionSurfaces(app, pid, preview.token, { actor: 'test', now: NOW });
    expect(result.removed.attachments).toBe(1);
    const recovered = recoverRetentionSurfaces(app, pid, result.batchId, {
      actor: 'test',
      now: NOW,
    });
    expect(recovered.restored.attachments).toBe(1);
    const row = app.statement('SELECT bytes FROM attachments WHERE sha256 = ?').get('abc') as {
      bytes: Buffer;
    };
    expect(Buffer.from(row.bytes).toString()).toBe('data');
  });

  it('removing a delivered message detaches its attached attachment link instead of failing on FK', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    const qid = Number(
      (
        app
          .statement("SELECT id FROM conversation_queued_messages WHERE status = 'delivered'")
          .get() as { id: number }
      ).id,
    );
    const attId = Number(
      (app.statement("SELECT id FROM attachments WHERE sha256 = 'def'").get() as { id: number }).id,
    );
    app
      .statement(
        'INSERT INTO attachment_links (attachment_id, message_id, attached_at) VALUES (?, ?, ?)',
      )
      .run(attId, qid, NOW_ISO);
    const preview = previewRetentionSurfaces(app, pid, NOW);
    expect(preview.affected.attachment_links).toBe(1);
    const result = removeRetentionSurfaces(app, pid, preview.token, { actor: 'test', now: NOW });
    expect(result.removed.attachment_links).toBe(1);
    expect(app.statement('SELECT COUNT(*) c FROM attachment_links').get()).toEqual({ c: 0 });
    // attached bytes survive; only the link to the removed message was dropped
    expect(app.statement("SELECT COUNT(*) c FROM attachments WHERE sha256 = 'def'").get()).toEqual({
      c: 1,
    });
  });

  it('hold release is scoped to the owning project', () => {
    const pid = newProject();
    const other = newProject();
    const hold = placeRetentionHold(app, pid, 'attachments', { actor: 'test', now: NOW });
    expect(() => releaseRetentionHold(app, other, hold.id, { actor: 'test', now: NOW })).toThrow();
    expect(previewRetentionSurfaces(app, pid, NOW).held).toContain('attachments');
    releaseRetentionHold(app, pid, hold.id, { actor: 'test', now: NOW });
    expect(previewRetentionSurfaces(app, pid, NOW).held).toEqual([]);
  });

  it('includePrivateDrafts removes drafts separately from archive scope', () => {
    const pid = newProject();
    const card = newCard(pid);
    seed(pid, card);
    const preview = previewRetentionSurfaces(app, pid, NOW, { includePrivateDrafts: true });
    expect(preview.drafts.included).toBe(true);
    const result = removeRetentionSurfaces(app, pid, preview.token, {
      actor: 'test',
      now: NOW,
      includePrivateDrafts: true,
    });
    expect(result.removed.conversation_drafts).toBe(1);
    expect(app.statement('SELECT COUNT(*) c FROM conversation_drafts').get()).toEqual({ c: 0 });
  });
});
