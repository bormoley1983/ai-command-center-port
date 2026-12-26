import { describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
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
  REQUIRED_CHECK_IDS,
  REQUIRED_CHECK_OPERATIONS,
  type PlatformProof,
} from '../../../src/server/workspace/platform-proof.js';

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
  },
  ...over,
});

const allEvidence = {
  independentReviewPassed: true,
  allAdvertisedPlatformsProven: true,
  identityBoundAtMutation: true,
};

describe('P05 enablement gate', () => {
  it('disabled by default and when any gate is missing', () => {
    expect(evaluateEnablement(proof())).toBe(false);
    expect(evaluateEnablement(proof(), allEvidence)).toBe(true);
    expect(
      evaluateEnablement(
        proof({ probe: { platform: 'win32', available: false, reason: 'no' } }),
        allEvidence,
      ),
    ).toBe(false);
    expect(isOperationEnabled(proof(), 'delete')).toBe(false);
  });
  it('rejects empty, truncated, wrong-operation, duplicate and missing-check records', () => {
    expect(evaluateEnablement(proof({ checks: [] }), allEvidence)).toBe(false);
    expect(evaluateEnablement(proof({ checks: completeChecks().slice(0, -1) }), allEvidence)).toBe(
      false,
    );
    const wrongOp = completeChecks();
    wrongOp[2] = { ...wrongOp[2], operation: 'edit' };
    expect(evaluateEnablement(proof({ checks: wrongOp }), allEvidence)).toBe(false);
    const dup = completeChecks();
    dup[dup.length - 1] = dup[0];
    expect(evaluateEnablement(proof({ checks: dup }), allEvidence)).toBe(false);
    const failed = completeChecks();
    failed[0] = { ...failed[0], passed: false };
    expect(evaluateEnablement(proof({ checks: failed }), allEvidence)).toBe(false);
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
    expect(evaluateEnablement(proof({ sameVolume: false }), allEvidence)).toBe(false);
    expect(evaluateEnablement(proof({ crossVolumeEnabled: true }), allEvidence)).toBe(false);
  });
  it('records failure branches with a no-op backend (swap not rejected, delete/move no-ops)', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-fake-'));
    try {
      const p = collectPlatformProof(ws, fakeBackend);
      const byId = Object.fromEntries(p.checks.map((c) => [c.id, c.passed]));
      expect(byId['edit-target-swap-rejected']).toBe(false);
      expect(byId['delete']).toBe(false);
      expect(byId['move']).toBe(false);
      expect(byId['create']).toBe(true);
      expect(evaluateEnablement(p)).toBe(false);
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
        collectPlatformProof(ws, copyOnly).checks.map((c) => [c.id, c.passed]),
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
      const t = collectPlatformProof(ws, throwing);
      const byId = Object.fromEntries(t.checks.map((c) => [c.id, c.passed]));
      expect(byId['create']).toBe(false);
      expect(byId['delete']).toBe(false);
      expect(byId['move']).toBe(false);
      const w = collectPlatformProof(ws, wrong);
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
      const p = collectPlatformProof(ws, clobber);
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
    try {
      expect(
        Object.fromEntries(collectPlatformProof(ws, noHook).checks.map((c) => [c.id, c.passed]))[
          'before-mutation-failure-preserves-preimage'
        ],
      ).toBe(false);
      expect(
        Object.fromEntries(collectPlatformProof(ws, swallows).checks.map((c) => [c.id, c.passed]))[
          'before-mutation-failure-preserves-preimage'
        ],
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
      const mismatched = collectPlatformProof(ws, fakeBackend, { sameVolumeOverride: false });
      expect(mismatched.sameVolume).toBe(false);
      expect(mismatched.checks.find((c) => c.id === 'same-volume-fixture-dir')?.passed).toBe(false);
      expect(mismatched.checks.map((c) => c.id)).toEqual([
        'same-volume-fixture-dir',
        'workspace-scoped-probe',
      ]);
      expect(evaluateEnablement(mismatched, allEvidence)).toBe(false);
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
      const p = collectPlatformProof(ws, realFs);
      const byId = Object.fromEntries(p.checks.map((c) => [c.id, c.passed]));
      expect(byId['move']).toBe(true);
      expect(byId['delete']).toBe(true);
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
