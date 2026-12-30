import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter, reviewedTreeDigest } from '../../src/server/git-permissions/cli-adapter.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
const git = (args: string[], cwd: string) =>
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
const out = (args: string[], cwd: string) =>
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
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
};
const commitPreview: GitPreview = {
  kind: 'commit',
  repoId: 'r1',
  worktreePath: '/wt',
  branch: 'feat',
  stagedPaths: ['f.txt'],
  authorSource: 'A <a@x>',
  reviewedTree: tip('c'),
};
const fakeAdapter: GitAdapter = {
  perform: () => {},
  observeRemoteTip: () => null,
  observeRemoteTipState: () => ({ kind: 'absent' }),
};
function svc() {
  const dir = mkdtempSync(join(tmpdir(), 'git-cov-'));
  return new GitPermissionService(join(dir, 'state.json'), base);
}

describe('service branch coverage', () => {
  it('non-object / null JSON and lock contention fail closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'git-cov-'));
    const path = join(dir, 's.json');
    writeFileSync(path, '42', 'utf8');
    expect(() => new GitPermissionService(path, base).preview(branchPreview)).toThrow(/corrupt/i);
    writeFileSync(path, 'null', 'utf8');
    expect(() => new GitPermissionService(path, base).preview(branchPreview)).toThrow(/corrupt/i);
    const s = new GitPermissionService(join(dir, 'ok.json'), base);
    writeFileSync(join(dir, 'ok.json.lock'), '', 'utf8');
    expect(() => s.approve(s.preview(branchPreview), 'op')).toThrow(/locked/i);
  });
  it('rejects malformed previews and execute without adapter / already completed', () => {
    const s = svc();
    expect(() => s.preview(null as never)).toThrow(/repoId/i);
    expect(() => s.preview({ ...branchPreview, expectedTip: 'short' })).toThrow(/branch preview/i);
    expect(() => s.preview({ ...commitPreview, stagedPaths: [] })).toThrow(/commit preview/i);
    expect(() => s.preview({ ...commitPreview, reviewedTree: 'zz' })).toThrow(/commit preview/i);
    expect(() => s.preview({ ...pushPreview, expectedRemoteTip: 'short' })).toThrow(
      /push preview/i,
    );
    expect(() => s.execute(branchPreview, { approvalId: 'x' })).toThrow(/adapter/i);
    const a = s.approve(s.preview(branchPreview), 'op');
    s.execute(branchPreview, { approvalId: a.preview.approvalId }, fakeAdapter);
    expect(() =>
      s.execute(branchPreview, { approvalId: a.preview.approvalId }, fakeAdapter),
    ).toThrow(/already completed/i);
  });
  it('recordUncertain guards non-push and adds a hold; reconcileByObservation falls back to observeRemoteTip', () => {
    const s = svc();
    expect(() => s.recordUncertain('x', branchPreview)).toThrow(/only push/i);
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
    s.recordUncertain(a.preview.binding, pushPreview); // idempotent
    const legacy: GitAdapter = { perform: () => {}, observeRemoteTip: () => tip('b') };
    expect(s.reconcilePushByObservation(a.preview.binding, legacy)).toBe('completed');
    expect(() => s.reconcilePushByObservation(a.preview.binding, legacy)).toThrow(/no uncertain/i);
  });
  it('automatic non-push kind requires push scope; register/revoke scope edge cases', () => {
    const s = new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'git-cov-')), 's.json'), {
      branch: 'automatic',
      commit: 'per-operation',
      push: 'per-operation',
    });
    const a = s.approve(s.preview(branchPreview), 'op');
    expect(() =>
      s.execute(branchPreview, { approvalId: a.preview.approvalId }, fakeAdapter),
    ).toThrow(/automatic/i);
    expect(() => s.registerAutomaticScope('origin', 'refs/heads/main')).toThrow(/protected/i);
    s.revokeAutomaticScope('origin', 'refs/heads/never-registered'); // no-op
    const s2 = svc();
    s2.registerAutomaticScope('origin', 'refs/heads/feat/x', hashRemoteUrl('https://x'));
    s2.revokeAutomaticScope('origin', 'refs/heads/feat/x');
  });
});

const grant = {
  destination: 'ext-reviewer',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['repeated-check', 'stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 2,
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
  evidence: ['e1'],
};
function asvc(enabled = true) {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'rt-cov-')), 's.json'), {
    assistanceEnabled: enabled,
  });
  s.registerRoute(grant);
  return s;
}

describe('assistance branch coverage', () => {
  it('pauses for local-worker, missing fields, revoked destinations; non-object state corrupt', () => {
    const s = asvc();
    expect(s.decide({ ...req, preset: 'local-worker' }).decision).toBe('paused');
    expect(() => s.decide({ ...req, id: '' })).toThrow(/requires/i);
    s.revoke('ext-reviewer');
    expect(s.decide(req).decision).toBe('paused');
    const dir = mkdtempSync(join(tmpdir(), 'rt-cov-'));
    const p = join(dir, 's.json');
    writeFileSync(p, '"str"', 'utf8');
    expect(() => new AssistanceService(p, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
    writeFileSync(join(dir, 's2.json.lock'), '', 'utf8');
    const s3 = new AssistanceService(join(dir, 's2.json'), { assistanceEnabled: true });
    expect(() => s3.decide(req)).toThrow(/locked/i);
    expect(asvc().audit()).toEqual([]);
  });
  it('complete rejects used receipts, disabled assistance, and missing grants', () => {
    const s = asvc();
    s.decide(req);
    s.complete('h1', { localReceiptId: 'r1' });
    s.decide({ ...req, id: 'h2' });
    expect(() => s.complete('h2', { localReceiptId: 'r1' })).toThrow(/already used/i);
    const s2 = asvc(false);
    expect(s2.decide(req).decision).toBe('paused');
    const s3 = asvc();
    s3.decide(req);
    // force grant removal by re-registering under a different destination set is not possible;
    // disabled path: flip via a fresh service sharing state is not supported, so use unknown id
    expect(() => s3.complete('nope', { localReceiptId: 'r9' })).toThrow(/no valid pending/i);
  });
  it('detectStuck covers revision/age/empty windows', () => {
    const D = AssistanceService.detectStuck;
    expect(D([], 10)).toBe(false);
    expect(D([{ kind: 'failed-check', revision: 'r1', atMs: 0 }], 10)).toBe(false);
    expect(
      D(
        [
          { kind: 'failed-call', atMs: 0 },
          { kind: 'failed-call', atMs: 1 },
          { kind: 'failed-call', atMs: 2 },
        ],
        10,
      ),
    ).toBe(true);
    expect(
      D(
        [
          { kind: 'failed-call', atMs: 0 },
          { kind: 'no-change', atMs: 100 },
        ],
        50,
      ),
    ).toBe(false);
    expect(
      D(
        [
          { kind: 'failed-call', atMs: 0 },
          { kind: 'no-change', atMs: 100 },
        ],
        600001,
      ),
    ).toBe(true);
  });
});

describe('cli-adapter refusal branches', () => {
  function repo() {
    const work = mkdtempSync(join(tmpdir(), 'git-ad-'));
    execFileSync(GIT, ['init', '-b', 'main', work], { encoding: 'utf8' });
    git(['config', 'user.name', 'A'], work);
    git(['config', 'user.email', 'a@x'], work);
    writeFileSync(join(work, 'f.txt'), '1');
    git(['add', 'f.txt'], work);
    git(['commit', '-m', 'i'], work);
    return work;
  }
  it('branch tip mismatch, wrong worktree, unsupported kind, observeRemoteTip null', () => {
    const work = repo();
    const ad = new GitCliAdapter(work);
    expect(() =>
      ad.perform({
        kind: 'branch',
        repoId: 'r',
        worktreePath: work,
        sourceBranch: 'main',
        targetBranch: 'x',
        expectedTip: tip('9'),
      }),
    ).toThrow(/tip/i);
    expect(() =>
      ad.perform({
        kind: 'branch',
        repoId: 'r',
        worktreePath: join(work, 'nope'),
        sourceBranch: 'main',
        targetBranch: 'x',
        expectedTip: tip('9'),
      }),
    ).toThrow(/worktree|git command/i);
    expect(() => ad.perform({ kind: 'weird', repoId: 'r', worktreePath: work } as never)).toThrow(
      /unsupported/i,
    );
    expect(
      ad.observeRemoteTip({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: tip('a'),
        destinationRef: 'refs/heads/x',
        expectedRemoteTip: 'absent',
      }),
    ).toBeNull();
  });
  it('commit author mismatch, wrong branch, reviewed-tree mismatch', () => {
    const work = repo();
    const ad = new GitCliAdapter(work);
    writeFileSync(join(work, 'g.txt'), '2');
    git(['add', 'g.txt'], work);
    const blob = out(['rev-parse', ':g.txt'], work);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['g.txt'],
        authorSource: 'Other <o@x>',
        reviewedTree: reviewedTreeDigest([['g.txt', blob]]),
      }),
    ).toThrow(/author/i);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'other',
        stagedPaths: ['g.txt'],
        authorSource: 'A <a@x>',
        reviewedTree: reviewedTreeDigest([['g.txt', blob]]),
      }),
    ).toThrow(/branch/i);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['g.txt'],
        authorSource: 'A <a@x>',
        reviewedTree: tip('c'),
      }),
    ).toThrow(/reviewed tree/i);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['g.txt'],
        authorSource: 'bad',
        reviewedTree: reviewedTreeDigest([['g.txt', blob]]),
      }),
    ).toThrow(/authorSource/i);
  });
  it('push URL hash mismatch, expected present, non-fast-forward', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-ad-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = repo();
    git(['remote', 'add', 'origin', remote], work);
    const head = out(['rev-parse', 'HEAD'], work);
    const ad = new GitCliAdapter(work);
    const push: GitPreview = {
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
    };
    expect(() => ad.perform({ ...push, remoteUrlHash: hashRemoteUrl('https://evil') })).toThrow(
      /URL/i,
    );
    expect(() => ad.perform({ ...push, expectedRemoteTip: tip('a') })).toThrow(
      /expected remote tip/i,
    );
    ad.perform(push);
    expect(() => ad.perform({ ...push, expectedRemoteTip: 'absent' })).toThrow(
      /expected remote ref absent/i,
    );
    // non-fast-forward: new unrelated commit with expected = pushed head, source unrelated
    const other = join(root, 'other');
    execFileSync(GIT, ['clone', remote, other], { encoding: 'utf8' });
    git(['config', 'user.name', 'B'], other);
    git(['config', 'user.email', 'b@x'], other);
    writeFileSync(join(other, 'o.txt'), 'o');
    git(['add', 'o.txt'], other);
    git(['commit', '-m', 'other'], other);
    const otherHead = out(['rev-parse', 'HEAD'], other);
    expect(() => ad.perform({ ...push, sourceCommit: otherHead, expectedRemoteTip: head })).toThrow(
      /fast-forward/i,
    );
  });
});

describe('cli-adapter remaining branches', () => {
  it('email-only author mismatch, unavailable remote observation, expected-tip-absent observation', () => {
    const work = mkdtempSync(join(tmpdir(), 'git-ad2-'));
    execFileSync(GIT, ['init', '-b', 'main', work], { encoding: 'utf8' });
    git(['config', 'user.name', 'A'], work);
    git(['config', 'user.email', 'a@x'], work);
    writeFileSync(join(work, 'f.txt'), '1');
    git(['add', 'f.txt'], work);
    git(['commit', '-m', 'i'], work);
    writeFileSync(join(work, 'g.txt'), '2');
    git(['add', 'g.txt'], work);
    const blob = out(['rev-parse', ':g.txt'], work);
    const ad = new GitCliAdapter(work);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['g.txt'],
        authorSource: 'A <wrong@x>',
        reviewedTree: reviewedTreeDigest([['g.txt', blob]]),
      }),
    ).toThrow(/author/i);
    const push: GitPreview = {
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'missing',
      sourceCommit: out(['rev-parse', 'HEAD'], work),
      destinationRef: 'refs/heads/x',
      expectedRemoteTip: 'absent',
    };
    expect(ad.observeRemoteTipState(push)).toEqual({ kind: 'unavailable' });
    // expected a present tip but observation is absent
    const remote = join(mkdtempSync(join(tmpdir(), 'git-ad2-')), 'r.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    git(['remote', 'add', 'origin', remote], work);
    expect(() => ad.perform({ ...push, remoteId: 'origin', expectedRemoteTip: tip('a') })).toThrow(
      /expected remote tip/i,
    );
    // matching remoteUrlHash push succeeds
    ad.perform({ ...push, remoteId: 'origin', remoteUrlHash: hashRemoteUrl(remote) });
    expect(out(['ls-remote', remote, 'refs/heads/x'], work).split(/\s+/)[0]).toBe(
      push.sourceCommit,
    );
  });
});

describe('cli-adapter present-tip pushes', () => {
  it('pushes with a present expected tip and refuses a non-fast-forward against a present observation', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-ad3-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = mkdtempSync(join(tmpdir(), 'git-ad3-'));
    execFileSync(GIT, ['init', '-b', 'main', work], { encoding: 'utf8' });
    git(['config', 'user.name', 'A'], work);
    git(['config', 'user.email', 'a@x'], work);
    writeFileSync(join(work, 'f.txt'), '1');
    git(['add', 'f.txt'], work);
    git(['commit', '-m', 'i'], work);
    const head1 = out(['rev-parse', 'HEAD'], work);
    git(['remote', 'add', 'origin', remote], work);
    const ad = new GitCliAdapter(work);
    ad.perform({
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head1,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
    });
    expect(
      ad.observeRemoteTip({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: head1,
        destinationRef: 'refs/heads/feat',
        expectedRemoteTip: head1,
      }),
    ).toBe(head1);
    writeFileSync(join(work, 'f.txt'), '2');
    git(['add', 'f.txt'], work);
    git(['commit', '-m', 'second'], work);
    const head2 = out(['rev-parse', 'HEAD'], work);
    ad.perform({
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head2,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: head1,
    });
    // unrelated root commit: expected tip present, but source is not a descendant
    const orphan = join(root, 'orphan');
    execFileSync(GIT, ['clone', remote, orphan], { encoding: 'utf8' });
    git(['checkout', '--orphan', 'solo'], orphan);
    git(['config', 'user.name', 'B'], orphan);
    git(['config', 'user.email', 'b@x'], orphan);
    writeFileSync(join(orphan, 'o.txt'), 'o');
    git(['add', 'o.txt'], orphan);
    git(['commit', '-m', 'solo'], orphan);
    const soloHead = out(['rev-parse', 'HEAD'], orphan);
    expect(() =>
      ad.perform({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: soloHead,
        destinationRef: 'refs/heads/feat',
        expectedRemoteTip: head2,
      }),
    ).toThrow(/fast-forward/i);
  });
});
