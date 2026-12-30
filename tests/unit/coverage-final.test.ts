import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
const svc = () =>
  new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'fin-')), 's.json'), base);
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
const adapter: GitAdapter = { perform: () => {}, observeRemoteTip: () => null };

describe('git-permissions remaining branches', () => {
  it('corrupt JSON, unsupported kind, protected push, duplicate automatic scope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fin-'));
    const p = join(dir, 'bad.json');
    writeFileSync(p, '{not json', 'utf8');
    expect(() => new GitPermissionService(p, base).preview(branchPreview)).toThrow(/corrupt/i);
    const s = svc();
    expect(() => s.preview({ ...branchPreview, kind: 'weird' })).toThrow(/unsupported/i);
    expect(() => s.preview({ ...pushPreview, destinationRef: 'refs/heads/main' })).toThrow(
      /protected/i,
    );
    s.registerAutomaticScope('origin', 'refs/heads/feat', hashRemoteUrl('https://x'));
    s.registerAutomaticScope('origin', 'refs/heads/feat', hashRemoteUrl('https://y'));
    expect(s.preview(pushPreview).preview.binding).toBeTruthy();
  });
  it('revoke(approvalId) blocks execute; dispatch throw keeps hold and reports uncertain', () => {
    const s = svc();
    const a = s.approve(s.preview(branchPreview), 'op');
    s.revoke(a.preview.approvalId);
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId }, adapter)).toThrow(
      /revoked/i,
    );
    const throwing: GitAdapter = {
      perform: () => {
        throw new Error('boom');
      },
      observeRemoteTip: () => null,
    };
    const pa = s.approve(s.preview(pushPreview), 'op');
    expect(() => s.execute(pushPreview, { approvalId: pa.preview.approvalId }, throwing)).toThrow(
      /uncertain/i,
    );
    expect(() => s.execute(pushPreview, { approvalId: pa.preview.approvalId }, adapter)).toThrow(
      /reconciled/i,
    );
  });
  it('reconcile by legacy observeRemoteTip present-but-divergent and absent-release', () => {
    const s = svc();
    const pa = s.approve(s.preview(pushPreview), 'op');
    s.recordUncertain(pa.preview.binding, pushPreview);
    const legacy: GitAdapter = { perform: () => {}, observeRemoteTip: () => tip('9') };
    expect(s.reconcilePushByObservation(pa.preview.binding, legacy)).toBe('divergent');
    const legacyNull: GitAdapter = { perform: () => {}, observeRemoteTip: () => null };
    expect(s.reconcilePushByObservation(pa.preview.binding, legacyNull)).toBe('unavailable');
    expect(
      s.reconcilePushByObservation(pa.preview.binding, {
        ...legacyNull,
        observeRemoteTipState: () => ({ kind: 'absent' }),
      }),
    ).toBe('not-pushed');
  });
});

const grant = {
  destination: 'ext',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 1,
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
const asvc = (enabled = true) => {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'fin-')), 'a.json'), {
    assistanceEnabled: enabled,
  });
  s.registerRoute(grant);
  return s;
};

describe('assistance remaining branches', () => {
  it('local-only ceiling, round limit, duplicate id, complete without receipt id', () => {
    const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'fin-')), 'a.json'), {
      assistanceEnabled: true,
    });
    s.registerRoute({ ...grant, localOnlyCeiling: true });
    expect(s.decide(req).decision).toBe('paused');
    const s2 = asvc();
    expect(s2.decide(req).decision).toBe('approved');
    expect(s2.decide({ ...req, id: 'h2' }).decision).toBe('paused'); // round limit
    expect(s2.decide(req).decision).toBe('paused'); // duplicate id / round limit
    expect(() =>
      s2.complete('h1', { localReceiptId: '', result: 'x', verifyReceipt: () => true }),
    ).toThrow(/local receipt/i);
  });
  it('complete disabled and revalidate with changed evidence hash', () => {
    const s = asvc();
    s.decide(req);
    const off = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'fin-')), 'a2.json'), {
      assistanceEnabled: false,
    });
    off.registerRoute(grant);
    off.decide(req); // paused, no pending
    expect(() =>
      off.complete('h1', { localReceiptId: 'r', result: 'x', verifyReceipt: () => true }),
    ).toThrow(/no valid pending/i);
    expect(() => s.revalidate('h1', 'deadbeef')).toThrow(/evidence changed/i);
  });
  it('reviewerFallback no eligible destinations and detectStuck by revision groups', () => {
    expect(AssistanceService.reviewerFallback(3, 60000, [])).toEqual({ action: 'pause' });
    const D = AssistanceService.detectStuck;
    expect(
      D(
        [
          { kind: 'failed-call', revision: 'r1', atMs: 0 },
          { kind: 'failed-call', revision: 'r1', atMs: 1 },
          { kind: 'failed-call', revision: 'r1', atMs: 2 },
        ],
        10,
      ),
    ).toBe(true);
    expect(D([{ kind: 'no-change', atMs: 0 }], 999999)).toBe(false);
  });
});
