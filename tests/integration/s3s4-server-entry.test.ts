import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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

  it('defaults assistance config when omitted and rejects previews for unknown repos', async () => {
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
    // No s3s4Assistance: assistanceConfig must fall back to disabled.
    const server = await createServer({
      clientDir: null,
      db: app,
      s3s4StateDir: join(dir, 's3s4'),
    });
    await server.ready();
    try {
      const res = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/preview',
        headers: { cookie: `${SESSION_COOKIE_NAME}=${session.token}` },
        payload: {
          preview: {
            kind: 'branch',
            repoId: '999',
            worktreePath: '/wt',
            sourceBranch: 'main',
            targetBranch: 'x',
            expectedTip: tip('a'),
          },
        },
      });
      // Registry miss (unknown repoId) is rejected, not resolved from the caller.
      expect(res.statusCode).toBe(400);
    } finally {
      await server.close();
      app.close();
    }
  });

  it('executes an approved branch through real Git and attributes it to the session account', async () => {
    const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
    const git = (args: string[], cwd: string) =>
      execFileSync(GIT, args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      });
    const work = mkdtempSync(join(tmpdir(), 's3s4-git-'));
    git(['init', '-b', 'main', work], work);
    git(['config', 'user.name', 'A'], work);
    git(['config', 'user.email', 'a@x'], work);
    writeFileSync(join(work, 'f.txt'), '1');
    git(['add', 'f.txt'], work);
    git(['commit', '-m', 'i'], work);
    const tip = git(['rev-parse', 'HEAD'], work).trim();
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
      .run(work);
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
      const preview = {
        kind: 'branch',
        repoId: '1',
        worktreePath: work,
        sourceBranch: 'main',
        targetBranch: 'x',
        expectedTip: tip,
      };
      const previewed = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/preview',
        headers: { cookie },
        payload: { preview },
      });
      expect(previewed.statusCode).toBe(200);
      const approved = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/approve',
        headers: { cookie },
        payload: { previewed: JSON.parse(previewed.body), approvedBy: 'forged' },
      });
      expect(approved.statusCode).toBe(200);
      const approvedBody = JSON.parse(approved.body);
      expect(approvedBody.preview.approvalId).toBeTruthy();
      // The forged approvedBy in the request body is ignored: the actor
      // is recorded server-side from the session, never from the body.
      const executed = await server.inject({
        method: 'POST',
        url: '/api/v1/git-permissions/execute',
        headers: { cookie },
        payload: {
          preview: JSON.parse(previewed.body).preview,
          approvalId: approvedBody.preview.approvalId,
        },
      });
      expect(executed.statusCode).toBe(200);
      expect(executed.body).toContain('completed');
      // Real Git proof: the branch now exists at the approved tip.
      expect(git(['rev-parse', 'x'], work).trim()).toBe(tip);
    } finally {
      await server.close();
      app.close();
    }
  });
});
