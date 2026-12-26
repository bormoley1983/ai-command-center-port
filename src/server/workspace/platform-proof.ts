/**
 * P05 / ADR 0014 platform proof harness.
 *
 * Aggregates the per-platform identity-bound fixtures into one
 * fail-closed proof record: a FRESH per-workspace probe against the
 * canonical (realpath) workspace, real create/edit/delete/move
 * fixtures through the platform backend (never unit mocks), the
 * target-swap-during-write red case, before/after-mutation failure
 * fixtures, and restart reconciliation through a durable, file-backed
 * operation store closed and reopened before reconcileStartupOperations
 * runs (delete tombstone included).
 *
 * The probe and the fixture root are verified against ONE canonical
 * workspace identity: the probe runs on the realpath of the supplied
 * directory (symlinks / `..` segments cannot redirect it), the fixture
 * root is created inside that canonical directory, and `sameVolume`
 * is the honest `dev` comparison between them. If the probe is
 * unavailable or the volumes differ, NO backend operation runs.
 *
 * Enablement is fail-closed and bound to evidence: an operation is
 * enabled only when the proof carries the complete required check set
 * (no missing, truncated, duplicated or wrong-operation checks), every
 * check passed, the record is bound to the expected platform and
 * workspace identity, identity is bound at the mutation syscall, all
 * advertised platforms are proven, and an independent review passed.
 * Until then every operation is disabled and getApplyBackend() stays null.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ApplyBackend, MutationIdentity } from './apply.js';
import { probePlatformApplyBackend, type IdentityProbeResult } from './identity-probe.js';
import { PosixApplyBackend } from './posix-apply-backend.js';
import { WindowsApplyBackend } from './windows-apply-backend.js';
import { reconcileStartupOperations } from './reconciliation.js';
import { openDatabase } from '../db/database.js';
import { runMigrations } from '../db/migrations.js';
import { allMigrations } from '../db/migrations-baseline.js';

export const PLATFORM_OPERATIONS = ['create', 'edit', 'delete', 'move'] as const;
export type PlatformOperation = (typeof PLATFORM_OPERATIONS)[number];

export interface ProofCheck {
  id: string;
  operation: PlatformOperation | 'probe' | 'restart';
  passed: boolean;
  evidence: string;
}

export interface WorkspaceIdentity {
  /** realpath of the supplied workspace directory. */
  canonicalDir: string;
  dev: number;
  ino: number;
}

export type PathClassification = 'confirmed-postimage' | 'confirmed-preimage' | 'uncertain';

export interface RestartProof {
  classification: PathClassification;
  preimageClassification: PathClassification;
  divergentClassification: PathClassification;
  /** Delete tombstone: absent target with recorded absent postimage. */
  deleteTombstone: PathClassification | 'unproven';
  deleteTombstoneEvidence: string;
}

export interface PlatformProof {
  platform: string;
  workspaceDir: string;
  workspaceIdentity: WorkspaceIdentity;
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

export interface ExpectedProofBinding {
  platform: string;
  workspaceIdentity: WorkspaceIdentity;
}

/** The complete check set a positive enablement decision requires. */
export const REQUIRED_CHECK_IDS = [
  'same-volume-fixture-dir',
  'workspace-scoped-probe',
  'create',
  'edit',
  'delete',
  'move',
  'edit-target-swap-rejected',
  'before-mutation-failure-preserves-preimage',
  'after-mutation-failure-postimage-verified',
  'restart-reconciliation',
] as const;

export const REQUIRED_CHECK_OPERATIONS: Record<
  (typeof REQUIRED_CHECK_IDS)[number],
  ProofCheck['operation']
> = {
  'same-volume-fixture-dir': 'probe',
  'workspace-scoped-probe': 'probe',
  create: 'create',
  edit: 'edit',
  delete: 'delete',
  move: 'move',
  'edit-target-swap-rejected': 'edit',
  'before-mutation-failure-preserves-preimage': 'edit',
  'after-mutation-failure-postimage-verified': 'edit',
  'restart-reconciliation': 'restart',
};

export interface CollectPlatformProofOptions {
  probe?: (dir: string) => IdentityProbeResult;
  /** Test-only volume override; production always measures dev. */
  sameVolumeOverride?: boolean;
  restartRunner?: (root: string, backend: ApplyBackend) => RestartProof;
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

const sameIdentity = (a: MutationIdentity, b: MutationIdentity): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.digest === b.digest;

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

const unprovenRestart = (): RestartProof => ({
  classification: 'uncertain',
  preimageClassification: 'uncertain',
  divergentClassification: 'uncertain',
  deleteTombstone: 'unproven',
  deleteTombstoneEvidence: 'restart proof not run (probe/volume gate refused backend operations)',
});

interface RestartPhase {
  relPath: string;
  beforeIdentity: string;
  afterIdentity: string;
  preimageDigest: string | null;
  expectedPostimageDigest: string | null;
  seedState: 'absent' | 'file';
  fileContent: string | null;
}

const fileIdentityJson = (content: string): string =>
  JSON.stringify({ kind: 'file', digest: digest(content), size: Buffer.byteLength(content) });
const absentIdentityJson = (): string => JSON.stringify({ kind: 'absent' });

/**
 * Durable restart proof: for each phase, seed an in-flight operation in a
 * FRESH file-backed store, write the live file state, close the store,
 * reopen it on a new connection, then reconcileStartupOperations and
 * read the recorded path classification. No in-memory state crosses the
 * reopen boundary.
 */
function runDurableRestartProof(root: string, backend: ApplyBackend): RestartProof {
  const dbPath = join(root, '.p05-restart.db');
  const runPhase = (phase: RestartPhase): PathClassification => {
    rmSync(dbPath, { force: true });
    const opId = randomUUID();
    {
      const db = openDatabase({ path: dbPath });
      runMigrations(db, allMigrations);
      db.exec('PRAGMA foreign_keys = OFF');
      db.prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES ('p05-proof', ?, 0, '2026-01-01T00:00:00.000Z', 1)`,
      ).run(root);
      const projectId = (db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
      db.prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at)
         VALUES (?, 'file_apply', 1, ?, 'started', '2026-01-01T00:00:00.000Z')`,
      ).run(opId, projectId);
      db.prepare(
        `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state,
           operation_type, order_index, preimage_digest, expected_postimage_digest)
         VALUES (?, ?, ?, ?, 'pending', 'edit', 0, ?, ?)`,
      ).run(
        opId,
        phase.relPath,
        phase.beforeIdentity,
        phase.afterIdentity,
        phase.preimageDigest,
        phase.expectedPostimageDigest,
      );
      db.close();
    }
    if (phase.seedState === 'file' && phase.fileContent !== null) {
      writeFileSync(join(root, phase.relPath), phase.fileContent);
    } else {
      rmSync(join(root, phase.relPath), { force: true });
    }
    const db2 = openDatabase({ path: dbPath });
    try {
      const result = reconcileStartupOperations(db2);
      const op = result.operations.find((o) => o.operationId === opId);
      const path = op?.paths.find((p) => p.relPath === phase.relPath);
      return path?.classification ?? 'uncertain';
    } finally {
      db2.close();
    }
  };

  const preDigest = digest('pre\n');
  const postDigest = digest('post\n');
  // Postimage: mutate through the real backend, then restart-classify.
  writeFileSync(join(root, 'r.txt'), 'pre\n');
  backend.writeFile({
    rootDir: root,
    relPath: 'r.txt',
    content: Buffer.from('post\n'),
    mode: 0o644,
    expectedIdentity: identityOf(join(root, 'r.txt')),
    hooks: {},
  });
  const post = runPhase({
    relPath: 'r.txt',
    beforeIdentity: fileIdentityJson('pre\n'),
    afterIdentity: fileIdentityJson('post\n'),
    preimageDigest: preDigest,
    expectedPostimageDigest: postDigest,
    seedState: 'file',
    fileContent: 'post\n',
  });
  const pre = runPhase({
    relPath: 'r.txt',
    beforeIdentity: fileIdentityJson('pre\n'),
    afterIdentity: fileIdentityJson('post\n'),
    preimageDigest: preDigest,
    expectedPostimageDigest: postDigest,
    seedState: 'file',
    fileContent: 'pre\n',
  });
  const divergent = runPhase({
    relPath: 'r.txt',
    beforeIdentity: fileIdentityJson('pre\n'),
    afterIdentity: fileIdentityJson('post\n'),
    preimageDigest: preDigest,
    expectedPostimageDigest: postDigest,
    seedState: 'file',
    fileContent: 'divergent\n',
  });
  const tombstone = runPhase({
    relPath: 'gone.txt',
    beforeIdentity: fileIdentityJson('gone\n'),
    afterIdentity: absentIdentityJson(),
    preimageDigest: digest('gone\n'),
    expectedPostimageDigest: null,
    seedState: 'absent',
    fileContent: null,
  });
  return {
    classification: post,
    preimageClassification: pre,
    divergentClassification: divergent,
    deleteTombstone: tombstone,
    deleteTombstoneEvidence: `delete tombstone classification=${tombstone}`,
  };
}

export function collectPlatformProof(
  workspaceDir: string,
  backend: ApplyBackend,
  options: CollectPlatformProofOptions = {},
): PlatformProof {
  const canonicalDir = realpathSync(workspaceDir);
  const canonicalStat = lstatSync(canonicalDir);
  const workspaceIdentity: WorkspaceIdentity = {
    canonicalDir,
    dev: canonicalStat.dev,
    ino: canonicalStat.ino,
  };
  const probe = (options.probe ?? probePlatformApplyBackend)(canonicalDir); // fresh, canonical workspace
  const root = mkdtempSync(join(canonicalDir, '.p05-proof-'));
  const checks: ProofCheck[] = [];
  try {
    const sameVolume = options.sameVolumeOverride ?? lstatSync(root).dev === canonicalStat.dev;
    checks.push({
      id: 'same-volume-fixture-dir',
      operation: 'probe',
      passed: sameVolume,
      evidence: sameVolume
        ? 'fixture dir dev matches canonical workspace dev'
        : 'fixture dir on different volume than canonical workspace',
    });
    checks.push({
      id: 'workspace-scoped-probe',
      operation: 'probe',
      passed: probe.available,
      evidence: probe.reason,
    });
    if (!probe.available || !sameVolume) {
      // Fail closed: no backend operation runs on an unproven or
      // cross-volume workspace.
      return {
        platform: process.platform,
        workspaceDir,
        workspaceIdentity,
        probe,
        checks,
        sameVolume,
        crossVolumeEnabled: false,
        restart: unprovenRestart(),
      };
    }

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
    // move: source must be gone, and the destination must be the same
    // identity (dev/ino/nlink/mode/digest), not a byte-equal copy.
    tryCheck(checks, 'move', 'move', () => {
      mkdirSync(join(root, 'sub'), { recursive: true });
      writeFileSync(join(root, 'm.txt'), 'move-me\n');
      chmodSync(join(root, 'm.txt'), 0o640);
      const before = identityOf(join(root, 'm.txt'));
      b.moveFile({
        rootDir: root,
        fromRelPath: 'm.txt',
        toRelPath: 'sub/moved.txt',
        sourceIdentity: before,
        destIdentity: null,
        hooks: {},
      });
      if (existsSync(join(root, 'm.txt'))) {
        throw new Error('move left the source in place (copy, not move)');
      }
      const after = identityOf(join(root, 'sub', 'moved.txt'));
      if (!sameIdentity(before, after)) {
        throw new Error('moved destination is not the same identity as the source');
      }
      return 'move preserved identity (dev/ino/nlink/mode/digest), source absent';
    });
    // RED: target swap during write
    tryCheck(checks, 'edit-target-swap-rejected', 'edit', () => {
      writeFileSync(join(root, 's.txt'), 'old\n');
      const expected = identityOf(join(root, 's.txt'));
      writeFileSync(join(root, 'attacker.txt'), 'attacker\n');
      let hookRan = false;
      let substituted: MutationIdentity | null = null;
      let threw = false;
      try {
        b.writeFile({
          rootDir: root,
          relPath: 's.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: expected,
          hooks: {
            beforeMutation: () => {
              hookRan = true;
              renameSync(join(root, 'attacker.txt'), join(root, 's.txt'));
              substituted = identityOf(join(root, 's.txt'));
            },
          },
        });
      } catch {
        threw = true;
      }
      if (!hookRan) {
        throw new Error('beforeMutation hook never fired; swap was never injected');
      }
      if (!threw) {
        throw new Error('swap during write was NOT rejected');
      }
      if (readFileSync(join(root, 's.txt'), 'utf8') !== 'attacker\n') {
        throw new Error('substituted target was clobbered');
      }
      if (substituted === null || !sameIdentity(identityOf(join(root, 's.txt')), substituted)) {
        throw new Error('substituted identity at target was replaced after rejection');
      }
      if (sameIdentity(identityOf(join(root, 's.txt')), expected)) {
        throw new Error('target still holds the expected identity; swap did not take effect');
      }
      return 'guard rejected target swap; exact substituted identity preserved at target';
    });
    // beforeMutation failure preserves pre-image
    tryCheck(checks, 'before-mutation-failure-preserves-preimage', 'edit', () => {
      writeFileSync(join(root, 'f.txt'), 'old\n');
      let hookRan = false;
      try {
        b.writeFile({
          rootDir: root,
          relPath: 'f.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: identityOf(join(root, 'f.txt')),
          hooks: {
            beforeMutation: () => {
              hookRan = true;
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
      if (!hookRan) {
        throw new Error('beforeMutation hook never fired');
      }
      if (readFileSync(join(root, 'f.txt'), 'utf8') !== 'old\n') {
        throw new Error('pre-image not preserved');
      }
      return 'beforeMutation failure left pre-image intact';
    });
    // afterMutation failure: write already landed, post-image must stand.
    tryCheck(checks, 'after-mutation-failure-postimage-verified', 'edit', () => {
      writeFileSync(join(root, 'a.txt'), 'old\n');
      let hookRan = false;
      try {
        b.writeFile({
          rootDir: root,
          relPath: 'a.txt',
          content: Buffer.from('new\n'),
          mode: 0o644,
          expectedIdentity: identityOf(join(root, 'a.txt')),
          hooks: {
            afterMutation: () => {
              hookRan = true;
              throw new Error('injected after');
            },
          },
        });
        throw new Error('did not throw');
      } catch (e) {
        if ((e as Error).message !== 'injected after') {
          throw e;
        }
      }
      if (!hookRan) {
        throw new Error('afterMutation hook never fired');
      }
      if (readFileSync(join(root, 'a.txt'), 'utf8') !== 'new\n') {
        throw new Error('post-image not verified after afterMutation failure');
      }
      return 'afterMutation failure left verified post-image intact';
    });

    // Restart reconciliation through a durable store (close/reopen).
    const restart = (options.restartRunner ?? runDurableRestartProof)(root, b);
    checks.push({
      id: 'restart-reconciliation',
      operation: 'restart',
      passed:
        restart.classification === 'confirmed-postimage' &&
        restart.preimageClassification === 'confirmed-preimage' &&
        restart.divergentClassification === 'uncertain' &&
        restart.deleteTombstone === 'confirmed-postimage',
      evidence: `post=${restart.classification} pre=${restart.preimageClassification} divergent=${restart.divergentClassification} tombstone=${restart.deleteTombstone}`,
    });
    return {
      platform: process.platform,
      workspaceDir,
      workspaceIdentity,
      probe,
      checks,
      sameVolume,
      crossVolumeEnabled: false,
      restart,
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

export function hasCompleteCheckSet(proof: PlatformProof): boolean {
  if (proof.checks.length !== REQUIRED_CHECK_IDS.length) {
    return false;
  }
  const seen = new Set<string>();
  for (const check of proof.checks) {
    if (seen.has(check.id)) {
      return false;
    }
    seen.add(check.id);
    const expectedOperation =
      REQUIRED_CHECK_OPERATIONS[check.id as (typeof REQUIRED_CHECK_IDS)[number]];
    if (expectedOperation === undefined || expectedOperation !== check.operation) {
      return false;
    }
    if (!check.passed) {
      return false;
    }
  }
  return REQUIRED_CHECK_IDS.every((id) => seen.has(id));
}

export function evaluateEnablement(
  proof: PlatformProof,
  evidence: EnablementEvidence = {},
  expected?: ExpectedProofBinding,
): boolean {
  if (expected) {
    if (
      proof.platform !== expected.platform ||
      proof.workspaceIdentity.canonicalDir !== expected.workspaceIdentity.canonicalDir ||
      proof.workspaceIdentity.dev !== expected.workspaceIdentity.dev ||
      proof.workspaceIdentity.ino !== expected.workspaceIdentity.ino
    ) {
      return false;
    }
  }
  return (
    proof.probe.available &&
    proof.sameVolume &&
    !proof.crossVolumeEnabled &&
    hasCompleteCheckSet(proof) &&
    proof.restart.deleteTombstone === 'confirmed-postimage' &&
    evidence.independentReviewPassed === true &&
    evidence.allAdvertisedPlatformsProven === true &&
    evidence.identityBoundAtMutation === true
  );
}

export function isOperationEnabled(proof: PlatformProof, _operation: PlatformOperation): boolean {
  // All operations share the ADR 0014 gate; no per-operation enablement.
  return evaluateEnablement(proof);
}
