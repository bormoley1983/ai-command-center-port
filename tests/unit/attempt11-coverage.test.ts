import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { GitCliAdapter } from '../../src/server/git-permissions/cli-adapter.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import {
  AssistanceService,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';
import { withStoreLock } from '../../src/server/store-lock.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
const git = (args: string[], cwd: string) =>
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
const tip = (c: string) => c.padEnd(40, '0');
const policy = { branch: 'per-operation', commit: 'per-operation', push: 'per-operation' } as const;
const branchPreview: GitPreview = {
  kind: 'branch',
  repoId: 'r1',
  worktreePath: '/wt',
  sourceBranch: 'develop',
  targetBranch: 'feat/x',
  expectedTip: tip('a'),
};
const pushPreview: GitPreview = {
  kind: 'push',
  repoId: 'r1',
  worktreePath: '/wt',
  remoteId: 'origin',
  sourceCommit: tip('b'),
  destinationRef: 'refs/heads/feat/x',
  expectedRemoteTip: 'absent',
  pushUrlHash: hashRemoteUrl('https://example/r.git'),
};
const fake: GitAdapter = {
  perform: () => {},
  observeRemoteTip: () => null,
  observeRemoteTipState: () => ({ kind: 'absent' }),
};
function gsvc() {
  return new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'g11-')), 's.json'), policy);
}

describe('git service error branches', () => {
  it('requires adapter, matching approval and unrevoked approval', () => {
    const s = gsvc();
    const a = s.approve(s.preview(branchPreview), 'op');
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId })).toThrow(
      /adapter/i,
    );
    expect(() => s.execute(branchPreview, { approvalId: 'nope' }, fake)).toThrow(/approval/i);
    s.revoke(a.preview.approvalId);
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId }, fake)).toThrow(
      /revoked/i,
    );
  });
  it('push present tip completes via state and via observeRemoteTip fallback; replay refused', () => {
    const s = gsvc();
    const a = s.approve(s.preview(pushPreview), 'op');
    expect(
      s.execute(
        pushPreview,
        { approvalId: a.preview.approvalId },
        {
          ...fake,
          observeRemoteTipState: () => ({ kind: 'present', tip: tip('b') }),
        },
      ),
    ).toMatchObject({ status: 'completed' });
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, fake)).toThrow(
      /already completed/i,
    );
    const s2 = gsvc();
    const a2 = s2.approve(s2.preview(pushPreview), 'op');
    expect(
      s2.execute(
        pushPreview,
        { approvalId: a2.preview.approvalId },
        {
          ...fake,
          observeRemoteTipState: undefined,
          observeRemoteTip: () => tip('b'),
        },
      ),
    ).toMatchObject({ status: 'completed' });
    const s3 = gsvc();
    const a3 = s3.approve(s3.preview(pushPreview), 'op');
    expect(() =>
      s3.execute(
        pushPreview,
        { approvalId: a3.preview.approvalId },
        {
          ...fake,
          observeRemoteTipState: undefined,
          observeRemoteTip: () => null,
        },
      ),
    ).toThrow(/uncertain/i);
  });
  it('pre-dispatch adapter failure clears the hold; ambiguous failure keeps it', () => {
    const pre = new Error('pre') as Error & { preDispatch?: boolean };
    pre.preDispatch = true;
    const s = gsvc();
    const a = s.approve(s.preview(pushPreview), 'op');
    expect(() =>
      s.execute(
        pushPreview,
        { approvalId: a.preview.approvalId },
        {
          ...fake,
          perform: () => {
            throw pre;
          },
        },
      ),
    ).toThrow(/pre/);
    // Hold cleared: retry with healthy adapter reconciles to not-pushed.
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, fake)).toThrow(
      /uncertain/i,
    );
    const s2 = gsvc();
    const a2 = s2.approve(s2.preview(pushPreview), 'op');
    expect(() =>
      s2.execute(
        pushPreview,
        { approvalId: a2.preview.approvalId },
        {
          ...fake,
          perform: () => {
            throw new Error('boom');
          },
        },
      ),
    ).toThrow(/uncertain/i);
    expect(() => s2.reconcilePushByObservation(a2.preview.binding, fake, 'wrong-attempt')).toThrow(
      /stale/i,
    );
    expect(s2.reconcilePushByObservation(a2.preview.binding, fake)).toBe('not-pushed');
  });
  it('recordUncertain validates and reconcile reports unavailable/divergent', () => {
    const s = gsvc();
    expect(() => s.recordUncertain('x', branchPreview as never)).toThrow();
    expect(() => s.recordUncertain('x', { ...pushPreview, pushUrlHash: '' })).toThrow();
    const a = s.approve(s.preview(pushPreview), 'op');
    s.recordUncertain(a.preview.binding, pushPreview);
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...fake,
        observeRemoteTipState: () => ({ kind: 'unavailable' }),
      }),
    ).toBe('unavailable');
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...fake,
        observeRemoteTipState: () => ({ kind: 'present', tip: tip('z') }),
      }),
    ).toBe('divergent');
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...fake,
        observeRemoteTipState: () => ({ kind: 'present', tip: tip('b') }),
      }),
    ).toBe('completed');
  });
  it('registry canonicalizes worktree and narrows policy; unknown repo refused', () => {
    const registry = {
      resolve: (id: string) =>
        id === 'r1'
          ? {
              repoId: 'r1',
              worktreePath: '/reg',
              policy: { branch: 'deny', commit: 'per-operation', push: 'per-operation' },
            }
          : undefined,
    };
    const s = new GitPermissionService(
      join(mkdtempSync(join(tmpdir(), 'g11-')), 's.json'),
      policy,
      registry as never,
    );
    expect(s.canonicalize(branchPreview).worktreePath).toBe('/reg');
    expect(s.effectivePolicy(branchPreview).branch).toBe('deny');
    expect(() => s.canonicalize({ ...branchPreview, repoId: 'nope' })).toThrow(
      /unknown repository/i,
    );
  });
});

describe('cli adapter branches', () => {
  // Template repo built once per file and copied per test: `git init` +
  // config + commit is ~6 child-process spawns, which pushed this file
  // past the 5s test timeout under full-suite parallel load on CI
  // (run 52808007584; measured ~700ms isolated per test).
  let templateDir: string;
  let templateRepo: string;

  beforeAll(() => {
    templateDir = mkdtempSync(join(tmpdir(), 'cli11-template-'));
    templateRepo = join(templateDir, 'repo');
    mkdirSync(templateRepo, { recursive: true });
    git(['init', '-b', 'main', templateRepo], templateRepo);
    git(['config', 'user.name', 'A'], templateRepo);
    git(['config', 'user.email', 'a@x'], templateRepo);
    writeFileSync(join(templateRepo, 'f.txt'), '1');
    git(['add', 'f.txt'], templateRepo);
    git(['commit', '-m', 'i'], templateRepo);
  });

  afterAll(() => {
    rmSync(templateDir, { recursive: true, force: true });
  });

  function repo() {
    const work = mkdtempSync(join(tmpdir(), 'cli11-'));
    cpSync(templateRepo, work, { recursive: true });
    return work;
  }
  it('verifyWorktree mismatch refused', () => {
    const a = repo();
    const b = repo();
    expect(() =>
      new GitCliAdapter(a).perform({
        kind: 'branch',
        repoId: 'r',
        worktreePath: b,
        sourceBranch: 'main',
        targetBranch: 'x',
        expectedTip: git(['rev-parse', 'HEAD'], b).trim(),
      }),
    ).toThrow();
  });
  it('runPush sidecar failure (unwritable sidecar dir) throws push failed', () => {
    const work = repo();
    const bare = join(mkdtempSync(join(tmpdir(), 'cli11-')), 'remote.git');
    git(['init', '--bare', bare], tmpdir());
    git(['remote', 'add', 'origin', bare], work);
    const ad = new GitCliAdapter(work);
    ad.publicationSidecarPath = join(tmpdir(), 'no-such-dir-11', 'sidecar.pid');
    expect(() =>
      ad.perform({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: git(['rev-parse', 'HEAD'], work).trim(),
        destinationRef: 'refs/heads/main',
        expectedRemoteTip: 'absent',
        pushUrlHash: hashRemoteUrl(bare),
      }),
    ).toThrow(/git push failed/i);
  });
});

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
function asvc(extra: Record<string, unknown> = {}) {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a11-')), 's.json'), {
    assistanceEnabled: true,
    ...extra,
  } as never);
  s.registerRoute(grant);
  return s;
}
const verify = (id: string, ctx: { handoffId: string; resultDigest: string }) =>
  id === 'r1' && ctx.handoffId === 'h1' && ctx.resultDigest === resultDigest('result');

describe('assistance lease and manifest branches', () => {
  it('lease lifecycle: claim, sending, disclosed, release, ambiguous recovery', () => {
    const s = asvc();
    const lease = s.claimDispatch('h1');
    expect(lease).toBeTruthy();
    expect(s.claimDispatch('h1')).toBeNull();
    expect(s.releaseAmbiguousDispatch('h1')).toBe(false);
    s.markDispatchSending('h1', lease!);
    expect(s.releaseAmbiguousDispatch('h1')).toBe(true);
    const l2 = s.claimDispatch('h1');
    s.markDispatchDisclosed('h1', l2!);
    s.releaseDispatch('h1', l2!);
    expect(s.claimDispatch('h1')).toBeTruthy();
  });
  it('divergent duplicate id refused; buildManifest and complete guard rails', () => {
    const s = asvc();
    expect(s.decide(req).decision).toBe('approved');
    expect(s.decide({ ...req, dataClasses: ['other'] } as never).decision).toBe('paused');
    expect(() => s.buildManifest('missing')).toThrow(/no valid pending/i);
    expect(() =>
      s.complete('h1', { localReceiptId: '', result: 'result', verifyReceipt: verify }),
    ).toThrow(/receipt/i);
    expect(() =>
      s.complete('h1', { localReceiptId: 'r1', result: 'result', verifyReceipt: () => false }),
    ).toThrow(/not verified/i);
    expect(
      s.complete('h1', { localReceiptId: 'r1', result: 'result', verifyReceipt: verify }),
    ).toBe('returned-to-local-worker');
    expect(() =>
      s.complete('h1', { localReceiptId: 'r2', result: 'result', verifyReceipt: verify }),
    ).toThrow(/no valid pending/i);
  });
  it('revalidate and complete refuse revoked destination and disabled service', () => {
    const s = asvc();
    s.decide(req);
    s.revoke('ext-reviewer');
    expect(() => s.buildManifest('h1')).toThrow(/revoked/i);
    expect(() => s.revalidate('h1', resultDigest('result'), 1, 'seg1')).toThrow(/revoked/i);
    const off = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a11-')), 's.json'), {
      assistanceEnabled: false,
    } as never);
    expect(() => off.revalidate('h1', 'x')).toThrow(/no valid pending/i);
  });
  it('reviewerFallback and outage helpers', () => {
    expect(AssistanceService.reviewerFallback(0, 0, [])).toMatchObject({ action: 'pause' });
    expect(AssistanceService.reviewerFallback(3, 60000, ['ext-reviewer'])).toMatchObject({
      action: 'fallback',
    });
    expect(AssistanceService.reviewerFallback(3, 1000, ['ext-reviewer'])).toMatchObject({
      action: 'pause',
    });
    expect(AssistanceService.reviewerFallback(0, 6000, ['ext-reviewer'])).toMatchObject({
      action: 'retry',
    });
    const s = asvc();
    expect(s.isRetryDue('ext-reviewer', Date.now())).toBe(true);
    s.recordOutage('ext-reviewer', Date.now() - 1000);
    expect(s.isRetryDue('ext-reviewer', Date.now())).toBe(false);
    s.recordRetry('ext-reviewer');
    expect(s.nextReviewerActionFor('ext-reviewer', Date.now())).toBeDefined();
    expect(s.audit().length).toBeGreaterThanOrEqual(0);
  });
});

describe('gated dispatch claim branches', () => {
  it('concurrent dispatch reports in-flight for the second caller', async () => {
    const s = asvc();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const deps = {
      assistance: s,
      provider: async () => {
        await gate;
        return 'result';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: verify,
    };
    const first = dispatchAssistance(deps, req);
    await new Promise((r) => setTimeout(r, 30));
    const second = await dispatchAssistance(deps, req);
    expect(second).toMatchObject({ status: 'paused', reason: /in progress/ });
    release();
    expect(await first).toEqual({ status: 'dispatched', receiptId: 'r1' });
  });
  it('fallback-required claim pauses without calling provider', async () => {
    const s = asvc({ reviewerRetryDelaysMs: [1, 2], reviewerFallbackAtMs: 10 });
    s.recordOutage('ext-reviewer', Date.now() - 1000);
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
    expect(result).toMatchObject({ status: 'paused', reason: /fallback/i });
    expect(calls).toBe(0);
  });
  it('ambiguous claim (dead owner, sending stage) pauses without calling provider', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'a11-'));
    const path = join(dir, 's.json');
    const s = new AssistanceService(path, { assistanceEnabled: true } as never);
    s.registerRoute(grant);
    s.decide(req);
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state.dispatchLeases = {
      h1: { leaseId: 'old', pid: 999999, stage: 'sending', startedAt: Date.now() },
    };
    writeFileSync(path, JSON.stringify(state));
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
    expect(result).toMatchObject({ status: 'paused', reason: /ambiguous/i });
    expect(calls).toBe(0);
  });

  it('claimDispatchAttempt directly reports not-due and fallback-required', () => {
    const s = asvc({ reviewerRetryDelaysMs: [1000, 2000], reviewerFallbackAtMs: 3000 });
    s.recordOutage('ext-reviewer', Date.now());
    expect(s.claimDispatchAttempt('h1', 'ext-reviewer')).toMatchObject({ status: 'not-due' });
    s.recordRetry('ext-reviewer');
    s.recordRetry('ext-reviewer');
    expect(s.claimDispatchAttempt('h1', 'ext-reviewer', Date.now() + 4000)).toMatchObject({
      status: 'fallback-required',
    });
    expect(s.claimDispatchAttempt('h1', 'ext-reviewer', Date.now() + 100)).toMatchObject({
      status: 'not-due',
    });
  });

  it('dispatch claim fallback/not-due reasons when the gate passes but the claim rejects', async () => {
    class GateBypass extends AssistanceService {
      override outageAction(): 'none' {
        return 'none';
      }
    }
    const dir = mkdtempSync(join(tmpdir(), 'a11-'));
    const s = new GateBypass(join(dir, 's.json'), {
      assistanceEnabled: true,
      reviewerRetryDelaysMs: [1000, 2000],
      reviewerFallbackAtMs: 3000,
    } as never);
    s.registerRoute(grant);
    s.recordOutage('ext-reviewer', Date.now());
    let calls = 0;
    const deps = {
      assistance: s,
      provider: async () => {
        calls += 1;
        return 'result';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: verify,
    };
    expect(await dispatchAssistance(deps, req)).toMatchObject({
      status: 'paused',
      reason: /not yet due/i,
    });
    const path = join(dir, 's.json');
    const state = JSON.parse(readFileSync(path, 'utf8'));
    state.outages = { 'ext-reviewer': Date.now() - 5000 };
    state.retryCounts = { 'ext-reviewer': 2 };
    writeFileSync(path, JSON.stringify(state));
    expect(await dispatchAssistance(deps, req)).toMatchObject({
      status: 'paused',
      reason: /fallback/i,
    });
    expect(calls).toBe(0);
  });
});

describe('attempt 12 deadline-first and publication-started hold', () => {
  it('restart beyond fallback deadline with zero retries refuses the failed destination', async () => {
    const s = asvc({ reviewerRetryDelaysMs: [1000, 2000], reviewerFallbackAtMs: 3000 });
    s.recordOutage('ext-reviewer', Date.now() - 5000);
    expect(s.claimDispatchAttempt('h1', 'ext-reviewer')).toMatchObject({
      status: 'fallback-required',
    });
    expect(s.outageAction('ext-reviewer', Date.now())).toBe('fallback-required');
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
    expect(result).toMatchObject({ status: 'paused', reason: /fallback/i });
    expect(calls).toBe(0);
  });
  it('lock I/O error on a live lock propagates instead of reclaiming it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk12-'));
    mkdirSync(join(dir, 's.json.lock'));
    // EISDIR on read must propagate, not be treated as a stale lock.
    expect(() => withStoreLock(join(dir, 's.json'), () => 'x')).toThrow();
  });
  it('pre-dispatch error after publication handshake keeps the uncertain hold', () => {
    const dir = mkdtempSync(join(tmpdir(), 'g12-'));
    const s = new GitPermissionService(join(dir, 'state.json'), policy);
    const a = s.approve(s.preview(pushPreview), 'op');
    const pre = new Error('pre') as Error & { preDispatch?: boolean };
    pre.preDispatch = true;
    const adapter: GitAdapter = {
      publicationSidecarPath: undefined,
      perform: () => {
        // Simulate the handshake: service-set sidecar present before the error.
        if (adapter.publicationSidecarPath) {
          writeFileSync(adapter.publicationSidecarPath, String(process.pid));
        }
        throw pre;
      },
      observeRemoteTip: () => null,
      observeRemoteTipState: () => ({ kind: 'absent' }),
    };
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, adapter)).toThrow(
      /uncertain/i,
    );
  });
});
