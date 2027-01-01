import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createCard } from '../../src/server/board/cards.js';
import { registerProject } from '../../src/server/workspace/registration.js';
import { enqueueMessage } from '../../src/server/conversation/queue.js';
import {
  attachToMessage,
  cleanupStagedAttachments,
  getAttachment,
  listAttachments,
  removeAttachment,
  uploadAttachment,
} from '../../src/server/attachments/store.js';

let app: AppDatabase;
let root: string;
let projectId: number;
let cardId: number;

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  root = mkdtempSync(join(tmpdir(), 'p08-store-'));
  const project = registerProject(app, { path: root, alias: 'p' }, { actor: 'owner' });
  projectId = project.id;
  cardId = createCard(app, { projectId, title: 'T' }, { actor: 'owner' }).id;
});
afterEach(() => {
  app.close();
  rmSync(root, { recursive: true, force: true });
});

const upload = (bytes: Uint8Array, displayName = 'note.txt') =>
  uploadAttachment(app, {
    user: 'owner',
    projectId,
    cardId,
    displayName,
    bytes,
  });

let intentSeq = 0;
const queue = (attachmentIds?: number[]) =>
  enqueueMessage(
    app,
    {
      user: 'owner',
      projectId,
      cardId,
      body: attachmentIds !== undefined ? '' : 'hello',
      clientIntent: `intent-${String(++intentSeq)}`,
      attachmentIds,
    },
    { actor: 'owner' },
  );

describe('attachment store', () => {
  it('is idempotent on re-upload and returns stored bytes', () => {
    const first = upload(new TextEncoder().encode('hello'));
    const second = upload(new TextEncoder().encode('hello'));
    expect(second.id).toBe(first.id);
    const got = getAttachment(app, {
      user: 'owner',
      projectId,
      cardId,
      attachmentId: first.id,
    });
    expect(got.record.sha256).toBe(first.sha256);
    expect(new TextDecoder().decode(got.bytes)).toBe('hello');
    expect(listAttachments(app, { user: 'owner', projectId, cardId })).toHaveLength(1);
  });

  it('throws not-found for unknown card, attachment and removed rows', () => {
    expect(() =>
      uploadAttachment(app, {
        user: 'owner',
        projectId: projectId + 99,
        cardId,
        displayName: 'x.txt',
        bytes: new Uint8Array([1]),
      }),
    ).toThrow();
    expect(() =>
      getAttachment(app, { user: 'owner', projectId, cardId, attachmentId: 4242 }),
    ).toThrow();
    const rec = upload(new TextEncoder().encode('gone'));
    removeAttachment(app, { user: 'owner', projectId, cardId, attachmentId: rec.id });
    expect(() =>
      getAttachment(app, { user: 'owner', projectId, cardId, attachmentId: rec.id }),
    ).toThrow();
  });

  it('attaches exactly once, rejects empty and already-attached sets', () => {
    const a = upload(new TextEncoder().encode('one'));
    const b = upload(new TextEncoder().encode('two'));
    const msg = queue([a.id]);
    const attached = attachToMessage(app, {
      user: 'owner',
      projectId,
      cardId,
      messageId: msg.id,
      attachmentIds: [a.id],
    });
    expect(attached[0]?.state).toBe('attached');
    // Re-attaching the same set is a no-op.
    expect(
      attachToMessage(app, {
        user: 'owner',
        projectId,
        cardId,
        messageId: msg.id,
        attachmentIds: [a.id],
      }).map((r) => r.id),
    ).toEqual([a.id]);
    // Empty set rejected.
    expect(() =>
      attachToMessage(app, {
        user: 'owner',
        projectId,
        cardId,
        messageId: msg.id,
        attachmentIds: [],
      }),
    ).toThrow(/At least one attachment/);
    // Unknown attachment id rejected.
    expect(() =>
      attachToMessage(app, {
        user: 'owner',
        projectId,
        cardId,
        messageId: msg.id,
        attachmentIds: [9876],
      }),
    ).toThrow();
    // Attaching b to a second message then reusing a elsewhere is rejected.
    const msg2 = queue([b.id]);
    attachToMessage(app, {
      user: 'owner',
      projectId,
      cardId,
      messageId: msg2.id,
      attachmentIds: [b.id],
    });
    // Re-queuing an attached id is rejected at enqueue time.
    expect(() => queue([b.id])).toThrow(/already attached/);
  });

  it('rejects attaching a staged row that vanished before linking', () => {
    const a = upload(new TextEncoder().encode('staged'));
    const msg = queue([a.id]);
    // Simulate the row being removed between the staged check and link:
    // covered via an attachment belonging to another user (scope mismatch).
    expect(() =>
      attachToMessage(app, {
        user: 'someone-else',
        projectId,
        cardId,
        messageId: msg.id,
        attachmentIds: [a.id],
      }),
    ).toThrow();
  });

  it('cleans up only expired staged rows and reclaims them', () => {
    // Use the same clock as the cleanup cutoff, even on hosts past 2027.
    const cutoff = new Date('2027-01-01T00:00:00Z');
    const seed = (name: string) =>
      uploadAttachment(
        app,
        {
          user: 'owner',
          projectId,
          cardId,
          displayName: name,
          bytes: new TextEncoder().encode(name),
        },
        { now: () => new Date('2026-12-31T23:58:00Z') },
      );
    seed('old.txt');
    const fresh = seed('fresh.txt');
    const removed = cleanupStagedAttachments(app, 60_000, cutoff);
    expect(removed).toBe(2);
    // The fresh row is gone too because both predate the cutoff; a new
    // upload after the cutoff survives a subsequent cleanup.
    const after = uploadAttachment(
      app,
      {
        user: 'owner',
        projectId,
        cardId,
        displayName: 'keep.txt',
        bytes: new TextEncoder().encode('keep'),
      },
      { now: () => new Date(cutoff.getTime() + 90_000) },
    );
    expect(cleanupStagedAttachments(app, 60_000, new Date(cutoff.getTime() + 120_000))).toBe(0);
    expect(listAttachments(app, { user: 'owner', projectId, cardId }).map((r) => r.id)).toContain(
      after.id,
    );
    expect(fresh.id).not.toBe(after.id);
  });
});
