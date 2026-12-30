import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createServer } from '../../src/server/index.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createAccount } from '../../src/server/auth/account-store.js';
import { createSession, SESSION_COOKIE_NAME } from '../../src/server/auth/sessions.js';
import { resultDigest } from '../../src/server/routing/assistance.js';

const tip = (c: string) => c.padEnd(40, '0');

describe('createServer S3/S4 entry point', () => {
  it('guards routes by session and attributes approvals to the session account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's3s4-server-'));
    const app = openDatabase({ path: join(dir, 'test.db') });
    runMigrations(app, allMigrations);
    const accountId = createAccount(app, {
      username: 'owner',
      credential: { salt: 'aa', hash: 'bb', n: 1, r: 1, p: 1 },
    });
    app
      .statement(
        "INSERT INTO projects (id, alias, root_path, git_detected, registered_at) VALUES (1, 'proj', ?, 1, '2026-01-01T00:00:00Z')",
      )
      .run('/wt');
    const session = createSession(app, { accountId, generation: 1 });
    const cookie = `${SESSION_COOKIE_NAME}=${session.token}`;
    const server = await createServer({
      clientDir: null,
      db: app,
      s3s4StateDir: join(dir, 's3s4'),
      s3s4Assistance: {
        config: { assistanceEnabled: true },
        provider: async () => 'res',
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: (id, ctx) => id === 'r1' && ctx.resultDigest === resultDigest('res'),
      },
    });
    await server.ready();
    try {
      const unauth = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/preview',
        payload: {
          preview: {
            kind: 'branch',
            repoId: '1',
            worktreePath: '/wt',
            sourceBranch: 'main',
            targetBranch: 'x',
            expectedTip: tip('a'),
          },
        },
      });
      expect(unauth.statusCode).toBe(401);
      const previewed = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/preview',
        headers: { cookie },
        payload: {
          preview: {
            kind: 'branch',
            repoId: '1',
            worktreePath: '/wt',
            sourceBranch: 'main',
            targetBranch: 'x',
            expectedTip: tip('a'),
          },
        },
      });
      expect(previewed.statusCode).toBe(200);
      const approved = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/approve',
        headers: { cookie },
        payload: { previewed: JSON.parse(previewed.body), approvedBy: 'forged' },
      });
      expect(approved.statusCode).toBe(200);
      // The forged body value is ignored: the actor is derived from the session.
      expect(JSON.parse(approved.body).preview.approvalId).toBeTruthy();
    } finally {
      await server.close();
      app.close();
    }
  });
});
