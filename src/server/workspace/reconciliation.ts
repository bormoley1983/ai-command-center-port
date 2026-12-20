/**
 * F6-4 — Startup reconciliation and process ownership.
 *
 * The STARTUP classifier that runs before any conflicting work is
 * admitted (spec: "reconcile durable operation records, reservations,
 * pending approvals and process identities before allowing conflicting
 * work"). It is a CONSERVATIVE CLASSIFIER + EVIDENCE RECORDER, never a
 * replayer:
 *
 * - It classifies each path of every IN-FLIGHT operation (status
 *   `intent` / `started` / `recovery_required`) against the LIVE file
 *   state: `confirmed-preimage` (never applied), `confirmed-postimage`
 *   (applied and verified) or `uncertain` (divergent / missing /
 *   unreadable / no evidence). A known file state does NOT by itself
 *   establish completion of a multi-file operation, so a fully
 *   postimage operation is recorded `postimage-verified` and is never
 *   auto-completed here.
 * - It classifies the recorded child process of a `started` operation
 *   (`absent` / `live-owned` / `live-unowned-reused-pid` / `unknown`).
 *   Ownership is proven ONLY by the in-memory handle registry; a live
 *   PID without a handle (e.g. after a restart) is NEVER owned and is
 *   never terminated (PID reuse would kill an innocent process).
 * - It writes ONLY `operations.reconciliation_status` (durable evidence)
 *   and returns a structured result. It does NOT mutate files, does NOT
 *   transition operation status, does NOT rewrite path states and does
 *   NOT release holds. Re-running yields the SAME classification
 *   (idempotent) and never duplicates a file/model/command/external
 *   effect.
 * - The durable blocking predicate (conflicts.ts) is consulted, never
 *   replaced: `blocksConflictingWork` / `hasUnresolvedEvidence` decide
 *   whether competing work is refused. Reconciliation records the
 *   classification and explicit safe next steps for the recovery
 *   experience (F6-5) and the operator.
 *
 * Pending approvals and held reservations are PRESERVED (read-only):
 * approvals stay bound to their exact payload/revision, and stale
 * reservation owners were already reconciled by reconcileStaleReservations
 * (F4.1) before this runs.
 */
import { createPathGuard } from './path-guard.js';
import { captureLiveFile } from './safe-read.js';

import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { getProject } from './registration.js';
import {
  getOperation,
  listOperationPlans,
  type OperationPlanRecord,
  type OperationPathState,
  type OperationStatus,
} from './operations.js';
import { blocksConflictingWork, hasUnresolvedEvidence } from './conflicts.js';
import { listHeldReservations } from './reservations.js';
import { getOwnership } from '../commands/process.js';
import type { FileIdentity } from './snapshot.js';

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/** Per-path classification against the live file state. */
export type PathClassification = 'confirmed-preimage' | 'confirmed-postimage' | 'uncertain';

/**
 * Operation-level classification. `intent-only` / `preimage-verified`
 * are safe-to-resume; `postimage-verified` is fully applied (complete
 * only after operation-level verification — never auto-completed here);
 * `partial-application` / `uncertain` / `unverifiable` PAUSE (block
 * conflicting work, preserve evidence, require operator resolution).
 */
export type OperationClassification =
  | 'intent-only'
  | 'preimage-verified'
  | 'postimage-verified'
  | 'partial-application'
  | 'uncertain'
  | 'unverifiable';

/**
 * Recorded child-process ownership. The ONLY state in which a
 * termination may proceed is `live-owned` (the in-memory handle proves
 * the exact child). `live-unowned-reused-pid` and `unknown` are never
 * terminated by raw PID; `absent` means the owner is gone.
 */
export type ProcessOwnershipClassification =
  'absent' | 'live-owned' | 'live-unowned-reused-pid' | 'unknown';

/** The raw liveness probe result (signal-0), distinguishing EPERM. */
export type OwnershipLiveness =
  'absent' | 'alive-signallable' | 'alive-no-permission' | 'indeterminate';

export interface PathReconciliation {
  relPath: string;
  recordedState: OperationPathState;
  classification: PathClassification;
  /** Human-readable evidence for the recovery view / operator. */
  evidence: string;
}

export interface OperationReconciliation {
  operationId: string;
  kind: string;
  runId: number;
  projectId: number;
  status: OperationStatus;
  /** The value written to (or already present in) reconciliation_status. */
  reconciliationStatus: string;
  classification: OperationClassification;
  paths: PathReconciliation[];
  processOwnership: ProcessOwnershipClassification;
  /** Explicit safe next steps (never a blind force-success/overwrite). */
  safeNextSteps: string[];
  blocksConflictingWork: boolean;
  hasUnresolvedEvidence: boolean;
}

export interface StartupReconciliationResult {
  reconciledCount: number;
  operations: OperationReconciliation[];
  /** Operations that PAUSE (partial/uncertain/unverifiable or unsafe owner). */
  pausedOperationIds: string[];
  /** Operations safe to resume from scratch (intent-only/preimage-verified). */
  resumableOperationIds: string[];
  heldReservations: number;
  pendingApprovals: number;
}

export interface StartupReconciliationDeps {
  /** Injectable clock (tests). */
  now?: () => Date;
  /**
   * Process-ownership liveness probe. Default: a real signal-0 probe
   * that distinguishes ESRCH (absent) from EPERM (alive but not ours).
   * Injected in tests to simulate stale PID / live orphan / reuse.
   */
  probeOwnership?: (pid: number) => OwnershipLiveness;
  /**
   * Resolve a project root from its id (tests / restricted contexts).
   * Default: the registered project's root_path.
   */
  resolveProjectRoot?: (projectId: number) => string | undefined;
  /**
   * Read the live identity of `relPath` under `rootPath` through the
   * guarded, verified-handle capture primitive. Default: path guard +
   * captureLiveFile. Injected in tests to avoid real I/O.
   */
  readCurrentIdentity?: (rootPath: string, relPath: string) => FileIdentity;
}

// ---------------------------------------------------------------------------
// Process ownership
// ---------------------------------------------------------------------------

/**
 * The real ownership liveness probe (signal 0): ESRCH = absent; EPERM =
 * the process EXISTS but is not ours to signal (alive, unowned); any
 * other error is indeterminate (conservative). Mirrors the
 * reconcileStaleReservations liveness rule but distinguishes EPERM so a
 * reused/foreign PID is reported as unowned rather than merely "alive".
 */
export function probeProcessOwnership(pid: number): OwnershipLiveness {
  try {
    process.kill(pid, 0);
    return 'alive-signallable';
  } catch (error) {
    return classifyKillError(error);
  }
}

/**
 * Map a signal-0 failure to an ownership liveness state. Extracted as a
 * PURE function so the EPERM (alive but not ours) and indeterminate
 * branches are deterministically testable — a real `process.kill` cannot
 * reliably produce them. ESRCH = absent; EPERM = alive but not ours to
 * signal; anything else = indeterminate (conservative).
 */
export function classifyKillError(error: unknown): OwnershipLiveness {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  if (code === 'ESRCH') {
    return 'absent';
  }
  if (code === 'EPERM') {
    return 'alive-no-permission';
  }
  return 'indeterminate';
}

interface ChildIdentity {
  pid: number;
  serviceInstance: string | null;
  launchToken: string | null;
  verifiedAt: string | null;
}

/**
 * Parse the durable child identity from `owner_evidence` (migration v9 /
 * F4 review #3): `{ kind, serviceInstance, launchToken, serverPid,
 * child: { pid, serviceInstance, launchToken, verifiedAt } }`. Returns
 * null when the evidence is missing or the child identity is unusable —
 * ownership is then UNKNOWN (never assumed).
 */
export function parseChildIdentity(ownerEvidence: string | null): ChildIdentity | null {
  if (ownerEvidence === null || ownerEvidence === '') {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(ownerEvidence);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const child = (parsed as Record<string, unknown>).child;
  if (typeof child !== 'object' || child === null || Array.isArray(child)) {
    return null;
  }
  const record = child as Record<string, unknown>;
  const pid = record.pid;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  return {
    pid,
    serviceInstance: typeof record.serviceInstance === 'string' ? record.serviceInstance : null,
    launchToken: typeof record.launchToken === 'string' ? record.launchToken : null,
    verifiedAt: typeof record.verifiedAt === 'string' ? record.verifiedAt : null,
  };
}

/**
 * Classify the recorded child-process ownership of an operation.
 *
 * - status 'intent'              -> 'unknown' (not a launched operation).
 * - status 'started' / 'recovery_required' with a recorded child identity
 *   is probed/verified like a started operation (ownership is never
 *   skipped for recovery_required).
 * - missing/malformed child pid -> 'unknown'.
 * - in-memory handle present AND handle.pid === recorded pid
 *                               -> 'live-owned' (the handle is the
 *                                  ownership proof; termination via the
 *                                  handle is the ONLY safe kill).
 * - handle present but pid mismatch -> 'unknown' (inconsistent evidence).
 * - no handle (e.g. after a restart the registry is empty):
 *     probe absent            -> 'absent'.
 *     probe alive (either)    -> 'live-unowned-reused-pid' (a live PID
 *                                with no handle is NEVER provably ours —
 *                                it may be a reused/foreign process; never
 *                                terminate by raw PID).
 *     probe indeterminate     -> 'unknown'.
 */
export function classifyProcessOwnership(
  app: AppDatabase,
  operationId: string,
  deps: StartupReconciliationDeps = {},
): ProcessOwnershipClassification {
  const operation = getOperation(app, operationId);
  if (operation.status === 'intent') {
    return 'unknown';
  }
  // 'started' and 'recovery_required' both carry a recorded child that
  // must be verified before any termination or resume decision.
  if (operation.status !== 'started' && operation.status !== 'recovery_required') {
    return 'unknown';
  }
  const child = parseChildIdentity(operation.ownerEvidence);
  if (child === null) {
    return 'unknown';
  }
  const handle = getOwnership(operationId);
  if (handle !== undefined) {
    // Missing durable serviceInstance is INCOMPLETE evidence: a PID match
    // alone is never sufficient for live-owned.
    const instanceMatches =
      child.serviceInstance !== null && handle.serviceInstance === child.serviceInstance;
    return handle.pid === child.pid && instanceMatches ? 'live-owned' : 'unknown';
  }
  const probe = deps.probeOwnership ?? probeProcessOwnership;
  switch (probe(child.pid)) {
    case 'absent':
      return 'absent';
    case 'alive-signallable':
    case 'alive-no-permission':
      return 'live-unowned-reused-pid';
    case 'indeterminate':
    default:
      return 'unknown';
  }
}

// ---------------------------------------------------------------------------
// Live identity reading
// ---------------------------------------------------------------------------

/** Pre-read size bound for live identity reads (guarded capture). */
export const MAX_IDENTITY_BYTES = 8 * 1024 * 1024;

/**
 * Default live-identity reader: workspace path guard + verified-handle
 * bounded capture (captureLiveFile). Never follows symlinks, refuses
 * escapes/special files, enforces the pre-read bound through the fd and
 * verifies dev/ino against the guard-resolved facts. Every unsafe,
 * oversized, swapped or unreadable outcome THROWS; the caller turns any
 * read failure into `uncertain` (fail closed).
 */
export function readLiveIdentity(rootPath: string, relPath: string): FileIdentity {
  const capture = captureLiveFile(createPathGuard(rootPath), relPath, {
    maxBytes: MAX_IDENTITY_BYTES,
  });
  switch (capture.status) {
    case 'ok':
      return {
        kind: 'file',
        digest: capture.digest,
        size: capture.size,
        executable: capture.executable,
      };
    case 'absent':
      return { kind: 'absent' };
    case 'refused':
      throw new Error(`live identity read refused: ${capture.reason}`);
    case 'too-large':
      throw new Error(
        `bounded identity read refused: ${relPath} is ${capture.size} bytes, exceeds ${MAX_IDENTITY_BYTES}`,
      );
    case 'identity-race':
      throw new Error(`live identity read failed: identity race on ${relPath}`);
    case 'uncapturable':
      throw new Error(`live identity read failed: ${capture.reason}`);
  }
}

// ---------------------------------------------------------------------------
// Path classification
// ---------------------------------------------------------------------------

interface IdentityEvidence {
  preImageDigests: string[];
  postImageDigests: string[];
  preImageAbsent: boolean;
  postImageAbsent: boolean;
  hasAnyEvidence: boolean;
  /** Observed checkpoint mode bits (preimage/applied), when recorded. */
  preImageMode: number | null;
  postImageMode: number | null;
  /** Intended mode bits (expected_mode / identity executable flags). */
  expectedMode: number | null;
  preImageExecutable: boolean | undefined;
  postImageExecutable: boolean | undefined;
}

/** Extract the executable bit from recorded mode bits, if any. */
function executableFromMode(mode: number | null): boolean | undefined {
  return mode === null ? undefined : (mode & 0o111) !== 0;
}

/**
 * Gather the pre/post image evidence for one path. OBSERVED checkpoint
 * facts take precedence over intended identities: when `preimage_digest`
 * is recorded the preimage set contains ONLY that observed digest (the
 * intended before_identity digest is not a substitute); likewise
 * `applied_digest` / `applied_identity` alone define the postimage set
 * when present, so intended-only bytes can never confirm a postimage
 * against a contradictory observed checkpoint. Mode/identity evidence
 * (preimage_mode, applied_mode, expected_mode, executable flags) is
 * retained for drift detection in classifyPath.
 */
/** Parse a journaled identity document, keeping kind + digest + executable. */
function parseIdentity(raw: string | null): FileIdentity | null {
  if (raw === null || raw === '') {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== 'string') {
    return null;
  }
  const digest = typeof record.digest === 'string' ? record.digest : undefined;
  const size = typeof record.size === 'number' ? record.size : undefined;
  const executable = typeof record.executable === 'boolean' ? record.executable : undefined;
  return { kind: kind as FileIdentity['kind'], digest, size, executable };
}

function gatherEvidence(plan: OperationPlanRecord): IdentityEvidence {
  const before = parseIdentity(plan.beforeIdentity);
  const after = parseIdentity(plan.afterIdentity);
  const applied = parseIdentity(plan.appliedIdentity);
  const preImageDigests: string[] = [];
  const postImageDigests: string[] = [];
  if (plan.preimageDigest !== null && plan.preimageDigest !== '') {
    preImageDigests.push(plan.preimageDigest);
  } else if (before?.digest !== undefined) {
    preImageDigests.push(before.digest);
  }
  if (plan.appliedDigest !== null && plan.appliedDigest !== '') {
    postImageDigests.push(plan.appliedDigest);
  } else if (applied?.digest !== undefined) {
    postImageDigests.push(applied.digest);
  } else {
    if (plan.expectedPostimageDigest !== null && plan.expectedPostimageDigest !== '') {
      postImageDigests.push(plan.expectedPostimageDigest);
    }
    if (after?.digest !== undefined) {
      postImageDigests.push(after.digest);
    }
  }
  const preImageExecutable =
    executableFromMode(plan.preimageMode) ?? before?.executable ?? undefined;
  // Intended mode evidence (expected_mode / after_identity executable)
  // applies when no authoritative observed applied-mode checkpoint exists.
  const postImageExecutable =
    executableFromMode(plan.appliedMode) ??
    applied?.executable ??
    executableFromMode(plan.expectedMode) ??
    after?.executable ??
    undefined;
  return {
    preImageDigests,
    postImageDigests,
    preImageAbsent: before?.kind === 'absent',
    postImageAbsent: after?.kind === 'absent',
    hasAnyEvidence:
      preImageDigests.length > 0 ||
      postImageDigests.length > 0 ||
      before?.kind === 'absent' ||
      after?.kind === 'absent',
    preImageMode: plan.preimageMode,
    postImageMode: plan.appliedMode,
    expectedMode: plan.expectedMode,
    preImageExecutable,
    postImageExecutable,
  };
}

/**
 * Classify ONE path against the live file state. Conservative: any
 * divergence from both recorded images, a missing/unreadable file, or
 * absent evidence is `uncertain` (pause, preserve evidence).
 */
export function classifyPath(
  plan: OperationPlanRecord,
  current: FileIdentity,
): { classification: PathClassification; evidence: string } {
  const evidence = gatherEvidence(plan);

  if (current.kind === 'absent') {
    if (evidence.postImageAbsent) {
      return {
        classification: 'confirmed-postimage',
        evidence: 'path absent; recorded postimage is absent (delete applied)',
      };
    }
    if (evidence.preImageAbsent) {
      return {
        classification: 'confirmed-preimage',
        evidence: 'path absent; recorded preimage is absent (never created)',
      };
    }
    return {
      classification: 'uncertain',
      evidence: 'path absent but neither recorded image is an absent marker (unexpected deletion)',
    };
  }

  if (!evidence.hasAnyEvidence) {
    return {
      classification: 'uncertain',
      evidence: 'no pre/post image evidence recorded; state unverifiable',
    };
  }

  const currentDigest = current.digest;
  if (currentDigest === undefined) {
    // A non-file current state (directory/link/other) with no digest:
    // confirm only against a kind match, else uncertain.
    if (evidence.postImageAbsent === false && current.kind === 'directory') {
      return {
        classification: 'uncertain',
        evidence: 'current state is a directory; digest comparison unavailable',
      };
    }
    return {
      classification: 'uncertain',
      evidence: `current state kind '${current.kind}' has no digest; cannot verify against recorded images`,
    };
  }

  const matchesPost = evidence.postImageDigests.includes(currentDigest);
  const matchesPre = evidence.preImageDigests.includes(currentDigest);

  // Mode/executable drift: a digest match with a contradictory recorded
  // mode is NOT confirmation — checkpoint mode evidence is retained and
  // a mismatch is uncertain (never confirmed-pre/postimage).
  const modeDrift = (expected: boolean | undefined): string | null =>
    current.executable !== undefined && expected !== undefined && current.executable !== expected
      ? `current executable bit (${current.executable}) contradicts recorded evidence (${expected})`
      : null;

  if (matchesPost && !matchesPre) {
    const drift = modeDrift(evidence.postImageExecutable);
    if (drift !== null) {
      return { classification: 'uncertain', evidence: drift };
    }
    return {
      classification: 'confirmed-postimage',
      evidence: `current digest matches the recorded postimage (applied and verified)`,
    };
  }
  if (matchesPre && !matchesPost) {
    const drift = modeDrift(evidence.preImageExecutable);
    if (drift !== null) {
      return { classification: 'uncertain', evidence: drift };
    }
    return {
      classification: 'confirmed-preimage',
      evidence: `current digest matches the recorded preimage (never applied)`,
    };
  }
  if (matchesPre && matchesPost) {
    // Preimage digest === postimage digest: the path is a no-op (the
    // intended postimage equals the original). Safe — treat as preimage.
    const drift = modeDrift(evidence.preImageExecutable);
    if (drift !== null) {
      return { classification: 'uncertain', evidence: drift };
    }
    return {
      classification: 'confirmed-preimage',
      evidence: 'preimage digest equals postimage digest (no-op); safe preimage state',
    };
  }
  return {
    classification: 'uncertain',
    evidence:
      'current digest matches neither the recorded preimage nor postimage (divergent state)',
  };
}

// ---------------------------------------------------------------------------
// Operation classification
// ---------------------------------------------------------------------------

export function classifyOperation(
  status: OperationStatus,
  paths: PathReconciliation[],
): OperationClassification {
  if (paths.length === 0) {
    // No paths: an intent that never recorded a plan is intent-only;
    // a started/recovery operation with no paths is unverifiable (the
    // crash happened before path recording — pause).
    return status === 'intent' ? 'intent-only' : 'unverifiable';
  }
  const anyUncertain = paths.some((p) => p.classification === 'uncertain');
  if (anyUncertain) {
    return 'uncertain';
  }
  const allPost = paths.every((p) => p.classification === 'confirmed-postimage');
  if (allPost) {
    return 'postimage-verified';
  }
  const allPre = paths.every((p) => p.classification === 'confirmed-preimage');
  if (allPre) {
    return status === 'intent' ? 'intent-only' : 'preimage-verified';
  }
  // Mixed preimage/postimage — the ambiguous partial-application crash.
  return 'partial-application';
}

export function safeNextStepsFor(
  classification: OperationClassification,
  ownership: ProcessOwnershipClassification,
  paused = false,
  terminal = false,
  unresolvedEvidence = false,
): string[] {
  const steps: string[] = [];
  if (terminal) {
    // Terminal operations are historical evidence, not replay
    // candidates: never advise resuming application from scratch.
    steps.push(
      'Terminal operation: inspect this evidence read-only. Do NOT re-apply or replay; the guarded entry points refuse duplicate intents for this operation.',
    );
  }
  if (
    !terminal &&
    unresolvedEvidence &&
    (classification === 'intent-only' ||
      classification === 'preimage-verified' ||
      classification === 'postimage-verified')
  ) {
    steps.push(
      'PAUSE: durable unresolved evidence constrains this operation even though the live file evidence looks resumable. Do NOT replay or resume until the unresolved evidence is resolved by an operator; the reservation and evidence stay held.',
    );
  } else if (
    !terminal &&
    paused &&
    (classification === 'intent-only' ||
      classification === 'preimage-verified' ||
      classification === 'postimage-verified')
  ) {
    steps.push(
      classification === 'postimage-verified'
        ? 'PAUSE: all paths verify as postimage, but child-process ownership is indeterminate (live unowned or unknown). Do NOT complete the operation or release the reservation until ownership is resolved by an operator.'
        : 'PAUSE: file evidence looks resumable, but child-process ownership is indeterminate, so this child-capable operation must NOT be replayed. Operator resolution of ownership is required first.',
    );
  } else if (!terminal) {
    switch (classification) {
      case 'intent-only':
        steps.push(
          'Operation recorded an intent but applied no effects. Safe to resume application from scratch; the apply engine is idempotent and will not duplicate work.',
        );
        break;
      case 'preimage-verified':
        steps.push(
          'All paths verified in their recorded preimage state (never applied). Safe to resume application from scratch; no partial effects to preserve.',
        );
        break;
      case 'postimage-verified':
        steps.push(
          'All paths verified in their recorded postimage state (fully applied). Do NOT re-apply. A known file state does not by itself establish completion: complete the operation only after operation-level verification, then release the reservation.',
        );
        break;
      case 'partial-application':
        steps.push(
          'PAUSE: partial application detected (some paths preimage, some postimage). This is an ambiguous crash state. Do NOT resume or replay. Operator review required; the reservation and per-path evidence are preserved. Resolution may require rollback or a fresh proposal.',
        );
        break;
      case 'uncertain':
        steps.push(
          'PAUSE: one or more paths are uncertain (divergent from the recorded pre/post images, or missing/unreadable). Do NOT replay ambiguous file/model/command/external effects. Operator review required; evidence preserved and competing work stays blocked.',
        );
        break;
      case 'unverifiable':
        steps.push(
          'PAUSE: the operation state cannot be verified (no recorded paths or malformed identity evidence). Do NOT resume. Operator review required.',
        );
        break;
    }
  }
  switch (ownership) {
    case 'live-unowned-reused-pid':
      steps.push(
        'Do NOT terminate the recorded process: its PID is live but ownership is unproven (no held handle — possible PID reuse). Termination by raw PID is never performed; operator resolution is required.',
      );
      break;
    case 'unknown':
      steps.push(
        'The recorded child-process ownership is unknown (no usable child identity or handle). Do NOT terminate by raw PID; operator resolution is required.',
      );
      break;
    case 'absent':
      steps.push(
        'The recorded child process is absent (it exited or was reaped). No live process to preserve; reconcile the operation state from the file evidence.',
      );
      break;
    case 'live-owned':
      steps.push(
        'The recorded child process is live and OWNED (the held handle proves it). If resolution requires termination, do so ONLY through the held handle — never by raw PID.',
      );
      break;
  }
  return steps;
}

export const PAUSING_CLASSIFICATIONS: readonly OperationClassification[] = [
  'partial-application',
  'uncertain',
  'unverifiable',
];

// ---------------------------------------------------------------------------
// Startup reconciliation
// ---------------------------------------------------------------------------

/** IN-FLIGHT statuses: the operations a crash could have left ambiguous. */
const IN_FLIGHT_STATUSES: readonly OperationStatus[] = ['intent', 'started', 'recovery_required'];

interface InFlightOperationRow {
  id: string;
  kind: string;
  run_id: number;
  project_id: number;
  status: string;
  owner_evidence: string | null;
  reconciliation_status: string | null;
}

function countPendingApprovals(app: AppDatabase): number {
  const row = app
    .statement<{ count: number }>(
      `SELECT COUNT(*) AS count FROM command_approvals WHERE status = 'pending'`,
    )
    .get();
  return row === undefined ? 0 : Number(row.count);
}

/**
 * Reconcile every IN-FLIGHT operation at startup. Writes
 * `operations.reconciliation_status` (durable evidence) and returns the
 * structured classification. Idempotent and side-effect-free beyond that
 * one column: it never mutates files, transitions status, rewrites path
 * states or releases holds.
 */
export function reconcileStartupOperations(
  app: AppDatabase,
  deps: StartupReconciliationDeps = {},
): StartupReconciliationResult {
  const placeholders = IN_FLIGHT_STATUSES.map(() => '?').join(', ');
  const rows = app
    .statement<InFlightOperationRow>(
      `SELECT id, kind, run_id, project_id, status, owner_evidence, reconciliation_status
         FROM operations
        WHERE status IN (${placeholders})
        ORDER BY rowid`,
    )
    .all(...(IN_FLIGHT_STATUSES as string[]));

  const readIdentity = deps.readCurrentIdentity ?? readLiveIdentity;
  const resolveRoot =
    deps.resolveProjectRoot ??
    ((projectId: number): string | undefined => getProject(app, projectId)?.rootPath);

  const operations: OperationReconciliation[] = [];
  const pausedOperationIds: string[] = [];
  const resumableOperationIds: string[] = [];
  const statusWrites: Array<{ operationId: string; reconciliationStatus: string }> = [];

  for (const row of rows) {
    const status = row.status as OperationStatus;
    const plans = listOperationPlans(app, row.id);
    const pathReconciliations: PathReconciliation[] = [];

    const rootPath = resolveRoot(row.project_id);
    for (const plan of plans) {
      let current: FileIdentity;
      try {
        if (rootPath === undefined) {
          throw new Error(`project root unresolved for project ${row.project_id}`);
        }
        current = readIdentity(rootPath, plan.relPath);
      } catch (error) {
        // Any read failure (oversized, I/O) is conservative uncertainty.
        current = { kind: 'other' };
        pathReconciliations.push({
          relPath: plan.relPath,
          recordedState: plan.state,
          classification: 'uncertain',
          evidence: `identity read failed: ${(error as Error).message}`,
        });
        continue;
      }
      const { classification, evidence } = classifyPath(plan, current);
      pathReconciliations.push({
        relPath: plan.relPath,
        recordedState: plan.state,
        classification,
        evidence,
      });
    }

    const classification = classifyOperation(status, pathReconciliations);
    const ownership = classifyProcessOwnership(app, row.id, deps);
    const reconciliationStatus = classification;
    // A child-capable operation (kind !== 'file_apply', i.e. a `command`
    // launch) with indeterminate or inconsistent ownership must NOT be
    // advertised as safe to replay: unknown ownership pauses it. A
    // file_apply operation launches no child, so unknown ownership there
    // does not by itself pause — the file evidence governs resumption.
    // A LIVE child PID with no held handle (possibly reused) pauses for
    // every kind.
    const childCapable = row.kind !== 'file_apply';
    const pausing =
      PAUSING_CLASSIFICATIONS.includes(classification) ||
      ownership === 'live-unowned-reused-pid' ||
      (childCapable && ownership === 'unknown');
    const safeNextSteps = safeNextStepsFor(classification, ownership, pausing);

    if (pausing) {
      pausedOperationIds.push(row.id);
    } else if (classification === 'intent-only' || classification === 'preimage-verified') {
      resumableOperationIds.push(row.id);
    }

    statusWrites.push({ operationId: row.id, reconciliationStatus });

    operations.push({
      operationId: row.id,
      kind: row.kind,
      runId: row.run_id,
      projectId: row.project_id,
      status,
      reconciliationStatus,
      classification,
      paths: pathReconciliations,
      processOwnership: ownership,
      safeNextSteps,
      blocksConflictingWork: blocksConflictingWork(app, row.id),
      hasUnresolvedEvidence: hasUnresolvedEvidence(app, row.id),
    });
  }

  // Durable evidence: record the classification. Idempotent — the same
  // classification is written on every restart (no effect duplication).
  if (statusWrites.length > 0) {
    withWriteTransaction(app, () => {
      for (const write of statusWrites) {
        app
          .statement('UPDATE operations SET reconciliation_status = ? WHERE id = ?')
          .run(write.reconciliationStatus, write.operationId);
      }
    });
  }

  return {
    reconciledCount: operations.length,
    operations,
    pausedOperationIds,
    resumableOperationIds,
    heldReservations: listHeldReservations(app).length,
    pendingApprovals: countPendingApprovals(app),
  };
}
