import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  gitBinding,
  type GitAdapter,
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
const pushPreview: GitPreview = {
  kind: 'push',
  repoId: 'r1',
  remoteId: 'origin',
  sourceCommit: 'bbb',
  destinationRef: 'refs/heads/feat/x',
  expectedRemoteTip: 'ccc',
};
const fake = (observed: string | null = 'bbb'): GitAdapter & { calls: GitPreview[] } => ({
  calls: [],
  perform(p) {
    this.calls.push(p);
  },
  observeRemoteTip: () => observed,
});
function svc(policy: GitPolicy = base) {
  const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
  return new GitPermissionService(join(dir, 'state.json'), policy);
}
function approved(s: GitPermissionService, p: GitPreview, who = 'op') {
  return s.approve(s.preview(p), who);
}

describe('GitPermissionService remediation', () => {
  it('requires server-recorded approval; direct/forged binding fails; protected checked at execute', () => {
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
    expect(() => s.preview({ ...pushPreview, destinationRef: 'refs/heads/main' })).toThrow(
      /protected/i,
    );
    expect(() => s.execute({ kind: 'mystery', repoId: 'r1' }, { approvalId: 'x' }, fake())).toThrow(
      /unsupported/i,
    );
    expect(() =>
      s.execute({ kind: 'clone', repoId: 'r1', remoteId: 'origin' }, { approvalId: 'x' }, fake()),
    ).toThrow(/clone/i);
    expect(() => s.preview({ kind: 'commit', repoId: 'r1', branch: 'main' })).toThrow(/requires/i);
  });
  it('task override narrows only; automatic needs server-registered fixed scope', () => {
    const s = svc({ branch: 'deny', commit: 'deny', push: 'per-operation' });
    expect(() => s.setTaskPolicy({ branch: 'automatic', commit: 'deny', push: 'deny' })).toThrow(
      /narrow/i,
    );
    const auto = svc({ branch: 'deny', commit: 'deny', push: 'automatic' });
    const a = approved(auto, pushPreview);
    expect(() => auto.execute(pushPreview, { approvalId: a.preview.approvalId }, fake())).toThrow(
      /fixed scope/i,
    );
    auto.registerAutomaticScope('origin', 'refs/heads/feat/x');
    expect(auto.execute(pushPreview, { approvalId: a.preview.approvalId }, fake()).status).toBe(
      'completed',
    );
    expect(() => auto.registerAutomaticScope('origin', 'refs/heads/main')).toThrow(/protected/i);
  });
  it('push requires observed tip; uncertain holds destination across binding changes until reconcile', () => {
    const s = svc();
    const a = approved(s, pushPreview);
    expect(() => s.execute(pushPreview, { approvalId: a.preview.approvalId }, fake('old'))).toThrow(
      /uncertain/i,
    );
    const changed = approved(s, { ...pushPreview, expectedRemoteTip: 'zzz' });
    expect(() =>
      s.execute(
        { ...pushPreview, expectedRemoteTip: 'zzz' },
        { approvalId: changed.preview.approvalId },
        fake('bbb'),
      ),
    ).toThrow(/reconciled/i);
    expect(s.reconcilePush(a.preview.binding, null)).toBe('divergent');
    expect(s.reconcilePush(a.preview.binding, 'ccc')).toBe('not-pushed');
    expect(() => s.reconcilePush(a.preview.binding, 'bbb')).toThrow(/no uncertain/i);
    const s2 = svc();
    const b = approved(s2, pushPreview);
    expect(() =>
      s2.execute(pushPreview, { approvalId: b.preview.approvalId }, fake('old')),
    ).toThrow(/uncertain/i);
    expect(s2.reconcilePush(b.preview.binding, 'bbb')).toBe('completed');
    expect(() => s2.execute(pushPreview, { approvalId: b.preview.approvalId }, fake())).toThrow(
      /already completed/i,
    );
  });
  it('revocation survives restart; corrupt state blocks decisions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
    const path = join(dir, 'state.json');
    const s1 = new GitPermissionService(path, base);
    const a = approved(s1, pushPreview);
    s1.revoke(a.preview.approvalId);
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
  it('binding is stable and adapter failure is credential-safe', () => {
    expect(gitBinding(branchPreview)).toBe(gitBinding(branchPreview));
    const s = svc();
    const a = approved(s, branchPreview);
    expect(() =>
      s.execute(
        branchPreview,
        { approvalId: a.preview.approvalId },
        {
          perform: () => {
            throw new Error('https://user:secret@host');
          },
          observeRemoteTip: () => null,
        },
      ),
    ).toThrow(/^Git adapter failed$/);
  });
});

describe('GitPermissionService coverage edges', () => {
  it('validates fields, narrowing success, no-adapter, uncertain recording, divergent reconcile, shape-corrupt', () => {
    const s = svc();
    expect(() => s.preview({ kind: 'branch', repoId: 'r', sourceBranch: 'a' })).toThrow(
      /branch preview/i,
    );
    expect(() => s.preview({ kind: 'push', repoId: 'r', remoteId: 'origin' })).toThrow(
      /push preview/i,
    );
    s.setTaskPolicy({ branch: 'deny', commit: 'deny', push: 'deny' });
    expect(() => s.execute(branchPreview, { approvalId: 'x' }, fake())).toThrow(/denied/i);
    const s2 = svc();
    const a = approved(s2, branchPreview);
    expect(() => s2.execute(branchPreview, { approvalId: a.preview.approvalId })).toThrow(
      /adapter/i,
    );
    s2.recordUncertain('b1', pushPreview);
    s2.recordUncertain('b1', pushPreview);
    expect(s2.reconcilePush('b1', 'other')).toBe('divergent');
    const dir = mkdtempSync(join(tmpdir(), 'git-perm-'));
    const path = join(dir, 's.json');
    writeFileSync(path, '{}', 'utf8');
    expect(() => new GitPermissionService(path, base).preview(branchPreview)).toThrow(/corrupt/i);
  });
  it('duplicate automatic scope registration is idempotent', () => {
    const s = svc();
    s.registerAutomaticScope('origin', 'refs/heads/feat/x');
    s.registerAutomaticScope('origin', 'refs/heads/feat/x');
    expect(() => s.preview({ kind: 'clone', repoId: 'r', remoteId: 'origin' })).toThrow(/clone/i);
  });
});
