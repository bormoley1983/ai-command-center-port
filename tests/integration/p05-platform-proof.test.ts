import { describe, expect, it } from 'vitest';
import { mkdtempSync, existsSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectPlatformProof,
  platformBackend,
  defaultPlatformProof,
  evaluateEnablement,
  isOperationEnabled,
} from '../../src/server/workspace/platform-proof.js';

const runs = process.platform === 'win32' || process.platform === 'linux';

describe.skipIf(!runs)('P05 platform proof (ADR 0014)', () => {
  it('RED: target swap during write is rejected and substituted file survives', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-ws-'));
    try {
      const proof = collectPlatformProof(ws, platformBackend()!);
      const swap = proof.checks.find((c) => c.id === 'edit-target-swap-rejected');
      expect(swap, JSON.stringify(proof.checks)).toBeDefined();
      expect(swap!.passed).toBe(true);
      expect(swap!.evidence).toMatch(/attacker|substitut/i);
      expect(
        proof.checks.every((c) => c.passed),
        JSON.stringify(proof.checks),
      ).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('fresh per-workspace probe, restart reconciliation, same-volume only', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-ws-'));
    try {
      const proof = collectPlatformProof(ws, platformBackend()!);
      expect(proof.workspaceDir).toBe(ws);
      expect(proof.workspaceIdentity.canonicalDir).toBe(realpathSync(ws));
      expect(proof.probe.platform).toBe(process.platform);
      expect(proof.probe.available).toBe(true);
      expect(proof.sameVolume).toBe(true);
      expect(proof.crossVolumeEnabled).toBe(false);
      expect(proof.restart.classification).toBe('confirmed-postimage');
      expect(proof.restart.preimageClassification).toBe('confirmed-preimage');
      expect(proof.restart.divergentClassification).toBe('uncertain');
      expect(proof.restart.deleteTombstone).toBe('confirmed-postimage');
      expect(
        proof.checks.find((c) => c.id === 'after-mutation-failure-postimage-verified')?.passed,
      ).toBe(true);
      expect(proof.checks.find((c) => c.id === 'move')?.evidence).toMatch(/identity/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('probes the canonical workspace for a ..-segment path, not the raw input', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-ws-'));
    try {
      mkdirSync(join(ws, 'sub'), { recursive: true });
      const proof = collectPlatformProof(join(ws, 'sub', '..'), platformBackend()!);
      expect(proof.workspaceIdentity.canonicalDir).toBe(realpathSync(ws));
      expect(proof.probe.available).toBe(true);
      expect(proof.sameVolume).toBe(true);
      expect(
        proof.checks.every((c) => c.passed),
        JSON.stringify(proof.checks),
      ).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('enablement is fail-closed without independent review and all-platform proof', () => {
    const ws = mkdtempSync(join(tmpdir(), 'p05-ws-'));
    try {
      const proof = collectPlatformProof(ws, platformBackend()!);
      const binding = {
        platform: proof.platform,
        workspaceIdentity: proof.workspaceIdentity,
      };
      expect(evaluateEnablement(proof, {}, binding)).toBe(false);
      expect(isOperationEnabled(proof, 'edit', {}, binding)).toBe(false);
      expect(
        evaluateEnablement(
          proof,
          {
            independentReviewPassed: true,
            allAdvertisedPlatformsProven: true,
            identityBoundAtMutation: true,
          },
          binding,
        ),
      ).toBe(true);
      expect(
        evaluateEnablement(
          proof,
          {
            independentReviewPassed: true,
            allAdvertisedPlatformsProven: false,
            identityBoundAtMutation: true,
          },
          binding,
        ),
      ).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('default proof is null backend / disabled on unproven platforms (darwin path guarded)', () => {
    // On proven platforms default returns a proof; production backend stays null.
    const ws = mkdtempSync(join(tmpdir(), 'p05-ws-'));
    try {
      const proof = defaultPlatformProof(ws);
      expect(proof).not.toBeNull();
      expect(
        isOperationEnabled(
          proof!,
          'create',
          {},
          {
            platform: proof!.platform,
            workspaceIdentity: proof!.workspaceIdentity,
          },
        ),
      ).toBe(false);
      expect(existsSync(join(ws, 'sentinel'))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
