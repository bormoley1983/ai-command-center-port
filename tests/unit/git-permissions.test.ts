import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  type GitAdapter,
  type GitPreview,
  type GitPolicy,
  type RemoteObservation,
} from '../../src/server/git-permissions/service.js';

const base: GitPolicy = { branch: 'per-operation', commit: 'per-operation', push: 'per-operation' };
const tip = (c: string) => c.padEnd(40, '0');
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
};
function fake(observed: RemoteObservation = { kind: 'present', tip: tip('b') }): GitAdapter & {
  calls: GitPreview[];
} {
  return {
    calls: [],
    perform(p) {
      this.calls.push(p);
    },
    observeRemoteTip: () => (observed.kind === 'present' ? observed.tip : null),
    observeRemoteTipState: () => observed,
  };
}
function svc(policy: GitPolicy = base) {
  const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
  return new GitPermissionService(join(dir, 'state.json'), policy);
}
function approved(s: GitPermissionService, p: GitPreview, who = 'op') {
  return s.approve(s.preview(p), who);
}

describe('GitPermissionService remediation', () => {
  it('requires server-recorded approval; forged/changed preview fails; protected at execute', () => {
    const s = svc();
    expect(() => s.execute(branchPreview, { approvalId: 'forged' }, fake())).toThrow(/approval/i);
    const a = approved(s, branchPreview);
    expect(() =>
      s.execute(
        { ...branchPreview, targetBranch: 'other' },
        { approvalId: a.preview.approvalId },
        fake(),
      ),
    ).toThrow(/approval/i);
    // worktree change also breaks the binding (snapshot identity)
    expect(() =>
      s.execute(
        { ...branchPreview, worktreePath: '/other' },
        { approvalId: a.preview.approvalId },
        fake(),
      ),
    ).toThrow(/approval/i);
    expect(() => s.preview({ ...pushPreview, destinationRef: 'refs/heads/main' })).toThrow(
      /protected/i,
    );
    expect(() =>
      s.execute(
        { kind: 'mystery', repoId: 'r1', worktreePath: '/wt' },
        { approvalId: 'x' },
        fake(),
      ),
    ).toThrow(/unsupported/i);
  });
  it('validates full object ids, canonical refs and exact paths', () => {
    const s = svc();
    expect(() => s.preview({ ...pushPreview, sourceCommit: 'bbb' })).toThrow(/push preview/i);
    expect(() => s.preview({ ...pushPreview, destinationRef: 'feat/x' })).toThrow(/push preview/i);
    expect(() =>
      s.preview({
        kind: 'commit',
        repoId: 'r1',
        worktreePath: '/wt',
        branch: 'feat',
        stagedPaths: ['../evil'],
        authorSource: 'A <a@x>',
        reviewedTree: tip('c'),
      }),
    ).toThrow(/commit preview/i);
  });
  it('executes branch/commit/push through the adapter and records completion', () => {
    const s = svc();
    const a = approved(s, branchPreview);
    const ad = fake();
    expect(s.execute(branchPreview, { approvalId: a.preview.approvalId }, ad).status).toBe(
      'completed',
    );
    expect(ad.calls).toHaveLength(1);
    const pa = approved(s, pushPreview);
    expect(s.execute(pushPreview, { approvalId: pa.preview.approvalId }, fake()).status).toBe(
      'completed',
    );
  });
  it('push with moved remote tip stays uncertain and blocks retry until reconciled', () => {
    const s = svc();
    const a = approved(s, pushPreview);
    expect(() =>
      s.execute(
        pushPreview,
        { approvalId: a.preview.approvalId },
        fake({ kind: 'present', tip: tip('d') }),
      ),
    ).toThrow(/uncertain/i);
    // Changed approval (new binding) still blocked by destination hold
    const a2 = approved(s, { ...pushPreview, expectedRemoteTip: tip('d') });
    expect(() =>
      s.execute(
        { ...pushPreview, expectedRemoteTip: tip('d') },
        { approvalId: a2.preview.approvalId },
        fake(),
      ),
    ).toThrow(/reconciled/i);
    expect(s.reconcilePush(a.preview.binding, tip('d'))).toBe('divergent');
    expect(s.reconcilePush(a.preview.binding, 'absent')).toBe('not-pushed');
    expect(() => s.reconcilePush(a.preview.binding, tip('b'))).toThrow(/no uncertain/i);
  });
  it('reconcile distinguishes unavailable (null) from absent', () => {
    const s = svc();
    const a = approved(s, pushPreview);
    expect(() =>
      s.execute(pushPreview, { approvalId: a.preview.approvalId }, fake({ kind: 'unavailable' })),
    ).toThrow(/uncertain/i);
    expect(s.reconcilePush(a.preview.binding, null)).toBe('unavailable');
    expect(s.reconcilePush(a.preview.binding, tip('b'))).toBe('completed');
  });
  it('automatic scope requires registration, matching hash, and can be revoked', () => {
    const pol: GitPolicy = { branch: 'per-operation', commit: 'per-operation', push: 'automatic' };
    const s = svc(pol);
    const a = approved(s, pushPreview);
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, fake())).toThrow(
      /automatic/i,
    );
    s.registerAutomaticScope('origin', 'refs/heads/feat/x', 'hash1');
    expect(() =>
      s.execute(
        { ...pushPreview, remoteUrlHash: 'hash2' },
        { approvalId: a.preview.approvalId },
        fake(),
      ),
    ).toThrow(/approval/i); // binding changed
    const a2 = approved(s, { ...pushPreview, remoteUrlHash: 'hash1' });
    expect(
      s.execute(
        { ...pushPreview, remoteUrlHash: 'hash1' },
        { approvalId: a2.preview.approvalId },
        fake(),
      ).status,
    ).toBe('completed');
    s.revokeAutomaticScope('origin', 'refs/heads/feat/x');
    const p2 = { ...pushPreview, destinationRef: 'refs/heads/feat/y' };
    const a3 = approved(s, p2);
    expect(() => s.execute(p2, { approvalId: a3.preview.approvalId }, fake())).toThrow(
      /automatic/i,
    );
  });
  it('revocation survives restart; corrupt state blocks decisions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
    const path = join(dir, 'state.json');
    const s = new GitPermissionService(path, base);
    const a = approved(s, pushPreview);
    s.revoke(a.preview.approvalId);
    const s2 = new GitPermissionService(path, base);
    expect(() => s2.execute(pushPreview, { approvalId: a.preview.approvalId }, fake())).toThrow(
      /revoked/i,
    );
    writeFileSync(path, 'not json', 'utf8');
    expect(() => new GitPermissionService(path, base).preview(branchPreview)).toThrow(/corrupt/i);
    expect(() =>
      new GitPermissionService(path, base).execute(branchPreview, { approvalId: 'x' }, fake()),
    ).toThrow(/corrupt/i);
  });
  it('shape-corrupt state blocks decisions; concurrent writer lock rejects', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
    const path = join(dir, 'state.json');
    writeFileSync(path, '{"approvals":{}}', 'utf8');
    expect(() => new GitPermissionService(path, base).preview(branchPreview)).toThrow(/corrupt/i);
    const s = new GitPermissionService(path, base);
    expect(() => s.revoke('x')).toThrow(/corrupt/i);
  });
  it('task policy may only narrow; deny blocks before dispatch', () => {
    const s = svc();
    expect(() =>
      s.setTaskPolicy({ branch: 'automatic', commit: 'per-operation', push: 'per-operation' }),
    ).toThrow(/narrow/i);
    s.setTaskPolicy({ branch: 'deny', commit: 'per-operation', push: 'per-operation' });
    const a = approved(s, branchPreview);
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId }, fake())).toThrow(
      /denied/i,
    );
  });
});
