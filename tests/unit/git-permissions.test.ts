import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  type GitPreview,
  type GitPolicy,
} from '../../src/server/git-permissions/service.js';

const base: GitPolicy = { branch: 'per-operation', commit: 'per-operation', push: 'per-operation' };
const branchPreview: GitPreview = {
  kind: 'branch',
  repoId: 'r1',
  sourceBranch: 'develop',
  targetBranch: 'feat/x',
  expectedTip: 'aaa',
};
const commitPreview: GitPreview = {
  kind: 'commit',
  repoId: 'r1',
  branch: 'feat/x',
  stagedPaths: ['a.ts'],
  authorSource: 'operator',
};
const pushPreview: GitPreview = {
  kind: 'push',
  repoId: 'r1',
  remoteId: 'origin',
  sourceCommit: 'bbb',
  destinationRef: 'refs/heads/feat/x',
  expectedRemoteTip: 'ccc',
};

function svc(policy: GitPolicy = base) {
  const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
  return new GitPermissionService(join(dir, 'state.json'), policy);
}

describe('GitPermissionService', () => {
  it('shows a binding preview before execution and enforces per-operation consent', () => {
    const s = svc();
    const preview = s.preview(branchPreview);
    expect(preview.preview.binding).toBeTruthy();
    expect(() => s.execute(branchPreview, { binding: 'wrong' })).toThrow(/binding/i);
    const r = s.execute(branchPreview, { binding: preview.preview.binding, approvedBy: 'op' });
    expect(r.status).toBe('completed');
  });
  it('task override cannot widen project policy', () => {
    const s = svc({ branch: 'deny', commit: 'deny', push: 'per-operation' });
    expect(() => s.setTaskPolicy({ branch: 'automatic', commit: 'deny', push: 'deny' })).toThrow(
      /narrow/i,
    );
    expect(() => s.setTaskPolicy({ branch: 'deny', commit: 'deny', push: 'automatic' })).toThrow(
      /narrow/i,
    );
    const auto = svc({ branch: 'deny', commit: 'deny', push: 'automatic' });
    expect(() =>
      auto.execute(pushPreview, { binding: auto.preview(pushPreview).preview.binding }),
    ).toThrow(/fixed/i);
  });
  it('denies by default new policy and protects branches / non-fast-forward', () => {
    const s = svc({ branch: 'deny', commit: 'deny', push: 'deny' });
    expect(() => s.execute(commitPreview, { binding: 'x' })).toThrow(/denied/i);
    const s2 = svc();
    expect(() => s2.preview({ ...pushPreview, destinationRef: 'refs/heads/main' })).toThrow(
      /protected/i,
    );
    expect(() =>
      s2.execute(
        { ...pushPreview, expectedRemoteTip: 'different' },
        { binding: s2.preview(pushPreview).preview.binding },
      ),
    ).toThrow(/binding/i);
  });
  it('reconciles uncertain push before retry and marks completion once', () => {
    const s = svc();
    const p = s.preview(pushPreview).preview;
    s.recordUncertain('push', p.binding);
    expect(() => s.execute(pushPreview, { binding: p.binding, approvedBy: 'op' })).toThrow(
      /reconcile/i,
    );
    expect(s.reconcilePush(p.binding, 'bbb')).toBe('completed');
    expect(() => s.execute(pushPreview, { binding: p.binding, approvedBy: 'op' })).toThrow(
      /already|reconcile/i,
    );
  });
  it('revocation survives restart (new instance over same file)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
    const path = join(dir, 'state.json');
    const s1 = new GitPermissionService(path, base);
    const p = s1.preview(pushPreview).preview;
    s1.revoke(p.binding);
    const s2 = new GitPermissionService(path, base);
    expect(() => s2.execute(pushPreview, { binding: p.binding, approvedBy: 'op' })).toThrow(
      /revoked/i,
    );
  });
  it('covers missing approver, non-push uncertainty, unknown reconcile, fixed-scope automatic, corrupt state', () => {
    const s = svc();
    const p = s.preview(branchPreview).preview;
    expect(() => s.execute(branchPreview, { binding: p.binding })).toThrow(/explicit approval/i);
    expect(() => s.recordUncertain('commit', p.binding)).toThrow(/only push/i);
    expect(() => s.reconcilePush(p.binding, 'bbb')).toThrow(/no uncertain/i);
    const auto = svc({ branch: 'deny', commit: 'deny', push: 'automatic' });
    const fp = { ...pushPreview, fixedScope: true };
    expect(auto.execute(fp, { binding: auto.preview(fp).preview.binding }).status).toBe('completed');
    const dir = mkdtempSync(join(tmpdir(), 'git-perm-')); const path = join(dir, 's.json'); writeFileSync(path, 'not json', 'utf8');
    expect(new GitPermissionService(path, base).preview(branchPreview).preview.binding).toBeTruthy();
  });
  it('clone grant covers onboarding only', () => {
    const s = svc();
    expect(() =>
      s.execute({ kind: 'clone' as never, repoId: 'r1', remoteId: 'origin' } as GitPreview, {
        binding: 'x',
      }),
    ).toThrow(/clone/i);
  });
});
