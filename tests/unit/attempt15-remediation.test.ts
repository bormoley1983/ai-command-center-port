import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({ lockReadFailNext: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((path: string, ...rest: unknown[]) => {
      if (
        fsState.lockReadFailNext &&
        String(path).endsWith('.lock') &&
        !String(path).includes('.claim')
      ) {
        fsState.lockReadFailNext = false;
        const e = new Error('ENOENT injected') as NodeJS.ErrnoException;
        e.code = 'ENOENT';
        throw e;
      }
      return (actual.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readFileSync,
  };
});

import { StoreLockedError, withStoreLock } from '../../src/server/store-lock.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';

const policy = { branch: 'per-operation', commit: 'per-operation', push: 'per-operation' } as const;
const tip = (c: string) => c.padEnd(40, '0');
const pushPreview: GitPreview = {
  kind: 'push',
  repoId: 'r1',
  worktreePath: '/wt',
  remoteId: 'origin',
  sourceCommit: tip('b'),
  destinationRef: 'refs/heads/feat/x',
  expectedRemoteTip: 'absent',
  pushUrlHash: hashRemoteUrl('https://example/r.git'),
};
const fake: GitAdapter = {
  perform: () => {},
  observeRemoteTip: () => null,
  observeRemoteTipState: () => ({ kind: 'absent' }),
};

describe('attempt 15 store-lock claim serialization', () => {
  beforeEach(() => {
    fsState.lockReadFailNext = false;
  });
  it('a live shared claim blocks reclaim instead of racing a successor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk15-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    writeFileSync(`${p}.lock.claim`, JSON.stringify({ pid: process.pid, token: 'live' }));
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
  });
  it('a stale shared claim (dead owner) is recovered', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk15-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, at: Date.now(), token: 'dead' }));
    writeFileSync(`${p}.lock.claim`, JSON.stringify({ pid: 999998, token: 'stale' }));
    expect(withStoreLock(p, () => 'ok')).toBe('ok');
  });
  it('an ENOENT observation is retried from scratch and sees a live successor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lk15-'));
    const p = join(dir, 's.json');
    writeFileSync(`${p}.lock`, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live' }));
    fsState.lockReadFailNext = true;
    expect(() => withStoreLock(p, () => 'x')).toThrow(StoreLockedError);
  });
});

describe('attempt 15 push launch/cancellation exclusion', () => {
  function seeded(dir: string, opts: { pid?: number; proofState?: string; proofNonce?: string }) {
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
      pid: opts.pid ?? 999999,
      sourceCommit: 'a'.repeat(40),
      destinationRef: 'refs/heads/topic',
      pushUrlHash: 'b'.repeat(64),
      startedAt: Date.now() - 60_000,
      stage: 'dispatching',
      proofNonce: opts.proofNonce ?? 'n1',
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
    return new GitPermissionService(join(dir, 'state.json'), policy);
  }

  it('a held launch lock blocks cancellation; releasing it lets reconcile cancel and observe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc15-'));
    const svc = seeded(dir, { proofState: 'disclosed' });
    writeFileSync(
      join(dir, 'publication-att-1.launch'),
      JSON.stringify({ pid: process.pid, token: 'h' }),
    );
    expect(() => svc.reconcilePushByObservation('b1', fake)).toThrow(/in progress/);
    expect(JSON.parse(readFileSync(join(dir, 'publication-att-1.proof'), 'utf8')).state).toBe(
      'disclosed',
    );
    unlinkSync(join(dir, 'publication-att-1.launch'));
    expect(svc.reconcilePushByObservation('b1', fake)).toBe('not-pushed');
    expect(JSON.parse(readFileSync(join(dir, 'publication-att-1.proof'), 'utf8')).state).toBe(
      'cancelled',
    );
  });

  it('an unreadable sidecar fails closed instead of authorizing cancellation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc15-'));
    const svc = seeded(dir, { proofState: 'disclosed' });
    mkdirSync(join(dir, 'publication-att-1.pid'));
    expect(() => svc.reconcilePushByObservation('b1', fake)).toThrow();
    expect(JSON.parse(readFileSync(join(dir, 'publication-att-1.proof'), 'utf8')).state).toBe(
      'disclosed',
    );
  });

  it('a malformed sidecar fails closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc15-'));
    const svc = seeded(dir, { proofState: 'disclosed' });
    writeFileSync(join(dir, 'publication-att-1.pid'), 'not-a-pid');
    expect(() => svc.reconcilePushByObservation('b1', fake)).toThrow(/malformed/);
    expect(JSON.parse(readFileSync(join(dir, 'publication-att-1.proof'), 'utf8')).state).toBe(
      'disclosed',
    );
  });
});

describe('attempt 15 failed initial proof write is proven non-launch', () => {
  it('marks proof-failed and reconcile clears ownership without invoking git', () => {
    const dir = mkdtempSync(join(tmpdir(), 'svc15-'));
    const svc = new GitPermissionService(join(dir, 'state.json'), policy);
    const a = svc.approve(svc.preview(pushPreview), 'op');
    const orig = (svc as unknown as { writeProof: (...args: unknown[]) => void }).writeProof;
    let calls = 0;
    (svc as unknown as { writeProof: (...args: unknown[]) => void }).writeProof = (
      ...args: unknown[]
    ) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('transient proof write failure');
      }
      return orig(...args);
    };
    let performed = false;
    const adapter: GitAdapter = {
      ...fake,
      perform: () => {
        performed = true;
      },
    };
    expect(() => svc.execute(pushPreview, { approvalId: a.preview.approvalId }, adapter)).toThrow(
      /transient/,
    );
    expect(performed).toBe(false);
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    expect(Object.values(state.activePushes)[0]).toMatchObject({ stage: 'proof-failed' });
    expect(svc.reconcilePushByObservation(Object.keys(state.activePushes)[0]!, fake)).toBe(
      'not-pushed',
    );
    const after = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    expect(after.activePushes).toEqual({});
  });
});
