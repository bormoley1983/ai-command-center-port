import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  AssistanceService,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';
import {
  GitPermissionService,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import { StoreLockedError, withStoreLock } from '../../src/server/store-lock.js';

const grant = {
  destination: 'ext-reviewer',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['repeated-check', 'stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 2,
  evidenceIds: ['ev1', 'ev2'],
};
const req: HandoffRequest = {
  id: 'h1',
  planSegment: 'seg1',
  preset: 'local-with-assistance',
  trigger: 'repeated-check',
  destination: 'ext-reviewer',
  dataClasses: ['diagnosis'],
  budgetRemaining: 1,
  role: 'reviewer',
  evidence: ['ev1'],
};
function svc(budgetReader?: (planSegment: string) => number | undefined) {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'rt9-')), 's.json'), {
    assistanceEnabled: true,
    ...(budgetReader ? { budgetReader } : {}),
  });
  s.registerRoute(grant);
  return s;
}
const verify = (id: string, ctx: { handoffId: string; resultDigest: string }) =>
  id === 'r1' && ctx.handoffId === 'h1' && ctx.resultDigest === resultDigest('result');

describe('sending-stage ambiguity (F1)', () => {
  it('provider failure after sending keeps the lease; HTTP retry does not re-disclose', async () => {
    const stateDir = join(mkdtempSync(join(tmpdir(), 'http9-')), 'st');
    const seed = new AssistanceService(join(stateDir, 'assistance.json'), {
      assistanceEnabled: true,
    });
    seed.registerRoute(grant);
    const app = Fastify();
    let providerCalls = 0;
    await s3s4Routes(app, {
      stateDir,
      assistanceConfig: { assistanceEnabled: true },
      budgetReader: () => 5,
      provider: async () => {
        providerCalls += 1;
        throw new Error('provider reply lost');
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: () => true,
    });
    await app.ready();
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(first.body)).toMatchObject({ status: 'paused' });
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(second.body)).toMatchObject({ status: 'paused' });
    expect(providerCalls).toBe(1);
    await app.close();
  });

  it('dead-owner sending lease is not reclaimable', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'rt9-')), 's.json');
    const s = new AssistanceService(path, { assistanceEnabled: true });
    const lease = s.claimDispatch('h1');
    expect(lease).toBeTruthy();
    s.markDispatchSending('h1', lease!);
    // Simulate the owner dying mid-call: sending is ambiguous either way.
    const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    state.dispatchLeases['h1'].pid = 2147483647;
    writeFileSync(path, JSON.stringify(state));
    expect(s.claimDispatch('h1')).toBeNull();
  });
});

describe('budget authorization for decide and dispatch (F2)', () => {
  it('enabled server without a budget reader rejects decide and dispatch with no provider calls', async () => {
    const app = Fastify();
    let providerCalls = 0;
    await s3s4Routes(app, {
      stateDir: mkdtempSync(join(tmpdir(), 'http9-')),
      assistanceConfig: { assistanceEnabled: true },
      provider: async () => {
        providerCalls += 1;
        return 'res';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: () => true,
    });
    await app.ready();
    const decide = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/decide',
      payload: { request: req },
    });
    expect(decide.statusCode).toBe(409);
    const dispatch = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(dispatch.statusCode).toBe(409);
    expect(providerCalls).toBe(0);
    await app.close();
  });
});

describe('outage scheduling from first failure (F5)', () => {
  it('first failure anchors the outage; provider failure does not skip the 5s retry', async () => {
    const s = svc();
    const deps = {
      assistance: s,
      provider: async () => {
        throw new Error('provider down');
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: verify,
    };
    const first = await dispatchAssistance(deps, req);
    expect(first).toMatchObject({ status: 'paused' });
    // Immediate repeat: not yet due (5s from first failure).
    const early = await dispatchAssistance(deps, req);
    expect(early).toMatchObject({ status: 'paused', reason: /not yet due/ });
    expect(s.nextReviewerActionFor('ext-reviewer', Date.now() + 1000)).toEqual({
      action: 'pause',
    });
  });

  it('success clears the outage and a second cycle starts fresh', async () => {
    const s = svc();
    s.recordOutage('ext-reviewer', 1000);
    s.recordRetry('ext-reviewer');
    s.clearOutage('ext-reviewer');
    expect(s.nextReviewerActionFor('ext-reviewer', 60000)).toEqual({ action: 'pause' });
    const result = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => 'result',
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      },
      req,
    );
    expect(result).toEqual({ status: 'dispatched', receiptId: 'r1' });
  });

  it('fallback excludes non-reviewer grants', () => {
    const s = svc();
    s.registerRoute({
      ...grant,
      destination: 'ext-worker',
      role: 'worker',
    });
    s.recordOutage('ext-reviewer', 0);
    s.recordRetry('ext-reviewer');
    s.recordRetry('ext-reviewer');
    s.recordRetry('ext-reviewer');
    expect(s.nextReviewerActionFor('ext-reviewer', 60000)).toEqual({ action: 'pause' });
  });
});

const gitPolicy = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
const gitTip = (c: string) => c.padEnd(40, '0');
const gitPreview: GitPreview = {
  kind: 'push',
  repoId: '1',
  worktreePath: '/wt',
  remoteId: 'origin',
  sourceCommit: gitTip('a'),
  destinationRef: 'refs/heads/feature',
  pushUrlHash: 'h1',
  expectedRemoteTip: gitTip('b'),
};
function seedCrash(dir: string, stage?: string) {
  const path = join(dir, 's.json');
  const svc = new GitPermissionService(path, gitPolicy);
  const shown = svc.preview(gitPreview);
  const binding = shown.preview.binding;
  svc.approve(shown, 'actor');
  const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
  state.activePushes = {
    [binding]: {
      attemptId: 'crashed-attempt',
      pid: 2147483647,
      stage: stage ?? 'dispatching',
      sourceCommit: gitPreview.sourceCommit,
      destinationRef: gitPreview.destinationRef,
      pushUrlHash: gitPreview.pushUrlHash,
      startedAt: Date.now(),
    },
  };
  state.uncertain = [
    {
      binding,
      destinationRef: gitPreview.destinationRef,
      remoteId: gitPreview.remoteId,
      pushUrlHash: gitPreview.pushUrlHash,
      worktreePath: gitPreview.worktreePath,
      repoId: gitPreview.repoId,
      expectedRemoteTip: gitPreview.expectedRemoteTip,
      sourceCommit: gitPreview.sourceCommit,
      attemptId: 'crashed-attempt',
    },
  ];
  writeFileSync(path, JSON.stringify(state));
  return { svc, binding, path };
}

describe('push finalization recovery (F4)', () => {
  it('execute passes the dead-owner check and is then fenced by the retained hold', () => {
    const { svc } = seedCrash(mkdtempSync(join(tmpdir(), 'gp9-')));
    const approved = svc.approve(svc.preview(gitPreview), 'actor');
    const adapter: GitAdapter = {
      perform: () => undefined,
      observeRemoteTip: () => gitPreview.sourceCommit!,
    };
    expect(() =>
      svc.execute(gitPreview, { approvalId: approved.preview.approvalId }, adapter),
    ).toThrow(/uncertain push must be reconciled/);
  });

  it('pre-dispatch failure clears ownership and hold atomically', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp9-'));
    const svc = new GitPermissionService(join(dir, 's.json'), gitPolicy);
    const approved = svc.approve(svc.preview(gitPreview), 'actor');
    const adapter: GitAdapter = {
      perform: () => {
        const err = new Error('pre-dispatch') as Error & { preDispatch?: boolean };
        err.preDispatch = true;
        throw err;
      },
      observeRemoteTip: () => null,
    };
    expect(() =>
      svc.execute(gitPreview, { approvalId: approved.preview.approvalId }, adapter),
    ).toThrow('pre-dispatch');
    const state = JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')) as Record<string, any>;
    expect(state.activePushes).toEqual({});
    expect(state.uncertain).toEqual([]);
  });

  it('finalization retries when the store lock is briefly held', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp9-'));
    const path = join(dir, 's.json');
    const svc = new GitPermissionService(path, gitPolicy);
    const approved = svc.approve(svc.preview(gitPreview), 'actor');
    const adapter: GitAdapter = {
      perform: () => {
        // A child process holds the state lock briefly; finalization
        // must retry, not strand. (Atomics.wait blocks this thread, so
        // the release cannot come from a timer here.)
        const child = spawn(
          process.execPath,
          [
            '-e',
            `const fs=require('node:fs');const fd=fs.openSync(${JSON.stringify(`${path}.lock`)},'wx');fs.writeFileSync(fd,JSON.stringify({pid:process.pid,token:'holder'}));fs.closeSync(fd);setTimeout(()=>{try{fs.unlinkSync(${JSON.stringify(`${path}.lock`)});}catch{}},300);`,
          ],
          { stdio: 'ignore', detached: true },
        );
        child.unref();
      },
      observeRemoteTip: () => gitPreview.sourceCommit!,
    };
    expect(
      svc.execute(gitPreview, { approvalId: approved.preview.approvalId }, adapter),
    ).toMatchObject({
      status: 'completed',
    });
  });

  it('reconcile rejects a stale attempt id and a missing hold', () => {
    const { svc, binding } = seedCrash(mkdtempSync(join(tmpdir(), 'gp9-')));
    const adapter: GitAdapter = {
      perform: () => undefined,
      observeRemoteTip: () => gitPreview.sourceCommit!,
    };
    expect(() => svc.reconcilePushByObservation(binding, adapter, 'wrong-id')).toThrow(/stale/);
    expect(() => svc.reconcilePushByObservation('no-such-binding', adapter)).toThrow(
      /no uncertain push/,
    );
  });

  it('reconcile completes a finalizing-stage dead-owner marker', () => {
    const { svc, binding } = seedCrash(mkdtempSync(join(tmpdir(), 'gp9-')), 'finalizing');
    const adapter: GitAdapter = {
      perform: () => undefined,
      observeRemoteTip: () => gitPreview.sourceCommit!,
    };
    expect(svc.reconcilePushByObservation(binding, adapter)).toBe('completed');
  });
});

describe('store-lock claim ownership (F3)', () => {
  it('a live owner lock throws StoreLockedError immediately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk9-'));
    const path = join(dir, 's.json');
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: process.pid, token: 'live' }));
    expect(() => withStoreLock(path, () => undefined)).toThrow(StoreLockedError);
  });

  it('a claim path that is a directory propagates the non-contention error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk9-'));
    const path = join(dir, 's.json');
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: 2147483647, token: 'dead' }));
    mkdirSync(`${path}.lock.claim`);
    expect(() => withStoreLock(path, () => undefined)).toThrow();
  });

  it('a live reclaimer claim is not stolen by age', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk9-'));
    const path = join(dir, 's.json');
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: 2147483647, token: 'dead' }));
    writeFileSync(
      `${path}.lock.claim`,
      JSON.stringify({ pid: process.pid, token: 'live', at: Date.now() }),
    );
    // The live claim blocks reclaim; bounded attempts end in StoreLockedError.
    expect(() => withStoreLock(path, () => undefined)).toThrow();
  });
});
