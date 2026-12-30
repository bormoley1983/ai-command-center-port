/**
 * Run routes (F3): the versioned JSON surface for runs, plan
 * revisions, blocked questions and decisions.
 *
 * Contract (technical specification, routes): "Expose versioned JSON
 * routes under /api/v1 for sessions, projects/cards, provider
 * settings/probe, attempts, plan/command/question decisions,
 * cancel/resume, ... Mutations carry an idempotency key and an expected
 * revision. A duplicate key with identical intent returns the original
 * result, and conflicting reuse or stale approval returns a typed 409."
 *
 * Guards (F1/F2 machinery, reused):
 * - every route runs behind `requireSession` (typed 401 without a
 *   valid session cookie);
 * - every MUTATION is CSRF-gated (double-submit) and requires an
 *   `idempotency-key` header; the actor recorded on events/decisions
 *   is the session username;
 * - every mutation carries an expected state/run version; stale values
 *   are typed 409s ("approvals for old revisions do not start extra
 *   work", M0-03).
 *
 * The plan mutation is ASYNC (a provider role call cannot run inside
 * the writer transaction) — it uses the ledger's claim-then-apply
 * variant (`runIdempotentAsync`); every other mutation is synchronous
 * (`runIdempotent`).
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { inspectionOpener } from '../workspace/inspection-open.js';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import type { AppDatabase } from '../db/database.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfToken } from '../auth/csrf.js';
import { authenticationRequiredError, csrfFailedError } from '../auth/errors.js';
import { loadCredentialByAccountId } from '../auth/account-store.js';
import { SESSION_COOKIE_NAME, verifySession, type SessionDeps } from '../auth/sessions.js';
import { requireSession } from './auth.js';
import { runIdempotent, runIdempotentAsync, intentHash } from '../board/idempotency.js';
import { readEvents } from '../board/events.js';
import { invalidIdError, idempotencyInProgressError } from '../board/errors.js';
import { appendEvent } from '../board/events.js';
import {
  DECISION_KINDS,
  createRun,
  getActiveCommandApproval,
  getRun,
  getRunFailureReason,
  listDecisions,
  listIncompleteRevisionCommands,
  listPendingExecutionCommands,
  listPlanRevisions,
  listQuestions,
  listRunsForCard,
  transitionRun,
  type DecisionKind,
} from '../runs/store.js';
import { answerRunQuestion, applyDecision, askRunQuestion, planRun } from '../runs/planner.js';
import { RunError, invalidRunInputError, runNotFoundError } from '../runs/errors.js';
import { loadProviderSettings, evaluateLocalOnlyRoute } from '../provider/settings.js';
import {
  reviewExpansion,
  revokeExpansionReviewService,
  setProjectDefaults,
  setTaskOverride,
} from '../access/service.js';
import type { AccessPolicy } from '../access/policy.js';
import { localOnlyDenialError, providerNotConfiguredError } from '../provider/errors.js';
import type { RoleCallDeps } from '../provider/client.js';
import {
  requestCommandApproval,
  requestNextCommandApproval,
  submitRunProposal,
  acceptRunProposal,
  executeRunCommand,
} from '../commands/orchestration.js';
import {
  assessApplicationSupport,
  executeApplication,
  getOperationJournal,
  recoverApplication,
  requestApplicationIntent,
} from '../runs/application.js';
import type { ApplyBackend } from '../workspace/apply.js';
import { WRITE_KINDS } from '../runs/plan-schema.js';
import {
  cancelActiveReviewerReview,
  abandonUncertainReviewerReview,
  dispatchReviewerReview,
  requestRunReviewerCancellation,
  abortActiveReviewerCallController,
  type ReviewDispatchResult,
} from '../review/dispatch.js';
import {
  completeOutageChainFromOutcome,
  recoverRecordedDispatchOutcome,
} from '../review/retry-dispatch.js';
import { cancelRetrySchedules } from '../review/retry-schedule.js';
import { withWriteTransaction } from '../db/transaction.js';
import { recordDispatchBridgeOutcome } from '../review/dispatch-bridge.js';
import { getNonTerminalReviewerInvocation } from '../review/invocations.js';
import {
  abortActiveWorkerHandoffController,
  cancelActiveWorkerHandoff,
  dispatchWorkerCorrection,
  getActiveWorkerHandoff,
  requestActiveWorkerHandoffCancellation,
} from '../worker/correction-handoff.js';
import {
  CYCLE_DECISIONS,
  applyCycleDecision,
  getCycleCapOptions,
  getFixCycleContext,
  isCycleCapPause,
  type CycleDecision,
} from '../review/cycle-decisions.js';
import { cycleDecisionError, DispatchBridgeConflictError } from '../review/errors.js';
import { buildReviewSurface, staleReviewResponse } from '../runs/review-surface.js';
import {
  claimRelease,
  getLatestRelease,
  getNextAction,
  proceedRelease,
  isWorkerStepBound,
  settleStaleReservation,
  getWorkerStepReservation,
  validateWorkerStepReservation,
  workerResumeStepId,
} from '../launch/release.js';
import { materializeWorkerProposal } from '../launch/worker-proposal.js';
import { executeWorkerStep } from '../launch/worker-execution.js';
import { buildProposalDiff } from '../workspace/fix-diff.js';
import type { ProbeDeps } from '../provider/probe.js';
import {
  getProposal,
  listChecks,
  listProposalOperations,
  listProposals,
  listReviews,
} from '../proposals/store.js';
import { proposalNotFoundError } from '../proposals/errors.js';

/** Body bounds (generous; the plan schema validates the semantics). */
const MAX_GOAL_LENGTH = 2000;
const MAX_QUESTION_LENGTH = 4000;
const MAX_REASON_LENGTH = 2000;
const MAX_DECISION_LENGTH = 100;
const MAX_DIGEST_LENGTH = 200;
const MAX_EXECUTABLE_LENGTH = 500;
const MAX_ARGUMENT_LENGTH = 1000;
const MAX_ARGUMENTS = 64;
const MAX_WORKING_DIRECTORY_LENGTH = 500;
const MAX_POLICY_LENGTH = 200;
/** Query integer bound for the event cursor page size. */
const MAX_EVENT_LIMIT = 1000;

export interface RunRoutesOptions {
  db: AppDatabase;
  /** Injectable session clock (tests). */
  sessionDeps?: SessionDeps;
  /** Injectable mutation clock (tests). */
  now?: () => Date;
  /** Injectable provider-call deps (tests: fetchImpl/timeoutMs/apiKey). */
  providerDeps?: RoleCallDeps;
  /** Injectable workspace-inspection fs (tests: spy on file access). */
  inspectFs?: InspectFs;
  /**
   * Test-only boundary invoked immediately before the crash-
   * reconciliation write transaction, simulating a competing
   * writer that changes ownership between lookup and write.
   */
  onBeforeRepairTransaction?: () => void;
  /** Injectable capability-probe deps (F5-1 tests: fetchImpl/timeoutMs). */
  probeDeps?: ProbeDeps;
  /** Injected capability report (tests: flip authority during discovery). */
  capabilities?: import('../capabilities/index.js').CapabilityReport;
  /** Test-only injected apply backend; production leaves unset so getApplyBackend() (null) fails closed. */
  applyBackend?: ApplyBackend;
  /**
   * Content-store private-data directory override (tests; production
   * derives it from the database — an in-memory test database has no
   * persistent private directory).
   */
  privateDataDir?: string;
  /** Base directory under which per-run command workspaces are
   *  materialized (F4.6a command execution). Defaults to a
   *  re-materializable temp directory; a configured source is future
   *  work. */
  workspaceRoot?: string;
}

interface IdParams {
  Params: { id: string };
}

/** Max bytes read for one inspected path: larger files are
 *  refused with an oversize marker, never truncated. */
const MAX_INSPECTED_BYTES = 1024 * 1024;

/** Service-owned evidence for a frozen revision: the server
 *  actually reads each inspected path (read scope + step check
 *  files) under the project's root and hashes the bytes, so a
 *  missing file and a changed file yield different evidence.
 *  Reads are containment-checked (realpath must stay under the
 *  real root), regular-file only, and size-bounded; checkFiles
 *  outside the read scope are never read. Per-step digests hash
 *  the frozen step definition. */
function isWorkerReceiptResult(resourceType: string, value: Record<string, unknown>): boolean {
  // Outer resume results carry `requested`; inner proposal results
  // carry a `proposalId`. A foreign row under a reused key has
  // neither and must never be replayed as a worker duplicate.
  if (resourceType === 'run.worker.resume-step') {
    return typeof value.requested === 'boolean';
  }
  if (resourceType === 'run.worker.proposal') {
    const proposal = value.proposal as { id?: unknown } | undefined;
    return proposal !== undefined && typeof proposal.id === 'string';
  }
  return false;
}

interface WorkerReceiptBinding {
  runId: number;
  releaseId: number;
  /** Full claim identity persisted in the receipt result itself,
   *  verified independently of mutable workspace files. */
  generation?: number;
  approvalCount?: number;
}

/** Bind a durable worker receipt to the persisted claim data of
 *  its originating operation — never to the ledger row alone.
 *  A `requested` outer result must name the command_approvals row
 *  persisted atomically under this key; a proposal result must
 *  name a proposals row for this run on the reservation's plan
 *  revision. The key itself encodes run/release/generation/
 *  approvalCount, so a same-resource, same-shape row planted by
 *  a different intent fails these checks. */
function bindsToClaim(
  db: AppDatabase,
  key: string,
  resourceType: string,
  value: Record<string, unknown>,
  binding: WorkerReceiptBinding | undefined,
  storedIntentHash?: string,
): boolean {
  if (binding === undefined) {
    return true;
  }
  // Resume lookups (generation-bound keys) require COMPLETE
  // provenance: a receipt without a persisted claimBinding, or
  // one without its own intent hash, is not independently
  // provable and must fail closed — a direct proposal receipt
  // planted under a worker key shares resource type and shape.
  if (binding.generation !== undefined) {
    const cb = value.claimBinding as { intentHash?: unknown } | undefined;
    if (cb === undefined || typeof cb.intentHash !== 'string') {
      return false;
    }
  }
  // A persisted claimBinding (written with the receipt) must match
  // the key-derived identity exactly; a receipt without one falls
  // back to the persisted claim rows below.
  const claimBinding = value.claimBinding as
    | {
        runId?: unknown;
        releaseId?: unknown;
        generation?: unknown;
        approvalCount?: unknown;
        intentHash?: unknown;
      }
    | undefined;
  if (claimBinding !== undefined) {
    // The receipt's own persisted intent hash must match the
    // ledger row — verified without any workspace inspection.
    if (claimBinding.intentHash !== undefined && claimBinding.intentHash !== storedIntentHash) {
      return false;
    }
    if (
      claimBinding.runId !== binding.runId ||
      claimBinding.releaseId !== binding.releaseId ||
      (binding.generation !== undefined && claimBinding.generation !== binding.generation) ||
      (binding.approvalCount !== undefined && claimBinding.approvalCount !== binding.approvalCount)
    ) {
      return false;
    }
  }
  if (resourceType === 'run.worker.resume-step' && value.requested === true) {
    const approval = db
      .statement<{ id: number }>(
        'SELECT id FROM command_approvals WHERE run_id = ? AND resume_step_key = ?',
      )
      .get(binding.runId, key);
    return (
      approval !== undefined && (value.approvalId === undefined || approval.id === value.approvalId)
    );
  }
  const proposal = value.proposal as { id?: unknown } | undefined;
  if (typeof proposal?.id !== 'string') {
    return false;
  }
  const row = db
    .statement<{ run_id: number; plan_revision_id: number }>(
      'SELECT run_id, plan_revision_id FROM proposals WHERE id = ?',
    )
    .get(proposal.id);
  if (row?.run_id !== binding.runId) {
    return false;
  }
  const reservation = getWorkerStepReservation(db, binding.releaseId);
  // reservation.planRevision is the RUN-LOCAL revision number;
  // proposals.plan_revision_id is plan_revisions.id. Resolve the
  // number to its row for this run before comparing.
  const revisionRow = db
    .statement<{ id: number }>('SELECT id FROM plan_revisions WHERE run_id = ? AND revision = ?')
    .get(binding.runId, reservation?.planRevision ?? -1);
  return revisionRow?.id === row.plan_revision_id;
}

function verifiedReceipt(
  db: AppDatabase,
  key: string,
  resourceType: string,
  binding?: WorkerReceiptBinding,
  expectedIntentHash?: string,
): Record<string, unknown> | null {
  const row = db
    .statement<{ intentHash: string; resourceType: string; result: string }>(
      'SELECT intent_hash AS intentHash, resource_type AS resourceType, result FROM idempotency_keys WHERE key = ?',
    )
    .get(key);
  if (
    row?.resourceType !== resourceType ||
    row.intentHash === '' ||
    row.result === '__idempotency_pending__' ||
    (expectedIntentHash !== undefined && row.intentHash !== expectedIntentHash)
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.result) as Record<string, unknown>;
    return isWorkerReceiptResult(resourceType, parsed) &&
      bindsToClaim(db, key, resourceType, parsed, binding, row.intentHash)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function receiptOnlyReplay(
  db: AppDatabase,
  runId: number,
  releaseId: number,
  generation: number,
  approvalCount: number,
): Record<string, unknown> | null {
  const binding = { runId, releaseId };
  const claim = { ...binding, generation, approvalCount };
  return (
    verifiedReceipt(
      db,
      `worker-resume-${runId}-${releaseId}-${generation}-${approvalCount}`,
      'run.worker.resume-step',
      claim,
    ) ??
    verifiedReceipt(
      db,
      `worker-resume-proposal-${runId}-${releaseId}-${generation}-${approvalCount}`,
      'run.worker.proposal',
      claim,
    )
  );
}
export interface InspectFs {
  platform?: NodeJS.Platform;
  constants?: typeof import('node:fs').constants;
  lstatSync: typeof import('node:fs').lstatSync;
  realpathSync: typeof import('node:fs').realpathSync;
  openSync: typeof import('node:fs').openSync;
  fstatSync: typeof import('node:fs').fstatSync;
  readSync: typeof import('node:fs').readSync;
  closeSync: typeof import('node:fs').closeSync;
}

export function serviceEvidenceFor(
  db: AppDatabase,
  runId: number,
  fsx?: InspectFs,
  expectedRootIdentity?: string | null,
  planRevision?: number,
): {
  source: 'service-owned';
  inspectedPaths: string[];
  stepDigests: string[];
  /** Hashes of file contents actually read through a descriptor. */
  contentDigests: string[];
  /**
   * Service-derived findings: one entry per inspected file whose
   * content was actually read through a descriptor, bound to
   * that file's content digest. Never caller-authored.
   */
  findings: { path: string; digest: string }[];
  contentOk: boolean;
  /** The frozen plan revision this evidence was gathered against. */
  planRevision: number;
} | null {
  const fs: InspectFs = fsx ?? {
    constants,
    lstatSync,
    realpathSync,
    openSync,
    fstatSync,
    readSync,
    closeSync,
  };
  const rev = (
    planRevision === undefined
      ? listPlanRevisions(db, runId).filter((r) => r.frozen)
      : listPlanRevisions(db, runId).filter((r) => r.frozen && r.revision === planRevision)
  ).at(-1);
  if (rev === undefined) {
    return null;
  }
  const steps = Array.isArray(rev.steps) ? rev.steps : [];
  const readScope = Array.isArray(rev.readScope) ? rev.readScope : [];
  const checkFiles = steps.flatMap((step) => step.checkFiles ?? []);
  // checkFiles must be inside the declared read scope to be read.
  const inScope = (rel: string): boolean =>
    readScope.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
  const inspectedPaths = [...new Set([...readScope, ...checkFiles])];
  const rootPath = db
    .statement<{ root_path: string }>(
      'SELECT p.root_path AS root_path FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ?',
    )
    .get(runId)?.root_path;
  const stepDigests = steps.map((step) =>
    createHash('sha256').update(JSON.stringify(step)).digest('hex'),
  );
  // Authorization-bound root identity: when the reservation bound
  // the exact directory at acquisition, a root replaced at the
  // same pathname before the first lstat is refused here, before
  // any file is opened — the replacement is never inspected.
  if (expectedRootIdentity !== undefined && rootPath !== undefined && inspectedPaths.length > 0) {
    try {
      const rootStat = fs.lstatSync(rootPath);
      if (
        rootStat.isSymbolicLink() ||
        !rootStat.isDirectory() ||
        `${String(rootStat.dev)}:${String(rootStat.ino)}` !== expectedRootIdentity
      ) {
        return {
          source: 'service-owned' as const,
          inspectedPaths,
          stepDigests: inspectedPaths.map((rel) => `root-unstable:${rel}`),
          contentDigests: [],
          findings: [],
          contentOk: false,
          planRevision: rev.revision,
        };
      }
    } catch {
      return {
        source: 'service-owned' as const,
        inspectedPaths,
        stepDigests: inspectedPaths.map((rel) => `root-unstable:${rel}`),
        contentDigests: [],
        findings: [],
        contentOk: false,
        planRevision: rev.revision,
      };
    }
  }
  if (rootPath === undefined || inspectedPaths.length === 0) {
    // No root (or nothing to read): digests only, never a
    // content claim — empty inspection must not read as verified.
    return {
      source: 'service-owned',
      inspectedPaths,
      stepDigests,
      contentDigests: [],
      findings: [],
      contentOk: false,
      planRevision: rev.revision,
    };
  }
  // Fail-closed latch: once any path refuses (swap, escape,
  // root drift, unreadable), the traversal's observations can
  // no longer be trusted to all describe the authorized tree —
  // a later path could consistently observe a foreign
  // replacement. Remaining paths are refused without I/O.
  let traversalCompromised = false;
  const inspectOne = (rel: string): string => {
    const normalized = rel.replace(/\\/g, '/');
    if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
      return `escape:${rel}`;
    }
    if (!inScope(normalized)) {
      return `out-of-scope:${rel}`;
    }
    // Bind traversal to the authorized directory: record every
    // parent component's identity (lstat on the component itself,
    // so a symlinked parent is seen) and re-verify after open.
    // The descriptor, not the pathname, is read.
    // The authorized root itself is part of the identity walk:
    // replacing the root by a junction at the same pathname is
    // detected even for top-level files (empty parent walk).
    const parentIdentities = (
      base: string,
      firstStat?: ReturnType<typeof lstatSync>,
    ): string[] | null => {
      const out: string[] = [];
      let cur = base;
      for (const seg of ['', ...normalized.split('/').slice(0, -1)]) {
        if (seg !== '') {
          cur = join(cur, seg);
        }
        try {
          // The root entry is sampled ONCE per file and bound
          // into this walk: the identity check and the parent
          // walk never independently sample the root, so a swap
          // between them cannot let both agree on a replacement.
          const st = seg === '' && firstStat !== undefined ? firstStat : fs.lstatSync(cur);
          if (st.isSymbolicLink()) {
            return null;
          }
          out.push(`${String(st.dev)}:${String(st.ino)}`);
        } catch {
          return null;
        }
      }
      return out;
    };
    // Per-traversal root re-check: sample the root ONCE, verify
    // it against the reservation identity, and bind that sample
    // into the parent walk below.
    let rootSample: ReturnType<typeof lstatSync> | undefined;
    if (expectedRootIdentity !== undefined) {
      try {
        rootSample = fs.lstatSync(rootPath);
        if (
          rootSample.isSymbolicLink() ||
          !rootSample.isDirectory() ||
          `${String(rootSample.dev)}:${String(rootSample.ino)}` !== expectedRootIdentity
        ) {
          return `root-unstable:${rel}`;
        }
      } catch {
        return `root-unstable:${rel}`;
      }
    }
    // First observation of the file itself, before the parent
    // walk: every later file observation (pre-open, pre-open
    // re-verification, descriptor fstat) must match this one.
    let firstFile: ReturnType<typeof lstatSync>;
    try {
      firstFile = fs.lstatSync(join(rootPath, normalized));
      if (!firstFile.isFile() && !(normalized.endsWith('/') && firstFile.isDirectory())) {
        return `non-file:${rel}`;
      }
    } catch {
      return `missing:${rel}`;
    }
    const preParents = parentIdentities(rootPath, rootSample);
    if (preParents === null) {
      return `unstable:${rel}`;
    }
    // Pre-open root re-sample: the parent walk above traverses
    // by pathname, so a root swapped after the bound sample
    // could have resolved the file under a replacement. Re-
    // sample the root NOW and refuse before opening if it is
    // no longer the reservation identity.
    if (expectedRootIdentity !== undefined) {
      try {
        const rootBeforeOpen = fs.lstatSync(rootPath);
        if (
          rootBeforeOpen.isSymbolicLink() ||
          !rootBeforeOpen.isDirectory() ||
          `${String(rootBeforeOpen.dev)}:${String(rootBeforeOpen.ino)}` !== expectedRootIdentity
        ) {
          return `root-unstable:${rel}`;
        }
      } catch {
        return `root-unstable:${rel}`;
      }
    }
    let preOpen: ReturnType<typeof lstatSync>;
    try {
      preOpen = fs.lstatSync(join(rootPath, normalized));
      const isDirEntry = normalized.endsWith('/') && preOpen.isDirectory();
      if (
        (!preOpen.isFile() && !isDirEntry) ||
        `${String(preOpen.dev)}:${String(preOpen.ino)}:${String(preOpen.size)}` !==
          `${String(firstFile.dev)}:${String(firstFile.ino)}:${String(firstFile.size)}`
      ) {
        return `unstable:${rel}`;
      }
    } catch {
      return `missing:${rel}`;
    }
    // Directory scope entries (trailing slash) are inspected by
    // identity, not by content read. Canonical containment is
    // checked here (before the identity is trusted): the
    // canonical path must stay under the authorized root, and
    // the root identity is re-verified after resolution.
    if (normalized.endsWith('/')) {
      try {
        const real = fs.realpathSync(join(rootPath, normalized));
        // Canonicalize the root too: realpath resolves symlinked
        // ancestors (macOS /var -> /private/var), so comparing
        // against the non-canonical root always mismatches there.
        const rootNorm = fs.realpathSync(rootPath).replace(/\\/g, '/').replace(/\/$/, '');
        const realNorm = real.replace(/\\/g, '/');
        if (
          realNorm !== rootNorm &&
          !realNorm.toLowerCase().startsWith(`${rootNorm.toLowerCase()}/`)
        ) {
          return `escape:${rel}`;
        }
      } catch {
        return `missing:${rel}`;
      }
      if (expectedRootIdentity !== undefined) {
        try {
          const rootNow = fs.lstatSync(rootPath);
          if (
            rootNow.isSymbolicLink() ||
            !rootNow.isDirectory() ||
            `${String(rootNow.dev)}:${String(rootNow.ino)}` !== expectedRootIdentity
          ) {
            return `root-unstable:${rel}`;
          }
        } catch {
          return `root-unstable:${rel}`;
        }
      }
      // Non-hex marker: a directory identity is not file content.
      return `dir:${String(firstFile.dev)}:${String(firstFile.ino)}`;
    }
    let real: string;
    try {
      real = fs.realpathSync(join(rootPath, normalized));
    } catch {
      return `missing:${rel}`;
    }
    // Unsupported traversal: a symlinked intermediate component
    // resolves the file under a different canonical path than
    // the authorized tree. Refuse before opening anything.
    const expectedReal = join(fs.realpathSync(rootPath), normalized)
      .replace(/\\/g, '/')
      .replace(/\/$/, '');
    if (real.replace(/\\/g, '/').replace(/\/$/, '') !== expectedReal) {
      return `unstable:${rel}`;
    }
    // Pre-open re-verification: the root re-sample and file
    // lstat above are separated by the parent walk and
    // realpath resolution, during which a replacement could
    // be installed. Re-check the root identity and the file
    // identity against the pre-open snapshot NOW — before
    // any descriptor is opened — and refuse on any drift.
    if (expectedRootIdentity !== undefined) {
      try {
        const rootBeforeOpen = fs.lstatSync(rootPath);
        if (
          rootBeforeOpen.isSymbolicLink() ||
          !rootBeforeOpen.isDirectory() ||
          `${String(rootBeforeOpen.dev)}:${String(rootBeforeOpen.ino)}` !== expectedRootIdentity
        ) {
          return `root-unstable:${rel}`;
        }
      } catch {
        return `root-unstable:${rel}`;
      }
    }
    try {
      const fileBeforeOpen = fs.lstatSync(join(rootPath, normalized));
      if (
        !fileBeforeOpen.isFile() ||
        `${String(fileBeforeOpen.dev)}:${String(fileBeforeOpen.ino)}:${String(fileBeforeOpen.size)}` !==
          `${String(firstFile.dev)}:${String(firstFile.ino)}:${String(firstFile.size)}`
      ) {
        return `unstable:${rel}`;
      }
    } catch {
      return `unstable:${rel}`;
    }
    // Authorized-directory handle: hold a descriptor for the
    // root itself across the file open, so the authorization
    // check is against the directory object, not a pathname
    // that can be re-bound between checks. The fd's identity
    // is verified before the file open and again before any
    // byte is read; the file descriptor's identity is then
    // verified against the pre-open snapshot.
    const open = inspectionOpener(fs);
    const rootIdentity = expectedRootIdentity ?? preParents[0];
    const parts = normalized.split('/').filter((part) => part !== '' && part !== '.');
    const leaf = parts.pop();
    if (leaf === undefined) {
      return `unstable:${rel}`;
    }
    let rootFd: number | undefined;
    const parentFds: { fd: number; key: string }[] = [];
    // Single cleanup scope for every descriptor acquired below:
    // root, parent chain, and file are all closed exactly once in
    // the finally, including when a parent lstat/open/fstat fails.
    try {
      try {
        rootFd = open(undefined, rootPath, true);
        const rootStat = fs.fstatSync(rootFd);
        if (
          rootStat.isSymbolicLink() ||
          !rootStat.isDirectory() ||
          `${String(rootStat.dev)}:${String(rootStat.ino)}` !== rootIdentity
        ) {
          return `root-unstable:${rel}`;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOTSUP') {
          return `unsupported:${rel}`;
        }
        return `root-unstable:${rel}`;
      }
      // Each new descriptor is relative to the verified directory held above it.
      for (const [depth, part] of parts.entries()) {
        const prefix = parts.slice(0, depth + 1).join('/');
        const snap = fs.lstatSync(join(rootPath, prefix));
        if (snap.isSymbolicLink() || !snap.isDirectory()) {
          return `unstable:${rel}`;
        }
        const anchor = parentFds.at(-1)?.fd ?? rootFd;
        const pfd = open(anchor, part, true);
        // Register the fd immediately: the outer finally closes
        // every registered fd exactly once even if fstat throws.
        parentFds.push({ fd: pfd, key: `${String(snap.dev)}:${String(snap.ino)}` });
        const pstat = fs.fstatSync(pfd);
        // The held descriptor must be the same directory object
        // the pre-open lstat snapshot named; a parent re-bound
        // between lstat and open is refused here.
        if (
          !pstat.isDirectory() ||
          `${String(pstat.dev)}:${String(pstat.ino)}` !== `${String(snap.dev)}:${String(snap.ino)}`
        ) {
          return `unstable:${rel}`;
        }
      }
      const anchor = parentFds.at(-1)?.fd ?? rootFd;
      const openLeaf = (): number => open(anchor, leaf, false);
      const fd = openLeaf();
      try {
        // Verify the held root handle before reading, but KEEP
        // it open across the read so a second fstat after the
        // read can catch a root replacement that lands during
        // the read itself. The outer finally closes it on
        // every path.
        const rootStat = fs.fstatSync(rootFd);
        if (
          rootStat.isSymbolicLink() ||
          !rootStat.isDirectory() ||
          `${String(rootStat.dev)}:${String(rootStat.ino)}` !== rootIdentity
        ) {
          return `root-unstable:${rel}`;
        }
        // Re-verify the traversal against the opened descriptor
        // BEFORE reading: a parent swapped between resolution and
        // open cannot redirect the descriptor (identity is checked
        // against the pre-open snapshot below) and a swapped parent
        // component is caught here.
        const postParents = parentIdentities(rootPath);
        // Final verification: the actual root entry of this
        // traversal must still be the reservation identity.
        if (
          expectedRootIdentity !== undefined &&
          postParents !== null &&
          postParents[0] !== rootIdentity
        ) {
          return `root-unstable:${rel}`;
        }
        if (postParents === null || JSON.stringify(postParents) !== JSON.stringify(preParents)) {
          return `unstable:${rel}`;
        }
        // Late-swap guard: re-check pathname root/file identity
        // after the open, while the descriptor is held, before any
        // byte is read; drift refuses without reading the object.
        try {
          const lateRoot = fs.lstatSync(rootPath);
          const lateFile = fs.lstatSync(join(rootPath, normalized));
          if (
            lateRoot.isSymbolicLink() ||
            !lateRoot.isDirectory() ||
            `${String(lateRoot.dev)}:${String(lateRoot.ino)}` !== rootIdentity ||
            !lateFile.isFile() ||
            `${String(lateFile.dev)}:${String(lateFile.ino)}:${String(lateFile.size)}` !==
              `${String(firstFile.dev)}:${String(firstFile.ino)}:${String(firstFile.size)}`
          ) {
            return `unstable:${rel}`;
          }
        } catch {
          return `unstable:${rel}`;
        }
        const before = fs.fstatSync(fd);
        // Bind opened object to pre-resolution snapshot BEFORE reading:
        // a parent swapped after lstat but before open yields a different
        // dev/ino/size, so the external file is never read.
        const idKey = (st: { dev: number; ino: number; size: number }): string =>
          `${String(st.dev)}:${String(st.ino)}:${String(st.size)}`;
        if (idKey(before) !== idKey(preOpen)) {
          return `unstable:${rel}`;
        }
        if (before.size > MAX_INSPECTED_BYTES) {
          return `oversize:${rel}`;
        }
        const buffer = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < before.size) {
          const n = fs.readSync(fd, buffer, offset, before.size - offset, offset);
          if (n <= 0) {
            break;
          }
          offset += n;
        }
        if (offset < before.size) {
          return `unstable:${rel}`;
        } // incomplete read: fail closed
        try {
          const after = fs.fstatSync(fd);
          const nowLstat = fs.lstatSync(join(rootPath, normalized));
          const nowParents = parentIdentities(rootPath);
          // Second verification of the HELD root handle after
          // the read: a root replaced during the read still
          // holds the original directory object, whose identity
          // must still match the reservation.
          const rootAfter = fs.fstatSync(rootFd);
          if (
            rootAfter.isSymbolicLink() ||
            !rootAfter.isDirectory() ||
            `${String(rootAfter.dev)}:${String(rootAfter.ino)}` !== rootIdentity
          ) {
            return `root-unstable:${rel}`;
          }
          if (
            idKey(after) !== idKey(before) ||
            idKey(nowLstat) !== idKey(preOpen) ||
            JSON.stringify(nowParents) !== JSON.stringify(preParents)
          ) {
            return `unstable:${rel}`;
          }
          // Re-verify every held parent descriptor after the read.
          for (const entry of parentFds) {
            const held = fs.fstatSync(entry.fd);
            if (!held.isDirectory() || `${String(held.dev)}:${String(held.ino)}` !== entry.key) {
              return `unstable:${rel}`;
            }
          }
        } catch {
          return `unstable:${rel}`;
        }
        const digest = createHash('sha256').update(buffer.subarray(0, offset)).digest('hex');
        // Second, independent read: a consistent foreign object
        // seen by every observation of one read must be exposed
        // by a fresh open + re-read that disagrees on identity
        // or bytes. If the second pass cannot reproduce the
        // first, the inspection is refused.
        let second: string | null = null;
        try {
          const again = fs.lstatSync(join(rootPath, normalized));
          let againReal: string;
          try {
            againReal = fs.realpathSync(join(rootPath, normalized));
          } catch {
            return `unstable:${rel}`;
          }
          if (
            againReal.replace(/\\/g, '/').replace(/\/$/, '') !==
              real.replace(/\\/g, '/').replace(/\/$/, '') ||
            !again.isFile() ||
            idKey(again) !== idKey(preOpen) ||
            JSON.stringify(parentIdentities(rootPath)) !== JSON.stringify(preParents)
          ) {
            return `unstable:${rel}`;
          }
          for (const entry of parentFds) {
            const held = fs.fstatSync(entry.fd);
            if (!held.isDirectory() || `${String(held.dev)}:${String(held.ino)}` !== entry.key) {
              return `unstable:${rel}`;
            }
          }
          const fd2 = openLeaf();
          try {
            const st2 = fs.fstatSync(fd2);
            if (idKey(st2) !== idKey(preOpen)) {
              return `unstable:${rel}`;
            }
            const buf2 = Buffer.alloc(st2.size);
            let off2 = 0;
            while (off2 < st2.size) {
              const n2 = fs.readSync(fd2, buf2, off2, st2.size - off2, off2);
              if (n2 <= 0) {
                break;
              }
              off2 += n2;
            }
            if (off2 !== st2.size) {
              return `unstable:${rel}`;
            }
            second = createHash('sha256').update(buf2.subarray(0, off2)).digest('hex');
          } finally {
            fs.closeSync(fd2);
          }
        } catch {
          return `unstable:${rel}`;
        }
        if (second !== digest) {
          return `unstable:${rel}`;
        }
        return digest;
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTSUP') {
        return `unsupported:${rel}`;
      }
      return `unreadable:${rel}`;
    } finally {
      for (const entry of parentFds) {
        try {
          fs.closeSync(entry.fd);
        } catch {
          /* already closed */
        }
      }
      if (rootFd !== undefined) {
        fs.closeSync(rootFd);
      }
    }
  };
  const contentDigests = inspectedPaths.map((rel) => {
    if (traversalCompromised) {
      return `unstable:${rel}`;
    }
    const digest = inspectOne(rel);
    if (!/^[0-9a-f]{64}$/.test(digest) && !/^dir:\d+:\d+$/.test(digest)) {
      traversalCompromised = true;
    }
    return digest;
  });
  // Content is verified only when EVERY inspected path was
  // actually read: one readable file never masks a failed
  // required check. Directory entries count via their identity
  // marker; file entries must be content hashes.
  const contentOk =
    inspectedPaths.length > 0 &&
    contentDigests.every((digest) => /^[0-9a-f]{64}$/.test(digest) || /^dir:\d+:\d+$/.test(digest));
  // contentDigests stays PARALLEL to inspectedPaths (directory
  // identity markers included), so consumers index by path
  // position without a compaction shift.
  const findings: { path: string; digest: string }[] = [];
  for (let i = 0; i < inspectedPaths.length; i += 1) {
    const digest = contentDigests[i];
    if (digest !== undefined && /^[0-9a-f]{64}$/.test(digest)) {
      findings.push({ path: inspectedPaths[i]!, digest });
    }
  }
  return {
    source: 'service-owned',
    inspectedPaths,
    stepDigests: [...stepDigests, ...contentDigests],
    contentDigests,
    findings,
    contentOk,
    planRevision: rev.revision,
  };
}

interface DecisionBody {
  kind: string;
  decision: string;
  expectedRunVersion: number;
  targetPlanRevision?: number;
  targetDigest?: string;
  reason?: string;
  grant?: {
    // F4 review #2 (P1): a grant binds the EXACT planned command it
    // authorizes (not just the payload fields).
    commandId: string;
    executable: string;
    arguments: string[];
    workingDirectory: string;
    effectivePolicy: string;
  };
}

/** The `x-csrf-token` header as a string (arrays/missing -> undefined). */
function csrfHeader(request: FastifyRequest): string | undefined {
  const value = request.headers[CSRF_HEADER_NAME];
  return typeof value === 'string' ? value : undefined;
}

/** The `idempotency-key` header as a string (arrays/missing -> undefined). */
function idempotencyKeyHeader(request: FastifyRequest): string | undefined {
  const value = request.headers['idempotency-key'];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Parse a positive-integer route id. Malformed ids never reach SQLite
 * (typed 400 instead of a binding surprise).
 */
function parseIdParam(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw invalidIdError(raw);
  }
  return id;
}

/** Fallback run-workspace base when none is configured: a
 *  re-materializable temp directory (a configured source is future
 *  work). Run workspaces are rebuilt from the project baseline, so a
 *  lost base is recoverable. */
function defaultRunWorkspaceRoot(): string {
  return join(tmpdir(), 'acc-run-workspaces');
}

export async function runRoutes(server: FastifyInstance, opts: RunRoutesOptions): Promise<void> {
  const { db } = opts;
  const backendDeps = (): { backend: ApplyBackend } | Record<string, never> =>
    opts.applyBackend !== undefined ? { backend: opts.applyBackend } : {};
  const sessionDeps: SessionDeps = opts.sessionDeps ?? {};
  const guard = requireSession(db, sessionDeps);

  /**
   * The acting user: the session record behind the (already admitted)
   * cookie, re-read for the event/decision actor (board pattern).
   */
  function actorFor(request: FastifyRequest): string {
    const verification = verifySession(db, request.cookies[SESSION_COOKIE_NAME]!, sessionDeps);
    if (!verification.valid) {
      throw authenticationRequiredError();
    }
    return loadCredentialByAccountId(db, verification.session.accountId)!.username;
  }

  /** CSRF gate for one mutation (throws the typed 403). */
  function assertCsrf(request: FastifyRequest): void {
    if (!verifyCsrfToken(csrfHeader(request), request.cookies[CSRF_COOKIE_NAME])) {
      throw csrfFailedError();
    }
  }

  // --- POST /api/v1/runs: create a run for a card --------------------------
  server.post<{ Body: { cardId: number; projectId: number; goal: string } }>(
    '/api/v1/runs',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['cardId', 'projectId', 'goal'] as const,
          additionalProperties: false,
          properties: {
            cardId: { type: 'integer', minimum: 1 },
            projectId: { type: 'integer', minimum: 1 },
            goal: { type: 'string', minLength: 1, maxLength: MAX_GOAL_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.create',
          intent: { cardId: body.cardId, projectId: body.projectId, goal: body.goal },
          apply: () =>
            createRun(
              db,
              { cardId: body.cardId, projectId: body.projectId, goal: body.goal },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply
        .code(outcome.duplicate ? 200 : 201)
        .send({ run: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- GET /api/v1/runs?cardId=: runs of one card (retry history) --------
  // List semantics: an unknown card yields an empty list (the card
  // screen only opens existing cards; the board's card-list route uses
  // the same shape).
  server.get<{ Querystring: { cardId: number } }>(
    '/api/v1/runs',
    {
      preHandler: guard,
      schema: {
        querystring: {
          type: 'object' as const,
          required: ['cardId'] as const,
          additionalProperties: false,
          properties: {
            cardId: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request) => {
      return { runs: listRunsForCard(db, request.query.cardId) };
    },
  );

  // --- GET /api/v1/runs/:id: run detail (plan + questions + decisions) ----
  server.get<IdParams>('/api/v1/runs/:id', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    const run = getRun(db, id);
    if (run === undefined) {
      throw runNotFoundError(id);
    }
    return {
      run,
      planRevisions: listPlanRevisions(db, id),
      questions: listQuestions(db, id),
      decisions: listDecisions(db, id),
      // F3 review P3 (gap 12): the failed-run reason is persisted on the
      // transition event, so reopening a failed run recovers the
      // actionable provider error (not component state alone).
      failureReason: getRunFailureReason(db, id),
      // F4.7a Gap 2: the pending command display (resolved executable /
      // arguments / working directory + the containmentStatus probed at
      // request time), exposed ONLY while the run awaits command
      // approval — the UI renders it with no extra call and no
      // re-trigger risk. Undefined (omitted) otherwise.
      pendingCommand:
        run.state === 'awaiting_command_approval' ? getActiveCommandApproval(db, id) : undefined,
      // F4 post-grant Execute surface: the commands that are GRANTED but
      // NOT YET EXECUTED (their single-use grant claim is unconsumed),
      // exposed ONLY while the run is `executing` — the state the
      // PendingExecution surface renders in. The GATE stays authoritative
      // at execute time (exact-payload grant, current revision,
      // single-use claim, containment fail-closed); this is the UI's list
      // of Execute-able commands. Undefined (omitted) otherwise.
      pendingExecution:
        run.state === 'executing' ? listPendingExecutionCommands(db, id) : undefined,
      // F5-1 (G4) + round 4 (P2) + round 5 (P2): the run's BARRIER-HOLDING
      // service-owned reviewer invocation — 'dispatched', 'cancelling' OR
      // 'uncertain' — exposed REGARDLESS of the run state: the recovery
      // target must stay visible after the run leaves 'reviewing' (e.g.
      // reviewing -> cancelled via the public cancel route while a reviewer
      // call is in flight; paused; failed). Omitted when the run has no
      // barrier-holding invocation. The field NEVER claims the remote
      // invocation settled — a terminal run does NOT imply the external
      // call completed (that is what the documented recovery decision is
      // for). Additive; the session guard is unchanged and no extra
      // secrets are exposed. The reviews' own verified state travels with
      // the proposal-detail route (each review carries verified +
      // verifiedInvocationId).
      reviewerInvocation: getNonTerminalReviewerInvocation(db, id),
      // F5 remediation slice 2 (finding 1, P1): the run's ACTIVE worker
      // correction handoff (the barrier holder — 'dispatched' is the
      // only non-terminal handoff status). Exposed REGARDLESS of the run
      // state (the recovery target must stay visible). Additive; omitted
      // when the run has no active handoff. The handoff itself delivers
      // the full findings + scoped diff through the permitted worker
      // provider route (POST /worker/correction) and submits the fresh
      // immutable revision.
      workerHandoff: getActiveWorkerHandoff(db, id),
      // F5-2 (plan: "when there are actionable findings, send the full
      // findings and the relevant diff to the worker through a permitted
      // route, within the approved scope"): the fix-cycle delivery
      // context — present while the run's LATEST proposal carries a
      // VERIFIED changes_requested review (the fix-cycle window). It
      // carries the full findings + limitations + suggested corrections,
      // the failed/skipped recorded checks, the CURRENT proposal's
      // operations (the relevant diff) and the cycle state — scoped to
      // the current proposal ONLY (no scope escalation). The session
      // guard is the permitted route; the proposal-detail route carries
      // the full proposal aggregate. Additive; omitted otherwise.
      fixCycle: getFixCycleContext(db, id),
      // P2-1: the ACTIVE cycle-cap classification (the shared P1-1
      // predicate) — the client withholds the generic Resume control for
      // a cap pause even while the confirmation fetch is pending or
      // failing (a cap pause exits only through a cycle decision).
      cycleCapPause: isCycleCapPause(db, id),
      nextAction: getNextAction(db, id),
    };
  });

  // P03: typed next-action read + explicit Proceed / automatic claim.
  server.get<IdParams>('/api/v1/runs/:id/next-action', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    if (getRun(db, id) === undefined) {
      throw runNotFoundError(id);
    }
    return { nextAction: getNextAction(db, id), release: getLatestRelease(db, id) };
  });

  server.post<{ Body: { releaseId: number; expectedRunVersion: number }; Params: { id: string } }>(
    '/api/v1/runs/:id/proceed',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['releaseId', 'expectedRunVersion'] as const,
          additionalProperties: false,
          properties: {
            releaseId: { type: 'integer', minimum: 1 },
            expectedRunVersion: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply) => {
      assertCsrf(request);
      const id = parseIdParam(request.params.id);
      if (getRun(db, id) === undefined) {
        throw runNotFoundError(id);
      }
      try {
        const out = proceedRelease(
          db,
          id,
          request.body.releaseId,
          request.body.expectedRunVersion,
          {
            actor: actorFor(request),
            now: opts.now,
          },
        );
        return reply
          .code(out.duplicate ? 200 : 201)
          .send({ ok: true, data: out, duplicate: out.duplicate });
      } catch (err) {
        throw new RunError(409, err instanceof Error ? err.message : 'proceed failed');
      }
    },
  );

  server.post<{ Body: { releaseId: number }; Params: { id: string } }>(
    '/api/v1/runs/:id/release-claim',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['releaseId'] as const,
          additionalProperties: false,
          properties: { releaseId: { type: 'integer', minimum: 1 } },
        },
      },
    },
    async (request, reply) => {
      assertCsrf(request);
      const id = parseIdParam(request.params.id);
      if (getRun(db, id) === undefined) {
        throw runNotFoundError(id);
      }
      const out = claimRelease(db, id, request.body.releaseId, {
        actor: actorFor(request),
        now: opts.now,
      });
      if (out === null) {
        return reply.code(409).send({
          ok: false,
          error: {
            code: 'release-not-claimable',
            message: 'release is not a pending YOLO release under the current mode revision',
          },
        });
      }
      return reply.code(201).send({ ok: true, data: out });
    },
  );

  // --- GET /api/v1/runs/:id/events: the per-run event stream --------------
  server.get<{ Querystring: { after?: number; limit?: number }; Params: { id: string } }>(
    '/api/v1/runs/:id/events',
    {
      preHandler: guard,
      schema: {
        querystring: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            after: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: MAX_EVENT_LIMIT },
          },
        },
      },
    },
    async (request) => {
      const id = parseIdParam(request.params.id);
      const run = getRun(db, id);
      if (run === undefined) {
        throw runNotFoundError(id);
      }
      return readEvents(db, {
        runId: id,
        afterSeq: request.query.after ?? 0,
        limit: request.query.limit,
      });
    },
  );

  // --- GET /api/v1/runs/:id/review: P04 D1c review surface ----------------
  // Authenticated, server-computed eligible actions + findings/checks/
  // receipts. ?expectedStateVersion= pins the read: a stale pin returns
  // 409 with a reason and a fresh read link (never a stale surface).
  server.get<{ Params: { id: string }; Querystring: { expectedStateVersion?: string } }>(
    '/api/v1/runs/:id/review',
    { preHandler: guard },
    async (request, reply: FastifyReply) => {
      const id = parseIdParam(request.params.id);
      const surface = buildReviewSurface(db, id);
      if (surface === null) {
        throw runNotFoundError(id);
      }
      const expected = request.query.expectedStateVersion;
      if (expected !== undefined) {
        const parsed = Number(expected);
        if (!Number.isInteger(parsed)) {
          throw invalidRunInputError('expectedStateVersion must be an integer');
        }
        if (parsed !== surface.stateVersion) {
          return reply.code(409).send(staleReviewResponse(id, parsed, surface.stateVersion));
        }
      }
      return surface;
    },
  );

  // --- GET /api/v1/runs/:id/proposals: the run's proposals (F4 read side) --
  // The READ side of the worker loop's ledger: the immutable proposals
  // assembled for this run (the worker/proposal + review + acceptance
  // routes are the WRITE side). Assembly order (created_at, id). An
  // unknown run 404s (resource check first); a run with no proposals
  // yields an empty list (the same list semantics as the runs-by-card
  // route — the screen only opens existing runs).
  server.get<IdParams>('/api/v1/runs/:id/proposals', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    const run = getRun(db, id);
    if (run === undefined) {
      throw runNotFoundError(id);
    }
    return { proposals: listProposals(db, { runId: id }) };
  });

  // --- GET /api/v1/runs/:id/proposals/:proposalId: proposal detail ----------
  // The full proposal aggregate: the immutable proposal record + its
  // ordered operations + its reviews + its observed checks (evidence
  // linked by ID). Resource check first (unknown run 404), then the
  // proposal (unknown 404), then OWNERSHIP — a proposal belonging to a
  // DIFFERENT run 404s here too (it is "not found" under this run; the
  // route never leaks another run's proposal existence). The proposal ID
  // is a UUID string (not an integer), so no parseIdParam.
  server.get<{ Params: { id: string; proposalId: string } }>(
    '/api/v1/runs/:id/proposals/:proposalId',
    { preHandler: guard },
    async (request) => {
      const id = parseIdParam(request.params.id);
      const run = getRun(db, id);
      if (run === undefined) {
        throw runNotFoundError(id);
      }
      const proposalId = request.params.proposalId;
      const proposal = getProposal(db, proposalId);
      if (proposal.runId !== id) {
        throw proposalNotFoundError(proposalId);
      }
      return {
        proposal,
        operations: listProposalOperations(db, proposalId),
        reviews: listReviews(db, proposalId),
        checks: listChecks(db, proposalId),
      };
    },
  );

  // --- POST /api/v1/runs/:id/plan: run the planner flow --------------------
  // ASYNC mutation: the coordinator role call runs OUTSIDE the writer
  // transaction, so the ledger uses the claim-then-apply variant. The
  // local-only policy is checked BEFORE any state change (a denial must
  // not consume the run).
  server.post<{
    Body: { expectedStateVersion: number; localOnly?: boolean };
    Params: { id: string };
  }>(
    '/api/v1/runs/:id/plan',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedStateVersion'] as const,
          additionalProperties: false,
          properties: {
            expectedStateVersion: { type: 'integer', minimum: 0 },
            localOnly: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s regardless of the
      // provider configuration state.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const settings = loadProviderSettings(db);
      if (settings === null) {
        throw providerNotConfiguredError();
      }
      const body = request.body;
      if (body.localOnly === true) {
        const evaluation = evaluateLocalOnlyRoute(settings, 'coordinator');
        if (!evaluation.allowed) {
          throw localOnlyDenialError(evaluation.alias, evaluation.classification);
        }
      }
      const owned = db
        .statement<{ state: string; sent_at: string | null }>(
          'SELECT state, sent_at FROM planning_intents WHERE run_id = ? ORDER BY id DESC LIMIT 1',
        )
        .get(runId);
      // A dispatched intent stays the durable record of a sent launch.
      // It blocks ordinary planning while the run is not back in
      // `planning`; `planning` alone is not proof of rejection (an
      // in-flight send after a crash also lands there). Replan is
      // allowed only with an authoritative durable rejected-plan
      // decision for this run; planRun then enforces
      // expectedStateVersion and the caller's routing policy.
      const hasRejectedPlan =
        owned?.state === 'dispatched' &&
        existing.state === 'planning' &&
        db
          .statement<{ id: string }>(
            "SELECT id FROM run_decisions WHERE run_id = ? AND kind = 'plan' AND decision = 'reject' LIMIT 1",
          )
          .get(runId) !== undefined;
      if (
        owned !== undefined &&
        !hasRejectedPlan &&
        (owned.state === 'pending' || owned.state === 'claimed' || owned.state === 'dispatched')
      ) {
        throw new RunError(
          409,
          `Run ${String(runId)} is owned by a planning intent (${owned.state}); use the launch Continue path, not the ordinary plan route.`,
        );
      }
      if (owned?.state === 'failed') {
        // Frozen routing: a failed launch-owned run needs a new launch attempt, not a direct plan with caller-supplied localOnly.
        throw new RunError(
          409,
          `Run ${String(runId)} launch planning failed; start a new launch attempt instead.`,
        );
      }
      const outcome = await runIdempotentAsync(
        db,
        {
          key,
          resourceType: 'run.plan',
          intent: {
            runId,
            expectedStateVersion: body.expectedStateVersion,
            localOnly: body.localOnly ?? null,
          },
          apply: () =>
            planRun(
              db,
              settings,
              {
                runId,
                expectedStateVersion: body.expectedStateVersion,
                ...(body.localOnly === undefined ? {} : { localOnly: body.localOnly }),
              },
              { actor, now: opts.now, ...opts.providerDeps },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/decisions: plan/command/acceptance decisions --
  server.post<{ Body: DecisionBody; Params: { id: string } }>(
    '/api/v1/runs/:id/decisions',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['kind', 'decision', 'expectedRunVersion'] as const,
          additionalProperties: false,
          properties: {
            kind: { type: 'string', enum: [...DECISION_KINDS] },
            decision: { type: 'string', minLength: 1, maxLength: MAX_DECISION_LENGTH },
            expectedRunVersion: { type: 'integer', minimum: 0 },
            targetPlanRevision: { type: 'integer', minimum: 1 },
            targetDigest: { type: 'string', maxLength: MAX_DIGEST_LENGTH },
            reason: { type: 'string', maxLength: MAX_REASON_LENGTH },
            grant: {
              type: 'object',
              additionalProperties: false,
              required: [
                'commandId',
                'executable',
                'arguments',
                'workingDirectory',
                'effectivePolicy',
              ] as const,
              properties: {
                // F4 review #2 (P1): a grant binds the EXACT planned
                // command it authorizes (not just the payload fields).
                commandId: { type: 'string', minLength: 1, maxLength: 200 },
                executable: { type: 'string', minLength: 1, maxLength: MAX_EXECUTABLE_LENGTH },
                arguments: {
                  type: 'array',
                  maxItems: MAX_ARGUMENTS,
                  items: { type: 'string', minLength: 1, maxLength: MAX_ARGUMENT_LENGTH },
                },
                workingDirectory: {
                  type: 'string',
                  minLength: 1,
                  maxLength: MAX_WORKING_DIRECTORY_LENGTH,
                },
                effectivePolicy: { type: 'string', minLength: 1, maxLength: MAX_POLICY_LENGTH },
              },
            },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.decision',
          intent: {
            runId,
            kind: body.kind,
            decision: body.decision,
            expectedRunVersion: body.expectedRunVersion,
            targetPlanRevision: body.targetPlanRevision ?? null,
            targetDigest: body.targetDigest ?? null,
            reason: body.reason ?? null,
            grant:
              body.grant === undefined
                ? null
                : {
                    commandId: body.grant.commandId,
                    executable: body.grant.executable,
                    arguments: body.grant.arguments,
                    workingDirectory: body.grant.workingDirectory,
                    effectivePolicy: body.grant.effectivePolicy,
                  },
          },
          apply: () =>
            applyDecision(
              db,
              {
                runId,
                kind: body.kind as DecisionKind,
                decision: body.decision,
                expectedRunVersion: body.expectedRunVersion,
                ...(body.targetPlanRevision === undefined
                  ? {}
                  : { targetPlanRevision: body.targetPlanRevision }),
                ...(body.targetDigest === undefined ? {} : { targetDigest: body.targetDigest }),
                ...(body.reason === undefined ? {} : { reason: body.reason }),
                ...(body.grant === undefined
                  ? {}
                  : {
                      grant: {
                        commandId: body.grant.commandId,
                        executable: body.grant.executable,
                        arguments: [...body.grant.arguments],
                        workingDirectory: body.grant.workingDirectory,
                        effectivePolicy: body.grant.effectivePolicy,
                      },
                    }),
              },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({
        decision: outcome.result.decision,
        run: outcome.result.run,
        transition: outcome.result.transition,
        duplicate: outcome.duplicate,
      });
    },
  );

  // --- POST /api/v1/runs/:id/questions: ask a blocking question ------------
  server.post<{
    Body: { planRevisionId: number; question: string; expectedStateVersion: number };
    Params: { id: string };
  }>(
    '/api/v1/runs/:id/questions',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['planRevisionId', 'question', 'expectedStateVersion'] as const,
          additionalProperties: false,
          properties: {
            planRevisionId: { type: 'integer', minimum: 1 },
            question: { type: 'string', minLength: 1, maxLength: MAX_QUESTION_LENGTH },
            expectedStateVersion: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.question.ask',
          intent: {
            runId,
            planRevisionId: body.planRevisionId,
            question: body.question,
            expectedStateVersion: body.expectedStateVersion,
          },
          apply: () =>
            askRunQuestion(
              db,
              {
                runId,
                planRevisionId: body.planRevisionId,
                question: body.question,
                expectedStateVersion: body.expectedStateVersion,
              },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(outcome.duplicate ? 200 : 201).send({
        question: outcome.result.question,
        run: outcome.result.run,
        duplicate: outcome.duplicate,
      });
    },
  );

  // --- POST /api/v1/runs/:id/questions/:questionId/answer ------------------
  server.post<{
    Body: { answer: string; expectedStateVersion: number };
    Params: { id: string; questionId: string };
  }>(
    '/api/v1/runs/:id/questions/:questionId/answer',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['answer', 'expectedStateVersion'] as const,
          additionalProperties: false,
          properties: {
            answer: { type: 'string', minLength: 1, maxLength: MAX_QUESTION_LENGTH },
            expectedStateVersion: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const questionId = parseIdParam(request.params.questionId);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.question.answer',
          intent: {
            runId,
            questionId,
            answer: body.answer,
            expectedStateVersion: body.expectedStateVersion,
          },
          apply: () =>
            answerRunQuestion(
              db,
              {
                runId,
                questionId,
                answer: body.answer,
                expectedStateVersion: body.expectedStateVersion,
              },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({
        question: outcome.result.question,
        run: outcome.result.run,
        duplicate: outcome.duplicate,
      });
    },
  );

  // --- M2 S1/S2 access-policy write path -----------------------------------
  // Authenticated + CSRF-guarded; actor is the session user. Writes
  // persist durably (migration v80/v81) and are re-read at preview
  // and launch, so a tightening after approval takes effect.
  const accessPolicyBody = {
    type: 'object' as const,
    required: ['accessMode', 'approval', 'containment'] as const,
    additionalProperties: false,
    properties: {
      accessMode: {
        type: 'string',
        enum: ['read-only', 'workspace', 'planned-files', 'full-access'],
      },
      approval: { type: 'string', enum: ['request-confirmation', 'never-ask', 'automatic-review'] },
      containment: { type: 'string', enum: ['contained', 'none'] },
    },
  };
  server.post<{
    Body: { accessMode: string; approval: string; containment: string };
    Params: { id: string };
  }>(
    '/api/v1/projects/:id/access-defaults',
    { preHandler: guard, schema: { body: accessPolicyBody } },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const actor = actorFor(request);
      const projectId = parseIdParam(request.params.id);
      const key = idempotencyKeyHeader(request);
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'project.access-defaults',
          intent: { projectId, body: request.body },
          apply: () =>
            setProjectDefaults(
              db,
              projectId,
              request.body as AccessPolicy,
              actor,
              (opts.now ?? ((): Date => new Date()))(),
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );
  server.post<{ Body: Partial<AccessPolicy>; Params: { id: string } }>(
    '/api/v1/runs/:id/access-override',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            accessMode: {
              type: 'string',
              enum: ['read-only', 'workspace', 'planned-files', 'full-access'],
            },
            approval: {
              type: 'string',
              enum: ['request-confirmation', 'never-ask', 'automatic-review'],
            },
            containment: { type: 'string', enum: ['contained', 'none'] },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      if (getRun(db, runId) === undefined) {
        throw runNotFoundError(runId);
      }
      const key = idempotencyKeyHeader(request);
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.access-override',
          intent: { runId, body: request.body },
          apply: () =>
            setTaskOverride(
              db,
              runId,
              request.body,
              actor,
              (opts.now ?? ((): Date => new Date()))(),
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );
  for (const [path, service, resourceType] of [
    ['/api/v1/runs/:id/access-review', reviewExpansion, 'run.access-review'],
    [
      '/api/v1/runs/:id/access-review/revoke',
      revokeExpansionReviewService,
      'run.access-review.revoke',
    ],
  ] as const) {
    server.post<{ Body: AccessPolicy; Params: { id: string } }>(
      path,
      { preHandler: guard, schema: { body: accessPolicyBody } },
      async (request, reply: FastifyReply) => {
        assertCsrf(request);
        const actor = actorFor(request);
        const runId = parseIdParam(request.params.id);
        const run = getRun(db, runId);
        if (run === undefined) {
          throw runNotFoundError(runId);
        }
        const key = idempotencyKeyHeader(request);
        const outcome = runIdempotent(
          db,
          {
            key,
            resourceType,
            intent: { runId, body: request.body },
            apply: () =>
              service(
                db,
                runId,
                request.body,
                actor,
                (opts.now ?? ((): Date => new Date()))(),
                run.projectId,
              ),
          },
          { now: opts.now },
        );
        return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
      },
    );
  }

  // --- POST /api/v1/runs/:id/cancel ----------------------------------------
  server.post<{ Body: { expectedStateVersion: number; reason?: string }; Params: { id: string } }>(
    '/api/v1/runs/:id/cancel',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedStateVersion'] as const,
          additionalProperties: false,
          properties: {
            expectedStateVersion: { type: 'integer', minimum: 0 },
            reason: { type: 'string', maxLength: MAX_REASON_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const body = request.body;
      // Round-8 P2 (finding 1): the abort target captured by the EXECUTED
      // mutation (undefined on a duplicate replay — the mutation did not
      // run). The abort runs AFTER runIdempotent returns (below): an
      // in-memory side effect is not rolled back with the ledger transaction.
      let cancellationTargetId: string | undefined;
      // F5 remediation slice 2 (finding 1, P1): the active worker
      // correction handoff's terminalization + its post-commit abort
      // target (the same K4 pattern — a refused cancellation must leave
      // a live call running).
      let workerHandoffTargetId: string | undefined;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.cancel',
          intent: {
            runId,
            expectedStateVersion: body.expectedStateVersion,
            reason: body.reason ?? null,
          },
          // D5 (F5-3 slice 4): the cancellation integration — ATOMIC (one
          // write transaction): REQUEST cancellation of a dispatched
          // invocation (dispatched -> cancelling, NON-terminal; an uncertain
          // one stays barrier-owned for the abandonment/recovery path),
          // cancel the pending retry schedules (stops future retries —
          // ADR 0008), then transition the run. A terminal run NEVER implies
          // the external call settled (the F5-1 gates are preserved).
          //
          // Round-1 K4: the in-flight invocation's abort is DEFERRED to AFTER
          // this cancellation transaction COMMITS (below). Aborting inside the
          // transaction would kill the live call even when the cancellation
          // ROLLS BACK (a stale-version 409 on the run transition) — a refused
          // cancellation must leave the live call running.
          //
          // F5 remediation slice 2: the same boundary requests the
          // cancellation of an ACTIVE worker correction handoff (it
          // terminalizes 'cancelled' — the handoff's late response is never
          // applied; the handoff has no external side effect to reconcile),
          // atomically with the rest of the cancel writes.
          apply: () => {
            const result = withWriteTransaction(db, () => {
              const requested = requestRunReviewerCancellation(db, runId, {
                actor,
                ...(opts.now === undefined ? {} : { now: opts.now }),
              });
              cancellationTargetId = requested?.id;
              const requestedHandoff = requestActiveWorkerHandoffCancellation(db, runId, {
                actor,
                ...(opts.now === undefined ? {} : { now: opts.now }),
              });
              workerHandoffTargetId = requestedHandoff?.id;
              cancelRetrySchedules(db, runId, {
                actor,
                ...(opts.now === undefined ? {} : { now: opts.now }),
              });
              return transitionRun(
                db,
                runId,
                {
                  to: 'cancelled',
                  expectedStateVersion: body.expectedStateVersion,
                  ...(body.reason === undefined ? {} : { reason: body.reason }),
                },
                { actor, now: opts.now },
              );
            });
            return result;
          },
        },
        { now: opts.now },
      );
      // Round-8 P2 (finding 1): the abort runs ONLY AFTER runIdempotent
      // returns successfully — the LEDGER transaction (the cancellation
      // writes + the ledger result row) has COMMITTED. The round-1 K4 fix
      // deferred the abort past the nested cancellation transaction, but the
      // apply callback runs INSIDE the ledger's write transaction: a
      // result-write or COMMIT failure after apply would roll the
      // cancellation back while the live call was already aborted. An
      // in-memory side effect (the abort signal) is NOT rolled back — so it
      // belongs AFTER the outermost commit. A stale-version 409 (or any
      // apply failure) throws here before the abort; a duplicate replay
      // executes no mutation, so no target is captured.
      if (cancellationTargetId !== undefined) {
        abortActiveReviewerCallController(cancellationTargetId);
      }
      // F5 remediation slice 2: the same post-commit abort for the active
      // worker correction handoff (the handoff's finalize refuses a
      // cancelled claim — the late response is never applied).
      if (workerHandoffTargetId !== undefined) {
        abortActiveWorkerHandoffController(workerHandoffTargetId);
      }
      return reply.code(200).send({ run: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/resume ----------------------------------------
  // Resumes a PAUSED run to its recorded resume state (the lifecycle
  // table resolves the dynamic paused edge).
  server.post<{ Body: { expectedStateVersion: number }; Params: { id: string } }>(
    '/api/v1/runs/:id/resume',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedStateVersion'] as const,
          additionalProperties: false,
          properties: {
            expectedStateVersion: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.resume',
          intent: { runId, expectedStateVersion: body.expectedStateVersion },
          apply: () => {
            const run = getRun(db, runId);
            if (run === undefined) {
              throw runNotFoundError(runId);
            }
            if (run.state !== 'paused') {
              throw invalidRunInputError('only a paused run can be resumed');
            }
            if (run.resumeState === null) {
              throw invalidRunInputError('the paused run has no recorded resume state');
            }
            // P2-1: a cycle-cap pause exits ONLY through a counted,
            // digest-bound cycle decision (ADR 0008) — the generic resume
            // must not dismiss it into ordinary plan actions without the
            // decision record. The shared P1-1 classification gates this
            // (a reviewer-rejected or historical pause still resumes
            // normally for human intervention).
            if (isCycleCapPause(db, runId)) {
              throw cycleDecisionError(
                'the run is paused at the review-cycle cap — the generic resume does not ' +
                  'apply; use the cycle-cap decision (continue / reject / accept-unresolved) ' +
                  'so the exit stays counted, digest-bound and audited',
              );
            }
            return transitionRun(
              db,
              runId,
              { to: run.resumeState, expectedStateVersion: body.expectedStateVersion },
              { actor, now: opts.now },
            );
          },
        },
        { now: opts.now },
      );
      return reply.code(200).send({ run: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/commands/:commandId/approval ------------------
  // F4.6a command-request trigger: resolve the pre-approval display for a
  // planned command + move the executing run to awaiting_command_approval.
  // ASYNC (the gate context may run capability probes outside the writer
  // transaction), so the ledger uses the claim-then-apply variant.
  server.post<{
    Body: { expectedStateVersion: number };
    Params: { id: string; commandId: string };
  }>(
    '/api/v1/runs/:id/commands/:commandId/approval',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          required: ['expectedStateVersion'] as const,
          additionalProperties: false,
          properties: {
            expectedStateVersion: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const commandId = request.params.commandId;
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      const outcome = await runIdempotentAsync(
        db,
        {
          key,
          resourceType: 'run.command.approval',
          intent: { runId, commandId, expectedStateVersion: body.expectedStateVersion },
          apply: () =>
            requestCommandApproval(
              db,
              runId,
              commandId,
              { expectedStateVersion: body.expectedStateVersion },
              {
                workspaceRoot: opts.workspaceRoot ?? defaultRunWorkspaceRoot(),
                actor,
                now: opts.now,
              },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/worker/commands/approval ----------------------
  // F4.6b worker trigger — the on-demand driver for the worker loop's
  // command step. Advances the run by requesting approval for the NEXT
  // unresolved command in the approved plan (requestNextCommandApproval):
  // the trigger that moves an executing run into awaiting_command_approval
  // and produces the pending display the CommandApprovals UI consumes.
  // ASYNC (the gate context may run capability probes outside the writer
  // transaction), so the ledger uses the claim-then-apply variant. Only
  // valid while the run is `executing`; when every planned command is
  // resolved (or there are none) nothing is requested (`requested: false`)
  // and the caller advances the run (e.g. assembles the proposal,
  // executing -> reviewing). No body: the step reads the current state and
  // picks the next command itself.
  server.post<{ Params: { id: string } }>(
    '/api/v1/runs/:id/worker/commands/approval',
    { preHandler: guard },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const bound = isWorkerStepBound(db, runId)
        ? validateWorkerStepReservation(db, runId)
        : undefined;
      if (isWorkerStepBound(db, runId) && (bound === undefined || bound === null)) {
        throw new RunError(409, `worker step for run ${String(runId)} has no released reservation`);
      }
      const captured = bound ?? undefined;
      const outcome = await runIdempotentAsync(
        db,
        {
          key,
          resourceType: 'run.worker.command-approval',
          intent: { runId },
          apply: () =>
            requestNextCommandApproval(db, runId, {
              workspaceRoot: opts.workspaceRoot ?? defaultRunWorkspaceRoot(),
              actor,
              now: opts.now,
              ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
              ...(captured === undefined
                ? {}
                : {
                    validateAuthority: (): void => {
                      const live = validateWorkerStepReservation(db, runId);
                      if (
                        live?.id !== captured.id ||
                        live.releaseId !== captured.releaseId ||
                        live.modeRevision !== captured.modeRevision ||
                        live.workspaceRoot !== captured.workspaceRoot ||
                        live.planRevision !== captured.planRevision
                      ) {
                        throw new RunError(
                          409,
                          `worker command approval for run ${String(runId)} has no matching live reservation after discovery`,
                        );
                      }
                    },
                  }),
            }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/worker/proposal -------------------------------
  // F4.6b worker proposal-submission step — the "worker finished"
  // transition. Assembles the run's proposal from its latest approved
  // (frozen) plan + moves the run executing -> reviewing. SYNCHRONOUS
  // (pure DB work — no capability probes or process launch), so the
  // ledger uses the synchronous variant. The analysisResult is REQUIRED
  // for an analysis-only run (an empty patch records the outcome without
  // entering file application); a run with file-operation intents needs
  // none.
  server.post<{ Body: { analysisResult?: Record<string, unknown> }; Params: { id: string } }>(
    '/api/v1/runs/:id/worker/proposal',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            analysisResult: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      // The `worker-resume-` key namespace is reserved for
      // service-owned resume receipts: direct writers must not
      // plant receipts under it (a same-shape proposal there
      // would otherwise replay on Resume).
      const directKey = idempotencyKeyHeader(request);
      if (directKey?.startsWith('worker-resume-')) {
        throw new RunError(
          409,
          'idempotency-key prefix worker-resume- is reserved for service-owned worker resume receipts',
        );
      }
      // Release-bound runs take service-owned evidence only: a
      // caller-authored analysisResult is rejected on this route.
      if (isWorkerStepBound(db, runId) && body.analysisResult !== undefined) {
        throw new RunError(
          400,
          `worker proposal for run ${String(runId)} does not accept caller-authored analysisResult`,
        );
      }
      // Replay a completed direct proposal before requiring a fresh
      // claim, so a lost response returns the stored receipt instead
      // of a 409 after settlement.
      // Replay only a receipt bound to this intent, resource and
      // a proposal row belonging to this run.
      const latestRelease = isWorkerStepBound(db, runId) ? getLatestRelease(db, runId) : null;
      const completedProposal = verifiedReceipt(
        db,
        idempotencyKeyHeader(request) ?? '',
        'run.worker.proposal',
        latestRelease === null ? undefined : { runId, releaseId: latestRelease.id },
        intentHash({ runId, analysisResult: body.analysisResult ?? null }),
      );
      if (completedProposal !== null) {
        const proposalId = (completedProposal.proposal as { id?: unknown } | undefined)?.id;
        const proposalRow =
          typeof proposalId === 'string'
            ? db
                .statement<{ run_id: number }>('SELECT run_id FROM proposals WHERE id = ?')
                .get(proposalId)
            : undefined;
        if (proposalRow?.run_id === runId) {
          return reply.code(200).send({ ...completedProposal, duplicate: true });
        }
      }
      if (isWorkerStepBound(db, runId) && validateWorkerStepReservation(db, runId) === null) {
        throw new RunError(409, `worker step for run ${String(runId)} has no released reservation`);
      }
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.worker.proposal',
          intent: { runId, analysisResult: body.analysisResult ?? null },
          apply: () => {
            const proposal = submitRunProposal(
              db,
              runId,
              body.analysisResult === undefined ? {} : { analysisResult: body.analysisResult },
              { actor, now: opts.now },
            );
            // Single progression path: a successful direct proposal
            // settles the live reservation exactly like materialization,
            // so no orphan claim survives a completed worker step.
            if (isWorkerStepBound(db, runId)) {
              const live = validateWorkerStepReservation(db, runId);
              if (live !== null) {
                db.statement(
                  "UPDATE worker_step_reservations SET state = 'settled' WHERE run_id = ? AND release_id = ? AND state = 'reserved'",
                ).run(runId, live.releaseId);
              }
            }
            return proposal;
          },
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/worker/resume-step ----------------------------
  // P03 attempt-3: progression-aware resume. The ledger key embeds the
  // current command-approval count, so a denial/grant that resolved a
  // command advances to the NEXT command instead of replaying the
  // cached requested:true for the release. When no commands remain,
  // assembles the proposal with NO fabricated analysisResult — an
  // analysis-only run surfaces the server's empty-patch error honestly.
  server.post<{
    Body: {
      releaseId?: number;
      stepId?: string;
      approvalCount?: number;
      workerOutput?: unknown;
    };
    Params: { id: string };
  }>(
    '/api/v1/runs/:id/worker/resume-step',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            releaseId: { type: 'integer' },
            stepId: { type: 'string' },
            approvalCount: { type: 'integer' },
            workerOutput: { type: 'object' as const, additionalProperties: true },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      // Identity first, before any state shortcut: the issued
      // stepId + approvalCount + releaseId must be present and match
      // the live reservation and current progression. Incomplete or
      // wrong identities are refused even while awaiting approval.
      // Release-bound work takes only service-owned evidence: a
      // caller-authored workerOutput is never accepted as worker
      // evidence on this route.
      if (request.body.workerOutput !== undefined) {
        throw new RunError(
          400,
          `worker resume for run ${String(runId)} does not accept caller-authored workerOutput`,
        );
      }
      const bodyApprovalCount = request.body.approvalCount;
      if (
        request.body.releaseId === undefined ||
        request.body.stepId === undefined ||
        bodyApprovalCount === undefined
      ) {
        throw new RunError(
          400,
          `worker resume for run ${String(runId)} requires releaseId, stepId and approvalCount`,
        );
      }
      if (!Number.isInteger(bodyApprovalCount) || bodyApprovalCount < 0) {
        throw new RunError(
          400,
          `worker resume for run ${String(runId)} requires a non-negative integer approvalCount`,
        );
      }
      // The supplied stepId must be the one issued for this exact
      // (run, release, generation, count) identity, and the
      // release must belong to this run — validated before either
      // shortcut, so a stale or awaiting replay cannot be forged
      // with a derived string. Binding the generation means a
      // delayed pre-move Resume (old generation) never matches
      // the reauthorized step.
      const releaseRow = db
        .statement<{ id: number; generation: number }>(
          'SELECT id, generation FROM execution_releases WHERE id = ? AND run_id = ?',
        )
        .get(request.body.releaseId, runId);
      if (releaseRow === undefined) {
        throw new RunError(
          409,
          `worker resume for run ${String(runId)} references a release that does not belong to this run`,
        );
      }
      const generation = releaseRow.generation;
      if (
        request.body.stepId !==
        workerResumeStepId(runId, request.body.releaseId, bodyApprovalCount, generation)
      ) {
        throw new RunError(
          409,
          `resume step for run ${String(runId)} does not match the issued step identity`,
        );
      }
      const approvalCount = Number(
        db
          .statement<{ n: number }>('SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = ?')
          .get(runId)!.n,
      );
      // A superseded step replays as a duplicate ONLY against its
      // own completed receipt (intent-bound); an invented historical
      // count or a superseded release without a receipt is refused.
      if (bodyApprovalCount < approvalCount) {
        const historicalKey = `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`;
        const historical = db
          .statement<{ intentHash: string; result: string }>(
            'SELECT intent_hash AS intentHash, result FROM idempotency_keys WHERE key = ?',
          )
          .get(historicalKey);
        // Authority before fresh I/O: a reservation whose
        // authority was invalidated is settled and the replay
        // refused WITHOUT reading the (possibly moved) root.
        // Once settled, a bound durable receipt replays purely
        // from the ledger — never via fresh inspection.
        if (settleStaleReservation(db, runId, request.body.releaseId)) {
          throw new RunError(
            409,
            `resume step for run ${String(runId)} was held: authority changed after acquisition; reauthorize through Proceed`,
          );
        }
        const durable = verifiedReceipt(db, historicalKey, 'run.worker.resume-step', {
          runId,
          releaseId: request.body.releaseId,
          generation,
          approvalCount: bodyApprovalCount,
        });
        if (durable !== null) {
          return reply.code(200).send({
            ...durable,
            duplicate: true,
            stepId: request.body.stepId,
          });
        }
        const hResv = getWorkerStepReservation(db, request.body.releaseId);
        const hProj = db
          .statement<{ launch_mode_revision: number; root_path: string }>(
            'SELECT p.launch_mode_revision AS launch_mode_revision, p.root_path AS root_path FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ?',
          )
          .get(runId);
        if (
          hResv !== null &&
          (hProj?.launch_mode_revision !== hResv.modeRevision ||
            hProj?.root_path !== hResv.workspaceRoot)
        ) {
          const replay = receiptOnlyReplay(
            db,
            runId,
            request.body.releaseId,
            generation,
            bodyApprovalCount,
          );
          if (replay !== null) {
            return reply
              .code(200)
              .send({ ...replay, duplicate: true, stepId: request.body.stepId });
          }
          throw new RunError(
            409,
            `resume step for run ${String(runId)} has no durable receipt for the carried identity after authority change`,
          );
        }
        // Both durable keys (bound) before fresh inspection, so
        // unchanged-authority historical retries never read the
        // workspace for a completed step.
        const durableReplay = receiptOnlyReplay(
          db,
          runId,
          request.body.releaseId,
          generation,
          bodyApprovalCount,
        );
        if (durableReplay !== null) {
          return reply
            .code(200)
            .send({ ...durableReplay, duplicate: true, stepId: request.body.stepId });
        }
        // Live-claim gate: fresh inspection only against a still-
        // reserved, authority-valid claim for this exact release.
        // Missing, settled, superseded or invalidated claims are
        // refused without any workspace I/O (durable replays above
        // already returned for completed steps).
        const historicalReservation = getWorkerStepReservation(db, request.body.releaseId);
        if (
          historicalReservation?.runId !== runId ||
          historicalReservation?.state !== 'reserved' ||
          validateWorkerStepReservation(db, runId)?.releaseId !== request.body.releaseId
        ) {
          throw new RunError(
            409,
            `resume step for run ${String(runId)} has no live claim for the carried identity`,
          );
        }
        const stableHistorical = serviceEvidenceFor(
          db,
          runId,
          opts.inspectFs,
          historicalReservation.workspaceRootIdentity ?? undefined,
          historicalReservation.planRevision,
        );
        // Hash in the same shape used for the claim.
        const historicalEvidence = stableHistorical
          ? {
              source: stableHistorical.source,
              inspectedPaths: stableHistorical.inspectedPaths,
              stepDigests: stableHistorical.stepDigests,
              contentDigests: stableHistorical.contentDigests,
              findings: stableHistorical.findings,
              planRevision: stableHistorical.planRevision,
              releaseId: request.body.releaseId,
              stepId: request.body.stepId,
            }
          : null;
        // Hash-bound replay only through the verified, claim-bound
        // receipt — never raw ledger JSON after a failed check.
        const hashBound = verifiedReceipt(
          db,
          historicalKey,
          'run.worker.resume-step',
          {
            runId,
            releaseId: request.body.releaseId,
            generation,
            approvalCount: bodyApprovalCount,
          },
          intentHash({
            runId,
            releaseId: request.body.releaseId,
            approvalCount: bodyApprovalCount,
            serviceEvidence: historicalEvidence,
          }),
        );
        if (hashBound !== null) {
          return reply.code(200).send({
            ...hashBound,
            duplicate: true,
            stepId: request.body.stepId,
          });
        }
        // Crash reconciliation: the outer ledger row is still
        // pending because the applier created the approval but
        // crashed before finalizing. Only reconcile when the
        // intent hash matches AND exactly one pending approval
        // for this run's current frozen revision was created
        // after this claim (so a later approval B can never be
        // recorded as the result of step A).
        if (
          historical?.result === '__idempotency_pending__' &&
          historical.intentHash ===
            intentHash({
              runId,
              releaseId: request.body.releaseId,
              approvalCount: bodyApprovalCount,
              serviceEvidence: historicalEvidence,
            })
        ) {
          const claimCreatedAt = db
            .statement<{ created_at: string }>(
              'SELECT created_at FROM idempotency_keys WHERE key = ?',
            )
            .get(
              `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`,
            )?.created_at;
          const frozenRevision = listPlanRevisions(db, runId)
            .filter((r) => r.frozen)
            .at(-1)?.revision;
          // Prefer the approval created by THIS step (resume_step_key,
          // persisted atomically with the prompt). A later approval
          // for another step can never be mistaken for this one.
          // Legacy rows (NULL key) fall back to the exactly-one
          // revision + created-after rule.
          // Look up A across statuses: a decided keyed approval
          // means this step's prompt already happened — refuse
          // (never fall back to a later unkeyed pending row).
          const keyedAll = db
            .statement<{ id: number; command_id: string; status: string }>(
              `SELECT id, command_id, status FROM command_approvals
               WHERE run_id = ? AND resume_step_key = ?`,
            )
            .all(
              runId,
              `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`,
            );
          const keyed = keyedAll.filter((row) => row.status === 'pending');
          const candidates =
            keyedAll.length > 0
              ? keyed
              : db
                  .statement<{ id: number; command_id: string }>(
                    `SELECT id, command_id FROM command_approvals
                     WHERE run_id = ? AND status = 'pending'
                       AND resume_step_key IS NULL
                       AND target_plan_revision = ? AND requested_at >= ?`,
                  )
                  .all(runId, frozenRevision ?? -1, claimCreatedAt!);
          // Ambiguous legacy ownership: a decided unkeyed
          // approval for the same frozen revision window means
          // this step may already have prompted once; never
          // bind a later pending unkeyed row to it.
          if (keyedAll.length === 0) {
            const decidedLegacy = db
              .statement<{ id: number }>(
                `SELECT id FROM command_approvals
                 WHERE run_id = ? AND status != 'pending'
                   AND resume_step_key IS NULL
                   AND target_plan_revision = ? AND requested_at >= ?`,
              )
              .all(runId, frozenRevision ?? -1, claimCreatedAt!);
            if (decidedLegacy.length > 0) {
              throw new RunError(
                409,
                `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
              );
            }
          }
          if (candidates.length === 1) {
            const reconciled = {
              requested: true,
              commandId: candidates[0]!.command_id,
              approvalId: candidates[0]!.id,
              // Same complete binding as normal prompt creation,
              // using the verified pending claim's intent hash, so
              // later retries replay durably instead of falling
              // through to fresh inspection.
              claimBinding: {
                runId,
                releaseId: request.body.releaseId,
                generation,
                approvalCount: bodyApprovalCount,
                intentHash: historical.intentHash,
              },
            };
            // One write transaction: recheck the pending
            // claim and the approval identity, then bind the
            // approval (legacy only) and finalize the ledger
            // atomically. Both conditional updates must
            // affect exactly one row, or the whole repair
            // rolls back and refuses — never a bound approval
            // with a still-pending ledger, never a false
            // success on a zero-change finalization.
            opts.onBeforeRepairTransaction?.();
            withWriteTransaction(db, () => {
              // Revalidate the ORIGINAL claim identity and
              // approval eligibility inside the transaction: a
              // competing writer may have replaced the pending
              // claim or changed ownership between the lookup
              // above and this write — never finalize a stale
              // binding.
              const claimRow = db
                .statement<{
                  intentHash: string;
                  resourceType: string;
                  result: string;
                  createdAt: string;
                }>(
                  'SELECT intent_hash AS intentHash, resource_type AS resourceType, result, created_at AS createdAt FROM idempotency_keys WHERE key = ?',
                )
                .get(
                  `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`,
                );
              if (
                claimRow?.result !== '__idempotency_pending__' ||
                claimRow.intentHash !== historical.intentHash ||
                claimRow.resourceType !== 'run.worker.resume-step' ||
                claimRow.createdAt !== claimCreatedAt
              ) {
                throw new RunError(
                  409,
                  `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
                );
              }
              // Recompute the exact candidate sets and the
              // current frozen revision inside the transaction:
              // the earlier lookup may be stale. Require the
              // same single eligible row for THIS run.
              const keyedInTx = db
                .statement<{ id: number; command_id: string; status: string }>(
                  `SELECT id, command_id, status FROM command_approvals
                   WHERE run_id = ? AND resume_step_key = ?`,
                )
                .all(
                  runId,
                  `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`,
                );
              const frozenInTx = listPlanRevisions(db, runId)
                .filter((r) => r.frozen)
                .at(-1)?.revision;
              const candidatesInTx =
                keyedInTx.length > 0
                  ? keyedInTx.filter((row) => row.status === 'pending')
                  : db
                      .statement<{ id: number; command_id: string }>(
                        `SELECT id, command_id FROM command_approvals
                         WHERE run_id = ? AND status = 'pending'
                           AND resume_step_key IS NULL
                           AND target_plan_revision = ? AND requested_at >= ?`,
                      )
                      .all(runId, frozenInTx ?? -1, claimCreatedAt);
              const decidedInTx =
                keyedInTx.length === 0
                  ? db
                      .statement<{ id: number }>(
                        `SELECT id FROM command_approvals
                         WHERE run_id = ? AND status != 'pending'
                           AND resume_step_key IS NULL
                           AND target_plan_revision = ? AND requested_at >= ?`,
                      )
                      .all(runId, frozenInTx ?? -1, claimCreatedAt)
                  : [];
              if (
                candidatesInTx.length !== 1 ||
                candidatesInTx[0]!.id !== candidates[0]!.id ||
                candidatesInTx[0]!.command_id !== candidates[0]!.command_id ||
                decidedInTx.length > 0
              ) {
                throw new RunError(
                  409,
                  `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
                );
              }
              try {
                if (keyedInTx.length === 0) {
                  const bound = db
                    .statement(
                      "UPDATE command_approvals SET resume_step_key = ? WHERE id = ? AND status = 'pending' AND resume_step_key IS NULL",
                    )
                    .run(
                      `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`,
                      candidates[0]!.id,
                    );
                  if (bound.changes !== 1) {
                    throw new RunError(
                      409,
                      `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
                    );
                  }
                }
                reconciled.commandId = candidatesInTx[0]!.command_id;
                reconciled.approvalId = candidatesInTx[0]!.id;
                const finalized = db
                  .statement(
                    "UPDATE idempotency_keys SET result = ? WHERE key = ? AND result = '__idempotency_pending__'",
                  )
                  .run(
                    JSON.stringify(reconciled),
                    `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(bodyApprovalCount)}`,
                  );
                if (finalized.changes !== 1) {
                  throw new RunError(
                    409,
                    `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
                  );
                }
              } catch (error) {
                // A failed write (constraint, trigger, lock)
                // rolls the whole repair back; surface it as
                // a retryable refusal, never a 500 or success.
                if (error instanceof RunError) {
                  throw error;
                }
                throw new RunError(
                  409,
                  `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
                );
              }
            });
            return reply
              .code(200)
              .send({ ...reconciled, duplicate: true, stepId: request.body.stepId });
          }
        }
        throw new RunError(
          409,
          `resume step for run ${String(runId)} has no completed receipt for the carried identity`,
        );
      }
      if (bodyApprovalCount > approvalCount) {
        throw new RunError(
          409,
          `resume step for run ${String(runId)} is ahead of current progression`,
        );
      }
      // Correctly issued identity while awaiting a command approval:
      // the pending approval is the live step, so replay as a no-op
      // — but only against the live reservation for this release.
      if (existing.state === 'awaiting_command_approval') {
        const live = validateWorkerStepReservation(db, runId);
        const pending = db
          .statement<{ n: number }>(
            "SELECT COUNT(*) AS n FROM command_approvals WHERE run_id = ? AND status = 'pending'",
          )
          .get(runId)?.n;
        // BOTH conditions are required: the live reservation for
        // this release AND a pending approval for it. A pending
        // prompt for another release, or a bare reservation with no
        // prompt, does not authorize a duplicate replay.
        if (live?.releaseId !== request.body.releaseId || (pending ?? 0) === 0) {
          throw new RunError(
            409,
            `worker resume for run ${String(runId)} has no matching live reservation`,
          );
        }
        return reply.code(200).send({
          requested: true,
          duplicate: true,
          stepId: request.body.stepId,
        });
      }
      // Authority before fresh filesystem inspection: an
      // invalidated reservation is settled and refused WITHOUT
      // reading the (possibly moved) root. A normally-settled
      // reservation (settle returns false) still falls through
      // so completed/inner receipt replays work.
      if (settleStaleReservation(db, runId, request.body.releaseId)) {
        throw new RunError(
          409,
          `resume step for run ${String(runId)} was held: authority changed after acquisition; reauthorize through Proceed`,
        );
      }
      {
        const resv = getWorkerStepReservation(db, request.body.releaseId);
        const proj = db
          .statement<{ launch_mode_revision: number; root_path: string }>(
            'SELECT p.launch_mode_revision AS launch_mode_revision, p.root_path AS root_path FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = ?',
          )
          .get(runId);
        if (
          resv !== null &&
          (proj?.launch_mode_revision !== resv.modeRevision ||
            proj?.root_path !== resv.workspaceRoot)
        ) {
          const replay = receiptOnlyReplay(
            db,
            runId,
            request.body.releaseId,
            generation,
            approvalCount,
          );
          if (replay !== null) {
            return reply
              .code(200)
              .send({ ...replay, duplicate: true, stepId: request.body.stepId });
          }
          throw new RunError(
            409,
            `resume step for run ${String(runId)} has no durable receipt for the carried identity after authority change`,
          );
        }
      }
      // Durable receipts first (verified by resource type and
      // result shape): a completed step replays without touching
      // the workspace, so a post-commit file change cannot fail
      // a lost-response retry. Fresh inspection below is gated on
      // a live reservation.
      const durableOuter = verifiedReceipt(
        db,
        `worker-resume-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(approvalCount)}`,
        'run.worker.resume-step',
        { runId, releaseId: request.body.releaseId, generation, approvalCount },
      );
      if (durableOuter !== null) {
        return reply
          .code(200)
          .send({ ...durableOuter, duplicate: true, stepId: request.body.stepId });
      }
      const durableInner = verifiedReceipt(
        db,
        `worker-resume-proposal-${String(runId)}-${String(request.body.releaseId)}-${String(generation)}-${String(approvalCount)}`,
        'run.worker.proposal',
        { runId, releaseId: request.body.releaseId, generation, approvalCount },
      );
      if (durableInner !== null) {
        return reply
          .code(200)
          .send({ ...durableInner, duplicate: true, stepId: request.body.stepId });
      }
      // Live authority before fresh inspection: a missing, invalid
      // or pending claim must never cause workspace I/O.
      const reservation = validateWorkerStepReservation(db, runId);
      if (reservation?.releaseId !== request.body.releaseId) {
        settleStaleReservation(db, runId, request.body.releaseId);
        throw new RunError(
          409,
          `worker resume for run ${String(runId)} has no matching released reservation (authority may have changed; the stale reservation was settled)`,
        );
      }
      if (existing.state !== 'executing') {
        throw new RunError(
          409,
          `resume step for run ${String(runId)} requires executing (got ${existing.state})`,
        );
      }
      const stableEvidence = serviceEvidenceFor(
        db,
        runId,
        opts.inspectFs,
        reservation.workspaceRootIdentity ?? undefined,
        reservation.planRevision,
      );
      const serviceEvidence =
        stableEvidence === null
          ? undefined
          : {
              ...stableEvidence,
              observedAt: (opts.now?.() ?? new Date()).toISOString(),
            };
      // Replay a completed receipt before requiring a fresh claim:
      // a lost response after commit must return the stored result,
      // not a 409 because the reservation has since settled.
      // Bind the intent to the stable evidence content (not the
      // timestamp), so a lost-response retry reproduces the hash.
      const intentEvidence = serviceEvidence
        ? {
            source: serviceEvidence.source,
            inspectedPaths: serviceEvidence.inspectedPaths,
            stepDigests: serviceEvidence.stepDigests,
            contentDigests: serviceEvidence.contentDigests,
            findings: serviceEvidence.findings,
            planRevision: serviceEvidence.planRevision,
            releaseId: request.body.releaseId,
            stepId: request.body.stepId,
          }
        : null;
      const resumeIntent = {
        runId,
        releaseId: request.body.releaseId,
        approvalCount,
        serviceEvidence: intentEvidence,
      };
      const outcome = await runIdempotentAsync(
        db,
        {
          key: `worker-resume-${String(runId)}-${String(reservation.releaseId)}-${String(generation)}-${String(approvalCount)}`,
          resourceType: 'run.worker.resume-step',
          intent: resumeIntent,
          apply: async () => {
            const assertLiveReservation = (): void => {
              const live = validateWorkerStepReservation(db, runId);
              const liveGeneration = db
                .statement<{ generation: number }>(
                  'SELECT generation FROM execution_releases WHERE id = ?',
                )
                .get(reservation.releaseId)?.generation;
              if (
                live?.id !== reservation.id ||
                live.releaseId !== reservation.releaseId ||
                live.modeRevision !== reservation.modeRevision ||
                live.workspaceRoot !== reservation.workspaceRoot ||
                live.planRevision !== reservation.planRevision ||
                liveGeneration !== generation
              ) {
                throw new RunError(
                  409,
                  `worker resume for run ${String(runId)} has no matching live reservation after discovery`,
                );
              }
            };
            assertLiveReservation();
            const revalidateAuthority = assertLiveReservation;
            const next = await requestNextCommandApproval(db, runId, {
              workspaceRoot: opts.workspaceRoot ?? defaultRunWorkspaceRoot(),
              actor,
              now: opts.now,
              ...(opts.capabilities !== undefined ? { capabilities: opts.capabilities } : {}),
              validateAuthority: revalidateAuthority,
              resumeStepKey: `worker-resume-${String(runId)}-${String(reservation.releaseId)}-${String(generation)}-${String(approvalCount)}`,
            });
            if (next.requested) {
              // Persist the originating approval ID with the step
              // atomically with the prompt, so a later replay can
              // verify identity instead of guessing a pending row.
              const approvalRow =
                next.commandId === undefined
                  ? undefined
                  : db
                      .statement<{ id: number }>(
                        "SELECT id FROM command_approvals WHERE run_id = ? AND command_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
                      )
                      .get(runId, next.commandId);
              const result = {
                requested: true,
                commandId: next.commandId,
                ...(approvalRow !== undefined ? { approvalId: approvalRow.id } : {}),
                claimBinding: {
                  runId,
                  releaseId: reservation.releaseId,
                  generation,
                  approvalCount,
                  intentHash: intentHash(resumeIntent),
                },
              };
              db.statement(
                "UPDATE idempotency_keys SET result = ? WHERE key = ? AND result = '__idempotency_pending__'",
              ).run(
                JSON.stringify(result),
                `worker-resume-${String(runId)}-${String(reservation.releaseId)}-${String(generation)}-${String(approvalCount)}`,
              );
              return result;
            }
            const proposal = await runIdempotentAsync(
              db,
              {
                key: `worker-resume-proposal-${String(runId)}-${String(reservation.releaseId)}-${String(generation)}-${String(approvalCount)}`,
                resourceType: 'run.worker.proposal',
                intent: resumeIntent,
                apply: async () => {
                  assertLiveReservation();
                  const serviceEvidenceForProposal = {
                    source: 'service-owned' as const,
                    observedAt: serviceEvidence!.observedAt!,
                    inspectedPaths: serviceEvidence!.inspectedPaths!,
                    stepDigests: serviceEvidence!.stepDigests!,
                    contentDigests: serviceEvidence!.contentDigests,
                    findings: serviceEvidence!.findings,
                    planRevision: serviceEvidence!.planRevision,
                    contentOk: serviceEvidence!.contentOk,
                    releaseId: reservation.releaseId,
                    stepId: workerResumeStepId(
                      runId,
                      reservation.releaseId,
                      approvalCount,
                      generation,
                    ),
                  };
                  // Pre-worker command completion check: a granted
                  // but unexecuted command blocks worker I/O entirely
                  // (no provider spend, no intents) — the atomic
                  // materialization rechecks this inside the write
                  // transaction. The provider await stays outside
                  // any database transaction.
                  {
                    const frozenNow = listPlanRevisions(db, runId)
                      .filter((r) => r.frozen)
                      .at(-1);
                    if (frozenNow !== undefined && frozenNow.commands.length > 0) {
                      const incomplete = listIncompleteRevisionCommands(
                        db,
                        runId,
                        frozenNow.revision,
                        frozenNow.commands.map((c) => c.id),
                      );
                      if (incomplete.length > 0) {
                        throw new RunError(
                          409,
                          `run ${String(runId)} cannot resume: ${String(incomplete.length)} planned command(s) are not denied or executed with a recorded outcome (${incomplete.join(', ')})`,
                        );
                      }
                    }
                  }
                  // Pre-dispatch evidence gate: unsafe or
                  // plan-unaddressing evidence holds the step
                  // BEFORE any provider I/O (review 3e7a9c14
                  // finding 1). Materialization re-validates the
                  // same rules inside the write transaction.
                  {
                    const frozenNow = listPlanRevisions(db, runId)
                      .filter((r) => r.frozen)
                      .at(-1);
                    const ev = serviceEvidenceForProposal;
                    const findings = ev.findings ?? [];
                    const found = new Set(findings.map((f) => f.path));
                    const addressesPlan =
                      frozenNow === undefined ||
                      (frozenNow.steps
                        .flatMap((s) => s.checkFiles ?? [])
                        .every((p) => found.has(p)) &&
                        frozenNow.steps
                          .filter((s) => (WRITE_KINDS as readonly string[]).includes(s.kind))
                          .flatMap((s) => s.changes)
                          .every((c) => c.operation === 'create' || found.has(c.path)));
                    if (
                      ev.contentOk !== true ||
                      ev.inspectedPaths.length === 0 ||
                      findings.length === 0 ||
                      (frozenNow !== undefined && ev.planRevision !== frozenNow.revision) ||
                      !addressesPlan
                    ) {
                      throw new RunError(
                        409,
                        `run ${String(runId)} cannot resume: service-owned evidence does not verify the frozen plan`,
                      );
                    }
                  }
                  // Goal-specific worker work: the authorized worker
                  // role produces analysis/changes against the frozen
                  // plan. Auto-gathered hashes alone never mint a
                  // proposal (review 8f3c2a91 finding 2).
                  const workerOutput = await executeWorkerStep(
                    db,
                    runId,
                    {
                      releaseId: reservation.releaseId,
                      stepId: serviceEvidenceForProposal.stepId,
                      serviceEvidence: serviceEvidenceForProposal,
                    },
                    {
                      actor,
                      now: opts.now,
                      ...(opts.providerDeps === undefined
                        ? {}
                        : { providerDeps: opts.providerDeps }),
                    },
                  );
                  assertLiveReservation();
                  return {
                    ...materializeWorkerProposal(
                      db,
                      {
                        runId,
                        releaseId: reservation.releaseId,
                        stepId: workerResumeStepId(
                          runId,
                          reservation.releaseId,
                          approvalCount,
                          generation,
                        ),
                        workerOutput,
                        innerReceiptKey: `worker-resume-proposal-${String(runId)}-${String(reservation.releaseId)}-${String(generation)}-${String(approvalCount)}`,
                        innerClaimBinding: {
                          runId,
                          releaseId: reservation.releaseId,
                          generation,
                          approvalCount,
                          intentHash: intentHash(resumeIntent),
                        },
                        serviceEvidence: {
                          source: 'service-owned' as const,
                          observedAt: serviceEvidence!.observedAt!,
                          inspectedPaths: serviceEvidence!.inspectedPaths!,
                          stepDigests: serviceEvidence!.stepDigests!,
                          contentDigests: serviceEvidence!.contentDigests,
                          findings: serviceEvidence!.findings,
                          planRevision: serviceEvidence!.planRevision,
                          contentOk: serviceEvidence!.contentOk,
                          releaseId: reservation.releaseId,
                          stepId: workerResumeStepId(
                            runId,
                            reservation.releaseId,
                            approvalCount,
                            generation,
                          ),
                        },
                      },
                      { actor, now: opts.now },
                    ),
                    claimBinding: {
                      runId,
                      releaseId: reservation.releaseId,
                      generation,
                      approvalCount,
                      intentHash: intentHash(resumeIntent),
                    },
                  };
                },
              },
              { now: opts.now },
            );
            return {
              requested: false,
              ...proposal.result,
              claimBinding: {
                runId,
                releaseId: reservation.releaseId,
                generation,
                approvalCount,
                intentHash: intentHash(resumeIntent),
              },
            };
          },
        },
        { now: opts.now },
      );
      return reply.code(200).send({
        ...outcome.result,
        duplicate: outcome.duplicate,
        stepId: workerResumeStepId(runId, reservation.releaseId, approvalCount, generation),
      });
    },
  );

  // --- POST /api/v1/runs/:id/worker/correction ------------------------------
  // F5 remediation slice 2 (finding 1, P1): the worker correction
  // handoff — "send the full findings and relevant diff to the worker
  // through the permitted provider route" (technical specification).
  // Dispatches ONE policy-gated worker handoff for the run's current
  // candidate proposal (the fix-cycle window): the service owns the
  // route resolution, the capability gate, the FULL findings +
  // limitations + suggested corrections + the bounded revision-scoped
  // diff + the approved plan + the current-proposal binding, the
  // untrusted-output validation and the fresh immutable proposal
  // submission (the run -> reviewing edge; the separate review of that
  // revision is the existing verified POST /review dispatch — a new
  // reviewer invocation for each revision). ASYNC (the probe + provider
  // call cannot run inside the writer transaction) — the ledger uses
  // the claim-then-apply variant. Old-format bodies are refused (400)
  // by the strict contract (the same fastify/Node stripping hazard as
  // the review routes). The single-active handoff barrier: a second
  // dispatch while one is active is a typed 409 (the durable row is
  // also the restart evidence — a restart never auto-re-dispatches).
  server.post<{ Body: { localOnly?: boolean }; Params: { id: string } }>(
    '/api/v1/runs/:id/worker/correction',
    {
      // Strict body contract enforced EXPLICITLY (unknown fields must be
      // refused, not stripped — the same hazard documented on the review
      // dispatch route).
      preValidation: async (request) => {
        // Session FIRST: an anonymous caller gets the typed 401 (the
        // guard contract), never the body-strictness 400.
        await guard(request);
        const body = request.body as unknown;
        if (
          body !== undefined &&
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body)
        ) {
          const unknownKeys = Object.keys(body as Record<string, unknown>).filter(
            (key) => key !== 'localOnly',
          );
          if (unknownKeys.length > 0) {
            throw invalidRunInputError(
              `unsupported worker correction request body: unknown field(s) ${unknownKeys.join(', ')} — ` +
                'the worker correction handoff takes { localOnly?: boolean }',
            );
          }
        }
      },
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            localOnly: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      const outcome = await runIdempotentAsync(
        db,
        {
          key,
          resourceType: 'run.worker.correction',
          intent: { runId, localOnly: body.localOnly ?? null },
          apply: () =>
            dispatchWorkerCorrection(
              db,
              runId,
              body.localOnly === undefined ? {} : { localOnly: body.localOnly },
              {
                actor,
                ...(opts.now === undefined ? {} : { now: opts.now }),
                ...(opts.providerDeps === undefined ? {} : { providerDeps: opts.providerDeps }),
                ...(opts.probeDeps === undefined ? {} : { probeDeps: opts.probeDeps }),
                ...(opts.privateDataDir === undefined
                  ? {}
                  : { privateDataDir: opts.privateDataDir }),
                serviceInstance: `service-${String(process.pid)}`,
              },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/worker/correction/cancel -----------------------
  // F5 remediation slice 2: the EXPLICIT recovery path for the run's
  // active worker correction handoff (the operator recovery for a
  // stranded handoff — e.g. the owning process died mid-call; the
  // run-cancel boundary also requests it). The handoff terminalizes
  // 'cancelled' (the late response is never applied at the finalize's
  // claim re-check); a live in-flight call owned by this process is
  // aborted AFTER the transaction commits (the K4 pattern from the
  // review cancel route). The run state is NOT changed. A run without
  // an active handoff is refused (typed 400). SYNCHRONOUS (pure DB
  // work + the post-commit abort).
  server.post<{ Params: { id: string } }>(
    '/api/v1/runs/:id/worker/correction/cancel',
    { preHandler: guard },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      // K4: the in-flight call's abort is deferred to AFTER this
      // mutation COMMITS — an aborted call is not rolled back.
      let handoffTargetId: string | undefined;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.worker.correction.cancel',
          intent: { runId },
          apply: () =>
            withWriteTransaction(db, () => {
              const cancelled = cancelActiveWorkerHandoff(db, runId, {
                actor,
                ...(opts.now === undefined ? {} : { now: opts.now }),
              });
              handoffTargetId = cancelled.id;
              return cancelled;
            }),
        },
        { now: opts.now },
      );
      if (handoffTargetId !== undefined) {
        abortActiveWorkerHandoffController(handoffTargetId);
      }
      return reply.code(200).send({ handoff: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/review ----------------------------------------
  // F5-1 VERIFIED review dispatch — REPLACES the F4.6b caller-supplied
  // review step. The old form (caller-supplied reviewerModel/outcome/
  // findings with no invocation verification) was an unverified path
  // into acceptance (backlog P4; F4 evidence "Known limits"; ADR 0007).
  // This route dispatches ONE service-owned reviewer invocation for the
  // run's current candidate proposal: the service owns the route, the
  // read-only context, the policy/capability gates, and the response
  // validation. ASYNC (the probe + provider call cannot run inside the
  // writer transaction) — the ledger uses the claim-then-apply variant.
  // Old-format bodies are refused (400) by the strict schema.
  // F5-3 slice 3 (dispatch integration): the apply is the outage-chaining
  // wrapper — a RETRYABLE failure of this INITIAL dispatch persists the
  // retry window (the schedule is durable + restart-safe; slice 4's tick
  // consumes it). A duplicate key replays the stored result WITHOUT
  // re-chaining (the ledger runs apply at most once per key).
  server.post<{ Body: { localOnly?: boolean }; Params: { id: string } }>(
    '/api/v1/runs/:id/review',
    {
      // F5-1: the strict body contract is enforced EXPLICITLY here, not
      // left to the schema: in this stack (fastify 5.12.8 / Node 26) a
      // schema with additionalProperties:false STRIPS unknown properties
      // instead of refusing them (verified empirically), which would
      // silently reinterpret the old F4 caller-supplied review form as a
      // dispatch trigger. The old form must be refused (400) — a
      // caller-forged review body is never a valid path (ADR 0007).
      // request.body at preValidation is the PARSED body, before schema
      // processing.
      preValidation: async (request) => {
        // Session FIRST: an anonymous caller gets the typed 401 (the
        // guard contract), never the body-strictness 400.
        await guard(request);
        const body = request.body as unknown;
        if (
          body !== undefined &&
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body)
        ) {
          const unknownKeys = Object.keys(body as Record<string, unknown>).filter(
            (key) => key !== 'localOnly',
          );
          if (unknownKeys.length > 0) {
            throw invalidRunInputError(
              `unsupported review request body: unknown field(s) ${unknownKeys.join(', ')} — ` +
                'the F4 caller-supplied review form is replaced by the F5-1 verified dispatch (body: { localOnly?: boolean })',
            );
          }
        }
      },
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            localOnly: { type: 'boolean' },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      const dispatchInput = body.localOnly === undefined ? {} : { localOnly: body.localOnly };
      const dispatchDeps = {
        actor,
        ...(opts.now === undefined ? {} : { now: opts.now }),
        ...(opts.providerDeps === undefined ? {} : { providerDeps: opts.providerDeps }),
        ...(opts.probeDeps === undefined ? {} : { probeDeps: opts.probeDeps }),
        // F5 remediation slice 2 round 1: the proposed-content store
        // override (tests; production derives it from the database — an
        // in-memory test database has no persistent private directory).
        ...(opts.privateDataDir === undefined ? {} : { privateDataDir: opts.privateDataDir }),
        serviceInstance: `service-${String(process.pid)}`,
      };
      // H1 (slice-3 review round 3): the ORIGINAL operation intent — the
      // same canonical hash the ledger binds the key to. The dispatch
      // bridge persists it (atomically with the claim) so a re-apply
      // after a released/reaped claim recovers the ORIGINAL operation
      // (run + intent + local-only); a changed request CONFLICTS before
      // any old outcome data is returned or work scheduled.
      const dispatchIntentHash = intentHash({ runId, localOnly: body.localOnly ?? null });
      // H2: mark the recovered response as a replay (the first recovery is
      // a freshly claimed ledger row, but it replayed a committed
      // dispatch).
      let recoveredByBridge = false;
      let recoveredLocalOnly: boolean | undefined;
      // The recovered response is marked as a replay (H2) + the original
      // local-only policy is captured for stage 2 (H1). Shared by the
      // direct recovery and the claim-conflict reroute (I2).
      const markReplayed = (result: ReviewDispatchResult, localOnly: boolean): void => {
        recoveredByBridge = true;
        recoveredLocalOnly = localOnly;
        appendEvent(
          db,
          {
            type: 'review.dispatch.replayed',
            actor,
            runId,
            payload: {
              runId,
              invocationId: result.invocation.id,
              ...(key === undefined ? {} : { idempotencyKey: key }),
            },
          },
          opts.now === undefined ? {} : { now: opts.now },
        );
      };
      const outcome = await runIdempotentAsync(
        db,
        {
          key,
          resourceType: 'run.review.dispatch',
          intent: { runId, localOnly: body.localOnly ?? null },
          // F3 (slice-3 review): apply = the DISPATCH only — the outage
          // chaining runs AFTER the ledger (stage 2 below), so a
          // chaining-write failure can never release the idempotency key.
          // G2 (round 2) + H1/H2 (round 3): a re-apply after a
          // released/reaped claim recovers the RECORDED outcome from the
          // dispatch bridge (the key -> invocation association + the
          // original intent, recorded atomically with the claim; the
          // immutable receipt preserved at finalization) — the dispatch
          // NEVER re-transmits for the same key, a changed request
          // CONFLICTS, and a non-terminal invocation under the key is
          // barrier-owned (the F5-1 barrier + slice-4 recovery own the
          // remote outcome — never a blind replay).
          apply: async () => {
            const recovery = recoverRecordedDispatchOutcome(db, key, {
              runId,
              intentHash: dispatchIntentHash,
            });
            if (recovery.kind === 'replayed') {
              markReplayed(recovery.result, recovery.localOnly);
              return recovery.result;
            }
            if (recovery.kind === 'barrier-owned') {
              throw idempotencyInProgressError();
            }
            let result: ReviewDispatchResult;
            try {
              result = await dispatchReviewerReview(
                db,
                runId,
                {
                  ...dispatchInput,
                  ...(key === undefined
                    ? {}
                    : {
                        dispatchBridge: {
                          idempotencyKey: key,
                          intentHash: dispatchIntentHash,
                          localOnly: body.localOnly === true,
                        },
                      }),
                },
                dispatchDeps,
              );
            } catch (error) {
              // I2 (slice-3 review round 4): the claim refused because the
              // bridge key is already owned by a committed outcome (a
              // concurrent same-key completion won the race between this
              // request's recovery read and its atomic claim — the recovery
              // initially saw NO bridge, but the claim saw the winning
              // association). Route the refusal to existing-outcome recovery
              // (or the in-progress result) — never a second invocation.
              if (error instanceof DispatchBridgeConflictError) {
                const retry = recoverRecordedDispatchOutcome(db, key, {
                  runId,
                  intentHash: dispatchIntentHash,
                });
                if (retry.kind === 'replayed') {
                  markReplayed(retry.result, retry.localOnly);
                  return retry.result;
                }
                if (retry.kind === 'barrier-owned') {
                  throw idempotencyInProgressError();
                }
              }
              throw error;
            }
            // H2: preserve the ORIGINAL response as the immutable receipt
            // — written BEFORE the ledger finalizes, so a stale-claim
            // reap + re-apply recovers the exact committed result (the
            // same fields + review identity), never a fabricated reduced
            // object. I2: scoped to the bound invocation; an existing
            // receipt is immutable.
            if (key !== undefined) {
              recordDispatchBridgeOutcome(db, key, result.invocation.id, JSON.stringify(result));
            }
            return result;
          },
        },
        { now: opts.now },
      );
      // F3 stage 2: complete the episode's retry-window chain from the
      // outcome — fresh or replayed, idempotent (a pending schedule keeps
      // ownership; a completed chain is never doubled). H1: the chain
      // binds the ORIGINAL local-only policy (the recovered operation's,
      // from the bridge) — never a changed replay request's.
      completeOutageChainFromOutcome(
        db,
        runId,
        { localOnly: recoveredLocalOnly ?? dispatchInput.localOnly },
        outcome.result,
        dispatchDeps,
      );
      return reply
        .code(200)
        .send({ ...outcome.result, duplicate: outcome.duplicate || recoveredByBridge });
    },
  );

  // --- POST /api/v1/runs/:id/review/cancel ---------------------------------
  // F5-1: cancel the run's active reviewer invocation (operator recovery or
  // explicit user cancellation). Round 3 (P1): the cancellation REQUEST
  // never terminalizes an invocation whose remote settlement is unobserved —
  // 'dispatched' -> 'cancelling' (the single-active barrier holds; a live
  // in-flight request is aborted when this process owns it); 'cancelling' /
  // 'uncertain' -> conflict (the request stands — wait for the owning flow
  // to settle it or take the documented recovery decision below). The run
  // state is NOT changed; a late provider response can never revive a
  // terminal invocation or advance the run. SYNCHRONOUS (pure DB work).
  server.post<{ Params: { id: string } }>(
    '/api/v1/runs/:id/review/cancel',
    { preHandler: guard },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.review.cancel',
          intent: { runId },
          apply: () =>
            cancelActiveReviewerReview(db, runId, {
              actor,
              ...(opts.now === undefined ? {} : { now: opts.now }),
            }),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ invocation: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/review/abandon --------------------------------
  // F5-1 review round 3 (P1) + round 4 (P2): the documented, explicitly
  // authorized recovery decision for an uncertain reviewer invocation. The
  // operator EXPLICITLY accepts that the provider may have completed the
  // request, that the outcome is NEVER applied, and that a fresh invocation
  // may be dispatched. Round 4 (P2): the decision is BOUND to the
  // invocation the operator reviewed (`invocationId` is required and must
  // be the run's CURRENT barrier holder — a stale decision is refused, so a
  // new uncertain invocation is never abandoned without specific
  // authorization for IT; the binding is part of the idempotency intent).
  // The decision is DOCUMENTED: the reason is persisted on the invocation
  // and recorded in the abandoned event with the actor. A run without an
  // uncertain/cancelling invocation is refused (409 — there is nothing to
  // decide). SYNCHRONOUS (pure DB work). Strict body:
  // { reason: string, invocationId: string }.
  server.post<{ Body: { reason: string; invocationId: string }; Params: { id: string } }>(
    '/api/v1/runs/:id/review/abandon',
    {
      // Strict body contract enforced EXPLICITLY (the same fastify/Node
      // stripping hazard as the dispatch route: unknown fields must be
      // refused, not stripped).
      preValidation: async (request) => {
        await guard(request);
        const body = request.body as unknown;
        if (
          body !== undefined &&
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body)
        ) {
          const unknownKeys = Object.keys(body as Record<string, unknown>).filter(
            (key) => key !== 'reason' && key !== 'invocationId',
          );
          if (unknownKeys.length > 0) {
            throw invalidRunInputError(
              `unsupported abandon request body: unknown field(s) ${unknownKeys.join(', ')} — ` +
                'the abandonment decision takes exactly two documented fields ' +
                '(body: { reason: string, invocationId: string })',
            );
          }
        }
      },
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          required: ['reason', 'invocationId'],
          properties: {
            reason: { type: 'string', minLength: 1, maxLength: 2000 },
            invocationId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.review.abandon',
          // Round 4 (P2): the invocation binding is part of the intent —
          // a duplicate key with a changed target is a conflict, never a
          // silent replay against a different invocation.
          intent: { runId, invocationId: request.body.invocationId, reason: request.body.reason },
          apply: () =>
            abandonUncertainReviewerReview(
              db,
              runId,
              { reason: request.body.reason, invocationId: request.body.invocationId },
              { actor, ...(opts.now === undefined ? {} : { now: opts.now }) },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ invocation: outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- GET /api/v1/runs/:id/cycle-cap ---------------------------------------
  // F5-2: the cycle-cap confirmation content for a run paused at the
  // review-cycle cap — the specific findings, the failed and skipped
  // recorded checks, the review limitations, the selected proposal digest
  // and the cycle state (consumed/base/extension/effective budget, the
  // open flow issue, the recorded cycle decisions). `available: false` +
  // `reason` whenever the pause is not a cycle-cap pause. Resource check
  // first (unknown run 404). Read-only (no CSRF/idempotency needed).
  server.get<IdParams>('/api/v1/runs/:id/cycle-cap', { preHandler: guard }, async (request) => {
    const id = parseIdParam(request.params.id);
    const run = getRun(db, id);
    if (run === undefined) {
      throw runNotFoundError(id);
    }
    return getCycleCapOptions(db, id);
  });

  // --- GET /api/v1/runs/:id/fix-cycle/diff ---------------------------------
  // F5-2 review round 1 (P2-3): the bounded, revision-scoped diff the
  // worker handoff delivers WITH the findings ("send the full findings
  // and the relevant diff to the worker through a permitted route"). The
  // session guard is the permitted route; ONLY the bound proposal's own
  // operation paths are delivered (previous-revision and out-of-scope
  // content is never touched). Bounded per side (FIX_DIFF_MAX_SIDE_BYTES)
  // with truncation markers; unavailable sides are marked, never fatal.
  server.get<IdParams>(
    '/api/v1/runs/:id/fix-cycle/diff',
    { preHandler: guard },
    async (request) => {
      const id = parseIdParam(request.params.id);
      const run = getRun(db, id);
      if (run === undefined) {
        throw runNotFoundError(id);
      }
      const context = getFixCycleContext(db, id);
      if (context === undefined) {
        return {
          available: false,
          reason:
            "no fix cycle pending — the run's latest proposal carries no verified changes_requested review, " +
            "or the run's correction loop has ended (a terminal run never delivers private content)",
        };
      }
      const diff = buildProposalDiff(db, context.proposalId);
      return {
        available: true,
        proposalId: context.proposalId,
        proposalDigest: context.proposalDigest,
        reviewId: context.reviewId,
        entries: diff.entries,
        // P2-A: the proposal-level work bound marker (beyond
        // FIX_DIFF_MAX_OPERATIONS the entries are capped).
        entriesTruncated: diff.entriesTruncated,
      };
    },
  );

  // --- POST /api/v1/runs/:id/cycle-decisions --------------------------------
  // F5-2: apply one of the three cycle-cap options (ADR 0008) — an
  // explicit, digest-bound decision (kind 'cycle'): `continue` (a counted
  // bounded extension), `reject` (the proposal is rejected; the run
  // terminates) or `accept-unresolved` (the explicit-consent acceptance
  // of the unresolved outcome — requires a VERIFIED changes_requested
  // review of the current digest; never confers verified provenance).
  // SYNCHRONOUS (pure DB work). The decision is bound to the CURRENT
  // proposal digest + the expected run version (stale → typed 409);
  // duplicate idempotency keys replay, changed intent conflicts.
  server.post<{
    Body: { decision: string; targetDigest: string; expectedRunVersion: number; reason?: string };
    Params: { id: string };
  }>(
    '/api/v1/runs/:id/cycle-decisions',
    {
      // Strict body contract enforced EXPLICITLY (the same fastify/Node
      // stripping hazard as the review/abandon routes: unknown fields
      // must be refused, not stripped — a cycle decision binds explicit
      // intent).
      preValidation: async (request) => {
        await guard(request);
        const body = request.body as unknown;
        if (
          body !== undefined &&
          body !== null &&
          typeof body === 'object' &&
          !Array.isArray(body)
        ) {
          const unknownKeys = Object.keys(body as Record<string, unknown>).filter(
            (key) =>
              key !== 'decision' &&
              key !== 'targetDigest' &&
              key !== 'expectedRunVersion' &&
              key !== 'reason',
          );
          if (unknownKeys.length > 0) {
            throw invalidRunInputError(
              `unsupported cycle-decision request body: unknown field(s) ${unknownKeys.join(', ')} — ` +
                'the cycle decision takes exactly { decision, targetDigest, expectedRunVersion, reason? }',
            );
          }
        }
      },
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          required: ['decision', 'targetDigest', 'expectedRunVersion'] as const,
          properties: {
            decision: { type: 'string', enum: [...CYCLE_DECISIONS] },
            targetDigest: { type: 'string', minLength: 1, maxLength: MAX_DIGEST_LENGTH },
            expectedRunVersion: { type: 'integer', minimum: 0 },
            reason: { type: 'string', maxLength: MAX_REASON_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.cycle-decision',
          // The digest binding + decision + version are part of the
          // intent: a duplicate key with a changed target is a conflict,
          // never a silent replay against a different proposal.
          intent: {
            runId,
            decision: body.decision,
            targetDigest: body.targetDigest,
            expectedRunVersion: body.expectedRunVersion,
            reason: body.reason ?? null,
          },
          apply: () =>
            applyCycleDecision(
              db,
              runId,
              {
                decision: body.decision as CycleDecision,
                targetDigest: body.targetDigest,
                expectedRunVersion: body.expectedRunVersion,
                ...(body.reason === undefined ? {} : { reason: body.reason }),
              },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({
        decision: outcome.result.decision,
        run: outcome.result.run,
        transition: outcome.result.transition,
        duplicate: outcome.duplicate,
      });
    },
  );

  // --- POST /api/v1/runs/:id/acceptance ------------------------------------
  // F4.6b worker acceptance step — the ANALYSIS-ONLY path. A run in
  // awaiting_acceptance whose proposal carries NO file operations is
  // accepted to the terminal `accepted` state (lifecycle: "analysis-only
  // acceptance (no file application)"). Acceptance is bound to the
  // proposal digest (a stale/changed proposal is refused, 409). A proposal
  // that DOES carry file operations is refused (fail closed, 400 — patch
  // application is a separate, larger build). SYNCHRONOUS (pure DB work),
  // so the ledger uses the synchronous variant.
  server.post<{ Body: { proposalDigest: string }; Params: { id: string } }>(
    '/api/v1/runs/:id/acceptance',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          required: ['proposalDigest'],
          properties: {
            proposalDigest: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.acceptance',
          intent: { runId, proposalDigest: body.proposalDigest },
          apply: () =>
            acceptRunProposal(
              db,
              runId,
              { proposalDigest: body.proposalDigest },
              { actor, now: opts.now },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // --- POST /api/v1/runs/:id/apply-intent ----------------------------------
  // F6-1 authorized apply intent (F6-0 baseline §4.1, ADR 0013) — the
  // SOLE intent writer. A run in awaiting_acceptance with a
  // PATCH-BEARING proposal is accepted AND its guarded apply intent is
  // recorded in ONE transaction (decision + intent + per-path journal +
  // causation-chained events), bound to the exact reviewed digest,
  // frozen plan revision, verified review, held reservation and owner.
  // The full three-way preflight runs BEFORE anything is recorded: any
  // conflict is a typed 409 listing ALL conflicts, with no intent, no
  // decision, no state change and no original patch effect. Stale
  // expectedRunVersion, missing reservation, duplicate intent (UNIQUE
  // (run_id, proposal_digest)) and unresolved evidence are typed 409s.
  // Idempotency-Key is REQUIRED (invalidIdempotencyKeyError otherwise);
  // a repeated key with identical intent returns the recorded result
  // without starting another operation; a different intent hash gets
  // idempotencyConflictError. SYNCHRONOUS (pure DB work), so the ledger
  // uses the synchronous variant — stale-claim reclamation is never a
  // safety net here (baseline §4.4).
  server.post<{
    Body: { proposalDigest: string; expectedRunVersion: number };
    Params: { id: string };
  }>(
    '/api/v1/runs/:id/apply-intent',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          required: ['proposalDigest', 'expectedRunVersion'],
          properties: {
            proposalDigest: { type: 'string', minLength: 1 },
            expectedRunVersion: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      // Resource check first: an unknown run 404s before anything else.
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      const body = request.body;
      const outcome = runIdempotent(
        db,
        {
          key,
          resourceType: 'run.apply-intent',
          intent: {
            runId,
            proposalDigest: body.proposalDigest,
            expectedRunVersion: body.expectedRunVersion,
          },
          apply: () =>
            requestApplicationIntent(
              db,
              {
                runId,
                proposalDigest: body.proposalDigest,
                expectedRunVersion: body.expectedRunVersion,
              },
              {
                actor,
                now: opts.now,
                ...backendDeps(),
              },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );

  // P06 D1d: capability block (backend registry only; probes never authorize).
  server.get('/api/v1/runs/application-support', { preHandler: guard }, async (_request, reply) => {
    return reply.code(200).send(assessApplicationSupport(backendDeps()));
  });
  server.get<{ Params: { id: string } }>(
    '/api/v1/operations/:id/journal',
    { preHandler: guard },
    async (request, reply) => {
      try {
        return reply.code(200).send(getOperationJournal(db, decodeURIComponent(request.params.id)));
      } catch (error) {
        return reply.code(404).send({ error: (error as Error).message });
      }
    },
  );
  server.post<{ Params: { id: string } }>(
    '/api/v1/operations/:id/apply',
    { preHandler: guard },
    async (request, reply) => {
      assertCsrf(request);
      return reply.code(200).send(
        executeApplication(db, decodeURIComponent(request.params.id), {
          ...backendDeps(),
        }),
      );
    },
  );
  server.post<{ Params: { id: string } }>(
    '/api/v1/operations/:id/rollback',
    { preHandler: guard },
    async (request, reply) => {
      assertCsrf(request);
      return reply.code(200).send(
        recoverApplication(db, decodeURIComponent(request.params.id), {
          ...backendDeps(),
        }),
      );
    },
  );

  // --- POST /api/v1/runs/:id/commands/:commandId/execute -------------------
  // F4.6a post-grant execution: run an approved command through the gate in
  // the run's materialized workspace. ASYNC (a process launch cannot run
  // inside the writer transaction). Contained mode FAILS CLOSED without a
  // verified containment adapter (the production default this milestone);
  // unrestricted execution requires an explicit opt-in + acknowledgment.
  server.post<{
    Body: { unrestricted?: boolean; riskAcknowledgment?: string };
    Params: { id: string; commandId: string };
  }>(
    '/api/v1/runs/:id/commands/:commandId/execute',
    {
      preHandler: guard,
      schema: {
        body: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            unrestricted: { type: 'boolean' },
            riskAcknowledgment: { type: 'string', minLength: 1, maxLength: MAX_REASON_LENGTH },
          },
        },
      },
    },
    async (request, reply: FastifyReply) => {
      assertCsrf(request);
      const key = idempotencyKeyHeader(request);
      const actor = actorFor(request);
      const runId = parseIdParam(request.params.id);
      const commandId = request.params.commandId;
      const existing = getRun(db, runId);
      if (existing === undefined) {
        throw runNotFoundError(runId);
      }
      // P03 attempt-4: a release-bound run may only execute through its
      // live reservation (same gate as the worker command/proposal steps).
      if (isWorkerStepBound(db, runId) && validateWorkerStepReservation(db, runId) === null) {
        throw new RunError(
          409,
          `command execution for run ${String(runId)} has no released reservation`,
        );
      }
      const body = request.body;
      const outcome = await runIdempotentAsync(
        db,
        {
          key,
          resourceType: 'run.command.execute',
          intent: {
            runId,
            commandId,
            unrestricted: body.unrestricted ?? null,
            riskAcknowledgment: body.riskAcknowledgment ?? null,
          },
          apply: () =>
            executeRunCommand(
              db,
              runId,
              commandId,
              {
                ...(body.unrestricted === undefined ? {} : { unrestricted: body.unrestricted }),
                ...(body.riskAcknowledgment === undefined
                  ? {}
                  : { riskAcknowledgment: body.riskAcknowledgment }),
              },
              {
                workspaceRoot: opts.workspaceRoot ?? defaultRunWorkspaceRoot(),
                actor,
                now: opts.now,
              },
            ),
        },
        { now: opts.now },
      );
      return reply.code(200).send({ ...outcome.result, duplicate: outcome.duplicate });
    },
  );
}
