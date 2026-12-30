import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';
import { resultDigest } from '../../src/server/routing/assistance.js';

const tip = (c: string) => c.padEnd(40, '0');
async function server() {
  const app = Fastify();
  await app.register(s3s4Routes, {
    stateDir: join(mkdtempSync(join(tmpdir(), 's3s4-')), 'state'),
    assistanceConfig: { assistanceEnabled: true },
    budgetReader: () => 1,
    provider: async (m) => `reviewed:${m.id}`,
    deliverToLocalWorker: async () => 'r1',
    verifyReceipt: (id, ctx) =>
      id === 'r1' && ctx.resultDigest === resultDigest(`reviewed:${ctx.handoffId}`),
  });
  await app.ready();
  return app;
}

describe('s3s4 routes', () => {
  it('previews and rejects a malformed push preview over HTTP', async () => {
    const app = await server();
    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/preview',
      payload: {
        preview: {
          kind: 'branch',
          repoId: 'r',
          worktreePath: '/wt',
          sourceBranch: 'main',
          targetBranch: 'x',
          expectedTip: tip('a'),
        },
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).shownBeforeExecution).toBe(true);
    const bad = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/preview',
      payload: {
        preview: {
          kind: 'push',
          repoId: 'r',
          worktreePath: '/wt',
          remoteId: 'o',
          sourceCommit: tip('b'),
          destinationRef: 'refs/heads/x',
          expectedRemoteTip: 'absent',
        },
      },
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });
  it('dispatches assistance through the gated entry point over HTTP', async () => {
    const app = await server();
    // Register a route grant via the service store is not exposed over HTTP;
    // dispatch without a grant must pause, not error.
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: {
        request: {
          id: 'h1',
          planSegment: 'seg1',
          preset: 'local-with-assistance',
          trigger: 'stall',
          destination: 'unknown',
          dataClasses: ['diagnosis'],
          budgetRemaining: 1,
          role: 'reviewer',
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ status: 'paused' });
    await app.close();
  });
});
