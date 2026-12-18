/**
 * F6-2 S3 — guarded apply engine (ADR 0014).
 *
 * Applies a recorded, ordered plan (the migration-35 operation_paths
 * columns) to the workspace filesystem through an injectable ApplyBackend:
 *
 * - The production backend is typed-unavailable until a platform proof of
 *   an identity-preserving mutation primitive exists (ADR 0014). Without an
 *   injected backend, applyOperation refuses with a typed 409 BEFORE any
 *   journal or filesystem mutation.
 * - Preconditions are cross-checked against the recorded plan and
 *   before_identity before any mutation; mismatches (concurrent edit,
 *   absent move source, multi-link target, symlinked ancestor) refuse
 *   without mutation.
 * - C10 owner record: preimages are captured, staged in the private content
 *   store, and journaled (preimage_digest / preimage_content_ref) BEFORE the
 *   mutation call.
 * - Post-mutation verification is truth: a verified postimage completes the
 *   path even if a backend hook fails afterwards; an unverifiable state
 *   marks the path 'uncertain' and the operation 'recovery_required'
 *   (blocking, no automatic retry, holds intact — ADR 0015).
 * - Deterministic no-effect backend failures (the target still matches the
 *   pre-mutation state exactly) leave the path 'pending' and the operation
 *   'started'; the original error propagates.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import {
  readStoredContent,
  storeProposedContent,
  type ContentStoreOptions,
} from './content-store.js';
import {
  applyBackendUnavailableError,
  applyPreconditionError,
  invalidOperationError,
  recoveryRequiredError,
} from './errors.js';
import { canonicalizePath } from './identity.js';
import { createPathGuard, resolveToolPath } from './path-guard.js';
import {
  checkpointOperationPath,
  getOperation,
  listOperationPlans,
  markOperationCompleted,
  markOperationRecoveryRequired,
  markOperationStarted,
  type OperationPlanRecord,
} from './operations.js';

/** Context handed to a backend at true mutation boundaries. */
export interface MutationContext {
  relPath: string;
  fromRelPath?: string;
  toRelPath?: string;
}

/**
 * Mutation-boundary hooks a backend MUST invoke at the real syscall
 * boundaries (before any write, after the write landed). The engine passes
 * these so a future production backend can align journal checkpoints with
 * atomic boundaries; fixture backends may invoke them as a convenience.
 */
export interface MutationBoundaryHooks {
  beforeMutation?(context: MutationContext): void;
  afterMutation?(context: MutationContext): void;
}

/**
 * The identity-preserving mutation primitive contract (ADR 0014). A
 * production backend MUST verify target identity (dev/ino/links) at each
 * boundary and MUST NOT follow symlinked components; until a platform
 * proof exists, getApplyBackend() returns null and the engine refuses.
 */
export interface ApplyBackend {
  readonly id: string;
  writeFile(input: {
    rootDir: string;
    relPath: string;
    content: Buffer;
    mode: number;
    hooks: MutationBoundaryHooks;
  }): void;
  removeFile(input: { rootDir: string; relPath: string; hooks: MutationBoundaryHooks }): void;
  moveFile(input: {
    rootDir: string;
    fromRelPath: string;
    toRelPath: string;
    hooks: MutationBoundaryHooks;
  }): void;
}

/**
 * The production backend registry. No identity-preserving primitive has
 * been demonstrated on any supported runtime yet (ADR 0014 proof
 * obligation), so this stays null and the engine fails closed.
 */
export function getApplyBackend(): ApplyBackend | null {
  return null;
}

function requireApplyBackend(): ApplyBackend {
  const backend = getApplyBackend();
  if (backend === null) {
    throw applyBackendUnavailableError(
      'no identity-preserving mutation backend has been demonstrated on this runtime (ADR 0014)',
    );
  }
  return backend;
}

export interface ApplyOperationDeps {
  /** Injected backend (tests, or a proven production backend). */
  backend?: ApplyBackend;
  /** Injectable clock (tests). */
  now?: () => Date;
  /** Private content-store options (preimage staging / postimage reads). */
  contentOptions?: ContentStoreOptions;
}

export interface AppliedPathOutcome {
  relPath: string;
  state: 'completed' | 'unchanged';
  appliedDigest: string | null;
}

export interface ApplyOperationResult {
  operationId: string;
  status: 'completed';
  paths: AppliedPathOutcome[];
}

interface TargetFacts {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  mode: number;
  size: number;
  nlink: number;
}

/** Bounded-read cap for whole-file digests in the engine (S3 scope). */
export const MAX_TARGET_BYTES = 256 * 1024 * 1024;

function lstatOrNull(absPath: string): TargetFacts | null {
  try {
    const stats = lstatSync(absPath);
    return {
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      isSymbolicLink: stats.isSymbolicLink(),
      mode: stats.mode,
      size: stats.size,
      nlink: stats.nlink,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function fileDigest(absPath: string, size: number): string {
  if (size > MAX_TARGET_BYTES) {
    throw applyPreconditionErrorDigest(
      `target exceeds the bounded-read cap of ${MAX_TARGET_BYTES} bytes`,
    );
  }
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

// Small helper so digest-cap failures carry a sensible message context.
function applyPreconditionErrorDigest(reason: string): Error {
  return new Error(`bounded digest refused: ${reason}`);
}

function permBits(mode: number): number {
  return mode & 0o7777;
}

/**
 * Whether the platform stores exact POSIX permission bits. Windows does not
 * (it stores only the writable/read-only signal); extracted so the platform
 * branch is testable on every host (plan item 3).
 */
export function modeSignalIsPlatformExact(): boolean {
  return process.platform !== 'win32';
}

function modeMatches(actualMode: number | null, expectedMode: number | null): boolean {
  if (expectedMode === null) {
    return true;
  }
  if (actualMode === null) {
    return false;
  }
  if (!modeSignalIsPlatformExact()) {
    // Windows does not store POSIX permission bits: Node reports 0o100666
    // (writable) or 0o100444 (read-only) for regular files. Verify the only
    // mode signal the platform stores (ADR 0014 C2; plan item 3 — record the
    // unavailable capability instead of faking precision). The requested mode
    // is still journaled (applied_mode) for audit.
    const expectedWritable = (expectedMode & 0o222) !== 0;
    const actualWritable = (actualMode & 0o222) !== 0;
    return expectedWritable === actualWritable;
  }
  return permBits(actualMode) === permBits(expectedMode);
}

/** Refuse mutation through any symlinked ancestor directory (C3/C6). */
function assertNoSymlinkedAncestors(
  rootDir: string,
  absPath: string,
  operationId: string,
  relPath: string,
): void {
  let current = dirname(absPath);
  while (current.length > rootDir.length) {
    const facts = lstatOrNull(current);
    if (facts?.isSymbolicLink) {
      throw applyPreconditionError(
        operationId,
        relPath,
        `ancestor directory is a symlink: ${current}`,
      );
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
}

const NOOP_HOOKS: MutationBoundaryHooks = {};

/**
 * Apply a recorded operation plan, journaling every checkpoint.
 *
 * Throws:
 * - applyBackendUnavailableError (409) when no backend is available;
 * - invalidOperationError (400) for missing/unsafe paths or bad operation state;
 * - applyPreconditionError (409) when a recorded precondition no longer holds;
 * - recoveryRequiredError (409) when a mutation could not be verified.
 */
export function applyOperation(
  app: AppDatabase,
  operationId: string,
  deps: ApplyOperationDeps = {},
): ApplyOperationResult {
  // Backend resolution FIRST: the production refusal must precede any
  // journal or filesystem mutation.
  const backend = deps.backend ?? requireApplyBackend();
  const contentOptions = deps.contentOptions ?? {};
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();

  const operation = getOperation(app, operationId);
  if (operation.status === 'recovery_required') {
    throw recoveryRequiredError(
      operationId,
      'the operation is already in recovery_required state and must be resolved by an operator (ADR 0015)',
    );
  }
  if (operation.status !== 'intent' && operation.status !== 'started') {
    throw invalidOperationError(
      `operation ${operationId} is ${operation.status}; only an intent or started operation can apply`,
    );
  }
  if (operation.status === 'intent') {
    markOperationStarted(app, operationId, {
      ownerEvidence: { kind: 'apply-backend', id: backend.id },
    });
  }

  const project = app
    .prepare('SELECT root_path AS rootPath FROM projects WHERE id = ?')
    .get(operation.projectId) as { rootPath: string } | undefined;
  if (project === undefined) {
    throw invalidOperationError(
      `operation ${operationId} references a missing project ${operation.projectId}`,
    );
  }
  const rootDir = canonicalizePath(project.rootPath);
  const guard = createPathGuard(rootDir);

  const plans = listOperationPlans(app, operationId);
  if (plans.length === 0) {
    throw invalidOperationError(
      `operation ${operationId} has no recorded paths; record the apply plan before applying`,
    );
  }

  const outcomes: AppliedPathOutcome[] = [];
  for (const plan of plans) {
    outcomes.push(
      applyPlanEntry(app, operationId, plan, backend, rootDir, guard, contentOptions, nowIso),
    );
  }

  markOperationCompleted(app, operationId, { output: { paths: outcomes } });
  return { operationId, status: 'completed', paths: outcomes };
}

function applyPlanEntry(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): AppliedPathOutcome {
  const relPath = plan.relPath;
  const resolved = resolveToolPath(guard, relPath);
  if (!resolved.ok) {
    throw invalidOperationError(`path ${relPath} was refused by the path guard`);
  }
  const absPath = resolved.absPath;

  switch (plan.operationType) {
    case 'create':
      return applyCreate(app, operationId, plan, backend, absPath, rootDir, contentOptions, nowIso);
    case 'edit':
      return applyEdit(app, operationId, plan, backend, absPath, rootDir, contentOptions, nowIso);
    case 'delete':
      return applyDelete(
        app,
        operationId,
        plan,
        backend,
        absPath,
        rootDir,
        guard,
        contentOptions,
        nowIso,
      );
    case 'move':
      return applyMove(
        app,
        operationId,
        plan,
        backend,
        absPath,
        rootDir,
        guard,
        contentOptions,
        nowIso,
      );
    default:
      throw invalidOperationError(
        `operation ${operationId} path ${relPath} has no valid operation type (${String(plan.operationType)})`,
      );
  }
}

function requireExpectedDigest(
  operationId: string,
  relPath: string,
  digest: string | null,
): string {
  if (digest === null || digest === '') {
    throw invalidOperationError(
      `operation ${operationId} path ${relPath} is missing expected_postimage_digest`,
    );
  }
  return digest;
}

function applyCreate(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  absPath: string,
  rootDir: string,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): AppliedPathOutcome {
  const relPath = plan.relPath;
  const expectedDigest = requireExpectedDigest(operationId, relPath, plan.expectedPostimageDigest);
  const facts = lstatOrNull(absPath);

  if (facts?.isFile) {
    const currentDigest = fileDigest(absPath, facts.size);
    if (currentDigest === expectedDigest && modeMatches(facts.mode, plan.expectedMode)) {
      checkpointOperationPath(app, operationId, relPath, {
        state: 'unchanged',
        appliedDigest: currentDigest,
        appliedMode: permBits(facts.mode),
        appliedAt: nowIso,
      });
      return { relPath, state: 'unchanged', appliedDigest: currentDigest };
    }
    throw applyPreconditionError(
      operationId,
      relPath,
      'target already exists with different content than the planned create',
    );
  }
  if (facts !== null) {
    throw applyPreconditionError(operationId, relPath, 'target exists and is not a regular file');
  }

  const expectedBytes = readStoredContent(app, expectedDigest, contentOptions);
  assertNoSymlinkedAncestors(rootDir, absPath, operationId, relPath);

  let backendError: unknown = null;
  try {
    backend.writeFile({
      rootDir,
      relPath,
      content: expectedBytes,
      mode: plan.expectedMode ?? 0o100644,
      hooks: NOOP_HOOKS,
    });
  } catch (error) {
    backendError = error;
  }

  const after = lstatOrNull(absPath);
  const verified =
    after !== null &&
    after.isFile &&
    fileDigest(absPath, after.size) === expectedDigest &&
    modeMatches(after.mode, plan.expectedMode);
  if (verified) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: expectedDigest,
      appliedMode: plan.expectedMode ?? null,
      appliedAt: nowIso,
    });
    return { relPath, state: 'completed', appliedDigest: expectedDigest };
  }
  if (backendError !== null && after === null) {
    // Deterministic no-effect failure: nothing was created. The path stays
    // pending and the operation stays started; the original error surfaces.
    throw backendError;
  }
  return markUncertain(
    app,
    operationId,
    relPath,
    absPath,
    nowIso,
    `postimage verification failed after create`,
  );
}

function applyEdit(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  absPath: string,
  rootDir: string,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): AppliedPathOutcome {
  const relPath = plan.relPath;
  const expectedDigest = requireExpectedDigest(operationId, relPath, plan.expectedPostimageDigest);
  const facts = lstatOrNull(absPath);

  if (facts === null) {
    throw applyPreconditionError(operationId, relPath, 'target is absent for an edit');
  }
  if (!facts.isFile) {
    throw applyPreconditionError(operationId, relPath, 'target is not a regular file');
  }

  const currentDigest = fileDigest(absPath, facts.size);

  // Cross-check the recorded preimage identity when the plan carries one.
  if (plan.beforeIdentity !== null && plan.beforeIdentity !== '') {
    let recorded: { digest?: unknown; size?: unknown };
    try {
      recorded = JSON.parse(plan.beforeIdentity) as { digest?: unknown; size?: unknown };
    } catch {
      recorded = {};
    }
    if (
      typeof recorded.digest === 'string' &&
      (recorded.digest !== currentDigest ||
        (typeof recorded.size === 'number' && recorded.size !== facts.size))
    ) {
      throw applyPreconditionError(
        operationId,
        relPath,
        'target differs from the recorded preimage identity (concurrent edit?)',
      );
    }
  }

  if (currentDigest === expectedDigest && modeMatches(facts.mode, plan.expectedMode)) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'unchanged',
      appliedDigest: currentDigest,
      appliedMode: permBits(facts.mode),
      appliedAt: nowIso,
    });
    return { relPath, state: 'unchanged', appliedDigest: currentDigest };
  }

  const expectedBytes = readStoredContent(app, expectedDigest, contentOptions);

  // C10 owner record: capture + stage + journal the preimage BEFORE mutating.
  const preimageBytes = readFileSync(absPath);
  const preimageDigest = createHash('sha256').update(preimageBytes).digest('hex');
  const staged = storeProposedContent(app, preimageBytes, contentOptions);
  checkpointOperationPath(app, operationId, relPath, {
    preimageDigest,
    preimageContentRef: staged.digest,
  });

  assertNoSymlinkedAncestors(rootDir, absPath, operationId, relPath);

  let backendError: unknown = null;
  try {
    backend.writeFile({
      rootDir,
      relPath,
      content: expectedBytes,
      mode: plan.expectedMode ?? 0o100644,
      hooks: NOOP_HOOKS,
    });
  } catch (error) {
    backendError = error;
  }

  const after = lstatOrNull(absPath);
  const verified =
    after !== null &&
    after.isFile &&
    fileDigest(absPath, after.size) === expectedDigest &&
    modeMatches(after.mode, plan.expectedMode);
  if (verified) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: expectedDigest,
      appliedMode: plan.expectedMode ?? null,
      appliedAt: nowIso,
    });
    return { relPath, state: 'completed', appliedDigest: expectedDigest };
  }
  if (
    backendError !== null &&
    after !== null &&
    after.isFile &&
    fileDigest(absPath, after.size) === preimageDigest
  ) {
    // Deterministic no-effect failure: the target still holds the exact
    // preimage. The path stays pending; the original error surfaces.
    throw backendError;
  }
  return markUncertain(
    app,
    operationId,
    relPath,
    absPath,
    nowIso,
    'postimage verification failed after edit',
  );
}

function applyDelete(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  absPath: string,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): AppliedPathOutcome {
  const relPath = plan.relPath;
  const facts = lstatOrNull(absPath);

  if (facts === null) {
    // The planned absence is already verified.
    checkpointOperationPath(app, operationId, relPath, {
      state: 'unchanged',
      appliedDigest: null,
      appliedAt: nowIso,
    });
    return { relPath, state: 'unchanged', appliedDigest: null };
  }
  if (!facts.isFile) {
    throw applyPreconditionError(operationId, relPath, 'delete target is not a regular file');
  }
  if (facts.nlink > 1) {
    throw applyPreconditionError(
      operationId,
      relPath,
      `target has ${facts.nlink} links; multi-link files are refused`,
    );
  }
  void guard; // the guard already refused unsafe components at resolve time

  // C10 owner record: capture + stage + journal the preimage BEFORE removing.
  const preimageBytes = readFileSync(absPath);
  const preimageDigest = createHash('sha256').update(preimageBytes).digest('hex');
  const staged = storeProposedContent(app, preimageBytes, contentOptions);
  checkpointOperationPath(app, operationId, relPath, {
    preimageDigest,
    preimageContentRef: staged.digest,
  });

  assertNoSymlinkedAncestors(rootDir, absPath, operationId, relPath);

  let backendError: unknown = null;
  try {
    backend.removeFile({
      rootDir,
      relPath,
      hooks: NOOP_HOOKS,
    });
  } catch (error) {
    backendError = error;
  }

  const after = lstatOrNull(absPath);
  if (after === null) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: null,
      appliedAt: nowIso,
    });
    return { relPath, state: 'completed', appliedDigest: null };
  }
  if (backendError !== null && after.isFile && fileDigest(absPath, after.size) === preimageDigest) {
    // Deterministic no-effect failure: the target still holds the exact
    // preimage. The path stays pending; the original error surfaces.
    throw backendError;
  }
  return markUncertain(
    app,
    operationId,
    relPath,
    absPath,
    nowIso,
    'absence verification failed after delete',
  );
}

function applyMove(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  absPath: string,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): AppliedPathOutcome {
  const relPath = plan.relPath;
  const expectedDigest = requireExpectedDigest(operationId, relPath, plan.expectedPostimageDigest);
  if (plan.sourceRelPath === null || plan.sourceRelPath === '') {
    throw invalidOperationError(
      `operation ${operationId} path ${relPath} is a move without source_rel_path`,
    );
  }

  const sourceResolved = resolveToolPath(guard, plan.sourceRelPath);
  if (!sourceResolved.ok) {
    throw invalidOperationError(`move source ${plan.sourceRelPath} was refused by the path guard`);
  }
  const sourceAbs = sourceResolved.absPath;
  const sourceFacts = lstatOrNull(sourceAbs);
  if (!sourceFacts?.isFile) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'move source is absent or not a regular file',
    );
  }
  const sourceDigest = fileDigest(sourceAbs, sourceFacts.size);
  if (sourceDigest !== expectedDigest) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'move source content differs from the planned postimage',
    );
  }

  const destFacts = lstatOrNull(absPath);
  if (
    destFacts !== null &&
    destFacts.isFile &&
    fileDigest(absPath, destFacts.size) === expectedDigest &&
    modeMatches(destFacts.mode, plan.expectedMode)
  ) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'unchanged',
      appliedDigest: expectedDigest,
      appliedMode: permBits(destFacts.mode),
      appliedAt: nowIso,
    });
    return { relPath, state: 'unchanged', appliedDigest: expectedDigest };
  }

  // C10 owner record: capture + stage the destination preimage (rename-over)
  // BEFORE moving.
  let destPreimageDigest: string | null = null;
  if (destFacts?.isFile) {
    const destPreimageBytes = readFileSync(absPath);
    destPreimageDigest = createHash('sha256').update(destPreimageBytes).digest('hex');
    const staged = storeProposedContent(app, destPreimageBytes, contentOptions);
    checkpointOperationPath(app, operationId, relPath, {
      preimageDigest: destPreimageDigest,
      preimageContentRef: staged.digest,
    });
  }

  assertNoSymlinkedAncestors(rootDir, absPath, operationId, relPath);
  assertNoSymlinkedAncestors(rootDir, sourceAbs, operationId, plan.sourceRelPath);

  let backendError: unknown = null;
  try {
    backend.moveFile({
      rootDir,
      fromRelPath: plan.sourceRelPath,
      toRelPath: relPath,
      hooks: NOOP_HOOKS,
    });
  } catch (error) {
    backendError = error;
  }

  const destAfter = lstatOrNull(absPath);
  const sourceAfter = lstatOrNull(sourceAbs);
  const verified =
    destAfter !== null &&
    destAfter.isFile &&
    fileDigest(absPath, destAfter.size) === expectedDigest &&
    sourceAfter === null;
  if (verified) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: expectedDigest,
      appliedMode: plan.expectedMode ?? null,
      appliedAt: nowIso,
    });
    return { relPath, state: 'completed', appliedDigest: expectedDigest };
  }
  const sourceIntact =
    sourceAfter !== null &&
    sourceAfter.isFile &&
    fileDigest(sourceAbs, sourceAfter.size) === expectedDigest;
  const destUnchanged =
    (destFacts === null && destAfter === null) ||
    (destPreimageDigest !== null &&
      destAfter !== null &&
      destAfter.isFile &&
      fileDigest(absPath, destAfter.size) === destPreimageDigest);
  if (backendError !== null && sourceIntact && destUnchanged) {
    // Deterministic no-effect failure: nothing moved. The path stays
    // pending; the original error surfaces.
    throw backendError;
  }
  return markUncertain(app, operationId, relPath, absPath, nowIso, 'move verification failed');
}

/**
 * Journal the observed post-mutation state as 'uncertain', transition the
 * operation to recovery_required, and throw the blocking typed error. No
 * automatic retry; holds remain intact (ADR 0015).
 */
function markUncertain(
  app: AppDatabase,
  operationId: string,
  relPath: string,
  absPath: string,
  nowIso: string,
  reason: string,
): never {
  const after = lstatOrNull(absPath);
  let observedDigest: string | null = null;
  if (after?.isFile) {
    try {
      observedDigest = fileDigest(absPath, after.size);
    } catch {
      observedDigest = null;
    }
  }
  checkpointOperationPath(app, operationId, relPath, {
    state: 'uncertain',
    appliedDigest: observedDigest,
    appliedMode: after?.isFile ? permBits(after.mode) : null,
    appliedAt: nowIso,
  });
  markOperationRecoveryRequired(app, operationId, { reason: `${reason} (${relPath})` });
  throw recoveryRequiredError(operationId, reason);
}
