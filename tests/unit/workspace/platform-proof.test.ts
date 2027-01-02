import { describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApplyBackend } from '../../../src/server/workspace/apply.js';
import {
  backendForPlatform,
  collectPlatformProof,
  defaultPlatformProof,
  evaluateEnablement,
  hasCompleteCheckSet,
  isOperationEnabled,
  platformBackend,
  sameModeBits,
  REQUIRED_CHECK_IDS,
  REQUIRED_CHECK_OPERATIONS,
  type PlatformProof,
} from '../../../src/server/workspace/platform-proof.js';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, renameSync: vi.fn(fs.renameSync) };
});

/** No-op backend: writes via fs, never deletes/moves, never rejects a swap. */
const fakeBackend: ApplyBackend = {
  id: 'fake',
  writeFile(input) {
    input.hooks.beforeMutation?.({} as never);
    writeFileSync(join(input.rootDir, input.relPath), input.content);
  },
  removeFile() {},
  moveFile() {},
};

const completeChecks = (): PlatformProof['checks'] =>
  REQUIRED_CHECK_IDS.map((id) => ({
    id,
    operation: REQUIRED_CHECK_OPERATIONS[id],
    passed: true,
    evidence: 'ok',
  }));

const proof = (over: Partial<PlatformProof> = {}): PlatformProof => ({
  platform: 'win32',
  workspaceDir: '/ws',
  workspaceIdentity: { canonicalDir: '/ws', dev: 1, ino: 2 },
  probe: { platform: 'win32', available: true, reason: 'ok' },
  checks: completeChecks(),
  sameVolume: true,
  crossVolumeEnabled: false,
  restart: {
    classification: 'confirmed-postimage',
    preimageClassification: 'confirmed-preimage',
    divergentClassification: 'uncertain',
    deleteTombstone: 'confirmed-postimage',
    deleteTombstoneEvidence: 'tombstone confirmed-postimage',
    noOpClassification: 'confirmed-preimage',
    omittedPathClassification: 'uncertain',
    tombstoneRecreation: 'uncertain',
    tombstoneRecreationBlocked: true,
  },
  ...over,
});

const allEvidence = {
  independentReviewPassed: true,
  allAdvertisedPlatformsProven: true,
  identityBoundAtMutation: true,
};

const bindingFor = (p: ReturnType<typeof proof>) => ({
  platform: p.platform,
  workspaceIdentity: p.workspaceIdentity,
});

const injectedAvailableProbe = () => ({
  platform: process.platform as 'win32' | 'linux' | 'darwin',
  available: true,
  reason: 'injected available probe (host probe bypassed)',
});

// Backend-only checks must not pay for the full SQLite restart proof:
// inject this stub instead (same shape as the restartRunner tests).
// The restart proof pushed backend-only tests past the 5s timeout
// under full-suite parallel load on CI (run 52808007584).
const stubRestartRunner = () => ({
  classification: 'confirmed-postimage' as const,
  preimageClassification: 'confirmed-preimage' as const,
  divergentClassification: 'uncertain' as const,
  deleteTombstone: 'confirmed-postimage' as const,
  deleteTombstoneEvidence: 'stub',
  noOpClassification: 'confirmed-preimage' as const,
  omittedPathClassification: 'uncertain' as const,
  tombstoneRecreation: 'uncertain' as const,
  tombstoneRecreationBlocked: true,
});

describe('P05 enablement gate', () => {
  it('disabled by default and when any gate is missing', () => {
    const p = proof();
    // Omitted binding: no target to compare means no enablement.
    expect((evaluateEnablement as unknown as (...a: unknown[]) => boolean)(p, allEvidence)).toBe(
      false,
    );
    expect(evaluateEnablement(p, allEvidence, bindingFor(p))).toBe(true);
    const unavailable = proof({ probe: { platform: 'win32', available: false, reason: 'no' } });
    expect(evaluateEnablement(unavailable, allEvidence, bindingFor(unavailable))).toBe(false);
    // A fully satisfied proof enables every operation through the same gate.
    expect(isOperationEnabled(p, 'delete', allEvidence, bindingFor(p))).toBe(true);
    expect(
      isOperationEnabled(
        p,
        'delete',
        { ...allEvidence, identityBoundAtMutation: false },
        bindingFor(p),
      ),
    ).toBe(false);
    // Unsupported expected platform, conflicting probe platform,
    // inconsistent restart classifications and stale workspace identity.
    expect(evaluateEnablement(p, allEvidence, { ...bindingFor(p), platform: 'darwin' })).toBe(
      false,
    );
    expect(
      evaluateEnablement(
        proof({ probe: { ...p.probe, platform: 'linux' } }),
        allEvidence,
        bindingFor(p),
      ),
    ).toBe(false);
    expect(
      evaluateEnablement(
        proof({ restart: { ...p.restart, divergentClassification: 'confirmed-postimage' } }),
        allEvidence,
        bindingFor(p),
      ),
    ).toBe(false);
    expect(
      evaluateEnablement(p, allEvidence, {
        ...bindingFor(p),
        workspaceIdentity: { ...p.workspaceIdentity, ino: 999 },
      }),
    ).toBe(false);
    expect(
      evaluateEnablement(p, allEvidence, {
        ...bindingFor(p),
        workspaceIdentity: { ...p.workspaceIdentity, dev: 999 },
      }),
    ).toBe(false);
  });
  it('rejects empty, truncated, wrong-operation, duplicate and missing-check records', () => {
    expect(
      evaluateEnablement(proof({ checks: [] }), allEvidence, bindingFor(proof({ checks: [] }))),
    ).toBe(false);
    expect(
      evaluateEnablement(
        proof({ checks: completeChecks().slice(0, -1) }),
        allEvidence,
        bindingFor(proof()),
      ),
    ).toBe(false);
    const wrongOp = completeChecks();
    wrongOp[2] = { ...wrongOp[2], operation: 'edit' };
    expect(evaluateEnablement(proof({ checks: wrongOp }), allEvidence, bindingFor(proof()))).toBe(
      false,
    );
    const dup = completeChecks();
    dup[dup.length - 1] = dup[0];
    expect(evaluateEnablement(proof({ checks: dup }), allEvidence, bindingFor(proof()))).toBe(
      false,
    );
    const failed = completeChecks();
    failed[0] = { ...failed[0], passed: false };
    expect(evaluateEnablement(proof({ checks: failed }), allEvidence, bindingFor(proof()))).toBe(
      false,
    );
    expect(hasCompleteCheckSet(proof())).toBe(true);
    expect(hasCompleteCheckSet(proof({ checks: [] }))).toBe(false);
  });
  it('binds enablement to expected platform and workspace identity', () => {
    const expected = {
      platform: 'win32',
      workspaceIdentity: { canonicalDir: '/ws', dev: 1, ino: 2 },
    };
    expect(evaluateEnablement(proof(), allEvidence, expected)).toBe(true);
    expect(evaluateEnablement(proof(), allEvidence, { ...expected, platform: 'linux' })).toBe(
      false,
    );
    expect(
      evaluateEnablement(proof(), allEvidence, {
        ...expected,
        workspaceIdentity: { canonicalDir: '/other', dev: 1, ino: 2 },
      }),
    ).toBe(false);
    expect(
      evaluateEnablement(proof(), allEvidence, {
        ...expected,
        workspaceIdentity: { canonicalDir: '/ws', dev: 9, ino: 2 },
      }),
    ).toBe(false);
  });
  it('disabled when sameVolume is false or crossVolumeEnabled', () => {
    expect(evaluateEnablement(proof({ sameVolume: false }), allEvidence, bindingFor(proof()))).toBe(
      false,
    );
    expect(
      evaluateEnablement(proof({ crossVolumeEnabled: true }), allEvidence, bindingFor(proof())),
    ).toBe(false);
  });
  it('records failure branches with a no-op backend (swap not rejected, delete/move no-ops)', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-fake-'));
    try {
      const p = collectPlatformProof(ws, fakeBackend, { probe: injectedAvailableProbe });
      const byId = Object.fromEntries(p.checks.map((c) => [c.id, c.passed]));
      expect(byId['edit-target-swap-rejected']).toBe(false);
      expect(byId['delete']).toBe(false);
      expect(byId['move']).toBe(false);
      expect(byId['create']).toBe(true);
      expect((evaluateEnablement as unknown as (...a: unknown[]) => boolean)(p)).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('copy-only move and byte-identical replacement after swap are rejected', () => {
    const copyOnly: ApplyBackend = {
      id: 'copy-only',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        input.hooks.afterMutation?.({} as never);
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile() {
        // no-op
      },
      moveFile(input) {
        writeFileSync(join(input.rootDir, input.toRelPath), 'move-me\n');
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-copy-'));
    try {
      const byId = Object.fromEntries(
        collectPlatformProof(ws, copyOnly, { probe: injectedAvailableProbe }).checks.map((c) => [
          c.id,
          c.passed,
        ]),
      );
      expect(byId['move']).toBe(false);
      expect(byId['delete']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('records throw and wrong-content branches with faulting backends', () => {
    const throwing: ApplyBackend = {
      id: 'throwing',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        if (input.relPath !== 'r.txt') {
          throw new Error('boom');
        }
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile() {
        throw new Error('boom');
      },
      moveFile() {
        throw new Error('boom');
      },
    };
    const wrong: ApplyBackend = {
      id: 'wrong',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        writeFileSync(join(input.rootDir, input.relPath), 'wrong\n');
      },
      removeFile() {},
      moveFile() {},
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-fault-'));
    try {
      const t = collectPlatformProof(ws, throwing, { probe: injectedAvailableProbe });
      const byId = Object.fromEntries(t.checks.map((c) => [c.id, c.passed]));
      expect(byId['create']).toBe(false);
      expect(byId['delete']).toBe(false);
      expect(byId['move']).toBe(false);
      const w = collectPlatformProof(ws, wrong, { probe: injectedAvailableProbe });
      const wById = Object.fromEntries(w.checks.map((c) => [c.id, c.passed]));
      expect(wById['create']).toBe(false);
      expect(wById['edit']).toBe(false);
      expect(wById['edit-target-swap-rejected']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('defaultPlatformProof returns null when no backend factory yields one', () => {
    expect(defaultPlatformProof('/ws', () => null)).toBeNull();
  });
  it('backendForPlatform covers win32/linux/unproven', () => {
    expect(backendForPlatform('win32')).not.toBeNull();
    expect(backendForPlatform('linux')).not.toBeNull();
    expect(backendForPlatform('darwin')).toBeNull();
    expect(backendForPlatform('freebsd')).toBeNull();
  });
  it('clobbered substituted target and wrong moved bytes are rejected', () => {
    const clobber: ApplyBackend = {
      id: 'clobber',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        writeFileSync(join(input.rootDir, input.relPath), input.content);
        if (input.relPath === 's.txt') {
          throw new Error('after swap');
        }
      },
      removeFile() {},
      moveFile(input) {
        writeFileSync(join(input.rootDir, input.toRelPath), 'wrong\n');
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-clobber-'));
    try {
      const p = collectPlatformProof(ws, clobber, {
        probe: injectedAvailableProbe,
        restartRunner: stubRestartRunner,
      });
      const byId = Object.fromEntries(p.checks.map((c) => [c.id, c.passed]));
      expect(byId['edit-target-swap-rejected']).toBe(false);
      expect(byId['move']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('hook that never fires or is swallowed fails the beforeMutation check', () => {
    const noHook: ApplyBackend = {
      id: 'no-hook',
      writeFile(input) {
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile() {},
      moveFile() {},
    };
    const swallows: ApplyBackend = {
      id: 'swallows',
      writeFile(input) {
        try {
          input.hooks.beforeMutation?.({} as never);
        } catch {
          /* swallowed */
        }
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile() {},
      moveFile() {},
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-hook-'));
    // This test only asserts the beforeMutation check; inject the
    // restart stub (as the restartRunner test does) instead of
    // running the full SQLite restart proof twice, which pushed
    // the test past the 5s timeout under full-suite load.
    const restartRunner = () => ({
      classification: 'confirmed-postimage' as const,
      preimageClassification: 'confirmed-preimage' as const,
      divergentClassification: 'uncertain' as const,
      deleteTombstone: 'confirmed-postimage' as const,
      deleteTombstoneEvidence: 'stub',
      noOpClassification: 'confirmed-preimage' as const,
      omittedPathClassification: 'uncertain' as const,
      tombstoneRecreation: 'uncertain' as const,
      tombstoneRecreationBlocked: true,
    });
    try {
      expect(
        Object.fromEntries(
          collectPlatformProof(ws, noHook, {
            probe: injectedAvailableProbe,
            restartRunner,
          }).checks.map((c) => [c.id, c.passed]),
        )['before-mutation-failure-preserves-preimage'],
      ).toBe(false);
      expect(
        Object.fromEntries(
          collectPlatformProof(ws, swallows, {
            probe: injectedAvailableProbe,
            restartRunner,
          }).checks.map((c) => [c.id, c.passed]),
        )['before-mutation-failure-preserves-preimage'],
      ).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('refuses all backend operations when the probe is unavailable or volume mismatches', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-refused-'));
    const sentinel = join(ws, 'sentinel.txt');
    try {
      const unavailable = collectPlatformProof(ws, fakeBackend, {
        probe: () => ({
          platform: process.platform,
          available: false,
          reason: 'injected unavailable',
        }),
      });
      expect(unavailable.checks.map((c) => c.id)).toEqual([
        'same-volume-fixture-dir',
        'workspace-scoped-probe',
      ]);
      expect(unavailable.restart.deleteTombstone).toBe('unproven');
      expect(existsSync(sentinel)).toBe(false);
      const mismatched = collectPlatformProof(ws, fakeBackend, {
        probe: injectedAvailableProbe,
        sameVolumeOverride: false,
      });
      expect(mismatched.sameVolume).toBe(false);
      expect(mismatched.checks.find((c) => c.id === 'same-volume-fixture-dir')?.passed).toBe(false);
      expect(mismatched.checks.map((c) => c.id)).toEqual([
        'same-volume-fixture-dir',
        'workspace-scoped-probe',
      ]);
      expect(evaluateEnablement(mismatched, allEvidence, bindingFor(mismatched))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('accepts a healthy move (identity preserved, source gone) through a real-fs backend', () => {
    const realFs: ApplyBackend = {
      id: 'real-fs',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        writeFileSync(join(input.rootDir, input.relPath), input.content);
        input.hooks.afterMutation?.({} as never);
      },
      removeFile(input) {
        rmSync(join(input.rootDir, input.relPath), { force: true });
      },
      moveFile(input) {
        renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-realfs-'));
    try {
      const p = collectPlatformProof(ws, realFs, {
        probe: injectedAvailableProbe,
        restartRunner: stubRestartRunner,
      });
      const byId = Object.fromEntries(p.checks.map((c) => [c.id, c.passed]));
      expect(byId['move']).toBe(true);
      expect(byId['delete']).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('rename followed by mode drift fails the move check', () => {
    const driftedMode = process.platform === 'win32' ? 0o400 : 0o600;
    const modeDrift: ApplyBackend = {
      id: 'mode-drift',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        writeFileSync(join(input.rootDir, input.relPath), input.content);
        input.hooks.afterMutation?.({} as never);
      },
      removeFile(input) {
        rmSync(join(input.rootDir, input.relPath), { force: true });
      },
      moveFile(input) {
        renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
        chmodSync(join(input.rootDir, input.toRelPath), driftedMode);
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-moderoot-'));
    try {
      const byId = Object.fromEntries(
        collectPlatformProof(ws, modeDrift, { probe: injectedAvailableProbe }).checks.map((c) => [
          c.id,
          c.passed,
        ]),
      );
      expect(byId['move']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it.each([
    { code: 'EBUSY', attempts: 5 },
    { code: 'EIO', attempts: 1 },
  ])('reports a failed swap after $attempts rename attempts for $code', ({ code, attempts }) => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-lock-'));
    const rename = vi.mocked(renameSync);
    const original = rename.getMockImplementation()!;
    let calls = 0;
    rename.mockImplementation((from, to) => {
      if (String(from).endsWith('attacker.txt')) {
        calls += 1;
        throw Object.assign(new Error('swap failed'), { code });
      }
      original(from, to);
    });
    try {
      const proof = collectPlatformProof(ws, fakeBackend, { probe: injectedAvailableProbe });
      expect(calls).toBe(attempts);
      expect(proof.checks.find((check) => check.id === 'edit-target-swap-rejected')).toMatchObject({
        passed: false,
        evidence: expect.stringContaining('swap failed'),
      });
    } finally {
      rename.mockRestore();
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('substituted target is rejected by an identity check on live ino/mode', () => {
    const identityRejecting: ApplyBackend = {
      id: 'identity-rejecting',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        if (input.expectedIdentity !== null) {
          const live = lstatSync(join(input.rootDir, input.relPath));
          if (
            live.dev !== input.expectedIdentity.dev ||
            live.ino !== input.expectedIdentity.ino ||
            (live.mode & 0o222) !== (input.expectedIdentity.modeBits & 0o222)
          ) {
            throw new Error('identity target changed since preflight');
          }
        }
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile(input) {
        rmSync(join(input.rootDir, input.relPath), { force: true });
      },
      moveFile(input) {
        renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-idreject-'));
    try {
      const proof = collectPlatformProof(ws, identityRejecting, {
        probe: injectedAvailableProbe,
      });
      const byId = Object.fromEntries(proof.checks.map((c) => [c.id, c.passed]));
      const evidence = proof.checks.find((c) => c.id === 'edit-target-swap-rejected')?.evidence;
      expect(byId['edit-target-swap-rejected'], evidence).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('an unrelated exception after a swap does not count as a guard rejection', () => {
    const clobberUnrelated: ApplyBackend = {
      id: 'clobber-unrelated',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        if (input.relPath === 's.txt') {
          writeFileSync(join(input.rootDir, input.relPath), input.content);
          throw new Error('unrelated disk boom');
        }
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile(input) {
        rmSync(join(input.rootDir, input.relPath), { force: true });
      },
      moveFile(input) {
        renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-clobber-unrel-'));
    // This test only asserts the swap check; inject the restart stub
    // instead of running the full SQLite restart proof, which pushed
    // the test past the 5s timeout under full-suite load (CI run
    // 52790864169; same fix as 83653e8 for the sibling hook test).
    const restartRunner = () => ({
      classification: 'confirmed-postimage' as const,
      preimageClassification: 'confirmed-preimage' as const,
      divergentClassification: 'uncertain' as const,
      deleteTombstone: 'confirmed-postimage' as const,
      deleteTombstoneEvidence: 'stub',
      noOpClassification: 'confirmed-preimage' as const,
      omittedPathClassification: 'uncertain' as const,
      tombstoneRecreation: 'uncertain' as const,
      tombstoneRecreationBlocked: true,
    });
    try {
      const byId = Object.fromEntries(
        collectPlatformProof(ws, clobberUnrelated, {
          probe: injectedAvailableProbe,
          restartRunner,
        }).checks.map((c) => [c.id, c.passed]),
      );
      expect(byId['edit-target-swap-rejected']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('sameModeBits compares writability on win32 and exact perms on POSIX', () => {
    expect(sameModeBits(0o666, 0o644, 'win32')).toBe(true);
    expect(sameModeBits(0o444, 0o644, 'win32')).toBe(false);
    expect(sameModeBits(0o640, 0o640, 'linux')).toBe(true);
    expect(sameModeBits(0o640, 0o644, 'linux')).toBe(false);
    expect(sameModeBits(0o666, 0o644, 'linux')).toBe(false);
  });
  it('write backend that drifts the effective mode fails create and edit checks', () => {
    const drifted = process.platform === 'win32' ? 0o400 : 0o600;
    const modeDriftingWrite: ApplyBackend = {
      id: 'mode-drifting-write',
      writeFile(input) {
        input.hooks.beforeMutation?.({} as never);
        writeFileSync(join(input.rootDir, input.relPath), input.content);
        chmodSync(join(input.rootDir, input.relPath), drifted);
        input.hooks.afterMutation?.({} as never);
      },
      removeFile(input) {
        rmSync(join(input.rootDir, input.relPath), { force: true });
      },
      moveFile(input) {
        renameSync(join(input.rootDir, input.fromRelPath), join(input.rootDir, input.toRelPath));
      },
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-writedrift-'));
    try {
      const byId = Object.fromEntries(
        collectPlatformProof(ws, modeDriftingWrite, { probe: injectedAvailableProbe }).checks.map(
          (c) => [c.id, c.passed],
        ),
      );
      expect(byId['create']).toBe(false);
      expect(byId['edit']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('restartRunner injection and a throwing runner fail the restart check closed', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-restart-runner-'));
    try {
      const stub = collectPlatformProof(ws, fakeBackend, {
        probe: injectedAvailableProbe,
        restartRunner: () => ({
          classification: 'confirmed-postimage',
          preimageClassification: 'confirmed-preimage',
          divergentClassification: 'uncertain',
          deleteTombstone: 'confirmed-postimage',
          deleteTombstoneEvidence: 'stub',
          noOpClassification: 'confirmed-preimage',
          omittedPathClassification: 'uncertain',
          tombstoneRecreation: 'uncertain',
          tombstoneRecreationBlocked: true,
        }),
      });
      expect(stub.checks.find((c) => c.id === 'restart-reconciliation')?.passed).toBe(true);
      const thrown = collectPlatformProof(ws, fakeBackend, {
        probe: injectedAvailableProbe,
        restartRunner: () => {
          throw new Error('restart exploded');
        },
      });
      const check = thrown.checks.find((c) => c.id === 'restart-reconciliation');
      expect(check?.passed).toBe(false);
      expect(check?.evidence).toContain('restart exploded');
      expect(thrown.restart.deleteTombstone).toBe('unproven');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('swap guard fails when the hook never fires or the backend silently writes over', () => {
    const silent: ApplyBackend = {
      id: 'silent',
      writeFile(input) {
        writeFileSync(join(input.rootDir, input.relPath), input.content);
      },
      removeFile() {},
      moveFile() {},
    };
    const ws = mkdtempSync(join(tmpdir(), 'p05-silent-'));
    try {
      const byId = Object.fromEntries(
        collectPlatformProof(ws, silent, { probe: injectedAvailableProbe }).checks.map((c) => [
          c.id,
          c.passed,
        ]),
      );
      expect(byId['edit-target-swap-rejected']).toBe(false);
      expect(byId['before-mutation-failure-preserves-preimage']).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
  it('platformBackend returns a backend on win32/linux', () => {
    if (process.platform === 'win32' || process.platform === 'linux') {
      expect(platformBackend()).not.toBeNull();
    }
  });
  it('mkdir/chmod helpers stay exercised (fixture hygiene)', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-hygiene-'));
    try {
      mkdirSync(join(ws, 'sub'), { recursive: true });
      writeFileSync(join(ws, 'x.txt'), 'x\n');
      chmodSync(join(ws, 'x.txt'), 0o640);
      expect(existsSync(join(ws, 'sub'))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
