import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApplyBackend } from '../../../src/server/workspace/apply.js';
import {
  backendForPlatform,
  collectPlatformProof,
  defaultPlatformProof,
  evaluateEnablement,
  isOperationEnabled,
  platformBackend,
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

const proof = (over: Partial<PlatformProof> = {}): PlatformProof => ({
  platform: 'win32',
  workspaceDir: '/ws',
  probe: { platform: 'win32', available: true, reason: 'ok' },
  checks: [{ id: 'create', operation: 'create', passed: true, evidence: 'ok' }],
  sameVolume: true,
  crossVolumeEnabled: false,
  restart: {
    classification: 'confirmed-postimage',
    preimageClassification: 'confirmed-preimage',
    divergentClassification: 'uncertain',
  },
  ...over,
});

describe('P05 enablement gate', () => {
  it('disabled by default and when any gate is missing', () => {
    expect(evaluateEnablement(proof())).toBe(false);
    expect(
      evaluateEnablement(proof(), {
        independentReviewPassed: true,
        allAdvertisedPlatformsProven: true,
        identityBoundAtMutation: true,
      }),
    ).toBe(true);
    expect(
      evaluateEnablement(proof({ probe: { platform: 'win32', available: false, reason: 'no' } }), {
        independentReviewPassed: true,
        allAdvertisedPlatformsProven: true,
        identityBoundAtMutation: true,
      }),
    ).toBe(false);
    expect(
      evaluateEnablement(
        proof({ checks: [{ id: 'x', operation: 'edit', passed: false, evidence: 'fail' }] }),
        {
          independentReviewPassed: true,
          allAdvertisedPlatformsProven: true,
          identityBoundAtMutation: true,
        },
      ),
    ).toBe(false);
    expect(isOperationEnabled(proof(), 'delete')).toBe(false);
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
  it('disabled when sameVolume is false or crossVolumeEnabled', () => {
    const all = {
      independentReviewPassed: true,
      allAdvertisedPlatformsProven: true,
      identityBoundAtMutation: true,
    };
    expect(evaluateEnablement(proof({ sameVolume: false }), all)).toBe(false);
    expect(evaluateEnablement(proof({ crossVolumeEnabled: true }), all)).toBe(false);
  });
  it('platformBackend returns a backend on win32/linux', () => {
    if (process.platform === 'win32' || process.platform === 'linux') {
      expect(platformBackend()).not.toBeNull();
    }
  });
});
