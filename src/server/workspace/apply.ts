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
import { existsSync, lstatSync, readFileSync } from 'node:fs';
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
  listOperationPaths,
  listOperationPlans,
  markOperationCompleted,
  markOperationFailed,
  markOperationRecoveryRequired,
  markOperationStarted,
  type OperationPlanRecord,
  type OperationPathState,
  type OperationRecord,
  type OperationStatus,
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
 * The device/inode/link identity a backend MUST verify at each mutation
 * boundary (review e432841b F1). The engine captures this immediately
 * before calling the backend; the backend MUST re-verify it against the
 * live target at the true syscall boundary and refuse on any mismatch.
 */
export interface MutationIdentity {
  dev: number;
  ino: number;
  nlink: number;
  /**
   * Content digest the target must still hold at the syscall boundary
   * (round-11 F1, review 7ce2fbf1): an in-place rewrite leaves dev/ino/nlink
   * unchanged, so the boundary binds the observed CONTENT as well. NULL only
   * when the target exceeds the bounded-read cap — the boundary then binds
   * dev/ino/nlink/mode only (documented limitation).
   */
  digest: string | null;
  /** permBits of the mode the target must still hold at the boundary
   *  (round-11 F1); verification is platform-aware (modeMatches). */
  modeBits: number;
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
    /**
     * Identity the target must still hold at the syscall boundary (F1).
     * NULL means the engine verified the target is ABSENT (create); the
     * backend must then refuse if anything is there.
     */
    expectedIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void;
  removeFile(input: {
    rootDir: string;
    relPath: string;
    expectedIdentity: MutationIdentity;
    hooks: MutationBoundaryHooks;
  }): void;
  moveFile(input: {
    rootDir: string;
    fromRelPath: string;
    toRelPath: string;
    /** Source identity the engine captured (F1); NULL destination identity
     *  means the engine verified the destination is ABSENT. */
    sourceIdentity: MutationIdentity;
    destIdentity: MutationIdentity | null;
    hooks: MutationBoundaryHooks;
  }): void;
}

/**
 * The production backend registry. No identity-preserving primitive has
 * been demonstrated on any supported runtime yet (ADR 0014 proof
 * obligation), so this stays null and the engine fails closed.
 */
export function getApplyBackend(): ApplyBackend | null {
  // ADR 0014 §3: SafeApplyBackend is a pathname-based demonstration
  // primitive only (check-then-act rename/unlink, not bound to the
  // checked identity). Until the identity-bound primitive proof
  // obligation (1)-(3) is met on this Node runtime, production
  // apply must fail closed — injected backends (tests / future
  // proven primitives) remain available via ApplyOperationDeps.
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
  dev: number;
  ino: number;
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
      dev: stats.dev,
      ino: stats.ino,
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

/** Capture the boundary identity a backend must re-verify (F1; round-11 F1
 *  binds content + mode so an in-place edit/chmod between engine capture and
 *  the syscall boundary is refused). Round-13 F1 (review 4e8e7566): the
 *  digest is the ALREADY-VALIDATED snapshot digest carried in by the caller —
 *  it is never re-read here. An in-place edit between precondition validation
 *  and capture would otherwise become the new boundary expectation and let
 *  the backend overwrite or delete unapproved bytes. */
function captureMutationIdentity(
  facts: TargetFacts,
  validatedDigest: string | null,
): MutationIdentity {
  return {
    dev: facts.dev,
    ino: facts.ino,
    nlink: facts.nlink,
    digest: validatedDigest,
    modeBits: permBits(facts.mode),
  };
}

/**
 * Verify a captured mutation identity against the live target at the backend
 * boundary. Throws when the presence expectation is violated or when
 * dev/ino/nlink changed since capture (substitution / hardlink change).
 * Shared by production and fixture backends so the boundary rule is single.
 */
export function assertMutationIdentity(expected: MutationIdentity | null, absPath: string): void {
  const facts = lstatOrNull(absPath);
  if (expected === null) {
    if (facts !== null) {
      throw new Error(`identity expectation violated: ${absPath} must be absent`);
    }
    return;
  }
  if (facts === null) {
    throw new Error(`identity expectation violated: ${absPath} is absent`);
  }
  if (facts.dev !== expected.dev || facts.ino !== expected.ino || facts.nlink !== expected.nlink) {
    throw new Error(
      `identity expectation violated: ${absPath} dev/ino/nlink changed since capture`,
    );
  }
  // Round-11 F1: bind content + mode at the boundary. An in-place rewrite
  // or chmod after engine capture leaves dev/ino/nlink intact but changes
  // the digest / mode signal — both refuse here (fail closed).
  if (expected.digest !== null) {
    if (fileDigest(absPath, facts.size) !== expected.digest) {
      throw new Error(`identity expectation violated: ${absPath} content changed since capture`);
    }
  }
  if (!modeMatches(facts.mode, expected.modeBits)) {
    throw new Error(`identity expectation violated: ${absPath} mode changed since capture`);
  }
}

/** The journaled applied_identity record (migration 36). */
export interface AppliedIdentityRecord {
  dev: number;
  ino: number;
  nlink: number;
  size: number;
  modeBits: number;
  modeExact: boolean;
  platform: string;
}

/** Journal the observed post-mutation identity as a compact JSON record. */
function identityRecord(facts: TargetFacts): string {
  const record: AppliedIdentityRecord = {
    dev: facts.dev,
    ino: facts.ino,
    nlink: facts.nlink,
    size: facts.size,
    modeBits: permBits(facts.mode),
    modeExact: modeSignalIsPlatformExact(),
    platform: process.platform,
  };
  return JSON.stringify(record);
}

/**
 * Parse a journaled applied_identity record. Returns null when the record is
 * missing or unusable — rollback then FAILS CLOSED (uncertain) instead of
 * trusting the applied digest alone (review e432841b F1).
 */
export function parseAppliedIdentity(raw: string | null): AppliedIdentityRecord | null {
  if (raw === null || raw === '') {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.dev !== 'number' ||
      typeof parsed.ino !== 'number' ||
      typeof parsed.nlink !== 'number' ||
      typeof parsed.modeBits !== 'number'
    ) {
      return null;
    }
    return {
      dev: parsed.dev,
      ino: parsed.ino,
      nlink: parsed.nlink,
      size: typeof parsed.size === 'number' ? parsed.size : 0,
      modeBits: parsed.modeBits,
      modeExact: parsed.modeExact === true,
      platform: typeof parsed.platform === 'string' ? parsed.platform : '',
    };
  } catch {
    return null;
  }
}

/** A parsed before_identity payload (fields present only when recorded). */
interface RecordedIdentity {
  kind?: string;
  digest?: string;
  size?: number;
  nlink?: number;
  mode?: number;
  /** The F6-1 identity format persists the executable bit (tools.ts
   *  beforeIdentity / preflight.ts); round-11 F2 compares it with the live
   *  mode so an exec-only chmod since the plan refuses. */
  executable?: boolean;
}

/**
 * Parse a recorded before_identity JSON payload. Returns null when the
 * payload is missing or unusable — legacy rows stay tolerant (the engine
 * falls back to its live-state checks) instead of refusing.
 */
function parseRecordedIdentity(raw: string | null): RecordedIdentity | null {
  if (raw === null || raw === '') {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const identity: RecordedIdentity = {};
    if (typeof parsed.kind === 'string') {
      identity.kind = parsed.kind;
    }
    if (typeof parsed.digest === 'string') {
      identity.digest = parsed.digest;
    }
    if (typeof parsed.size === 'number') {
      identity.size = parsed.size;
    }
    if (typeof parsed.nlink === 'number') {
      identity.nlink = parsed.nlink;
    }
    if (typeof parsed.mode === 'number') {
      identity.mode = parsed.mode;
    }
    if (typeof parsed.executable === 'boolean') {
      identity.executable = parsed.executable;
    }
    return identity;
  } catch {
    return null;
  }
}

/**
 * Strict parse for the operations that REQUIRE a proposal-time preimage
 * record (round-11 F2, review 7ce2fbf1). Missing or malformed payloads are
 * rejected instead of silently falling back to live state. Round-13 F2
 * (review 4e8e7566): align the required core with the F6-1 ACCEPTED identity
 * contract — preflight.ts:135-145 accepts a file base with `digest` (64-hex)
 * and `size` alone (`executable` optional; `mode`/`nlink` are not part of the
 * F6-1 file base), and apply-intent.ts:335 persists that accepted base
 * unchanged. mode and nlink are therefore OPTIONAL here and are only
 * enforced by the comparisons when the approved base actually carries them;
 * otherwise a minimal F6-1-accepted identity would be rejected malformed by
 * F6-2 on every run. `executable` is ALSO optional in the record, but
 * round-13 (review e2d0c922) normalizes an omitted executable to `false`,
 * matching F6-1 preflight.ts:265-275 which interprets an omitted executable
 * field as false — so the comparisons always check the exec bit against live
 * state and a post-plan chmod that flips it is refused instead of skipped.
 */
type RequiredRecordedIdentity =
  | (RecordedIdentity & {
      kind: 'file';
      size: number;
    })
  | (RecordedIdentity & { kind: 'absent' });

function parseRequiredRecordedIdentity(raw: string | null): RequiredRecordedIdentity | null {
  const identity = parseRecordedIdentity(raw);
  if (identity === null) {
    return null;
  }
  const { kind, size, mode, nlink, executable } = identity;
  if (kind === 'absent') {
    // The F6-1 absent form carries only the kind (and the move target);
    // size/mode/nlink/executable do not exist for an absent preimage.
    return { kind, digest: identity.digest };
  }
  if (kind !== 'file' || typeof size !== 'number') {
    return null;
  }
  return { kind, size, mode, nlink, executable, digest: identity.digest };
}

/** The live executable signal the F6-1 format records ((mode & 0o111) !== 0;
 *  always false on Windows, where the recorded field is false as well). */
function liveExecutable(facts: TargetFacts): boolean {
  return (facts.mode & 0o111) !== 0;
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
  try {
    for (const plan of plans) {
      outcomes.push(
        applyPlanEntry(app, operationId, plan, backend, rootDir, guard, contentOptions, nowIso),
      );
    }
  } catch (error) {
    // S4: any mid-operation failure triggers a best-effort reverse-order
    // rollback of app-owned postimages whose identity AND content are still
    // verified (plan §F6-2; ADR 0015 holds remain intact). Rollback errors
    // never replace the original failure.
    attemptRollback(app, operationId, backend, rootDir, guard, contentOptions, nowIso);
    throw error;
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

/**
 * Round-11 F3 (review 7ce2fbf1): a move's expected postimage mode is the
 * SOURCE mode at plan time (the rename carries the source inode). It is
 * REQUIRED for moves, by symmetry with the required postimage digest: the
 * engine verifies the destination metadata against it and the source against
 * it BEFORE mutating.
 */
function requireExpectedMode(operationId: string, relPath: string, mode: number | null): number {
  if (mode === null) {
    throw invalidOperationError(
      `operation ${operationId} path ${relPath} is missing expected_mode`,
    );
  }
  return mode;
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
        appliedIdentity: identityRecord(facts),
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
      // F1: the engine verified the target is ABSENT; the backend must
      // re-verify absence at the syscall boundary.
      expectedIdentity: null,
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
  if (verified && after !== null) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: expectedDigest,
      // F1: journal the OBSERVED post-mutation mode + identity, not the
      // planned values — rollback re-verifies against what was observed.
      appliedMode: permBits(after.mode),
      appliedIdentity: identityRecord(after),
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

  // Round-11 F2 (review 7ce2fbf1): the proposal-time record is REQUIRED for
  // an edit — a missing or malformed record refuses instead of silently
  // falling back to live state. The recorded executable bit (the F6-1
  // preflight/apply-intent format persists `executable`) is compared with
  // the live mode, so a post-plan chmod that only flips the exec bit
  // refuses too; digest/size/nlink/mode are re-validated as before.
  const recordedPreimage = parseRequiredRecordedIdentity(plan.beforeIdentity);
  if (recordedPreimage === null) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'recorded preimage identity is missing or malformed for an edit',
    );
  }
  if (recordedPreimage.kind === 'absent') {
    throw applyPreconditionError(
      operationId,
      relPath,
      'edit target appeared after the plan was recorded',
    );
  }
  // The union is exhausted: kind is 'file' here.
  const digestMismatch =
    recordedPreimage.digest !== undefined && recordedPreimage.digest !== currentDigest;
  if (
    digestMismatch ||
    recordedPreimage.size !== facts.size ||
    (recordedPreimage.nlink !== undefined && recordedPreimage.nlink !== facts.nlink) ||
    (recordedPreimage.mode !== undefined && !modeMatches(facts.mode, recordedPreimage.mode)) ||
    (recordedPreimage.executable ?? false) !== liveExecutable(facts)
  ) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'target differs from the recorded preimage identity (concurrent edit?)',
    );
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
  // Round-13 F1 (review 4e8e7566): the staged preimage MUST be the validated
  // snapshot itself — an in-place edit between validation and staging would
  // otherwise journal unapproved bytes as the rollback base.
  if (preimageDigest !== currentDigest) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'target changed between validation and preimage staging',
    );
  }
  const staged = storeProposedContent(app, preimageBytes, contentOptions);
  checkpointOperationPath(app, operationId, relPath, {
    preimageDigest,
    preimageContentRef: staged.digest,
    // F3: journal the OBSERVED pre-mutation mode so rollback recreates the
    // file with the exact mode the platform stores (fail-closed when NULL).
    preimageMode: permBits(facts.mode),
  });

  assertNoSymlinkedAncestors(rootDir, absPath, operationId, relPath);

  let backendError: unknown = null;
  try {
    backend.writeFile({
      rootDir,
      relPath,
      content: expectedBytes,
      mode: plan.expectedMode ?? 0o100644,
      // F1 (round-13: the expectation carries the VALIDATED digest, so an
      // in-place edit since validation fails the boundary check closed).
      expectedIdentity: captureMutationIdentity(facts, currentDigest),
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
  if (verified && after !== null) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: expectedDigest,
      // F1: journal the OBSERVED post-mutation mode + identity.
      appliedMode: permBits(after.mode),
      appliedIdentity: identityRecord(after),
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

  // Round-11 F2 (review 7ce2fbf1): re-validate the REQUIRED proposal-time
  // record before removing — a missing, malformed, changed or appeared record
  // refuses without mutation (no silent fallback to live state). The
  // recorded executable bit is compared with the live mode (F6-1 format).
  const recordedDelete = parseRequiredRecordedIdentity(plan.beforeIdentity);
  if (recordedDelete === null) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'recorded preimage identity is missing or malformed for a delete',
    );
  }
  if (recordedDelete.kind === 'absent') {
    throw applyPreconditionError(
      operationId,
      relPath,
      'delete target appeared after the plan was recorded',
    );
  }
  // The union is exhausted: kind is 'file' here.
  const deleteDigest = fileDigest(absPath, facts.size);
  const deleteDigestMismatch =
    recordedDelete.digest !== undefined && recordedDelete.digest !== deleteDigest;
  if (
    deleteDigestMismatch ||
    recordedDelete.size !== facts.size ||
    (recordedDelete.nlink !== undefined && recordedDelete.nlink !== facts.nlink) ||
    (recordedDelete.mode !== undefined && !modeMatches(facts.mode, recordedDelete.mode)) ||
    (recordedDelete.executable ?? false) !== liveExecutable(facts)
  ) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'delete target differs from the recorded preimage identity (concurrent edit?)',
    );
  }

  // C10 owner record: capture + stage + journal the preimage BEFORE removing.
  const preimageBytes = readFileSync(absPath);
  const preimageDigest = createHash('sha256').update(preimageBytes).digest('hex');
  // Round-13 F1 (review 4e8e7566): the staged preimage MUST be the validated
  // snapshot itself — an in-place edit between validation and staging would
  // otherwise journal unapproved bytes as the rollback base.
  if (preimageDigest !== deleteDigest) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'target changed between validation and preimage staging',
    );
  }
  const staged = storeProposedContent(app, preimageBytes, contentOptions);
  checkpointOperationPath(app, operationId, relPath, {
    preimageDigest,
    preimageContentRef: staged.digest,
    // F3: journal the OBSERVED pre-mutation mode so rollback recreates the
    // file with the exact mode the platform stores (fail-closed when NULL).
    preimageMode: permBits(facts.mode),
  });

  assertNoSymlinkedAncestors(rootDir, absPath, operationId, relPath);

  let backendError: unknown = null;
  try {
    backend.removeFile({
      rootDir,
      relPath,
      // F1 (round-13: the expectation carries the VALIDATED digest, so an
      // in-place edit since validation fails the boundary check closed).
      expectedIdentity: captureMutationIdentity(facts, deleteDigest),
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
  // Round-11 F3: the planned postimage mode is required for moves.
  const expectedMode = requireExpectedMode(operationId, relPath, plan.expectedMode);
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
  // Round-11 F3: the rename carries the SOURCE inode, so a source whose mode
  // drifted since the plan (chmod) no longer matches the approved base —
  // refuse BEFORE mutating rather than journaling a divergent postimage.
  if (!modeMatches(sourceFacts.mode, expectedMode)) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'move source mode differs from the planned postimage mode',
    );
  }

  const destFacts = lstatOrNull(absPath);
  // Round-13 F1 (review 4e8e7566): compute the validated destination digest
  // ONCE and reuse it for the boundary expectation — never re-read at capture
  // time (an in-place edit in between would otherwise become the new
  // expectation and let the backend move unapproved bytes).
  const destDigest = destFacts?.isFile ? fileDigest(absPath, destFacts.size) : null;

  // F2/F4: re-validate the proposal-time destination record. The old
  // 'unchanged' shortcut is gone: a destination that already holds the
  // postimage while the source is present is NOT a verified move postimage —
  // the engine performs the real rename-over (the destination preimage is
  // captured and journaled, so it stays reversible). A destination that
  // appeared or changed since the proposal refuses without mutation.
  // Round-11 F2 (review 7ce2fbf1): the destination record is REQUIRED for a
  // move — missing or malformed refuses instead of falling back to live
  // state; the recorded executable bit is compared with the live destination
  // mode (F6-1 format).
  const recordedDest = parseRequiredRecordedIdentity(plan.beforeIdentity);
  if (recordedDest === null) {
    throw applyPreconditionError(
      operationId,
      relPath,
      'recorded destination identity is missing or malformed for a move',
    );
  }
  if (recordedDest.kind === 'absent') {
    // An absent recorded destination that is STILL absent is the normal
    // move-to-new-location path: there is nothing to verify, proceed.
    if (destFacts !== null) {
      throw applyPreconditionError(
        operationId,
        relPath,
        'move destination appeared after the plan was recorded',
      );
    }
  } else {
    // The union is exhausted: kind is 'file' here.
    if (destFacts === null) {
      throw applyPreconditionError(
        operationId,
        relPath,
        'move destination is absent; the recorded preimage cannot be verified',
      );
    }
    if (!destFacts.isFile) {
      throw applyPreconditionError(
        operationId,
        relPath,
        'move destination kind differs from the recorded preimage identity',
      );
    }
    const destDigestMismatch =
      recordedDest.digest !== undefined && recordedDest.digest !== destDigest;
    if (
      destDigestMismatch ||
      recordedDest.size !== destFacts.size ||
      (recordedDest.nlink !== undefined && recordedDest.nlink !== destFacts.nlink) ||
      (recordedDest.mode !== undefined && !modeMatches(destFacts.mode, recordedDest.mode)) ||
      (recordedDest.executable ?? false) !== liveExecutable(destFacts)
    ) {
      throw applyPreconditionError(
        operationId,
        relPath,
        'move destination differs from the recorded preimage identity (concurrent edit?)',
      );
    }
  }

  // C10 owner record: capture + stage the destination preimage (rename-over)
  // BEFORE moving.
  let destPreimageDigest: string | null = null;
  if (destFacts?.isFile) {
    const destPreimageBytes = readFileSync(absPath);
    destPreimageDigest = createHash('sha256').update(destPreimageBytes).digest('hex');
    // Round-13 F1 (review 4e8e7566): the staged destination preimage MUST be
    // the validated snapshot itself.
    if (destDigest !== null && destPreimageDigest !== destDigest) {
      throw applyPreconditionError(
        operationId,
        relPath,
        'move destination changed between validation and preimage staging',
      );
    }
    const staged = storeProposedContent(app, destPreimageBytes, contentOptions);
    checkpointOperationPath(app, operationId, relPath, {
      preimageDigest: destPreimageDigest,
      preimageContentRef: staged.digest,
      // F3: journal the OBSERVED destination pre-mutation mode.
      preimageMode: permBits(destFacts.mode),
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
      // F1 (round-11: binds content + mode): the engine captured both
      // endpoints; the backend must re-verify them at the syscall boundary
      // (destIdentity NULL = verified absent).
      sourceIdentity: captureMutationIdentity(sourceFacts, sourceDigest),
      destIdentity: destFacts !== null ? captureMutationIdentity(destFacts, destDigest) : null,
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
    // Round-11 F3: destination METADATA is verified against the planned
    // postimage mode — a rename that lands with divergent permissions is
    // NOT completed (it falls through to uncertain/recovery_required).
    modeMatches(destAfter.mode, expectedMode) &&
    sourceAfter === null;
  if (verified && destAfter !== null) {
    checkpointOperationPath(app, operationId, relPath, {
      state: 'completed',
      appliedDigest: expectedDigest,
      // F1: journal the OBSERVED post-mutation mode + identity.
      appliedMode: permBits(destAfter.mode),
      appliedIdentity: identityRecord(destAfter),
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
    appliedIdentity: after?.isFile ? identityRecord(after) : null,
    appliedAt: nowIso,
  });
  markOperationRecoveryRequired(app, operationId, { reason: `${reason} (${relPath})` });
  throw recoveryRequiredError(operationId, reason);
}

// ---------------------------------------------------------------------------
// S4 — rollback engine (plan §F6-2; ADR 0015)
// ---------------------------------------------------------------------------

/** Per-path outcome of a rollback attempt. */
export interface RollbackPathResult {
  relPath: string;
  rollbackState: OperationPathState;
}

export interface RollbackResult {
  operationId: string;
  status: OperationStatus;
  paths: RollbackPathResult[];
}

/**
 * Reverse-order rollback of the app-owned postimages (path rows in
 * 'completed' or crash-orphaned 'restoring') of a started or
 * recovery_required operation. Only paths whose identity AND content still
 * match the recorded postimage are mutated; divergent state is preserved and
 * recorded 'uncertain'. Never releases reservation or content holds (ADR
 * 0015: holds remain intact until an explicit resolution is recorded).
 */
export function rollbackOperation(
  app: AppDatabase,
  operationId: string,
  deps: ApplyOperationDeps = {},
): RollbackResult {
  const backend = deps.backend ?? requireApplyBackend();
  const contentOptions = deps.contentOptions ?? {};
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();
  const operation = getOperation(app, operationId);
  if (operation.status !== 'started' && operation.status !== 'recovery_required') {
    throw invalidOperationError(
      `operation ${operationId} is ${operation.status}; only a started or recovery_required operation can roll back`,
    );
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
  const results = rollbackCompletedPaths(
    app,
    operationId,
    backend,
    rootDir,
    guard,
    contentOptions,
    nowIso,
  );
  finishRollback(app, operation, results);
  const fresh = getOperation(app, operationId);
  return { operationId, status: fresh.status, paths: results };
}

/** Best-effort rollback from the applyOperation failure path; never throws. */
function attemptRollback(
  app: AppDatabase,
  operationId: string,
  backend: ApplyBackend,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): void {
  try {
    const operation = getOperation(app, operationId);
    if (operation.status !== 'started' && operation.status !== 'recovery_required') {
      return;
    }
    const results = rollbackCompletedPaths(
      app,
      operationId,
      backend,
      rootDir,
      guard,
      contentOptions,
      nowIso,
    );
    finishRollback(app, operation, results);
  } catch {
    // The original error must propagate; any state left behind is journaled
    // ('restoring' rows are re-drivable via rollbackOperation / F6-4).
  }
}

function rollbackCompletedPaths(
  app: AppDatabase,
  operationId: string,
  backend: ApplyBackend,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): RollbackPathResult[] {
  const plans = listOperationPlans(app, operationId);
  const targets = plans
    .filter((plan) => plan.state === 'completed' || plan.state === 'restoring')
    .sort((a, b) => (b.orderIndex ?? 0) - (a.orderIndex ?? 0));
  const results: RollbackPathResult[] = [];
  for (const plan of targets) {
    results.push(
      rollbackPath(app, operationId, plan, backend, rootDir, guard, contentOptions, nowIso),
    );
  }
  return results;
}

function rollbackPath(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): RollbackPathResult {
  const relPath = plan.relPath;
  checkpointOperationPath(app, operationId, relPath, { state: 'restoring' });
  try {
    const resolved = resolveToolPath(guard, relPath);
    if (!resolved.ok) {
      return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
    }
    return restorePath(
      app,
      operationId,
      plan,
      backend,
      rootDir,
      guard,
      resolved.absPath,
      contentOptions,
      nowIso,
    );
  } catch {
    return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
  }
}

function checkpointRollbackUncertain(
  app: AppDatabase,
  operationId: string,
  relPath: string,
  nowIso: string,
): RollbackPathResult {
  checkpointOperationPath(app, operationId, relPath, { state: 'uncertain', appliedAt: nowIso });
  return { relPath, rollbackState: 'uncertain' };
}

function markRestored(
  app: AppDatabase,
  operationId: string,
  relPath: string,
  nowIso: string,
): RollbackPathResult {
  checkpointOperationPath(app, operationId, relPath, { state: 'restored', appliedAt: nowIso });
  return { relPath, rollbackState: 'restored' };
}

/**
 * Restore one app-owned path iff its current identity AND content still
 * match the recorded postimage (the rollback verification contract).
 * Anything else is preserved untouched and recorded 'uncertain'.
 */
function restorePath(
  app: AppDatabase,
  operationId: string,
  plan: OperationPlanRecord,
  backend: ApplyBackend,
  rootDir: string,
  guard: ReturnType<typeof createPathGuard>,
  absPath: string,
  contentOptions: ContentStoreOptions,
  nowIso: string,
): RollbackPathResult {
  const relPath = plan.relPath;
  const facts = lstatOrNull(absPath);
  // F1: rollback trusts the applied digest ONLY together with the journaled
  // observed identity (dev/ino/nlink/mode). A missing, unparsable or
  // mismatching record fails closed (uncertain) — the target may have been
  // substituted, relinked or re-permissioned since the mutation.
  const applied = parseAppliedIdentity(plan.appliedIdentity);
  const postimageVerified =
    facts !== null &&
    facts.isFile &&
    facts.nlink === 1 &&
    plan.appliedDigest !== null &&
    fileDigest(absPath, facts.size) === plan.appliedDigest &&
    applied !== null &&
    facts.dev === applied.dev &&
    facts.ino === applied.ino &&
    facts.nlink === applied.nlink &&
    modeMatches(facts.mode, applied.modeBits);

  switch (plan.operationType) {
    case 'create': {
      // Preimage = absent.
      if (facts === null) {
        return markRestored(app, operationId, relPath, nowIso); // idempotent retry
      }
      if (applied === null || !postimageVerified) {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      // F1: the backend re-verifies the observed identity at the boundary
      // (round-11: the binding now includes the applied digest + mode).
      backend.removeFile({
        rootDir,
        relPath,
        expectedIdentity: {
          dev: applied.dev,
          ino: applied.ino,
          nlink: applied.nlink,
          digest: plan.appliedDigest,
          modeBits: applied.modeBits,
        },
        hooks: NOOP_HOOKS,
      });
      if (!existsSync(absPath)) {
        return markRestored(app, operationId, relPath, nowIso);
      }
      return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
    }
    case 'edit': {
      const preimageRef = plan.preimageContentRef ?? plan.preimageDigest;
      // F3: fail closed when the preimage mode was never journaled (legacy
      // rows) instead of guessing a mode; F1: the observed identity gates.
      if (preimageRef === null || plan.preimageMode === null || !postimageVerified) {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      const preimageBytes = readStoredContent(app, preimageRef, contentOptions);
      backend.writeFile({
        rootDir,
        relPath,
        content: preimageBytes,
        mode: plan.preimageMode,
        // Round-11 F1: the applied digest + mode bind the boundary too.
        expectedIdentity: {
          dev: applied.dev,
          ino: applied.ino,
          nlink: applied.nlink,
          digest: plan.appliedDigest,
          modeBits: applied.modeBits,
        },
        hooks: NOOP_HOOKS,
      });
      const after = lstatOrNull(absPath);
      if (
        after !== null &&
        after.isFile &&
        plan.preimageDigest !== null &&
        fileDigest(absPath, after.size) === plan.preimageDigest &&
        modeMatches(after.mode, plan.preimageMode)
      ) {
        return markRestored(app, operationId, relPath, nowIso);
      }
      return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
    }
    case 'delete': {
      const preimageRef = plan.preimageContentRef ?? plan.preimageDigest;
      // F3: fail closed when the preimage mode was never journaled.
      if (preimageRef === null || plan.preimageMode === null) {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      if (facts === null) {
        // Postimage = absent: recreate the exact preimage bytes AND mode.
        const preimageBytes = readStoredContent(app, preimageRef, contentOptions);
        backend.writeFile({
          rootDir,
          relPath,
          content: preimageBytes,
          mode: plan.preimageMode,
          // Preimage = absent: the backend must verify absence.
          expectedIdentity: null,
          hooks: NOOP_HOOKS,
        });
        const after = lstatOrNull(absPath);
        if (
          after !== null &&
          after.isFile &&
          plan.preimageDigest !== null &&
          fileDigest(absPath, after.size) === plan.preimageDigest &&
          modeMatches(after.mode, plan.preimageMode)
        ) {
          return markRestored(app, operationId, relPath, nowIso);
        }
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      if (
        facts.isFile &&
        facts.nlink === 1 &&
        plan.preimageDigest !== null &&
        fileDigest(absPath, facts.size) === plan.preimageDigest &&
        modeMatches(facts.mode, plan.preimageMode)
      ) {
        return markRestored(app, operationId, relPath, nowIso); // idempotent retry
      }
      return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
    }
    case 'move': {
      if (plan.sourceRelPath === null || plan.sourceRelPath === '') {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      const srcResolved = resolveToolPath(guard, plan.sourceRelPath);
      if (!srcResolved.ok) {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      const srcAbs = srcResolved.absPath;
      const srcFacts = lstatOrNull(srcAbs);
      if (applied === null || !postimageVerified || srcFacts !== null) {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      // Inverse rename: the postimage bytes ARE the source's pre-apply bytes.
      // F1: the backend re-verifies the observed destination identity; the
      // source path must still be absent (verified above).
      backend.moveFile({
        rootDir,
        fromRelPath: relPath,
        toRelPath: plan.sourceRelPath,
        // Round-11 F1: the inverse rename re-binds the applied digest + mode.
        sourceIdentity: {
          dev: applied.dev,
          ino: applied.ino,
          nlink: applied.nlink,
          digest: plan.appliedDigest,
          modeBits: applied.modeBits,
        },
        destIdentity: null,
        hooks: NOOP_HOOKS,
      });
      const srcAfter = lstatOrNull(srcAbs);
      if (
        srcAfter === null ||
        !srcAfter.isFile ||
        plan.expectedPostimageDigest === null ||
        fileDigest(srcAbs, srcAfter.size) !== plan.expectedPostimageDigest
      ) {
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      if (plan.preimageDigest !== null) {
        // The destination held content before the move: restore it too.
        // F3: fail closed when the destination preimage mode was never journaled.
        if (plan.preimageMode === null) {
          return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
        }
        const preimageBytes = readStoredContent(
          app,
          plan.preimageContentRef ?? plan.preimageDigest,
          contentOptions,
        );
        backend.writeFile({
          rootDir,
          relPath,
          content: preimageBytes,
          mode: plan.preimageMode,
          // Preimage = absent: the backend must verify absence.
          expectedIdentity: null,
          hooks: NOOP_HOOKS,
        });
        const dstAfter = lstatOrNull(absPath);
        if (
          dstAfter !== null &&
          dstAfter.isFile &&
          fileDigest(absPath, dstAfter.size) === plan.preimageDigest &&
          modeMatches(dstAfter.mode, plan.preimageMode)
        ) {
          return markRestored(app, operationId, relPath, nowIso);
        }
        return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
      }
      if (!existsSync(absPath)) {
        return markRestored(app, operationId, relPath, nowIso);
      }
      return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
    }
    default:
      return checkpointRollbackUncertain(app, operationId, relPath, nowIso);
  }
}

/**
 * Terminal state after a rollback attempt: any unresolved row (uncertain,
 * recovery_required, crash-orphaned restoring) holds the operation in
 * 'recovery_required' with reservations/holds intact (ADR 0015). A clean
 * full rollback of a started operation ends 'failed' (never 'completed'
 * from a subset); nothing applied leaves the operation retryable ('started').
 */
function finishRollback(
  app: AppDatabase,
  operation: OperationRecord,
  results: RollbackPathResult[],
): void {
  const rows = listOperationPaths(app, operation.id);
  const unresolved = rows.some(
    (row) =>
      row.state === 'uncertain' || row.state === 'recovery_required' || row.state === 'restoring',
  );
  if (unresolved) {
    if (operation.status === 'started') {
      markOperationRecoveryRequired(app, operation.id, {
        reason: 'rollback incomplete or ambiguous effect',
      });
    }
    return;
  }
  if (operation.status !== 'started') {
    // recovery_required holds until an explicit resolution is recorded.
    return;
  }
  if (results.length === 0) {
    // Nothing app-owned was applied; the operation stays retryable.
    return;
  }
  markOperationFailed(app, operation.id, {
    output: { rollback: 'complete', restored: results.map((result) => result.relPath) },
  });
}
