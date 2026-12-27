/**
 * P03 worker-proposal materialization (attempt-4, review finding 0).
 *
 * When a released run's command walk is exhausted, the worker must
 * submit a proposal built from REAL, server-recorded output — never
 * an empty patch. This module derives that output from the frozen,
 * approved plan revision:
 *
 * - Write-kind steps (`files` / `folder` / `operation`) become
 *   recorded INTENT file operations (recordOperationIntent +
 *   recordOperationPaths, bound to the plan revision and the exact
 *   release/step that authorized them). The proposal aggregates
 *   exactly those intents.
 * - A plan with no write changes submits a persisted analysis result
 *   derived from the approved plan itself (goal, steps, checks) —
 *   the analysis-only path, with no fabricated worker output.
 *
 * Absent output (no frozen revision) fails closed via the caller's
 * submitRunProposal validation; nothing is invented. A successful
 * proposal settles the release's worker-step reservation so later
 * resume/execute calls refuse it as no longer live.
 */
import type { AppDatabase } from '../db/database.js';
import { getRun, listPlanRevisions, type RunDeps } from '../runs/store.js';
import { runNotFoundError } from '../runs/errors.js';
import { WRITE_KINDS, type WriteChangeOperation } from '../runs/plan-schema.js';
import { recordOperationIntent, recordOperationPaths } from '../workspace/operations.js';
import { submitRunProposal } from '../commands/orchestration.js';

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
  const revisions = listPlanRevisions(app, input.runId).filter((r) => r.frozen);
  const current = revisions.at(-1);
  if (current === undefined) {
    // No approved plan: submitRunProposal refuses (fail closed).
    return submitRunProposal(app, input.runId, {}, deps);
  }
  const changes = current.steps
    .filter((step) => (WRITE_KINDS as readonly string[]).includes(step.kind))
    .flatMap((step) => step.changes);
  if (changes.length === 0) {
    const result = submitRunProposal(
      app,
      input.runId,
      {
        analysisResult: {
          source: 'approved-plan',
          goal: current.goal,
          planRevision: current.revision,
          steps: current.steps.map((step) => ({
            kind: step.kind,
            reason: step.reason,
            checks: step.checks,
          })),
        },
      },
      deps,
    );
    settle();
    return result;
  }
  const run = getRun(app, input.runId);
  if (run === undefined) {
    throw runNotFoundError(input.runId);
  }
  // Idempotency: the resume-step ledger normally prevents a re-run,
  // but a second materialization must not duplicate an intent that
  // is already recorded for this change.
  const existingByKey = new Map<string, string>();
  for (const row of app
    .statement<{ kind: string; rel_path: string; id: string }>(
      `SELECT o.kind AS kind, p.rel_path AS rel_path, o.id AS id FROM operations o
       JOIN operation_paths p ON p.operation_id = o.id
       WHERE o.run_id = ? AND o.status = 'intent' AND o.plan_revision_id = ?`,
    )
    .all(input.runId, current.id)) {
    existingByKey.set(`${row.kind}:${row.rel_path}`, row.id);
  }
  const operationIds: string[] = [];
  for (const change of changes) {
    const kind = KIND_BY_OPERATION[change.operation];
    const relPath = change.destination ?? change.path;
    const existingId = existingByKey.get(`${kind}:${relPath}`);
    if (existingId !== undefined) {
      operationIds.push(existingId);
      continue;
    }
    const intent = recordOperationIntent(
      app,
      {
        kind,
        runId: input.runId,
        projectId: run.projectId,
        planRevisionId: current.id,
        authorizedInputIdentity: {
          kind: 'p03-release',
          flow: 'p03-release',
          releaseId: input.releaseId,
          stepId: input.stepId,
          planRevision: current.revision,
          change,
        },
      },
      { now: deps.now },
    );
    recordOperationPaths(app, intent.id, [{ relPath }]);
    operationIds.push(intent.id);
    existingByKey.set(`${kind}:${relPath}`, intent.id);
  }
  const result = submitRunProposal(app, input.runId, { operationIds }, deps);
  settle();
  return result;
}
