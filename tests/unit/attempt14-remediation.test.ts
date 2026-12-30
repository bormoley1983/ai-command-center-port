import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter } from '../../src/server/git-permissions/cli-adapter.js';
import { GitPermissionService } from '../../src/server/git-permissions/service.js';
import { withStoreLock } from '../../src/server/store-lock.js';

const git = (args: string[], cwd: string) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const run = (c: ChildProcess) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    let stdout = '';
    let stderr = '';
    c.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('exit', (code) => resolve({ code, stdout, stderr }));
  });

describe('attempt 14 store-lock reclaim under concurrent contention', () => {
  it('two concurrent children on a dead lock never overlap and both complete (source import, barrier start)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk14-'));
    const p = join(dir, 's.json');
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
    const procs = ['A', 'B'].map((id) =>
      spawn(process.execPath, ['--experimental-strip-types', child, p, id, go, '400']),
    );
    // Barrier: release both children only once both have started.
    const readyDeadline = Date.now() + 10000;
    while (!existsSync(`${go}.A`) || !existsSync(`${go}.B`)) {
      expect(Date.now()).toBeLessThan(readyDeadline);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    writeFileSync(go, 'go');
    const results = await Promise.all(procs.map(run));
    for (const r of results) {
      expect(r.code, r.stderr).toBe(0);
    }
    const parsed = readFileSync(`${p}.trace`, 'utf8')
      .trim()
      .split('\n')
      .map((l) => {
        const parts = l.split(':');
        return { id: parts[0]!, ev: parts[1]!, t: Number(parts[2]) };
      });
    expect(parsed).toHaveLength(4);
    const starts = parsed.filter((x) => x.ev === 'start').map((x) => x.t);
    const ends = parsed.filter((x) => x.ev === 'end').map((x) => x.t);
    expect(Math.max(...starts)).toBeGreaterThanOrEqual(Math.min(...ends));
    expect(existsSync(`${p}.lock`)).toBe(false);
    expect(readdirSync(dir).some((f) => f === 's.json.lock.claim')).toBe(false);
  });

  it('a dead unique claim file does not block reclaim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk14-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    writeFileSync(
      `${p}.lock.claim-1-dead`,
      JSON.stringify({ pid: 999998, token: 'dead', at: Date.now() }),
    );
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
  });
});

describe('attempt 14 push helper with real proof and sidecar', () => {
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
    return {
      kind: 'push' as const,
      repoId: 'r1',
      worktreePath: work,
      remoteId: 'origin',
      destinationRef: 'refs/heads/main',
      sourceCommit: commit,
      expectedRemoteTip: 'absent' as const,
      pushUrlHash: createHash('sha256').update(remote).digest('hex'),
    };
  }

  it('waits for exit when PID handoff and the subsequent kill both fail', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kill15-'));
    const { remote, work } = bareRemote(dir);
    const commit = git(['rev-parse', 'HEAD'], work).stdout.trim();
    const proof = join(dir, 'publication-k.proof');
    const sidecar = join(dir, 'publication-k.pid');
    writeFileSync(proof, JSON.stringify({ attemptId: 'k', nonce: 'n', state: 'disclosed' }));
    const adapter = new GitCliAdapter(work);
    adapter.publicationSidecarPath = sidecar;
    adapter.publicationProofPath = proof;
    adapter.publicationProofNonce = 'n';
    const preload = join(dir, 'handoff.cjs');
    writeFileSync(
      preload,
      `
      const cp=require('node:child_process'),fs=require('node:fs');
      const spawn=cp.spawn,rename=fs.renameSync;
      cp.spawn=()=>{
        const child=spawn(process.execPath,['-e','setTimeout(()=>process.exit(1),250)'],{env:{},stdio:'ignore'});
        child.kill=()=>{process.nextTick(()=>child.emit('error',new Error('failed kill')));return false};
        child.once('exit',()=>fs.writeFileSync(process.argv[2]+'.exited','yes'));
        return child;
      };
      fs.renameSync=(src,dst)=>{
        if(dst===process.argv[2] && fs.existsSync(dst)) throw new Error('handoff failed');
        return rename(src,dst);
      };
    `,
    );
    const previous = process.env.NODE_OPTIONS;
    try {
      process.env.NODE_OPTIONS = '--require ' + JSON.stringify(preload);
      expect(() => adapter.perform(pushPreview(work, remote, commit))).toThrow(/push failed/);
      expect(existsSync(sidecar + '.exited')).toBe(true);
      expect(readFileSync(sidecar + '.status', 'utf8')).toBe('-3');
    } finally {
      if (previous === undefined) {
        delete process.env.NODE_OPTIONS;
      } else {
        process.env.NODE_OPTIONS = previous;
      }
    }
  });
  it('push succeeds with a 200KB pre-push hook through the proof-gated helper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'push14-'));
    const { remote, work } = bareRemote(dir);
    const commit = git(['rev-parse', 'HEAD'], work).stdout.trim();
    const hook = join(work, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      `#!/bin/sh\necho ran > ${JSON.stringify(join(dir, 'hook-sentinel'))}\nhead -c 200000 /dev/zero | tr '\\0' 'x' >&2\nexit 0\n`,
    );
    chmodSync(hook, 0o755);
    const proof = join(dir, 'publication-att-14.proof');
    const sidecar = join(dir, 'publication-att-14.pid');
    writeFileSync(
      proof,
      JSON.stringify({ attemptId: 'att-14', nonce: 'nonce-14', state: 'disclosed' }),
    );
    const adapter = new GitCliAdapter(work);
    adapter.publicationSidecarPath = sidecar;
    adapter.publicationProofPath = proof;
    adapter.publicationProofNonce = 'nonce-14';
    expect(() => adapter.perform(pushPreview(work, remote, commit))).not.toThrow();
    expect(existsSync(join(dir, 'hook-sentinel'))).toBe(true);
    expect(git(['--git-dir', remote, 'rev-parse', 'refs/heads/main'], dir).stdout.trim()).toBe(
      commit,
    );
    expect(JSON.parse(readFileSync(proof, 'utf8')).state).toBe('finished');
    expect(readFileSync(`${sidecar}.status`, 'utf8').trim()).toBe('0');
  });

  it('helper refuses git when the proof is missing or mismatched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'push14-'));
    const { remote, work } = bareRemote(dir);
    const commit = git(['rev-parse', 'HEAD'], work).stdout.trim();
    const adapter = new GitCliAdapter(work);
    adapter.publicationSidecarPath = join(dir, 'sidecar.pid');
    adapter.publicationProofPath = join(dir, 'missing.proof');
    adapter.publicationProofNonce = 'nonce-1';
    expect(() => adapter.perform(pushPreview(work, remote, commit))).toThrow(/push failed/);
    expect(git(['--git-dir', remote, 'rev-parse', 'refs/heads/main'], dir).status).not.toBe(0);
  });
});

describe('attempt 14 reconciliation with terminal and cancelled proofs', () => {
  function seeded(dir: string, opts: { pid: number; proofState?: string; proofNonce?: string }) {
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
      pid: opts.pid,
      sourceCommit: 'a'.repeat(40),
      destinationRef: 'refs/heads/topic',
      pushUrlHash: 'b'.repeat(64),
      startedAt: Date.now() - 60_000,
      stage: 'dispatching',
      proofNonce: opts.proofNonce,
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
    if (opts.proofState) {
      writeFileSync(
        join(dir, 'publication-att-1.proof'),
        JSON.stringify({
          attemptId: 'att-1',
          nonce: opts.proofNonce ?? 'n1',
          state: opts.proofState,
        }),
      );
    }
    return new GitPermissionService(join(dir, 'state.json'), {
      branch: 'per-operation',
      commit: 'per-operation',
      push: 'per-operation',
    });
  }
  const adapter = new GitCliAdapter(process.cwd());

  it('a terminal (cancelled) proof ends dispatch ownership on a live server', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc14-'));
    const svc = seeded(dir, { pid: process.pid, proofState: 'cancelled', proofNonce: 'n1' });
    expect(svc.reconcilePushByObservation('b1', adapter)).toBe('unavailable');
  });

  it('a dead server with a disclosed proof is cancelled first, then reconciled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc14-'));
    const svc = seeded(dir, { pid: 999999, proofState: 'disclosed', proofNonce: 'n1' });
    expect(svc.reconcilePushByObservation('b1', adapter)).toBe('unavailable');
    expect(JSON.parse(readFileSync(join(dir, 'publication-att-1.proof'), 'utf8')).state).toBe(
      'cancelled',
    );
  });

  it('a live server with a disclosed proof still blocks reconciliation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc14-'));
    const svc = seeded(dir, { pid: process.pid, proofState: 'disclosed', proofNonce: 'n1' });
    expect(() => svc.reconcilePushByObservation('b1', adapter)).toThrow(/in progress/);
  });

  it('a transient proof read error propagates instead of looking like absence', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc14-'));
    const svc = seeded(dir, { pid: process.pid, proofState: 'disclosed', proofNonce: 'n1' });
    // A directory at the proof path makes readFileSync fail with a
    // non-ENOENT error (EISDIR), like a transient I/O fault.
    rmSync(join(dir, 'publication-att-1.proof'), { force: true });
    mkdirSync(join(dir, 'publication-att-1.proof'));
    expect(() => svc.reconcilePushByObservation('b1', adapter)).toThrow(/EISDIR/);
  });
});
