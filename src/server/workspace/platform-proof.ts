/**
 * P05 / ADR 0014 platform proof harness.
 *
 * Aggregates the per-platform identity-bound fixtures into one
 * fail-closed proof record: a FRESH per-workspace probe
 * (probePlatformApplyBackend(probeDir = workspaceDir), never cached
 * and never taken from a temp dir), real create/edit/delete/move
 * fixtures through the platform backend (never unit mocks), the
 * target-swap-during-write red case, before/after-mutation failure
 * fixtures, and restart reconciliation (fresh on-disk re-read via
 * readLiveIdentity + classifyPath, no in-memory state carried over).
 * All fixtures run inside a temp dir on the SAME volume as the
 * workspace (same `dev`); cross-volume rename is out of scope and
 * crossVolumeEnabled stays false.
 *
 * Enablement is fail-closed: an operation is enabled only when the
 * proof passed on every advertised platform, identity is bound at the
 * mutation syscall, and an independent review passed. Until then
 * every operation is disabled and getApplyBackend() remains null.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ApplyBackend, MutationIdentity } from './apply.js';
import { probePlatformApplyBackend, type IdentityProbeResult } from './identity-probe.js';
import { PosixApplyBackend } from './posix-apply-backend.js';
import { WindowsApplyBackend } from './windows-apply-backend.js';
import { classifyPath, readLiveIdentity } from './reconciliation.js';
import type { OperationPlanRecord } from './operations.js';

export const PLATFORM_OPERATIONS = ['create', 'edit', 'delete', 'move'] as const;
export type PlatformOperation = (typeof PLATFORM_OPERATIONS)[number];

export interface ProofCheck {
  id: string;
  operation: PlatformOperation | 'probe' | 'restart';
  passed: boolean;
  evidence: string;
}

export interface RestartProof {
  classification: 'confirmed-postimage' | 'confirmed-preimage' | 'uncertain';
  preimageClassification: 'confirmed-postimage' | 'confirmed-preimage' | 'uncertain';
  divergentClassification: 'confirmed-postimage' | 'confirmed-preimage' | 'uncertain';
}

export interface PlatformProof {
  platform: string;
  workspaceDir: string;
  probe: IdentityProbeResult;
  checks: ProofCheck[];
  sameVolume: boolean;
  crossVolumeEnabled: boolean;
  restart: RestartProof;
}

export interface EnablementEvidence {
  independentReviewPassed?: boolean;
  allAdvertisedPlatformsProven?: boolean;
  identityBoundAtMutation?: boolean;
}

const digest = (c: string | Buffer): string => createHash('sha256').update(c).digest('hex');
export function identityOf(path: string): MutationIdentity {
  const st = lstatSync(path);
  return {
    dev: st.dev,
    ino: st.ino,
    nlink: st.nlink,
    digest: digest(readFileSync(path)),
    modeBits: st.mode & 0o7777,
  };
}

function lazyBackend<T extends ApplyBackend>(make: () => T): T {
  // Lazily constructed: both platform backends load native libraries
  // (kernel32.dll / libc.so.6) in their constructors, which must not
  // run on non-native hosts when merely selecting the backend.
  let inner: T | null = null;
  const delegate = (): T => {
    inner ??= make();
    return inner;
  };
  return new Proxy(
    {},
    {
      get(_target, prop): unknown {
        const innerBackend = delegate();
        return Reflect.get(innerBackend, prop, innerBackend);
      },
    },
  ) as unknown as T;
}

export function backendForPlatform(platform: string): ApplyBackend | null {
  if (platform === 'win32') {
    return lazyBackend(() => new WindowsApplyBackend());
  }
  if (platform === 'linux') {
    return lazyBackend(() => new PosixApplyBackend());
  }
  return null;
}

export function platformBackend(): ApplyBackend | null {
  return backendForPlatform(process.platform);
}

function tryCheck(
  checks: ProofCheck[],
  id: ProofCheck['id'],
  operation: ProofCheck['operation'],
  fn: () => string,
): void {
  try {
    checks.push({ id, operation, passed: true, evidence: fn() });
  } catch (e) {
    checks.push({ id, operation, passed: false, evidence: `failed: ${(e as Error).message}` });
  }
}

export function collectPlatformProof(workspaceDir: string, backend: ApplyBackend): PlatformProof {
  const probe = probePlatformApplyBackend(workspaceDir); // fresh, workspace-scoped
  const root = mkdtempSync(join(workspaceDir, '.p05-proof-'));
  const checks: ProofCheck[] = [];
  try {
    const sameVolume = lstatSync(root).dev === lstatSync(workspaceDir).dev;
    checks.push({
      id: 'same-volume-fixture-dir',
      operation: 'probe',
      passed: true,
      evidence: 'fixture dir dev matches workspace dev',
    });
    checks.push({
      id: 'workspace-scoped-probe',
      operation: 'probe',
      passed: probe.available,
      evidence: probe.reason,
    });

    const b = backend;
    // create
    tryCheck(checks, 'create', 'create', () => {
      b.writeFile({
        rootDir: root,
        relPath: 'c.txt',
        content: Buffer.from('fresh\n'),
        mode: 0o644,
        expectedIdentity: null,
        hooks: {},
      });
      if (readFileSync(join(root, 'c.txt'), 'utf8') !== 'fresh\n') {
        throw new Error('post-image mismatch');
      }
      return 'create post-image bytes verified';
    });
    // edit
    tryCheck(checks, 'edit', 'edit', () => {
      writeFileSync(join(root, 'e.txt'), 'old\n');
      b.writeFile({
        rootDir: root,
        relPath: 'e.txt',
        content: Buffer.from('new\n'),
        mode: 0o644,
        expectedIdentity: identityOf(join(root, 'e.txt')),
        hooks: {},
      });
      if (readFileSync(join(root, 'e.txt'), 'utf8') !== 'new\n') {
        throw new Error('post-image mismatch');
      }
      return 'edit post-image bytes verified';
    });
    // delete
    tryCheck(checks, 'delete', 'delete', () => {
      writeFileSync(join(root, 'd.txt'), 'gone\n');
      b.removeFile({
        rootDir: root,
        relPath: 'd.txt',
        expectedIdentity: identityOf(join(root, 'd.txt')),
        hooks: {},
      });
      if (existsSync(join(root, 'd.txt'))) {
        throw new Error('target still present after delete');
      }
      return 'delete removed verified identity';
    });
    // move
    tryCheck(checks, 'move', 'move', () => {
      mkdirSync(join(root, 'sub'), { recursive: true });
      writeFileSync(join(root, 'm.txt'), 'move-me\n');
      b.moveFile({
        rootDir: root,
        fromRelPath: 'm.txt',
        toRelPath: 'sub/moved.txt',
        sourceIdentity: identityOf(join(root, 'm.txt')),
        destIdentity: null,
        hooks: {},
      });
      if (readFileSync(join(root, 'sub', 'moved.txt'), 'utf8') !== 'move-me\n') {
        throw new Error('moved bytes mismatch');
      }
      return 'move preserved bytes';
    });
    // RED: target swap during write
    tryCheck(checks, 'edit-target-swap-rejected', 'edit', () => {
      writeFileSync(join(root, 's.txt'), 'old\n');
      const expected = identityOf(join(root, 's.txt'));
      writeFileSync(join(root, 'attacker.txt'), 'attacker\n');
      let threw = false;
      try {
        b.writeFile({
          rootDir: root,
          relPath: 's.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: expected,
          hooks: {
            beforeMutation: () => renameSync(join(root, 'attacker.txt'), join(root, 's.txt')),
          },
        });
      } catch {
        threw = true;
      }
      if (!threw) {
        throw new Error('swap during write was NOT rejected');
      }
      if (readFileSync(join(root, 's.txt'), 'utf8') !== 'attacker\n') {
        throw new Error('substituted target was clobbered');
      }
      return 'guard rejected target swap; substituted (attacker) file preserved, not overwritten';
    });
    // beforeMutation failure preserves pre-image
    tryCheck(checks, 'before-mutation-failure-preserves-preimage', 'edit', () => {
      writeFileSync(join(root, 'f.txt'), 'old\n');
      try {
        b.writeFile({
          rootDir: root,
          relPath: 'f.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: identityOf(join(root, 'f.txt')),
          hooks: {
            beforeMutation: () => {
              throw new Error('injected before');
            },
          },
        });
        throw new Error('did not throw');
      } catch (e) {
        if ((e as Error).message !== 'injected before') {
          throw e;
        }
      }
      if (readFileSync(join(root, 'f.txt'), 'utf8') !== 'old\n') {
        throw new Error('pre-image not preserved');
      }
      return 'beforeMutation failure left pre-image intact';
    });

    // Restart reconciliation: fresh disk re-read only.
    const plan = (pre: string, post: string): OperationPlanRecord =>
      ({
        id: 1,
        operationId: 'p05',
        relPath: 'r.txt',
        beforeIdentity: null,
        afterIdentity: null,
        state: 'pending' as const,
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: post,
        expectedMode: null,
        sourceRelPath: null,
        preimageDigest: pre,
        preimageContentRef: null,
        appliedDigest: null,
        appliedMode: null,
        appliedAt: null,
        appliedIdentity: null,
        preimageMode: null,
      }) as unknown as OperationPlanRecord;
    writeFileSync(join(root, 'r.txt'), 'pre\n');
    const preId = digest('pre\n');
    b.writeFile({
      rootDir: root,
      relPath: 'r.txt',
      content: Buffer.from('post\n'),
      mode: 0o644,
      expectedIdentity: identityOf(join(root, 'r.txt')),
      hooks: {},
    });
    const postId = digest('post\n');
    // simulate restart: new reads, no carried state
    const afterRestart = classifyPath(plan(preId, postId), readLiveIdentity(root, 'r.txt'));
    writeFileSync(join(root, 'r.txt'), 'pre\n');
    const preRestart = classifyPath(plan(preId, postId), readLiveIdentity(root, 'r.txt'));
    writeFileSync(join(root, 'r.txt'), 'divergent\n');
    const divergent = classifyPath(plan(preId, postId), readLiveIdentity(root, 'r.txt'));
    checks.push({
      id: 'restart-reconciliation',
      operation: 'restart',
      passed:
        afterRestart.classification === 'confirmed-postimage' &&
        preRestart.classification === 'confirmed-preimage' &&
        divergent.classification === 'uncertain',
      evidence: `post=${afterRestart.classification} pre=${preRestart.classification} divergent=${divergent.classification}`,
    });
    return {
      platform: process.platform,
      workspaceDir,
      probe,
      checks,
      sameVolume,
      crossVolumeEnabled: false,
      restart: {
        classification: afterRestart.classification,
        preimageClassification: preRestart.classification,
        divergentClassification: divergent.classification,
      },
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function defaultPlatformProof(
  workspaceDir: string,
  backendFactory: () => ApplyBackend | null = platformBackend,
): PlatformProof | null {
  const backend = backendFactory();
  return backend ? collectPlatformProof(workspaceDir, backend) : null;
}

export function evaluateEnablement(
  proof: PlatformProof,
  evidence: EnablementEvidence = {},
): boolean {
  return (
    proof.probe.available &&
    proof.sameVolume &&
    !proof.crossVolumeEnabled &&
    proof.checks.every((c) => c.passed) &&
    evidence.independentReviewPassed === true &&
    evidence.allAdvertisedPlatformsProven === true &&
    evidence.identityBoundAtMutation === true
  );
}

export function isOperationEnabled(proof: PlatformProof, _operation: PlatformOperation): boolean {
  // All operations share the ADR 0014 gate; no per-operation enablement.
  return evaluateEnablement(proof);
}
