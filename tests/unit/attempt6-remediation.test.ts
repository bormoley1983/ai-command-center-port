import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
} from '../../src/server/git-permissions/service.js';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';
import { withStoreLock, StoreLockedError } from '../../src/server/store-lock.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
const pushPreview = {
  kind: 'push' as const,
  repoId: 'p1',
  worktreePath: '/caller-supplied',
  remoteId: 'origin',
  sourceCommit: tip('b'),
  destinationRef: 'refs/heads/feat',
  expectedRemoteTip: 'absent',
  pushUrlHash: hashRemoteUrl('https://x/r.git'),
};

describe('F1 repository registry', () => {
  it('canonicalizes worktree from the registry and rejects unknown repos', () => {
    const s = new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'a6-')), 's.json'), base, {
      resolve: (id) => (id === 'p1' ? { repoId: 'p1', worktreePath: '/trusted' } : undefined),
    });
    expect(s.preview(pushPreview).preview.worktreePath).toBe('/trusted');
    expect(() => s.preview({ ...pushPreview, repoId: 'nope' })).toThrow(/unknown repository/i);
  });
});

describe('F2 authoritative budget', () => {
  it('exhaustion during the provider wait blocks delivery', async () => {
    let budget = 1;
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a6-')), 'a.json'), {
      assistanceEnabled: true,
      budgetReader: () => budget,
    });
    s.registerRoute({
      destination: 'ext',
      role: 'reviewer',
      dataClasses: ['diagnosis'],
      triggers: ['stall'],
      localOnlyCeiling: false,
      maxRoundsPerSegment: 2,
    });
    const req: HandoffRequest = {
      id: 'h1',
      planSegment: 'seg',
      preset: 'local-with-assistance',
      trigger: 'stall',
      destination: 'ext',
      dataClasses: ['diagnosis'],
      budgetRemaining: 99,
      role: 'reviewer',
    };
    const delivered: string[] = [];
    const out = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          budget = 0;
          return 'res';
        },
        deliverToLocalWorker: async () => {
          delivered.push('delivered');
          return 'r1';
        },
        verifyReceipt: () => true,
        budgetReader: () => budget,
      },
      req,
    );
    expect(out.status).toBe('paused');
    expect(delivered).toEqual([]);
  });
});

describe('F3 request validation', () => {
  it('numeric truthy id never reaches audit', () => {
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a6-')), 'a.json'), {
      assistanceEnabled: true,
    });
    expect(() => s.decide({ id: 42 } as never)).toThrow(/string id/i);
    expect(s.audit()).toEqual([]);
  });
});

describe('F4 lock reclaim', () => {
  it('live-pid lock is never reclaimed by age; dead-pid lock is', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'a6-')), 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    const old = new Date(Date.now() - 300000);
    utimesSync(`${p}.lock`, old, old);
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 99999999, at: Date.now() }), 'utf8');
    expect(withStoreLock(p, () => 'reclaimed')).toBe('reclaimed');
  });
});

describe('F5 in-flight dispatch', () => {
  it('reconciliation is blocked while a push dispatch is in progress', () => {
    const s = new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'a6-')), 's.json'), base);
    const a = s.approve(s.preview(pushPreview), 'op');
    let reconcileError: Error | undefined;
    const reentrant: GitAdapter = {
      perform: () => {
        try {
          s.reconcilePushByObservation(a.preview.binding, {
            perform: () => {},
            observeRemoteTip: () => null,
          });
        } catch (e) {
          reconcileError = e as Error;
        }
        throw new Error('dispatch failed');
      },
      observeRemoteTip: () => null,
    };
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, reentrant)).toThrow(
      /uncertain/i,
    );
    expect(reconcileError?.message).toMatch(/in progress/i);
    // After termination the hold can be reconciled.
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        perform: () => {},
        observeRemoteTip: () => null,
        observeRemoteTipState: () => ({ kind: 'absent' }),
      }),
    ).toBe('not-pushed');
  });
});

describe('F6/F7 routes', () => {
  it('decide then dispatch consumes the pending handoff once; fallback uses outage state', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(mkdtempSync(join(tmpdir(), 'a6-')), 'st'),
      assistanceConfig: { assistanceEnabled: true },
      budgetReader: () => 1,
      provider: async () => 'res',
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: () => true,
    });
    await app.ready();
    // No grants: decide pauses; dispatch also pauses without spending anything.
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
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/routing/decide',
          payload: { request: req },
        })
      ).statusCode,
    ).toBe(200);
    const dispatched = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(dispatched.body)).toMatchObject({ status: 'paused' });
    const fb = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/fallback',
      payload: { destination: 'ext', elapsedMs: 999999, eligibleDestinations: ['ext'] },
    });
    expect(fb.statusCode).toBe(200);
    expect(JSON.parse(fb.body)).toEqual({ action: 'pause' });
    await app.close();
  });
});
