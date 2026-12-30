import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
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
const grant2 = { ...grant, destination: 'ext-alt' };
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
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'rt8-')), 's.json'), {
    assistanceEnabled: true,
    ...(budgetReader ? { budgetReader } : {}),
  });
  s.registerRoute(grant);
  s.registerRoute(grant2);
  return s;
}
const verify = (id: string, ctx: { handoffId: string; resultDigest: string }) =>
  id === 'r1' && ctx.handoffId === 'h1' && ctx.resultDigest === resultDigest('result');

describe('store-lock stale claim recovery', () => {
  it('removes an abandoned claim past the grace window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk8-'));
    const path = join(dir, 's.json');
    const lock = `${path}.lock`;
    const claim = `${lock}.claim`;
    writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: 'dead' }));
    writeFileSync(
      claim,
      JSON.stringify({ pid: 2147483647, token: 'dead-claim', at: Date.now() - 10000 }),
    );
    const old = new Date(Date.now() - 10000);
    utimesSync(claim, old, old);
    let ran = false;
    withStoreLock(path, () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  it('a stray canonical claim file does not block reclaim of a dead lock (claims are advisory)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk8-'));
    const path = join(dir, 's.json');
    writeFileSync(`${path}.lock`, JSON.stringify({ pid: 2147483647, token: 'dead' }));
    writeFileSync(`${path}.lock.claim`, '');
    let ran = false;
    withStoreLock(path, () => {
      ran = true;
    });
    expect(ran).toBe(true);
  });

  it('non-contention errors from lock creation propagate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk8-'));
    // The lock path is a directory: openSync('wx') fails with EISDIR.
    const path = join(dir, 's.json');
    mkdirSync(`${path}.lock`);
    expect(() => withStoreLock(path, () => undefined)).toThrow();
  });
});

describe('push crash recovery', () => {
  const policy = {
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
  function crashMarker(dir: string) {
    const path = join(dir, 's.json');
    const svc = new GitPermissionService(path, policy);
    const shown = svc.preview(preview);
    const binding = shown.preview.binding;
    svc.approve(shown, 'actor');
    // Seed a crashed mid-flight marker: owner pid dead, hold retained.
    const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
    state.activePushes = {
      [binding]: {
        attemptId: 'crashed-attempt',
        pid: 2147483647,
        sourceCommit: preview.sourceCommit,
        destinationRef: preview.destinationRef,
        pushUrlHash: preview.pushUrlHash,
        startedAt: Date.now(),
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
        attemptId: 'crashed-attempt',
      },
    ];
    writeFileSync(path, JSON.stringify(state));
    return { svc, binding };
  }

  it('reconcile recovers a dead-owner activePushes marker and retains the hold', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp8-'));
    const { svc, binding } = crashMarker(dir);
    const observing: GitAdapter = {
      perform: () => undefined,
      observeRemoteTip: () => preview.sourceCommit!,
    };
    expect(svc.reconcilePushByObservation(binding, observing)).toBe('completed');
  });
});

describe('dispatch disclosure stages', () => {
  it('keeps the lease after disclosure so a delivery failure pauses retries', async () => {
    const s = svc();
    let providerCalls = 0;
    const deps = {
      assistance: s,
      provider: async () => {
        providerCalls += 1;
        return 'result';
      },
      deliverToLocalWorker: async () => {
        throw new Error('local worker down');
      },
      verifyReceipt: verify,
    };
    const first = await dispatchAssistance(deps, req);
    expect(first).toMatchObject({ status: 'paused' });
    const second = await dispatchAssistance(deps, req);
    expect(second).toMatchObject({ status: 'paused' });
    expect(providerCalls).toBe(1);
  });

  it('records outage and retry when the provider fails before disclosure', async () => {
    const s = svc();
    const result = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          throw new Error('provider down');
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      },
      req,
    );
    expect(result).toMatchObject({ status: 'paused' });
    // The provider failure recorded one retry, so the next retry waits
    // for the second delay (15000ms from the outage start).
    expect(s.nextReviewerActionFor('ext-reviewer', Date.now() + 16000)).toMatchObject({
      action: 'retry',
    });
  });
});

describe('pending scope exactness', () => {
  it('pendingMatches rejects changed preset, trigger, and data classes', () => {
    const s = svc();
    s.decide(req);
    expect(s.pendingMatches(req)).toBe(true);
    expect(s.pendingMatches({ ...req, preset: 'local-worker' })).toBe(false);
    expect(s.pendingMatches({ ...req, trigger: 'stall' })).toBe(false);
    expect(s.pendingMatches({ ...req, dataClasses: ['diagnosis', 'code'] })).toBe(false);
  });
});

describe('HTTP dispatch budget gate', () => {
  it('pauses with zero provider calls for an unknown segment or unavailable budget', async () => {
    const app = Fastify();
    let providerCalls = 0;
    await s3s4Routes(app, {
      stateDir: mkdtempSync(join(tmpdir(), 'http8-')),
      assistanceConfig: { assistanceEnabled: true },
      budgetReader: (segment) => (segment === 'seg1' ? 5 : undefined),
      provider: async () => {
        providerCalls += 1;
        return 'res';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: () => true,
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: { ...req, planSegment: 'unknown-segment' } },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ status: 'paused' });
    expect(providerCalls).toBe(0);
    await app.close();
  });
});

describe('reviewer retry accounting', () => {
  it('keyed by recorded retries; clearOutage resets; fallback excludes failed destination', () => {
    const s = svc();
    s.recordOutage('ext-reviewer', 0);
    expect(s.nextReviewerActionFor('ext-reviewer', 5000)).toEqual({ action: 'retry' });
    s.recordRetry('ext-reviewer');
    expect(s.nextReviewerActionFor('ext-reviewer', 5000)).toEqual({ action: 'pause' });
    s.recordRetry('ext-reviewer');
    s.recordRetry('ext-reviewer');
    expect(s.nextReviewerActionFor('ext-reviewer', 60000)).toEqual({
      action: 'fallback',
      destination: 'ext-alt',
    });
    s.clearOutage('ext-reviewer');
    s.recordOutage('ext-reviewer', 0);
    expect(s.nextReviewerActionFor('ext-reviewer', 5000)).toEqual({ action: 'retry' });
  });
});
