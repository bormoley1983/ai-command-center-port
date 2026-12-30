import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { AssistanceService } from '../../src/server/routing/assistance.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';

const req = {
  id: 'h1',
  planSegment: 'seg',
  preset: 'local-with-assistance',
  trigger: 'stall',
  destination: 'ext',
  dataClasses: ['diagnosis'],
  budgetRemaining: 1,
  role: 'reviewer',
};

describe('s3s4 routes: decide-then-dispatch and missing fields', () => {
  it('reuses a pending handoff on dispatch and rejects missing fields', async () => {
    const stateDir = join(mkdtempSync(join(tmpdir(), 'a6r-')), 'st');
    const seed = new AssistanceService(join(stateDir, 'assistance.json'), {
      assistanceEnabled: true,
    });
    seed.registerRoute({
      destination: 'ext',
      role: 'reviewer',
      dataClasses: ['diagnosis'],
      triggers: ['stall'],
      localOnlyCeiling: false,
      maxRoundsPerSegment: 2,
    });
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir,
      assistanceConfig: { assistanceEnabled: true },
      budgetReader: () => 1,
      provider: async () => 'res',
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: () => true,
    });
    await app.ready();
    const decided = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/decide',
      payload: { request: req },
    });
    expect(JSON.parse(decided.body).decision).toBe('approved');
    const dispatched = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(dispatched.body)).toEqual({ status: 'dispatched', receiptId: 'r1' });
    const reconcile = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/reconcile',
      payload: {},
    });
    expect(reconcile.statusCode).toBe(409);
    const fallback = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/fallback',
      payload: {},
    });
    expect(fallback.statusCode).toBe(400);
    await app.close();
  });
  it('dispatch without a provider is 503', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, { stateDir: join(mkdtempSync(join(tmpdir(), 'a6r-')), 'st') });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});
