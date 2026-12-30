import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { GitCliAdapter, treeObjectDigest } from '../../src/server/git-permissions/cli-adapter.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
const git = (args: string[], cwd: string) =>
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
const out = (args: string[], cwd: string) => git(args, cwd).trim();
// Template repo is built once per file and copied per test: `git init` +
// config + commit is ~6 child-process spawns, which pushed this file past
// the 5s test timeout under full-suite parallel load on CI runners.
let templateDir: string;
let templateRepo: string;

beforeAll(() => {
  templateDir = mkdtempSync(join(tmpdir(), 'git-int-template-'));
  templateRepo = join(templateDir, 'repo');
  execFileSync(GIT, ['init', '-b', 'main', templateRepo], { encoding: 'utf8' });
  git(['config', 'user.name', 'A'], templateRepo);
  git(['config', 'user.email', 'a@x'], templateRepo);
  writeFileSync(join(templateRepo, 'f.txt'), '1');
  git(['add', 'f.txt'], templateRepo);
  git(['commit', '-m', 'i'], templateRepo);
});

afterAll(() => {
  rmSync(templateDir, { recursive: true, force: true });
});

function repo() {
  const work = mkdtempSync(join(tmpdir(), 'git-int-'));
  cpSync(templateRepo, work, { recursive: true });
  return work;
}
function reviewedTreeFor(work: string, parent: string, paths: string[]): string {
  const tmp = mkdtempSync(join(tmpdir(), 'git-int-tree-'));
  const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index'), GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync(GIT, ['read-tree', `${parent}^{tree}`], { cwd: work, env, stdio: 'pipe' });
  for (const f of paths) {
    const line = out(['ls-files', '-s', '--', f], work).trim();
    const m = /^(\S+) (\S+) \d+\t(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    execFileSync(GIT, ['update-index', '--add', '--cacheinfo', `${m![1]},${m![2]},${m![3]}`], {
      cwd: work,
      env,
      stdio: 'pipe',
    });
  }
  return treeObjectDigest(
    execFileSync(GIT, ['write-tree'], { cwd: work, env, encoding: 'utf8' }).trim(),
  );
}
function svc() {
  return new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'git-int-')), 's.json'), {
    branch: 'per-operation',
    commit: 'per-operation',
    push: 'per-operation',
  });
}

describe('cli-adapter integration', () => {
  it('commits only approved paths, bound to parent and reviewed tree', () => {
    const work = repo();
    const parent = out(['rev-parse', 'HEAD'], work);
    writeFileSync(join(work, 'g.txt'), '2');
    writeFileSync(join(work, 'extra.txt'), 'unapproved');
    git(['add', 'g.txt', 'extra.txt'], work);
    const ad = new GitCliAdapter(work);
    ad.perform({
      kind: 'commit',
      repoId: 'r',
      worktreePath: work,
      branch: 'main',
      stagedPaths: ['g.txt'],
      authorSource: 'A <a@x>',
      parentCommit: parent,
      reviewedTree: reviewedTreeFor(work, parent, ['g.txt']),
    });
    expect(out(['show', '--name-only', '--format=', 'HEAD'], work)).toContain('g.txt');
    expect(out(['ls-files', '--cached', '--', 'extra.txt'], work)).toContain('extra.txt'); // still staged, not committed
  });
  it('refuses parent drift and pathspec metacharacters', () => {
    const work = repo();
    const parent = out(['rev-parse', 'HEAD'], work);
    writeFileSync(join(work, 'a1'), 'x');
    git(['add', 'a1'], work);
    const ad = new GitCliAdapter(work);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: [':(glob)a*'],
        authorSource: 'A <a@x>',
        parentCommit: parent,
        reviewedTree: reviewedTreeFor(work, parent, ['g.txt']),
      }),
    ).toThrow(/pathspec magic/i);
    // Move HEAD: parent no longer matches.
    writeFileSync(join(work, 'h.txt'), 'h');
    git(['add', 'h.txt'], work);
    git(['commit', '-m', 'later'], work);
    expect(() =>
      ad.perform({
        kind: 'commit',
        repoId: 'r',
        worktreePath: work,
        branch: 'main',
        stagedPaths: ['a1'],
        authorSource: 'A <a@x>',
        parentCommit: parent,
        reviewedTree: reviewedTreeFor(work, parent, ['g.txt']),
      }),
    ).toThrow(/parent/i);
    expect(out(['rev-parse', 'HEAD'], work)).not.toBe(parent);
  });
  // Measured 923-1109ms isolated; the test's own ~15 git spawns exceed the
  // 5s default under full-suite parallel load on CI runners (run 52786425886).
  it('push uses the approved push URL; pushurl change is refused', () => {
    const root = mkdtempSync(join(tmpdir(), 'git-int-'));
    const remote = join(root, 'remote.git');
    const other = join(root, 'other.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    execFileSync(GIT, ['init', '--bare', '-b', 'main', other], { encoding: 'utf8' });
    const work = repo();
    git(['remote', 'add', 'origin', remote], work);
    const head = out(['rev-parse', 'HEAD'], work);
    const push: GitPreview = {
      kind: 'push',
      repoId: 'r',
      worktreePath: work,
      remoteId: 'origin',
      sourceCommit: head,
      destinationRef: 'refs/heads/feat',
      expectedRemoteTip: 'absent',
      pushUrlHash: hashRemoteUrl(remote),
    };
    const ad = new GitCliAdapter(work);
    ad.perform(push);
    expect(out(['ls-remote', remote, 'refs/heads/feat'], work).split(/\s+/)[0]).toBe(head);
    git(['remote', 'set-url', '--push', 'origin', other], work);
    expect(() => ad.perform(push)).toThrow(/push destination/i);
    expect(out(['ls-remote', other, 'refs/heads/feat'], work)).toBe('');
  }, 20000);
  it('push with two pushurls is ambiguous and refused', () => {
    const work = repo();
    git(['remote', 'add', 'origin', 'https://a/r.git'], work);
    git(['remote', 'set-url', '--add', '--push', 'origin', 'https://a/r.git'], work);
    git(['remote', 'set-url', '--add', '--push', 'origin', 'https://b/r.git'], work);
    const ad = new GitCliAdapter(work);
    expect(() =>
      ad.perform({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: out(['rev-parse', 'HEAD'], work),
        destinationRef: 'refs/heads/x',
        expectedRemoteTip: 'absent',
        pushUrlHash: hashRemoteUrl('https://a/r.git'),
      }),
    ).toThrow(/ambiguous/i);
  });
  it('service execute binds reviewed tree: tampered stage is refused', () => {
    const work = repo();
    const parent = out(['rev-parse', 'HEAD'], work);
    writeFileSync(join(work, 'g.txt'), '2');
    git(['add', 'g.txt'], work);
    const tree = reviewedTreeFor(work, parent, ['g.txt']);
    const s = svc();
    const preview: GitPreview = {
      kind: 'commit',
      repoId: 'r',
      worktreePath: work,
      branch: 'main',
      stagedPaths: ['g.txt'],
      authorSource: 'A <a@x>',
      parentCommit: parent,
      reviewedTree: tree,
    };
    const a = s.approve(s.preview(preview), 'op');
    writeFileSync(join(work, 'g.txt'), 'tampered');
    git(['add', 'g.txt'], work);
    expect(() =>
      s.execute(preview, { approvalId: a.preview.approvalId }, new GitCliAdapter(work)),
    ).toThrow(/reviewed tree|snapshot|not staged/i);
    expect(out(['rev-parse', 'HEAD'], work)).toBe(parent);
  });
  it('treeObjectDigest round-trips a built tree', () => {
    const work = repo();
    expect(treeObjectDigest(out(['rev-parse', 'HEAD^{tree}'], work))).toHaveLength(64);
  });
});
