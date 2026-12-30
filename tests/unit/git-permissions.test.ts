import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPolicy,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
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
const commitPreview: GitPreview = {
  kind: 'commit',
  repoId: 'r1',
  worktreePath: '/wt',
  branch: 'feat',
  stagedPaths: ['f.txt'],
  authorSource: 'A <a@x>',
  parentCommit: tip('a'),
  reviewedTree: tip('c'),
};
const fakeAdapter: GitAdapter = {
  perform: () => {},
  observeRemoteTip: () => null,
  observeRemoteTipState: () => ({ kind: 'absent' }),
};
function svc(policy: GitPolicy = base) {
  const dir = mkdtempSync(join(tmpdir(), 'git-'));
  return new GitPermissionService(join(dir, 'state.json'), policy);
}

describe('preview validation', () => {
  it('rejects malformed previews and worktree changes re-bind', () => {
    const s = svc();
    expect(() => s.preview(null as never)).toThrow(/repoId/i);
    expect(() => s.preview({ ...branchPreview, expectedTip: 'short' })).toThrow(/branch preview/i);
    expect(() => s.preview({ ...commitPreview, stagedPaths: [] })).toThrow(/commit preview/i);
    expect(() => s.preview({ ...commitPreview, parentCommit: 'zz' })).toThrow(/commit preview/i);
    expect(() => s.preview({ ...pushPreview, expectedRemoteTip: 'short' })).toThrow(
      /push preview/i,
    );
    expect(() => s.preview({ ...pushPreview, pushUrlHash: undefined })).toThrow(/push preview/i);
    expect(s.preview(branchPreview).preview.binding).not.toBe(
      s.preview({ ...branchPreview, worktreePath: '/other' }).preview.binding,
    );
  });
  it('deny blocks execution; automatic requires server-registered pushUrlHash scope', () => {
    const denied = svc({ branch: 'deny', commit: 'deny', push: 'deny' });
    const a = denied.approve(denied.preview(branchPreview), 'op');
    expect(() =>
      denied.execute(branchPreview, { approvalId: a.preview.approvalId }, fakeAdapter),
    ).toThrow(/denied/i);
    const auto = svc({ branch: 'automatic', commit: 'automatic', push: 'automatic' });
    expect(() => auto.registerAutomaticScope('origin', 'refs/heads/feat/x', '')).toThrow(
      /automatic scope/i,
    );
    expect(() =>
      auto.registerAutomaticScope('origin', 'refs/heads/main', hashRemoteUrl('x')),
    ).toThrow(/protected/i);
    const p = auto.approve(auto.preview(branchPreview), 'op');
    expect(() =>
      auto.execute(branchPreview, { approvalId: p.preview.approvalId }, fakeAdapter),
    ).toThrow(/automatic/i);
  });
});

describe('uncertain holds', () => {
  it('holds block retry by endpoint+ref and reconcile by trusted observation only', () => {
    const s = svc();
    const a = s.approve(s.preview(pushPreview), 'op');
    expect(() =>
      s.execute(
        pushPreview,
        { approvalId: a.preview.approvalId },
        {
          ...fakeAdapter,
          observeRemoteTipState: () => ({ kind: 'present', tip: tip('d') }),
        },
      ),
    ).toThrow(/uncertain/i);
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, fakeAdapter)).toThrow(
      /reconciled/i,
    );
    // Different alias, same endpoint+ref: still held (identity is endpoint, not alias).
    expect(() =>
      s.execute(
        { ...pushPreview, remoteId: 'other-alias' },
        { approvalId: a.preview.approvalId },
        fakeAdapter,
      ),
    ).toThrow(/reconciled/i);
    expect(s.reconcilePushByObservation(a.preview.binding, fakeAdapter)).toBe('not-pushed');
    expect(() => s.reconcilePushByObservation(a.preview.binding, fakeAdapter)).toThrow(
      /no uncertain/i,
    );
  });
  it('unavailable observation keeps the hold; divergent tip keeps it too', () => {
    const s = svc();
    const a = s.approve(s.preview(pushPreview), 'op');
    s.recordUncertain(a.preview.binding, pushPreview);
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...fakeAdapter,
        observeRemoteTipState: () => ({ kind: 'unavailable' }),
      }),
    ).toBe('unavailable');
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...fakeAdapter,
        observeRemoteTipState: () => ({ kind: 'present', tip: tip('9') }),
      }),
    ).toBe('divergent');
    expect(
      s.reconcilePushByObservation(a.preview.binding, {
        ...fakeAdapter,
        observeRemoteTipState: () => ({ kind: 'present', tip: tip('b') }),
      }),
    ).toBe('completed');
  });
  it('corrupt state blocks decisions; non-object JSON is corrupt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-'));
    const p = join(dir, 's.json');
    writeFileSync(p, '42', 'utf8');
    expect(() => new GitPermissionService(p, base).preview(branchPreview)).toThrow(/corrupt/i);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ uncertain: [{ binding: 'x' }] }), 'utf8');
    expect(() => new GitPermissionService(bad, base).preview(branchPreview)).toThrow(/corrupt/i);
  });
  it('stale lock reclaimed; live lock blocks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-'));
    const p = join(dir, 's.json');
    const s = new GitPermissionService(p, base);
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 99999999, at: Date.now() - 120000 }), 'utf8');
    expect(s.approve(s.preview(branchPreview), 'op').preview.approvalId).toBeTruthy();
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    expect(() => s.approve(s.preview(branchPreview), 'op')).toThrow(/locked/i);
  });
});
