import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter, reviewedTreeDigest } from '../../src/server/git-permissions/cli-adapter.js';
import { performGitOperation } from '../../src/server/git-permissions/executor.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
  type RemoteObservation,
} from '../../src/server/git-permissions/service.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
function git(args: string[], cwd: string) {
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
}
function out(args: string[], cwd: string): string {
  return execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}
function init(cwd: string, name: string, email: string) {
  execFileSync(GIT, ['init', '-b', 'main', cwd], { encoding: 'utf8' });
  git(['config', 'user.name', name], cwd);
  git(['config', 'user.email', email], cwd);
}
function commitAll(cwd: string, file: string, content: string, msg: string) {
  writeFileSync(join(cwd, file), content);
  git(['add', file], cwd);
  git(['commit', '-m', msg], cwd);
  return out(['rev-parse', 'HEAD'], cwd);
}
function svcFor(_work: string) {
  const dir = mkdtempSync(join(tmpdir(), 'git-svc-'));
  return new GitPermissionService(join(dir, 'state.json'), {
    branch: 'per-operation',
    commit: 'per-operation',
    push: 'per-operation',
  });
}

describe('GitCliAdapter integration (disposable remote)', () => {
  it('commits only the reviewed snapshot; changed file after approval is refused; second author works', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const work = join(root, 'w');
    init(work, 'Author One', 'one@x');
    const base = commitAll(work, 'base.txt', 'base', 'init');
    // stage reviewed v1 plus an unrelated staged entry
    writeFileSync(join(work, 'feat.txt'), 'v1');
    writeFileSync(join(work, 'unrelated.txt'), 'keep');
    git(['add', 'feat.txt', 'unrelated.txt'], work);
    const blob = out(['rev-parse', ':feat.txt'], work);
    const preview: GitPreview = {
      kind: 'commit',
      repoId: 'r1',
      worktreePath: work,
      branch: 'main',
      stagedPaths: ['feat.txt'],
      authorSource: 'Author One <one@x>',
      reviewedTree: reviewedTreeDigest([['feat.txt', blob]]),
    };
    const svc = svcFor(work);
    const approved = svc.approve(svc.preview(preview), 'op');
    // tamper working tree after approval
    writeFileSync(join(work, 'feat.txt'), 'v2-unreviewed');
    expect(() => performGitOperation(svc, preview, approved.preview.approvalId)).toThrow(
      /changed|snapshot/i,
    );
    writeFileSync(join(work, 'feat.txt'), 'v1');
    expect(performGitOperation(svc, preview, approved.preview.approvalId).status).toBe('completed');
    expect(out(['show', 'HEAD:feat.txt'], work)).toBe('v1');
    // unrelated staged entry remains staged, not committed
    expect(out(['diff', '--cached', '--name-only'], work)).toContain('unrelated.txt');
    expect(base).toBeTruthy();
    // second author with their own snapshot
    git(['config', 'user.name', 'Author Two'], work);
    git(['config', 'user.email', 'two@x'], work);
    writeFileSync(join(work, 'second.txt'), 'two');
    git(['add', 'second.txt'], work);
    const p2: GitPreview = {
      ...preview,
      stagedPaths: ['second.txt'],
      authorSource: 'Author Two <two@x>',
      reviewedTree: reviewedTreeDigest([['second.txt', out(['rev-parse', ':second.txt'], work)]]),
    };
    const a2 = svc.approve(svc.preview(p2), 'op');
    expect(performGitOperation(svc, p2, a2.preview.approvalId).status).toBe('completed');
    expect(out(['log', '-1', '--format=%an <%ae>'], work)).toBe('Author Two <two@x>');
  });

  it('pushes reviewed commit with expected-tip lease; moved remote is refused unchanged', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = join(root, 'w');
    init(work, 'A', 'a@x');
    const head = commitAll(work, 'f.txt', '1', 'i');
    git(['remote', 'add', 'origin', remote], work);
    const preview: GitPreview = {
      kind: 'push',
      repoId: 'r1',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/main',
      expectedRemoteTip: 'absent',
      remoteUrlHash: hashRemoteUrl(out(['remote', 'get-url', 'origin'], work)),
    };
    // main is protected; use a feature ref instead
    preview.destinationRef = 'refs/heads/feat';
    const svc = svcFor(work);
    const a = svc.approve(svc.preview(preview), 'op');
    expect(performGitOperation(svc, preview, a.preview.approvalId).status).toBe('completed');
    expect(out(['ls-remote', remote, 'refs/heads/feat'], work).split(/\s+/)[0]).toBe(head);
    // second push with stale expected tip must be refused and remote unchanged
    commitAll(work, 'f.txt', '2', 'second');
    const head2 = out(['rev-parse', 'HEAD'], work);
    const stale: GitPreview = { ...preview, sourceCommit: head2, expectedRemoteTip: 'absent' };
    const a2 = svc.approve(svc.preview(stale), 'op');
    expect(() => performGitOperation(svc, stale, a2.preview.approvalId)).toThrow(
      /expected remote/i,
    );
    expect(out(['ls-remote', remote, 'refs/heads/feat'], work).split(/\s+/)[0]).toBe(head);
  });

  it('adapter that applies then throws leaves a hold; reconcile by trusted observation after restart', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = join(root, 'w');
    init(work, 'A', 'a@x');
    const head = commitAll(work, 'f.txt', '1', 'i');
    git(['remote', 'add', 'origin', remote], work);
    const svc = svcFor(work);
    const preview: GitPreview = {
      kind: 'push',
      repoId: 'r1',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
    };
    const a = svc.approve(svc.preview(preview), 'op');
    const real = new GitCliAdapter(work);
    const appliesThenThrows: GitAdapter = {
      perform: (p) => {
        real.perform(p);
        throw new Error('response lost');
      },
      observeRemoteTip: (p) => real.observeRemoteTip(p),
      observeRemoteTipState: (p): RemoteObservation => real.observeRemoteTipState(p),
    };
    expect(() =>
      svc.execute(preview, { approvalId: a.preview.approvalId }, appliesThenThrows),
    ).toThrow(/uncertain/i);
    // restart: a fresh service on the same state file still blocks retry
    const svc2 = new GitPermissionService((svc as unknown as { path: string }).path, {
      branch: 'per-operation',
      commit: 'per-operation',
      push: 'per-operation',
    });
    const a2 = svc2.approve(svc2.preview({ ...preview, expectedRemoteTip: head }), 'op');
    expect(() =>
      svc2.execute(
        { ...preview, expectedRemoteTip: head },
        { approvalId: a2.preview.approvalId },
        real,
      ),
    ).toThrow(/reconciled/i);
    expect(svc2.reconcilePushByObservation(a.preview.binding, real)).toBe('completed');
  });

  it('branch adapter enforces approved source branch and tip', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const work = join(root, 'w');
    init(work, 'A', 'a@x');
    const tip = commitAll(work, 'f', '1', 'i');
    const adapter = new GitCliAdapter(work);
    adapter.perform({
      kind: 'branch',
      repoId: 'r',
      worktreePath: work,
      sourceBranch: 'main',
      targetBranch: 'feat',
      expectedTip: tip,
    });
    expect(out(['rev-parse', '--abbrev-ref', 'HEAD'], work)).toBe('feat');
    expect(() =>
      adapter.perform({
        kind: 'branch',
        repoId: 'r',
        worktreePath: work,
        sourceBranch: 'main',
        targetBranch: 'x',
        expectedTip: tip,
      }),
    ).toThrow(/source branch/i);
  });
});
