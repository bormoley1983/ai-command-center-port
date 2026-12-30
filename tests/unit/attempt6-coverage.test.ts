import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
} from '../../src/server/git-permissions/service.js';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';
import { withStoreLock, StoreLockedError } from '../../src/server/store-lock.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};

describe('assistance new paths', () => {
  const grant = {
    destination: 'ext',
    role: 'reviewer',
    dataClasses: ['diagnosis'],
    triggers: ['stall'],
    localOnlyCeiling: false,
    maxRoundsPerSegment: 2,
  };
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
  const make = (extra: Record<string, unknown> = {}) => {
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'a6c-')), 'a.json'), {
      assistanceEnabled: true,
      ...extra,
    } as never);
    s.registerRoute(grant);
    return s;
  };
  it('validateRequest rejects non-objects, bad presets, bad evidence, bad budget', () => {
    const s = make();
    expect(() => s.decide(null as never)).toThrow(/object/i);
    expect(() => s.decide({ ...req, preset: 'nope' } as never)).toThrow(
      /unsupported routing mode/i,
    );
    expect(() => s.decide({ ...req, dataClasses: ['diagnosis', 1] } as never)).toThrow(
      /dataClasses/i,
    );
    expect(() => s.decide({ ...req, evidence: 'x' } as never)).toThrow(/evidence/i);
    expect(() => s.decide({ ...req, budgetRemaining: NaN })).toThrow(/budgetRemaining/i);
    expect(s.audit()).toEqual([]);
  });
  it('budgetReader returning undefined pauses; pendingMatches tracks approval', () => {
    const s = make({ budgetReader: () => undefined });
    expect(s.decide(req)).toMatchObject({ decision: 'paused' });
    const s2 = make();
    expect(s2.pendingMatches(req)).toBe(false);
    s2.decide(req);
    expect(s2.pendingMatches(req)).toBe(true);
    expect(s2.pendingMatches({ ...req, id: 'other' })).toBe(false);
  });
  it('outage state drives fallback actions server-side', () => {
    const s = make();
    expect(s.nextReviewerActionFor('ext', 0)).toEqual({ action: 'pause' });
    s.recordOutage('ext', 0);
    expect(s.nextReviewerActionFor('ext', 4999)).toEqual({ action: 'pause' });
    expect(s.nextReviewerActionFor('ext', 5000)).toEqual({ action: 'retry' });
    // Repeated poll before the retry is recorded re-requests the same attempt.
    expect(s.nextReviewerActionFor('ext', 5001)).toEqual({ action: 'retry' });
    s.recordRetry('ext');
    expect(s.nextReviewerActionFor('ext', 15000)).toEqual({ action: 'retry' });
    s.recordRetry('ext');
    expect(s.nextReviewerActionFor('ext', 30000)).toEqual({ action: 'retry' });
    s.recordRetry('ext');
    // All retries recorded and fallbackAt elapsed, but the failed
    // destination itself is excluded from fallback eligibility.
    expect(s.nextReviewerActionFor('ext', 60000)).toEqual({ action: 'pause' });
    s.registerRoute({ ...grant, destination: 'ext-alt' });
    expect(s.nextReviewerActionFor('ext', 60000)).toEqual({
      action: 'fallback',
      destination: 'ext-alt',
    });
    s.clearOutage('ext');
    expect(s.nextReviewerActionFor('ext', 60000)).toEqual({ action: 'pause' });
    expect(s.nextReviewerActionFor('unknown', 60000)).toEqual({ action: 'pause' });
  });
});

describe('git-permissions canonicalize + reconcile attempt guard', () => {
  it('execute uses registry worktree; reconcile rejects a stale attemptId', () => {
    const seen: string[] = [];
    const adapter: GitAdapter = {
      perform: (p) => {
        seen.push(p.worktreePath ?? '');
      },
      observeRemoteTip: () => null,
      observeRemoteTipState: () => ({ kind: 'absent' }),
    };
    const s = new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'a6c-')), 's.json'), base, {
      resolve: (id) => (id === 'p1' ? { repoId: 'p1', worktreePath: '/trusted' } : undefined),
    });
    const preview = {
      kind: 'branch' as const,
      repoId: 'p1',
      worktreePath: '/caller',
      sourceBranch: 'main',
      targetBranch: 'feat',
      expectedTip: tip('a'),
    };
    const a = s.approve(s.preview(preview), 'op');
    s.execute(preview, { approvalId: a.preview.approvalId }, adapter);
    expect(seen).toEqual(['/trusted']);
    const push = {
      kind: 'push' as const,
      repoId: 'p1',
      worktreePath: '/caller',
      remoteId: 'origin',
      sourceCommit: tip('b'),
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
      pushUrlHash: hashRemoteUrl('https://x/r.git'),
    };
    const pa = s.approve(s.preview(push), 'op');
    s.recordUncertain(pa.preview.binding, push);
    expect(s.reconcilePushByObservation(pa.preview.binding, adapter, 'any-attempt')).toBe(
      'not-pushed',
    );
  });
});

describe('store-lock cleanup failure', () => {
  it('re-acquires after contention and reports locked when cleanup cannot free', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'a6c-')), 's.json');
    writeFileSync(`${p}.lock`, 'not json', 'utf8');
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
    const old = new Date(Date.now() - 120000);
    utimesSync(`${p}.lock`, old, old);
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
  });
});

describe('store-lock grace and error branches', () => {
  it('young empty lock is treated as live; aged empty lock is reclaimed', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'a6c-')), 's.json');
    writeFileSync(`${p}.lock`, '', 'utf8');
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
    const old = new Date(Date.now() - 120000);
    utimesSync(`${p}.lock`, old, old);
    expect(withStoreLock(p, () => 'reclaimed')).toBe('reclaimed');
  });
  it('non-EEXIST open failures propagate instead of locking', async () => {
    const { mkdirSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'a6c-'));
    const lockDir = join(dir, 's.json.lock');
    mkdirSync(lockDir);
    expect(() => withStoreLock(join(dir, 's.json'), () => 'x')).toThrow();
  });
});
