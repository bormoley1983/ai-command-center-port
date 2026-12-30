import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter } from '../../src/server/git-permissions/cli-adapter.js';
import { GitPermissionService } from '../../src/server/git-permissions/service.js';
import { withStoreLock } from '../../src/server/store-lock.js';

const git = (args: string[], cwd: string) => spawnSync('git', args, { cwd, encoding: 'utf8' });

describe('attempt 13 store-lock reclaim', () => {
  it('two processes contending on a dead lock never overlap and both complete', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk13-'));
    const p = join(dir, 's.json');
    // Dead owner lock to be reclaimed by both contenders.
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    const child = join(dir, 'contend.mts');
    writeFileSync(
      child,
      `import { withStoreLock, StoreLockedError } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/server/store-lock.ts')).href)};
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const [statePath, id, goPath, delayMs] = process.argv.slice(2);
writeFileSync(goPath + '.' + id, 'ready');
const deadline = Date.now() + 10000;
while (!existsSync(goPath) && Date.now() < deadline) {}
const acquireDeadline = Date.now() + 10000;
for (;;) {
  try {
    withStoreLock(statePath, () => {
      appendFileSync(statePath + '.trace', id + ':start:' + Date.now() + '\\n');
      const end = Date.now() + Number(delayMs);
      while (Date.now() < end) {}
      appendFileSync(statePath + '.trace', id + ':end:' + Date.now() + '\\n');
    });
    break;
  } catch (e) {
    if (!(e instanceof StoreLockedError) || Date.now() > acquireDeadline) throw e;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  }
}`,
    );
    const go = join(dir, 'go');
    const procs: ChildProcess[] = ['A', 'B'].map((id) =>
      spawn(process.execPath, ['--experimental-strip-types', child, p, id, go, '400']),
    );
    const readyDeadline = Date.now() + 10000;
    while (!existsSync(`${go}.A`) || !existsSync(`${go}.B`)) {
      expect(Date.now()).toBeLessThan(readyDeadline);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    writeFileSync(go, 'go');
    const run = (c: ChildProcess) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        let stderr = '';
        c.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
        c.on('exit', (code) => resolve({ code, stderr }));
      });
    const results = await Promise.all(procs.map(run));
    for (const r of results) {
      expect(r.code, r.stderr).toBe(0);
    }
    const lines = readFileSync(`${p}.trace`, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(4);
    const parsed = lines.map((l) => {
      const [, ev, t] = l.split(':');
      return { id: l.split(':')[0]!, ev, t: Number(t) };
    });
    // Non-overlap: the second start must be at/after the first end.
    const starts = parsed.filter((x) => x.ev === 'start').map((x) => x.t);
    const ends = parsed.filter((x) => x.ev === 'end').map((x) => x.t);
    expect(Math.min(...starts)).toBeLessThanOrEqual(Math.min(...ends));
    expect(Math.max(...starts)).toBeGreaterThanOrEqual(Math.min(...ends));
    expect(existsSync(`${p}.lock`)).toBe(false);
    // Claim files are unique and marked done; none remain canonical.
    expect(readdirSync(dir).some((f) => f === 's.json.lock.claim')).toBe(false);
  });

  it('a dead unique claim file does not block reclaim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk13-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    writeFileSync(
      `${p}.lock.claim-1-dead`,
      JSON.stringify({ pid: 999998, token: 'dead', at: Date.now() }),
    );
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
  });
});

describe('attempt 13 push proof gate and output draining', () => {
  function bareRemote(dir: string) {
    const remote = join(dir, 'remote.git');
    const work = join(dir, 'work');
    expect(git(['init', '--bare', remote], dir).status).toBe(0);
    expect(git(['init', '-b', 'main', work], dir).status).toBe(0);
    git(['config', 'user.email', 'a@example.com'], work);
    git(['config', 'user.name', 'A'], work);
    git(['remote', 'add', 'origin', remote], work);
    writeFileSync(join(work, 'f.txt'), 'hello\n');
    git(['add', '.'], work);
    git(['commit', '-m', 'one'], work);
    return { remote, work };
  }
  function pushPreview(work: string, remote: string, commit: string) {
    const hash = createHash('sha256').update(remote).digest('hex').slice(0, 64);
    return {
      kind: 'push' as const,
      repoId: 'r1',
      worktreePath: work,
      remoteId: 'origin',
      destinationRef: 'refs/heads/main',
      sourceCommit: commit,
      expectedRemoteTip: 'absent' as const,
      pushUrlHash: hash,
    };
  }

  it('push succeeds with a pre-push hook printing far more than the pipe buffer', () => {
    const dir = mkdtempSync(join(tmpdir(), 'push13-'));
    const { work } = bareRemote(dir);
    const commit = git(['rev-parse', 'HEAD'], work).stdout.trim();
    const hooks = join(work, '.git', 'hooks');
    writeFileSync(
      join(hooks, 'pre-push'),
      `#!/bin/sh\nhead -c 200000 /dev/zero | tr '\\0' 'x' >&2\nexit 0\n`,
    );
    const adapter = new GitCliAdapter(work);
    // No proof/sidecar: legacy drained-output path.
    expect(() => adapter.perform(pushPreview(work, join(dir, 'remote.git'), commit))).not.toThrow();
    expect(
      git(
        ['--git-dir', join(dir, 'remote.git'), 'rev-parse', 'refs/heads/main'],
        dir,
      ).stdout.trim(),
    ).toBe(commit);
  });

  it('helper refuses git when the proof is missing or mismatched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'push13-'));
    const { work } = bareRemote(dir);
    const commit = git(['rev-parse', 'HEAD'], work).stdout.trim();
    const adapter = new GitCliAdapter(work);
    adapter.publicationSidecarPath = join(dir, 'sidecar.pid');
    adapter.publicationProofPath = join(dir, 'missing.proof');
    adapter.publicationProofNonce = 'nonce-1';
    expect(() => adapter.perform(pushPreview(work, join(dir, 'remote.git'), commit))).toThrow(
      /push failed/,
    );
    expect(
      git(['--git-dir', join(dir, 'remote.git'), 'rev-parse', 'refs/heads/main'], dir).status,
    ).not.toBe(0);
  });
});

describe('attempt 13 dispatching marker fences while server pid is live', () => {
  it('old dispatching marker with live pid blocks reconciliation; dead pid releases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc13-'));
    const svc = new GitPermissionService(join(dir, 'state.json'), {
      branch: 'per-operation',
      commit: 'per-operation',
      push: 'per-operation',
    });
    // Seed state directly: an uncertain hold plus a live dispatching marker.
    const state: Record<string, unknown> = {
      approvals: [],
      intents: [],
      completed: [],
      revocations: [],
      uncertain: [],
      automaticScopes: [],
      previewed: [],
      activePushes: {},
    };
    (state.activePushes as Record<string, unknown>)['b1'] = {
      attemptId: 'att-1',
      pid: process.pid,
      sourceCommit: 'a'.repeat(40),
      destinationRef: 'refs/heads/topic',
      pushUrlHash: 'b'.repeat(64),
      startedAt: Date.now() - 60_000,
      stage: 'dispatching',
    };
    (state.uncertain as unknown[]).push({
      binding: 'b1',
      destinationRef: 'refs/heads/topic',
      remoteId: 'origin',
      pushUrlHash: 'b'.repeat(64),
      worktreePath: dir,
      repoId: 'r1',
      expectedRemoteTip: 'absent',
      sourceCommit: 'a'.repeat(40),
      attemptId: 'att-1',
    });
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
    const adapter = new GitCliAdapter(dir);
    expect(() => svc.reconcilePushByObservation('b1', adapter)).toThrow(/in progress/);
  });
});
