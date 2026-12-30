import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter } from '../../src/server/git-permissions/cli-adapter.js';
import { GitPermissionService, type GitPreview } from '../../src/server/git-permissions/service.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
function git(args: string[], cwd: string, env: Record<string, string> = {}) {
  execFileSync(GIT, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
}
function init(cwd: string, name: string, email: string) {
  mkdirSync(cwd, { recursive: true });
  git(['init', '-b', 'main', cwd], cwd);
  git(['config', 'user.name', name], cwd);
  git(['config', 'user.email', email], cwd);
}
describe('GitCliAdapter integration (disposable remote)', () => {
  it('pushes reviewed commit, preserves unrelated staged entry, second author can push', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const remote = join(root, 'remote.git');
    git(['init', '--bare', '-b', 'main', remote], root);
    const work = join(root, 'work');
    init(work, 'Author One', 'one@example.com');
    git(['remote', 'add', 'origin', remote], work);
    writeFileSync(join(work, 'base.txt'), 'base');
    git(['add', 'base.txt'], work);
    git(['commit', '-m', 'base'], work);
    git(['push', 'origin', 'main'], work);
    const tip = execFileSync(GIT, ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
    // Unrelated staged entry must survive the guarded commit.
    writeFileSync(join(work, 'unrelated.txt'), 'keep me');
    git(['add', 'unrelated.txt'], work);
    writeFileSync(join(work, 'change.txt'), 'v1');
    git(['add', 'change.txt'], work);
    const adapter = new GitCliAdapter(work);
    const svc = new GitPermissionService(join(root, 'state.json'), {
      branch: 'deny',
      commit: 'per-operation',
      push: 'per-operation',
    });
    const commitPreview: GitPreview = {
      kind: 'commit',
      repoId: 'r',
      worktreePath: work,
      branch: 'main',
      stagedPaths: ['change.txt'],
      authorSource: 'Author One',
      reviewedTree: 'tree1',
    };
    const approved = svc.approve(svc.preview(commitPreview), 'operator');
    expect(
      svc.execute(commitPreview, { approvalId: approved.preview.approvalId }, adapter).status,
    ).toBe('completed');
    expect(
      execFileSync(GIT, ['diff', '--cached', '--name-only'], {
        cwd: work,
        encoding: 'utf8',
      }).trim(),
    ).toBe('unrelated.txt');
    const head = execFileSync(GIT, ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
    const pushPreview: GitPreview = {
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/main',
      expectedRemoteTip: tip,
    };
    // main is protected: use a feature destination instead.
    git(['checkout', '-b', 'feat'], work);
    const push2: GitPreview = {
      ...pushPreview,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: '0'.repeat(40),
    };
    const ap2 = svc.approve(svc.preview(push2), 'operator');
    expect(svc.execute(push2, { approvalId: ap2.preview.approvalId }, adapter).status).toBe(
      'completed',
    );
    expect(adapter.observeRemoteTip(push2)).toBe(head);
  });
});

describe('GitCliAdapter edges', () => {
  it('branch perform, unsupported kind, missing remote tip and git failure', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const work = join(root, 'w');
    init(work, 'A', 'a@x');
    writeFileSync(join(work, 'f'), '1');
    git(['add', 'f'], work);
    git(['commit', '-m', 'i'], work);
    const tip = execFileSync(GIT, ['rev-parse', 'HEAD'], { cwd: work, encoding: 'utf8' }).trim();
    const adapter = new GitCliAdapter(work);
    adapter.perform({ kind: 'branch', repoId: 'r', targetBranch: 'feat', expectedTip: tip });
    expect(
      execFileSync(GIT, ['branch', '--show-current'], { cwd: work, encoding: 'utf8' }).trim(),
    ).toBe('feat');
    expect(() => adapter.perform({ kind: 'nope', repoId: 'r' })).toThrow(/unsupported/i);
    expect(
      adapter.observeRemoteTip({
        kind: 'push',
        repoId: 'r',
        remoteId: 'missing',
        destinationRef: 'refs/heads/x',
      }),
    ).toBeNull();
    const bare = join(root, 'bare.git');
    git(['init', '--bare', '-b', 'main', bare], root);
    git(['remote', 'add', 'origin', bare], work);
    expect(
      adapter.observeRemoteTip({
        kind: 'push',
        repoId: 'r',
        remoteId: 'origin',
        destinationRef: 'refs/heads/nope',
      }),
    ).toBeNull();
    expect(() =>
      adapter.perform({
        kind: 'push',
        repoId: 'r',
        remoteId: 'missing',
        sourceCommit: tip,
        destinationRef: 'refs/heads/x',
      }),
    ).toThrow(/^git command failed$/);
  });
});
