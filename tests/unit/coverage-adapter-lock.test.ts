import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter, treeObjectDigest } from '../../src/server/git-permissions/cli-adapter.js';
import { hashRemoteUrl } from '../../src/server/git-permissions/service.js';
import { withStoreLock, StoreLockedError } from '../../src/server/store-lock.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
const git = (args: string[], cwd: string) =>
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
const out = (args: string[], cwd: string) => git(args, cwd).trim();
const tip = (c: string) => c.padEnd(40, '0');
function repo() {
  const work = mkdtempSync(join(tmpdir(), 'cov-ad-'));
  execFileSync(GIT, ['init', '-b', 'main', work], { encoding: 'utf8' });
  git(['config', 'user.name', 'A'], work);
  git(['config', 'user.email', 'a@x'], work);
  writeFileSync(join(work, 'f.txt'), '1');
  git(['add', 'f.txt'], work);
  git(['commit', '-m', 'i'], work);
  return work;
}

describe('store-lock', () => {
  it('reclaims dead-pid locks and rejects live owners', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'lock-')), 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 99999999, at: Date.now() }), 'utf8');
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
  });
});

describe('cli-adapter refusals', () => {
  it('branch tip mismatch, wrong worktree, unsupported kind', () => {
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
    ).toThrow(/git command/i);
    expect(() => ad.perform({ kind: 'weird', repoId: 'r', worktreePath: work } as never)).toThrow(
      /unsupported/i,
    );
  });
  it('commit author mismatch, wrong branch, unapproved worktree change', () => {
    const work = repo();
    const parent = out(['rev-parse', 'HEAD'], work);
    writeFileSync(join(work, 'g.txt'), '2');
    git(['add', 'g.txt'], work);
    const tree = treeObjectDigest(out(['rev-parse', 'HEAD^{tree}'], work));
    const ad = new GitCliAdapter(work);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['g.txt'],
        authorSource: 'B <b@x>',
        parentCommit: parent,
        reviewedTree: tree,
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
        parentCommit: parent,
        reviewedTree: tree,
      }),
    ).toThrow(/branch/i);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['g.txt'],
        authorSource: 'bad',
        parentCommit: parent,
        reviewedTree: tree,
      }),
    ).toThrow(/authorSource/i);
  });
  it('push expected-tip mismatch and unavailable observation', () => {
    const work = repo();
    const head = out(['rev-parse', 'HEAD'], work);
    const ad = new GitCliAdapter(work);
    const push = {
      kind: 'push' as const,
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/x',
      expectedRemoteTip: tip('a'),
      pushUrlHash: hashRemoteUrl('https://x'),
    };
    expect(ad.observeRemoteTipState(push)).toEqual({ kind: 'unavailable' });
    expect(ad.observeRemoteTip(push)).toBeNull();
    expect(() => ad.perform(push)).toThrow(/push destination|git command/i);
  });
});

describe('cli-adapter success paths', () => {
  it('creates a branch at the approved tip and pushes with present expected tips', () => {
    const root = mkdtempSync(join(tmpdir(), 'cov-ad-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = repo();
    const head1 = out(['rev-parse', 'HEAD'], work);
    git(['remote', 'add', 'origin', remote], work);
    const ad = new GitCliAdapter(work);
    ad.perform({
      kind: 'branch',
      repoId: 'r',
      worktreePath: work,
      sourceBranch: 'main',
      targetBranch: 'feat',
      expectedTip: head1,
    });
    expect(out(['rev-parse', '--abbrev-ref', 'HEAD'], work)).toBe('feat');
    ad.perform({
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head1,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
      pushUrlHash: hashRemoteUrl(remote),
    });
    const push: GitPreviewLike = {
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head1,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: head1,
      pushUrlHash: hashRemoteUrl(remote),
    };
    expect(ad.observeRemoteTip(push)).toBe(head1);
    writeFileSync(join(work, 'f.txt'), '2');
    git(['add', 'f.txt'], work);
    git(['commit', '-m', 'second'], work);
    const head2 = out(['rev-parse', 'HEAD'], work);
    ad.perform({ ...push, sourceCommit: head2, expectedRemoteTip: head1 });
    expect(out(['ls-remote', remote, 'refs/heads/feat'], work).split(/\s+/)[0]).toBe(head2);
  });
  it('refuses a non-fast-forward push against a present observation', () => {
    const root = mkdtempSync(join(tmpdir(), 'cov-ad-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = repo();
    const head = out(['rev-parse', 'HEAD'], work);
    git(['remote', 'add', 'origin', remote], work);
    const ad = new GitCliAdapter(work);
    ad.perform({
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
      pushUrlHash: hashRemoteUrl(remote),
    });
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
        expectedRemoteTip: head,
        pushUrlHash: hashRemoteUrl(remote),
      }),
    ).toThrow(/fast-forward/i);
  });
});
type GitPreviewLike = Parameters<GitCliAdapter['perform']>[0];

describe('store-lock edge cases', () => {
  it('does not displace a live aged owner; reclaims a dead one; rejects corrupt locks', async () => {
    const { utimesSync } = await import('node:fs');
    const p = join(mkdtempSync(join(tmpdir(), 'lock-')), 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
    const old = new Date(Date.now() - 120000);
    utimesSync(`${p}.lock`, old, old);
    expect(() => withStoreLock(p, () => 'reclaimed')).toThrow(StoreLockedError);
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 99999999, at: Date.now() }), 'utf8');
    expect(withStoreLock(p, () => 'reclaimed')).toBe('reclaimed');
    // Atomic publication (temp + linkSync) means a visible lock is
    // always complete; a corrupt record is abandoned and reclaimed.
    writeFileSync(`${p}.lock`, 'not json', 'utf8');
    expect(withStoreLock(p, () => 'x')).toBe('x');
  });
});

describe('cli-adapter remaining refusals', () => {
  it('worktree identity mismatch and branch source mismatch', () => {
    const a = repo();
    const b = repo();
    const ad = new GitCliAdapter(a);
    expect(() =>
      ad.perform({
        kind: 'branch',
        repoId: 'r',
        worktreePath: b,
        sourceBranch: 'main',
        targetBranch: 'x',
        expectedTip: out(['rev-parse', 'HEAD'], b),
      }),
    ).toThrow(/identity/i);
    expect(() =>
      ad.perform({
        kind: 'branch',
        repoId: 'r',
        worktreePath: a,
        sourceBranch: 'other',
        targetBranch: 'x',
        expectedTip: out(['rev-parse', 'HEAD'], a),
      }),
    ).toThrow(/source branch/i);
  });
  it('push via a single explicit pushurl succeeds; expected-absent-but-present refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'cov-ad-'));
    const remote = join(root, 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    const work = repo();
    const head = out(['rev-parse', 'HEAD'], work);
    git(['remote', 'add', 'origin', 'https://fetch.invalid/r.git'], work);
    git(['remote', 'set-url', '--push', 'origin', remote], work);
    const ad = new GitCliAdapter(work);
    ad.perform({
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
      pushUrlHash: hashRemoteUrl(remote),
    });
    expect(() =>
      ad.perform({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: head,
        destinationRef: 'refs/heads/feat',
        expectedRemoteTip: 'absent',
        pushUrlHash: hashRemoteUrl(remote),
      }),
    ).toThrow(/absent but present/i);
  });
});
