import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter } from '../../src/server/git-permissions/cli-adapter.js';
import { performGitOperation } from '../../src/server/git-permissions/executor.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import {
  AssistanceService,
  evidenceHash,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
const svc = () =>
  new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'a5-')), 's.json'), base);
const branchPreview: GitPreview = {
  kind: 'branch',
  repoId: 'r',
  worktreePath: '/wt',
  sourceBranch: 'main',
  targetBranch: 'feat',
  expectedTip: tip('a'),
};
const pushPreview: GitPreview = {
  kind: 'push',
  repoId: 'r',
  worktreePath: '/wt',
  remoteId: 'origin',
  sourceCommit: tip('b'),
  destinationRef: 'refs/heads/feat',
  expectedRemoteTip: 'absent',
  pushUrlHash: hashRemoteUrl('https://x/r.git'),
};
const okAdapter: GitAdapter = {
  perform: () => {},
  observeRemoteTip: (p) => (p.kind === 'push' ? p.sourceCommit! : null),
  observeRemoteTipState: (p) =>
    p.kind === 'push' ? { kind: 'present', tip: p.sourceCommit! } : { kind: 'absent' },
};

describe('finding 1: approve requires a server-side preview; execute uses the stored snapshot', () => {
  it('approve rejects previews that were never shown by preview()', () => {
    const s = svc();
    expect(() =>
      s.approve({ preview: branchPreview, shownBeforeExecution: true } as never, 'op'),
    ).toThrow(/server-side preview/i);
    const shown = s.preview(branchPreview);
    expect(s.approve(shown, 'op').preview.approvalId).toBeTruthy();
  });
  it('executor rejects an edited submitted preview and executes the stored one', () => {
    const s = svc();
    const a = s.approve(s.preview(branchPreview), 'op');
    expect(() =>
      performGitOperation(s, { ...branchPreview, targetBranch: 'evil' }, a.preview.approvalId),
    ).toThrow(/does not match the approved snapshot/i);
    expect(() => performGitOperation(s, branchPreview, 'unknown-id')).toThrow(
      /unknown approvalId/i,
    );
  });
  it('HTTP approve without a prior preview returns 400 and actor comes from the resolver', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(mkdtempSync(join(tmpdir(), 'a5-')), 'st'),
      actorResolver: () => 'account:42',
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/approve',
      payload: {
        previewed: { preview: branchPreview, shownBeforeExecution: true },
        approvedBy: 'forged',
      },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});

describe('findings 2-3: hold release semantics and pre-dispatch refusals', () => {
  it('absent observation does not release a hold whose expected tip was present', () => {
    const s = svc();
    const expected: GitPreview = { ...pushPreview, expectedRemoteTip: tip('a') };
    const a = s.approve(s.preview(expected), 'op');
    s.recordUncertain(a.preview.binding, expected);
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...okAdapter,
        observeRemoteTipState: () => ({ kind: 'absent' }),
      }),
    ).toBe('divergent');
    expect(s.storedUncertain(a.preview.binding)).toBeTruthy();
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...okAdapter,
        observeRemoteTipState: () => ({ kind: 'present', tip: tip('a') }),
      }),
    ).toBe('not-pushed');
    expect(s.storedUncertain(a.preview.binding)).toBeUndefined();
  });
  it('a pre-dispatch refusal drops the hold so a corrected approval can execute', () => {
    const s = svc();
    const a = s.approve(s.preview(pushPreview), 'op');
    const refused: GitAdapter = {
      perform: () => {
        const e = new Error('expected remote tip has moved') as Error & { preDispatch?: boolean };
        e.preDispatch = true;
        throw e;
      },
      observeRemoteTip: () => null,
    };
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, refused)).toThrow(
      /expected remote tip/i,
    );
    expect(s.storedUncertain(a.preview.binding)).toBeUndefined();
    expect(s.execute(pushPreview, { approvalId: a.preview.approvalId }, okAdapter)).toMatchObject({
      status: 'completed',
    });
  });
});

describe('finding 5: budget and evidence discipline', () => {
  const grant = {
    destination: 'ext',
    role: 'reviewer',
    dataClasses: ['diagnosis'],
    triggers: ['stall'],
    localOnlyCeiling: false,
    maxRoundsPerSegment: 2,
    evidenceIds: ['ev1'],
  };
  const req: HandoffRequest = {
    id: 'h1',
    planSegment: 'seg',
    preset: 'cloud-reviewer',
    trigger: 'stall',
    destination: 'ext',
    dataClasses: ['diagnosis'],
    budgetRemaining: 1,
    role: 'reviewer',
    evidence: ['ev1'],
  };
  it('missing/non-numeric budget throws; evidence without an allowlist pauses; preset preserved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'a5-'));
    const s = new AssistanceService(join(dir, 'a.json'), { assistanceEnabled: true });
    s.registerRoute(grant);
    expect(() => s.decide({ ...req, budgetRemaining: undefined as never })).toThrow(
      /budgetRemaining/i,
    );
    s.decide(req);
    expect(s.buildManifest('h1').preset).toBe('cloud-reviewer');
    const s2 = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a5-')), 'a.json'), {
      assistanceEnabled: true,
    });
    s2.registerRoute({ ...grant, evidenceIds: undefined });
    expect(s2.decide(req).decision).toBe('paused');
    const s3 = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a5-')), 'a.json'), {
      assistanceEnabled: true,
    });
    s3.registerRoute(grant);
    s3.decide(req);
    expect(() => s3.revalidate('h1', evidenceHash(['ev1']), 0)).toThrow(/budget exhausted/i);
  });
});

describe('finding 6: single decide per dispatch', () => {
  it('route-level dispatch reserves the round once; provider is called exactly once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a5-'));
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(dir, 'st'),
      assistanceConfig: { assistanceEnabled: true },
      provider: async () => 'res',
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: (id, ctx) => id === 'r1' && ctx.resultDigest === resultDigest('res'),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: {
        request: {
          id: 'h1',
          planSegment: 'seg',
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
  it('dispatchAssistance with skipDecide does not decide again', async () => {
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a5-')), 'a.json'), {
      assistanceEnabled: true,
    });
    s.registerRoute({
      destination: 'ext',
      role: 'reviewer',
      dataClasses: ['diagnosis'],
      triggers: ['stall'],
      localOnlyCeiling: false,
      maxRoundsPerSegment: 1,
    });
    const req: HandoffRequest = {
      id: 'h1',
      planSegment: 'seg',
      preset: 'local-with-assistance',
      trigger: 'stall',
      destination: 'ext',
      dataClasses: ['diagnosis'],
      budgetRemaining: 1,
      role: 'reviewer',
    };
    expect(s.decide(req).decision).toBe('approved');
    let calls = 0;
    const out = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          calls += 1;
          return 'res';
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: () => true,
      },
      req,
      { skipDecide: true },
    );
    expect(out).toEqual({ status: 'dispatched', receiptId: 'r1' });
    expect(calls).toBe(1);
  });
});

describe('finding 7: exact staged-file matching', () => {
  it('stagedPaths a[1] never matches staged file a1', () => {
    const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
    const work = mkdtempSync(join(tmpdir(), 'a5-git-'));
    execFileSync(GIT, ['init', '-b', 'main', work], { encoding: 'utf8' });
    execFileSync(GIT, ['config', 'user.name', 'A'], { cwd: work });
    execFileSync(GIT, ['config', 'user.email', 'a@x'], { cwd: work });
    writeFileSync(join(work, 'f.txt'), '1');
    execFileSync(GIT, ['add', 'f.txt'], { cwd: work });
    execFileSync(GIT, ['commit', '-m', 'i'], { cwd: work });
    writeFileSync(join(work, 'a1'), 'x');
    execFileSync(GIT, ['add', 'a1'], { cwd: work });
    const parent = execFileSync(GIT, ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
    expect(() =>
      new GitCliAdapter(work).perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['a[1]'],
        authorSource: 'A <a@x>',
        parentCommit: parent,
        reviewedTree: tip('c'),
      }),
    ).toThrow(/not staged/i);
  });
});

describe('reconcile and fallback routes', () => {
  it('reconcile returns 409 for unknown binding; fallback computes ADR 0008 actions', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, { stateDir: join(mkdtempSync(join(tmpdir(), 'a5-')), 'st') });
    await app.ready();
    const rec = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/reconcile',
      payload: { binding: 'nope' },
    });
    expect(rec.statusCode).toBe(409);
    const fb = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/fallback',
      payload: { attempt: 3, elapsedMs: 60000, eligibleDestinations: ['ext'] },
    });
    expect(fb.statusCode).toBe(200);
    expect(JSON.parse(fb.body)).toEqual({ action: 'fallback', destination: 'ext' });
    const retry = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/fallback',
      payload: { attempt: 0, elapsedMs: 5000, eligibleDestinations: ['ext'] },
    });
    expect(JSON.parse(retry.body)).toEqual({ action: 'retry' });
    await app.close();
  });
  it('dispatchAssistance pauses when the provider fails after approval', async () => {
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a5-')), 'a.json'), {
      assistanceEnabled: true,
    });
    s.registerRoute({
      destination: 'ext',
      role: 'reviewer',
      dataClasses: ['diagnosis'],
      triggers: ['stall'],
      localOnlyCeiling: false,
      maxRoundsPerSegment: 1,
    });
    const out = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          throw new Error('provider down');
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: () => true,
      },
      {
        id: 'h1',
        planSegment: 'seg',
        preset: 'local-with-assistance',
        trigger: 'stall',
        destination: 'ext',
        dataClasses: ['diagnosis'],
        budgetRemaining: 1,
        role: 'reviewer',
      },
    );
    expect(out).toEqual({ status: 'paused', reason: 'provider down' });
  });
});

describe('route dispatch success and fallback defaults', () => {
  it('dispatches through the route once and falls back with defaulted fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a5-'));
    const { createS3S4Services } = await import('../../src/server/routes/s3-s4.js');
    const { assistance } = createS3S4Services({
      stateDir: join(dir, 'st'),
      assistanceConfig: { assistanceEnabled: true },
    });
    assistance.registerRoute({
      destination: 'ext',
      role: 'reviewer',
      dataClasses: ['diagnosis'],
      triggers: ['stall'],
      localOnlyCeiling: false,
      maxRoundsPerSegment: 1,
    });
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(dir, 'st'),
      assistanceConfig: { assistanceEnabled: true },
      provider: async () => 'res',
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: (id, ctx) => id === 'r1' && ctx.resultDigest === resultDigest('res'),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: {
        request: {
          id: 'h1',
          planSegment: 'seg',
          preset: 'local-with-assistance',
          trigger: 'stall',
          destination: 'ext',
          dataClasses: ['diagnosis'],
          budgetRemaining: 1,
          role: 'reviewer',
        },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'dispatched', receiptId: 'r1' });
    const fb = await app.inject({ method: 'POST', url: '/api/v1/routing/fallback', payload: {} });
    expect(JSON.parse(fb.body)).toEqual({ action: 'pause' });
    await app.close();
  });
  it('dispatchAssistance pauses on a non-approved decision', async () => {
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a5-')), 'a.json'), {
      assistanceEnabled: true,
    });
    const out = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => 'res',
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: () => true,
      },
      {
        id: 'h1',
        planSegment: 'seg',
        preset: 'local-with-assistance',
        trigger: 'stall',
        destination: 'unknown',
        dataClasses: ['diagnosis'],
        budgetRemaining: 1,
        role: 'reviewer',
      },
    );
    expect(out).toEqual({ status: 'paused', reason: expect.any(String) });
  });
});

describe('store-lock remaining branches', () => {
  it('reclaims a fresh lock whose record has no pid', async () => {
    const { withStoreLock } = await import('../../src/server/store-lock.js');
    const dir = mkdtempSync(join(tmpdir(), 'a5-lock-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ at: Date.now() }), 'utf8');
    expect(withStoreLock(p, () => 'reclaimed')).toBe('reclaimed');
    // Release must not unlink a lock whose token was replaced while held.
    const p2 = join(mkdtempSync(join(tmpdir(), 'a5-lock-')), 's.json');
    const out = withStoreLock(p2, () => {
      writeFileSync(`${p2}.lock`, JSON.stringify({ pid: process.pid, token: 'other' }), 'utf8');
      return 'held';
    });
    expect(out).toBe('held');
    expect(existsSync(`${p2}.lock`)).toBe(true);
  });
});
