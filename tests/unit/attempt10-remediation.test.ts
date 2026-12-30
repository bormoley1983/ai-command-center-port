import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
function svc(extra: Record<string, unknown> = {}) {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'rt10-')), 's.json'), {
    assistanceEnabled: true,
    ...extra,
  } as never);
  s.registerRoute(grant);
  return s;
}
const verify = (id: string, ctx: { handoffId: string; resultDigest: string }) =>
  id === 'r1' && ctx.handoffId === 'h1' && ctx.resultDigest === resultDigest('result');

describe('atomic attempt reservation (P4/P5)', () => {
  it('proven-unsent failure pauses early without re-deciding, then retries after the deadline', async () => {
    const s = svc({ reviewerRetryDelaysMs: [300, 600, 900], reviewerFallbackAtMs: 1200 });
    let calls = 0;
    const deps = {
      assistance: s,
      provider: async () => {
        calls += 1;
        if (calls === 1) {
          const err = new Error('connection refused') as Error & { preDisclosure?: boolean };
          err.preDisclosure = true;
          throw err;
        }
        return 'result';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: verify,
    };
    const first = await dispatchAssistance(deps, req);
    expect(first).toMatchObject({ status: 'paused' });
    // Immediate repeat: schedule gate fires before decide, no round spent.
    const early = await dispatchAssistance(deps, req);
    expect(early).toMatchObject({ status: 'paused', reason: /not yet due/ });
    expect(calls).toBe(1);
    await new Promise((r) => setTimeout(r, 350));
    const retry = await dispatchAssistance(deps, req);
    expect(retry).toEqual({ status: 'dispatched', receiptId: 'r1' });
    expect(calls).toBe(2);
  });

  it('unmarked provider failure stays ambiguous until trusted reconciliation', async () => {
    const s = svc({ reviewerRetryDelaysMs: [300, 600, 900], reviewerFallbackAtMs: 1200 });
    let calls = 0;
    const deps = {
      assistance: s,
      provider: async () => {
        calls += 1;
        throw new Error('reply lost');
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: verify,
    };
    await dispatchAssistance(deps, req);
    // Controlled time: past the first delay the settled ambiguous
    // stage (not in-flight, not not-due) must surface.
    await new Promise((r) => setTimeout(r, 350));
    const retry = await dispatchAssistance(deps, req);
    expect(retry).toMatchObject({ status: 'paused', reason: /ambiguous/ });
    expect(calls).toBe(1);
    expect(s.releaseAmbiguousDispatch('h1')).toBe(true);
  });

  it('concurrent distinct IDs consume exactly one due slot', async () => {
    const s = svc({ reviewerRetryDelaysMs: [1000, 2000, 3000], reviewerFallbackAtMs: 4000 });
    s.recordOutage('ext-reviewer', Date.now() - 1500);
    let calls = 0;
    const makeDeps = () => ({
      assistance: s,
      provider: async () => {
        calls += 1;
        return 'result';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: (id: string) => id === 'r1',
    });
    const results = await Promise.all([
      dispatchAssistance(makeDeps(), req),
      dispatchAssistance(makeDeps(), { ...req, id: 'h2' }),
    ]);
    expect(results.filter((r) => r.status === 'dispatched')).toHaveLength(1);
    expect(calls).toBe(1);
  });

  it('exhausted window refuses dispatch to the failed destination', async () => {
    const s = svc({ reviewerRetryDelaysMs: [1, 2, 3], reviewerFallbackAtMs: 10 });
    s.recordOutage('ext-reviewer', Date.now() - 1000);
    s.recordRetry('ext-reviewer');
    s.recordRetry('ext-reviewer');
    s.recordRetry('ext-reviewer');
    let calls = 0;
    const result = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          calls += 1;
          return 'result';
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      },
      req,
    );
    expect(result).toMatchObject({ status: 'paused', reason: /fallback destination/ });
    expect(calls).toBe(0);
  });
});

describe('HTTP retry across restart (P5)', () => {
  it('pending HTTP dispatch pauses early, then succeeds after the deadline with a fresh server', async () => {
    const stateDir = join(mkdtempSync(join(tmpdir(), 'http10-')), 'st');
    const seed = new AssistanceService(join(stateDir, 'assistance.json'), {
      assistanceEnabled: true,
      reviewerRetryDelaysMs: [200, 400, 600],
      reviewerFallbackAtMs: 800,
    });
    seed.registerRoute(grant);
    let calls = 0;
    const build = async () => {
      const app = Fastify();
      await s3s4Routes(app, {
        stateDir,
        assistanceConfig: {
          assistanceEnabled: true,
          reviewerRetryDelaysMs: [200, 400, 600],
          reviewerFallbackAtMs: 800,
        },
        budgetReader: () => 5,
        provider: async () => {
          calls += 1;
          if (calls === 1) {
            const err = new Error('connection refused') as Error & { preDisclosure?: boolean };
            err.preDisclosure = true;
            throw err;
          }
          return 'result';
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      });
      await app.ready();
      return app;
    };
    const first = await build();
    const r1 = await first.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(r1.body)).toMatchObject({ status: 'paused' });
    const early = await first.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(early.body)).toMatchObject({
      status: 'paused',
      reason: /not yet due/,
    });
    await first.close();
    await new Promise((r) => setTimeout(r, 250));
    const restarted = await build();
    const retry = await restarted.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(JSON.parse(retry.body)).toEqual({ status: 'dispatched', receiptId: 'r1' });
    expect(calls).toBe(2);
    await restarted.close();
  });
});

describe('publication fencing and finalizing grace (P2/P3)', () => {
  const gitPolicy = {
    branch: 'per-operation' as const,
    commit: 'per-operation' as const,
    push: 'per-operation' as const,
  };
  const tip = (c: string) => c.padEnd(40, '0');
  const preview: GitPreview = {
    kind: 'push',
    repoId: '1',
    worktreePath: '/wt',
    remoteId: 'origin',
    sourceCommit: tip('a'),
    destinationRef: 'refs/heads/feature',
    pushUrlHash: 'h1',
    expectedRemoteTip: tip('b'),
  };
  function seedMarker(dir: string, overrides: Record<string, unknown>, graceMs?: number) {
    const path = join(dir, 's.json');
    const svc = new GitPermissionService(path, gitPolicy, undefined, {
      finalizationGraceMs: graceMs,
    });
    const shown = svc.preview(preview);
    const binding = shown.preview.binding;
    svc.approve(shown, 'actor');
    const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    state.activePushes = {
      [binding]: {
        attemptId: 'attempt-x',
        pid: 2147483647,
        stage: 'dispatching',
        sourceCommit: preview.sourceCommit,
        destinationRef: preview.destinationRef,
        pushUrlHash: preview.pushUrlHash,
        startedAt: Date.now(),
        ...overrides,
      },
    };
    state.uncertain = [
      {
        binding,
        destinationRef: preview.destinationRef,
        remoteId: preview.remoteId,
        pushUrlHash: preview.pushUrlHash,
        worktreePath: preview.worktreePath,
        repoId: preview.repoId,
        expectedRemoteTip: preview.expectedRemoteTip,
        sourceCommit: preview.sourceCommit,
        attemptId: 'attempt-x',
      },
    ];
    writeFileSync(path, JSON.stringify(state));
    return { svc, binding };
  }

  it('reconcile stays blocked while the publishing child is alive, even with a dead server', () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)'], {
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    try {
      const { svc, binding } = seedMarker(mkdtempSync(join(tmpdir(), 'gp10-')), {
        publicationPid: child.pid,
      });
      const adapter: GitAdapter = {
        perform: () => undefined,
        observeRemoteTip: () => preview.sourceCommit!,
      };
      expect(() => svc.reconcilePushByObservation(binding, adapter)).toThrow(/in progress/);
    } finally {
      child.kill();
    }
  });

  it('reconcile proceeds once a finalizing marker is past the grace period', () => {
    const { svc, binding } = seedMarker(
      mkdtempSync(join(tmpdir(), 'gp10-')),
      { stage: 'finalizing', pid: process.pid, finalizingSince: Date.now() - 5000 },
      50,
    );
    const adapter: GitAdapter = {
      perform: () => undefined,
      observeRemoteTip: () => preview.sourceCommit!,
    };
    expect(svc.reconcilePushByObservation(binding, adapter)).toBe('completed');
  });
  it('reconcile proceeds once a dispatching marker is past the grace period (retry exhaustion)', () => {
    const { svc, binding } = seedMarker(
      mkdtempSync(join(tmpdir(), 'gp12-')),
      { stage: 'dispatching', pid: process.pid, startedAt: Date.now() - 5000 },
      50,
    );
    const adapter: GitAdapter = {
      perform: () => undefined,
      observeRemoteTip: () => preview.sourceCommit!,
    };
    expect(svc.reconcilePushByObservation(binding, adapter)).toBe('completed');
  });
});
