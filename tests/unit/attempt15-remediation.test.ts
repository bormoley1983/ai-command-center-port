import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fsState = vi.hoisted(() => ({
  lockReadFailNext: false,
  replaceClaim: false,
  handoff: false,
  blockOnProofRename: undefined as string | undefined,
  replaceCorrupt: false,
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (fsState.blockOnProofRename && String(to).endsWith('.proof')) {
        actual.writeFileSync(
          fsState.blockOnProofRename,
          JSON.stringify({ pid: process.pid, token: 'busy' }),
        );
        fsState.blockOnProofRename = undefined;
        throw new Error('proof rename failed');
      }
      actual.renameSync(from, to);
    },
    linkSync: (from: string, to: string) => {
      if (fsState.handoff && to.endsWith('.launch')) {
        fsState.handoff = false;
        actual.writeFileSync(to.replace(/\.launch$/, '.pid'), String(process.pid));
      }
      actual.linkSync(from, to);
    },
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
      if (fsState.replaceCorrupt && String(path).endsWith('.lock')) {
        fsState.replaceCorrupt = false;
        const old = actual.readFileSync(path, 'utf8');
        actual.writeFileSync(path, JSON.stringify({ pid: process.pid, token: 'successor' }));
        return old;
      }
      if (fsState.replaceClaim && String(path).endsWith('.lock.claim')) {
        fsState.replaceClaim = false;
        const old = actual.readFileSync(path, 'utf8');
        actual.writeFileSync(path, JSON.stringify({ pid: process.pid, token: 'successor' }));
        return old;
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
  it('leaves a live successor of a corrupt record in place', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'swap15-')), 'state');
    writeFileSync(file + '.lock', '{');
    fsState.replaceCorrupt = true;
    expect(() => withStoreLock(file, () => 'overlap')).toThrow(StoreLockedError);
    expect(JSON.parse(readFileSync(file + '.lock', 'utf8')).token).toBe('successor');
  });
  it('keeps a live replacement between observing and reclaiming a dead claim', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'race15-')), 'state');
    writeFileSync(p + '.lock', JSON.stringify({ pid: 999999, token: 'dead' }));
    writeFileSync(p + '.lock.claim', JSON.stringify({ pid: 999999, token: 'old' }));
    fsState.replaceClaim = true;
    expect(() => withStoreLock(p, () => 'overlap')).toThrow(StoreLockedError);
    expect(JSON.parse(readFileSync(p + '.lock.claim', 'utf8')).token).toBe('successor');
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

  it('checks publication again when Git takes over before cancellation acquires launch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff15-'));
    const svc = seeded(dir, { proofState: 'disclosed' });
    fsState.handoff = true;
    const observe = vi.fn(fake.observeRemoteTipState!);
    expect(() =>
      svc.reconcilePushByObservation('b1', { ...fake, observeRemoteTipState: observe }),
    ).toThrow(/in progress/);
    expect(observe).not.toHaveBeenCalled();
  });
  it.each(['helper', 'reconciler'])('recovers a crashed %s before spawn on restart', (role) => {
    const dir = mkdtempSync(join(tmpdir(), 'crash15-'));
    seeded(dir, { proofState: 'disclosed' });
    writeFileSync(
      join(dir, 'publication-att-1.launch'),
      JSON.stringify({ pid: 999998, role, token: 'old', phase: 'prepared' }),
    );
    const restarted = new GitPermissionService(join(dir, 'state.json'), policy);
    expect(restarted.reconcilePushByObservation('b1', fake)).toBe('not-pushed');
  });
  it('keeps the hold across an interrupted spawn until the helper exit record arrives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spawn15-'));
    const svc = seeded(dir, { proofState: 'disclosed' });
    writeFileSync(
      join(dir, 'publication-att-1.launch'),
      JSON.stringify({ pid: 999998, role: 'helper', token: 'old', phase: 'spawning' }),
    );
    expect(() => svc.reconcilePushByObservation('b1', fake)).toThrow(/in progress/);
    writeFileSync(join(dir, 'publication-att-1.pid.status'), '1');
    expect(svc.reconcilePushByObservation('b1', fake)).toBe('not-pushed');
  });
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
describe('same-process recovery after store contention', () => {
  it.each(['initial proof', 'pre-dispatch'])(
    'recovers %s despite exhausted cleanup retries',
    (step) => {
      const dir = mkdtempSync(join(tmpdir(), 'busy15-'));
      const file = join(dir, 'state.json');
      const svc = new GitPermissionService(file, policy);
      const approval = svc.approve(svc.preview(pushPreview), 'op');
      const block = () =>
        writeFileSync(file + '.lock', JSON.stringify({ pid: process.pid, token: 'busy' }));
      const perform = vi.fn(() => {
        block();
        throw Object.assign(new Error('refused'), { preDispatch: true });
      });
      if (step === 'initial proof') {
        fsState.blockOnProofRename = file + '.lock';
      }
      expect(() =>
        svc.execute(pushPreview, { approvalId: approval.preview.approvalId }, { ...fake, perform }),
      ).toThrow();
      unlinkSync(file + '.lock');
      const binding = Object.keys(JSON.parse(readFileSync(file, 'utf8')).activePushes)[0]!;
      expect(svc.reconcilePushByObservation(binding, fake)).toBe('not-pushed');
      expect(perform).toHaveBeenCalledTimes(step === 'initial proof' ? 0 : 1);
    },
  );
});
