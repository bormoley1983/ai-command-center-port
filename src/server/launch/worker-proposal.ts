/**
 * P03 worker-proposal materialization.
 *
 * When a released run's command walk is exhausted, the worker must
 * submit a proposal built from genuine, server-recorded worker
 * output — never an empty patch and never plan text copied forward
 * as if it were output. The caller supplies `workerOutput`, bound
 * to the frozen, approved plan revision:
 *
 * - Write plans: `workerOutput.changes` (each must exactly match a
 *   change in the frozen plan, otherwise the step is refused) become
 *   recorded INTENT file operations (recordOperationIntent +
 *   recordOperationPaths, bound to the plan revision and the exact
 *   release/step that authorized them). Moves record BOTH source
 *   and destination paths. Reuse is keyed by the complete change
 *   identity plus release, step and revision, and only against
 *   unconsumed (`intent`) operations; a conflicting target for the
 *   same kind+destination is refused.
 * - Analysis-only plans: `workerOutput.analysis` is persisted
 *   verbatim, bound to the frozen revision, release and step.
 *
 * Missing worker output fails closed. A successful proposal
 * settles the release's worker-step reservation.
 */
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { listPlanRevisions, type RunDeps } from '../runs/store.js';
import { RunError } from '../runs/errors.js';
import { WRITE_KINDS, type WriteChange, type WriteChangeOperation } from '../runs/plan-schema.js';
import { recordOperationIntent, recordOperationPaths } from '../workspace/operations.js';
import { submitRunProposal } from '../commands/orchestration.js';
import { getRelease } from './release.js';
import type { WorkerOutput } from './worker-execution.js';

const KIND_BY_OPERATION: Record<WriteChangeOperation, string> = {
  edit: 'file_edit',
  create: 'file_create',
  delete: 'file_delete',
  move: 'file_move',
};

export interface WorkerProposalInput {
  runId: number;
  releaseId: number;
  stepId: string;
  /** Service-owned evidence gathered by the server itself (read-only
   * inspection of the frozen read scope). Never caller-authored:
   * release-bound routes reject browser-supplied output outright. */
  serviceEvidence?: {
    source: 'service-owned';
    observedAt: string;
    inspectedPaths: string[];
    stepDigests: string[];
    /** File-content hashes actually read through a descriptor. */
    contentDigests?: string[];
    /** Service-derived findings bound to content digests. */
    findings?: { path: string; digest: string }[];
    /** Frozen plan revision the evidence was gathered against. */
    planRevision?: number;
    /** Release the evidence was gathered for. */
    releaseId?: number;
    /** Worker step the evidence was gathered for. */
    stepId?: string;
    /** True when at least one inspected path was actually read
     *  and hashed (not a missing/oversize/escape marker). */
    contentOk?: boolean;
  };
  /** Goal-specific output produced by the worker role. Required. */
  workerOutput?: WorkerOutput;
  /**
   * Inner idempotency receipt to finalize INSIDE this transaction
   * (review 3e7a9c14 finding 2): after submission and settlement,
   * match the pending key, resource and intent before publishing a result.
   * A crash cannot leave a committed proposal with a pending receipt.
   */
  innerReceiptKey?: string;
  /** Persisted with the finalized inner receipt (see above). */
  innerClaimBinding?: Record<string, unknown>;
}

export function materializeWorkerProposal(
  app: AppDatabase,
  input: WorkerProposalInput,
  deps: RunDeps,
): ReturnType<typeof submitRunProposal> {
  const settle = (): void => {
    app
      .statement(
        "UPDATE worker_step_reservations SET state = 'settled' WHERE run_id = ? AND release_id = ? AND state = 'reserved'",
      )
      .run(input.runId, input.releaseId);
  };
  // Finalize the inner receipt in the SAME write transaction as
  // submission + settlement. The update must affect exactly one
  // pending placeholder; a missing/foreign row rolls everything
  // back instead of leaving a proposal without a durable receipt.
  const finalizeInnerReceipt = (result: ReturnType<typeof submitRunProposal>): void => {
    if (input.innerReceiptKey === undefined) {
      return;
    }
    const binding = input.innerClaimBinding;
    if (typeof binding?.intentHash !== 'string' || !binding.intentHash) {
      throw new RunError(409, 'worker proposal receipt has no bound intent');
    }
    const stored = { ...result, claimBinding: binding };
    const outcome = app
      .statement(
        `UPDATE idempotency_keys SET result = ?
       WHERE key = ? AND result = '__idempotency_pending__'
         AND resource_type = 'run.worker.proposal' AND intent_hash = ?`,
      )
      .run(JSON.stringify(stored), input.innerReceiptKey, binding.intentHash);
    if (outcome.changes !== 1) {
      throw new RunError(
        409,
        `worker proposal for run ${String(input.runId)} could not finalize its receipt; rolled back`,
      );
    }
  };
  const revisions = listPlanRevisions(app, input.runId).filter((r) => r.frozen);
  const current = revisions.at(-1);
  if (current === undefined) {
    return submitRunProposal(app, input.runId, {}, deps);
  }
  // Evidence is bound to THIS revision and release: a release for an
  // older revision, or evidence gathered against a different frozen
  // revision, must never materialize a proposal for this step.
  const release = getRelease(app, input.releaseId);
  // When a release row exists it must be for this revision; unit-level
  // callers may exercise the proposal shape without a release row.
  if (release !== null && release.planRevision !== current.revision) {
    throw new RunError(
      409,
      `worker proposal for run ${String(input.runId)} has no release for frozen plan revision ${String(current.revision)}`,
    );
  }
  const evidence = input.serviceEvidence;
  if (evidence?.planRevision !== undefined && evidence.planRevision !== current.revision) {
    throw new RunError(
      409,
      `service-owned evidence for run ${String(input.runId)} is not bound to frozen plan revision ${String(current.revision)}`,
    );
  }
  if (
    evidence !== undefined &&
    ((evidence.releaseId !== undefined && evidence.releaseId !== input.releaseId) ||
      (evidence.stepId !== undefined && evidence.stepId !== input.stepId))
  ) {
    throw new RunError(
      409,
      `service-owned evidence for run ${String(input.runId)} is not bound to release ${String(input.releaseId)} step ${input.stepId}`,
    );
  }
  if (
    evidence !== undefined &&
    (evidence.findings ?? []).some((f) => {
      const idx = (evidence.inspectedPaths ?? []).indexOf(f.path);
      const duplicate = (evidence.inspectedPaths ?? []).indexOf(f.path, idx + 1) !== -1;
      return idx === -1 || duplicate || (evidence.contentDigests ?? [])[idx] !== f.digest;
    })
  ) {
    throw new RunError(
      409,
      `service-owned evidence for run ${String(input.runId)} has findings outside the inspected content`,
    );
  }
  const frozenChanges = current.steps
    .filter((step) => (WRITE_KINDS as readonly string[]).includes(step.kind))
    .flatMap((step) => step.changes);
  // Goal-addressing: service evidence must actually cover the
  // frozen steps' declared check files (when any are declared)
  // and, for write plans, every non-create source path. A bare
  // set of auto-paired hashes for unrelated readable files must
  // not mint a proposal or intents.
  const checkFiles = current.steps.flatMap((step) => step.checkFiles ?? []);
  const evidenceAddressesPlan = (evidence: NonNullable<typeof input.serviceEvidence>): boolean => {
    const found = new Set((evidence.findings ?? []).map((f) => f.path));
    if (checkFiles.some((path) => !found.has(path))) {
      return false;
    }
    return frozenChanges.every((change) => change.operation === 'create' || found.has(change.path));
  };
  // Worker output is required for every proposal: service-owned
  // evidence alone (auto-gathered hashes) is not work performed.
  // Re-validate here so a direct caller cannot bypass executeWorkerStep.
  const workerOutput = input.workerOutput;
  if (
    workerOutput === undefined ||
    typeof workerOutput.summary !== 'string' ||
    workerOutput.summary.trim() === '' ||
    (frozenChanges.length === 0 &&
      (typeof workerOutput.analysis !== 'string' || workerOutput.analysis.trim() === '')) ||
    (frozenChanges.length > 0 && (workerOutput.changes?.length ?? 0) === 0) ||
    // Complete canonical change-set equality (multiset): omitted or
    // duplicate-masked changes are refused; reordered complete sets pass.
    ((): boolean => {
      const key = (c: { operation: string; path: string; destination?: string | null }): string =>
        JSON.stringify([c.operation, c.path, c.destination ?? null]);
      const remaining = new Map<string, number>();
      for (const frozen of frozenChanges) {
        remaining.set(key(frozen), (remaining.get(key(frozen)) ?? 0) + 1);
      }
      for (const change of workerOutput.changes ?? []) {
        const left = remaining.get(key(change)) ?? 0;
        if (left === 0) {
          return true;
        }
        remaining.set(key(change), left - 1);
      }
      return [...remaining.values()].some((n) => n !== 0);
    })() ||
    (workerOutput.findings ?? []).some((f) => {
      const idx = (evidence?.inspectedPaths ?? []).indexOf(f.path);
      return idx === -1 || (evidence?.contentDigests ?? [])[idx] !== f.digest;
    })
  ) {
    throw new RunError(
      409,
      `worker proposal for run ${String(input.runId)} requires goal-specific worker output validated against the frozen plan`,
    );
  }
  if (frozenChanges.length === 0) {
    // Analysis-only work requires service-owned evidence gathered
    // by the server at resume time; absent evidence holds the step
    // instead of persisting caller-authored text.
    if (input.serviceEvidence === undefined) {
      throw new RunError(409, `service-owned evidence for run ${String(input.runId)} is missing`);
    }
    const analysisEvidence = input.serviceEvidence;
    // An analysis result must be backed by at least one actually
    // read file when the frozen plan declared inspected paths:
    // all-marker evidence (missing/oversize/escape) is not a
    // verified inspection and must not become a proposal.
    // An analysis result must be backed by at least one actually
    // read file: empty inspection or all-marker evidence is not a
    // verified inspection and must not become a proposal.
    if (
      input.serviceEvidence.inspectedPaths.length === 0 ||
      input.serviceEvidence.contentOk !== true ||
      (input.serviceEvidence.contentDigests?.length ?? 0) === 0 ||
      (input.serviceEvidence.findings?.length ?? 0) === 0 ||
      !input.serviceEvidence.findings!.every(
        (f) => Array.isArray(current.readScope) && current.readScope.includes(f.path),
      ) ||
      !evidenceAddressesPlan(input.serviceEvidence)
    ) {
      throw new RunError(
        409,
        `service-owned evidence for run ${String(input.runId)} read no inspected files`,
      );
    }
    return withWriteTransaction(app, (): ReturnType<typeof submitRunProposal> => {
      const result = submitRunProposal(
        app,
        input.runId,
        {
          analysisResult: {
            source: 'service-owned',
            evidence: analysisEvidence,
            findings: workerOutput.findings ?? analysisEvidence.findings ?? [],
            workerOutput,
            goal: current.goal,
            planRevision: current.revision,
            releaseId: input.releaseId,
            stepId: input.stepId,
          },
        },
        deps,
      );
      settle();
      finalizeInnerReceipt(result);
      return result;
    });
  }
  // Write plans require service-owned evidence gathered at
  // resume time, bound to this frozen revision, release, and
  // step; plan digests alone must not mint intents, and absent
  // evidence is refused outright.
  if (
    input.serviceEvidence?.contentOk !== true ||
    (input.serviceEvidence.contentDigests?.length ?? 0) === 0 ||
    (input.serviceEvidence.inspectedPaths?.length ?? 0) === 0 ||
    (input.serviceEvidence.findings?.length ?? 0) === 0 ||
    !input.serviceEvidence.findings?.every(
      (f) => Array.isArray(current.readScope) && current.readScope.includes(f.path),
    ) ||
    !evidenceAddressesPlan(input.serviceEvidence)
  ) {
    throw new RunError(
      409,
      `service-owned evidence for run ${String(input.runId)} read no inspected files`,
    );
  }
  // Write plans: the server records intents bound to the frozen
  // plan itself (never caller-authored changes). Canonicalize on
  // the validated fields only, so reordered object keys compare
  // equal, then dedupe + conflict-check ALL entries before
  // creating any intent (no partial writes).
  const canonicalize = (change: WriteChange): WriteChange => {
    if (KIND_BY_OPERATION[change.operation] === undefined) {
      throw new RunError(409, `worker output change for run ${String(input.runId)} is malformed`);
    }
    const canonical: WriteChange = { operation: change.operation, path: change.path };
    if (change.destination !== undefined) {
      canonical.destination = change.destination;
    }
    return canonical;
  };
  const supplied = workerOutput.changes!.map(canonicalize);
  const uniqueChanges: WriteChange[] = [];
  const seen = new Set<string>();
  const destinationOwners = new Map<string, string>();
  for (const change of supplied) {
    const fingerprint = JSON.stringify(change);
    if (seen.has(fingerprint)) {
      continue;
    }
    seen.add(fingerprint);
    const kind = KIND_BY_OPERATION[change.operation];
    const destKey = `${kind}:${change.destination ?? change.path}`;
    if (destinationOwners.has(destKey) && destinationOwners.get(destKey) !== fingerprint) {
      throw new RunError(
        409,
        `conflicting worker output target ${change.destination ?? change.path} for run ${String(input.runId)}`,
      );
    }
    destinationOwners.set(destKey, fingerprint);
    uniqueChanges.push(change);
  }
  // Atomic submission: intents, paths, proposal assembly, and
  // settlement commit or roll back together (submitRunProposal
  // nests inside this transaction and rechecks command
  // completion). A failure after the first intent leaves no
  // orphan intents blocking the reservation.
  return withWriteTransaction(app, (): ReturnType<typeof submitRunProposal> => {
    const operationIds: string[] = [];
    for (const change of uniqueChanges) {
      const kind = KIND_BY_OPERATION[change.operation];
      const intent = recordOperationIntent(
        app,
        {
          kind,
          runId: input.runId,
          projectId: app
            .statement<{ project_id: number }>('SELECT project_id FROM runs WHERE id = ?')
            .get(input.runId)!.project_id,
          planRevisionId: current.id,
          authorizedInputIdentity: {
            kind: 'p03-release',
            flow: 'p03-release',
            releaseId: input.releaseId,
            stepId: input.stepId,
            planRevision: current.revision,
            change,
            workerSummary: workerOutput.summary,
          },
        },
        { now: deps.now },
      );
      const paths = [{ relPath: change.path }];
      if (
        change.destination !== undefined &&
        change.destination !== null &&
        change.destination !== change.path
      ) {
        paths.push({ relPath: change.destination });
      }
      recordOperationPaths(app, intent.id, paths);
      operationIds.push(intent.id);
    }
    const result = submitRunProposal(app, input.runId, { operationIds }, deps);
    settle();
    finalizeInnerReceipt(result);
    return result;
  });
}
