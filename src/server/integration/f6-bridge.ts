import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { storeProposedContent, type ContentStoreOptions } from '../workspace/content-store.js';
import { applyOperation, type ApplyBackend } from '../workspace/apply.js';
import {
  recordApplyPlan,
  recordOperationIntent,
  recordOperationPaths,
} from '../workspace/operations.js';
import { assertStillAuthorized, getAggregate } from './store.js';

/**
 * F6 routing bridge (attempt-18): convert an accepted integration
 * aggregate into an F6 operation plan and apply it through the F6
 * guarded engine (applyOperation). Production apply goes through
 * this bridge; the legacy IntegrationFs applyAggregate is deprecated
 * for production use.
 *
 * Guards: revalidates M1-5 authority (assertStillAuthorized), binds
 * the aggregate's persisted projectId to the requested project,
 * creates the operation through F6's recordOperationIntent (run /
 * project validation), stages postimages through the content store,
 * and records before identities from the live file — including
 * deletion postimages as F6 delete operations.
 */

export interface F6BridgeOptions {
  runId: number;
  projectId: number;
  contentOptions?: ContentStoreOptions;
}

function liveBeforeIdentity(abs: string): string {
  try {
    const st = lstatSync(abs);
    if (st.isFile()) {
      return JSON.stringify({
        kind: 'file',
        size: st.size,
        mode: st.mode,
        nlink: st.nlink,
        executable: (st.mode & 0o111) !== 0,
        digest: createHash('sha256').update(readFileSync(abs)).digest('hex'),
      });
    }
    return JSON.stringify({ kind: 'absent' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return JSON.stringify({ kind: 'absent' });
    }
    throw e; // only a proven absence may be recorded; other I/O errors refuse
  }
}

export function createAggregateF6Plan(
  app: AppDatabase,
  aggregateId: string,
  options: F6BridgeOptions,
): string {
  const agg = getAggregate(app, aggregateId);
  if (agg.status !== 'accepted') {
    throw new Error(
      `aggregate ${aggregateId} must be accepted before F6 planning (status ${agg.status})`,
    );
  }
  if (agg.projectId === undefined || agg.projectId === null) {
    throw new Error(`aggregate ${aggregateId} has no bound projectId`);
  }
  if (agg.projectId !== options.projectId) {
    throw new Error(
      `aggregate ${aggregateId} is bound to project ${agg.projectId}, not project ${options.projectId}`,
    );
  }
  assertStillAuthorized(app, agg);
  const project = app
    .prepare('SELECT root_path AS rootPath FROM projects WHERE id = ?')
    .get(options.projectId) as { rootPath: string } | undefined;
  if (!project) {
    throw new Error(`project ${options.projectId} not found`);
  }
  const postimages = agg.postimages as Record<string, string | null>;
  const preimages = agg.preimages as Record<string, string | null>;
  const paths: Array<{
    relPath: string;
    beforeIdentity: string;
    operationType: string;
    expectedPostimageDigest: string | null;
  }> = [];
  // Deletions are represented by a path present in preimages but
  // absent (or null) in postimages — carry them as delete operations.
  const relPaths = new Set([...Object.keys(preimages), ...Object.keys(postimages)]);
  for (const relPath of relPaths) {
    const postimage = postimages[relPath];
    const abs = join(project.rootPath, relPath);
    const beforeIdentity = liveBeforeIdentity(abs);
    // Enforce the approved preimage against the live file at plan time:
    // a changed original refuses here (re-review flow), never planned over.
    const preimage = preimages[relPath] ?? null;
    const isAbsent = beforeIdentity === JSON.stringify({ kind: 'absent' });
    if (preimage === null) {
      if (!isAbsent) {
        throw new Error(
          `aggregate ${aggregateId} preflight refused: ${relPath} is expected absent but a live file exists`,
        );
      }
    } else {
      if (isAbsent) {
        throw new Error(
          `aggregate ${aggregateId} preflight refused: ${relPath} is expected to contain the approved preimage but is absent`,
        );
      }
      const live = JSON.parse(beforeIdentity) as { digest?: string };
      if (live.digest !== createHash('sha256').update(preimage).digest('hex')) {
        throw new Error(
          `aggregate ${aggregateId} preflight refused: ${relPath} does not match the approved preimage`,
        );
      }
    }
    if (postimage === undefined || postimage === null) {
      paths.push({
        relPath,
        beforeIdentity,
        operationType: 'delete',
        expectedPostimageDigest: null,
      });
      continue;
    }
    const staged = storeProposedContent(app, postimage, options.contentOptions ?? {});
    paths.push({
      relPath,
      beforeIdentity,
      operationType: beforeIdentity.includes('"absent"') ? 'create' : 'edit',
      expectedPostimageDigest: staged.digest,
    });
  }
  // Durable preflight evidence: the three-way comparison (approved
  // preimage vs live identity vs staged postimage) for every path,
  // persisted on the operation itself via recordOperationIntent.
  const preflightResult = {
    kind: 'm1-5-aggregate-preflight',
    aggregateId: agg.id,
    digest: agg.digest,
    paths: paths.map((p) => ({
      relPath: p.relPath,
      preimage: preimages[p.relPath] ?? null,
      beforeIdentity: p.beforeIdentity,
      operationType: p.operationType,
      expectedPostimageDigest: p.expectedPostimageDigest,
    })),
  };
  // Bind to the acceptance decision created inside acceptAggregate by
  // the authenticated accepting actor — never mint one here.
  if (!agg.decisionId) {
    throw new Error(
      `aggregate ${aggregateId} has no acceptance decision; re-accept with an authenticated actor`,
    );
  }
  const intent = recordOperationIntent(app, {
    kind: 'file_apply',
    runId: options.runId,
    projectId: options.projectId,
    proposalDigest: agg.digest,
    decisionId: agg.decisionId,
    preflightResult,
  });
  // Register paths through the F6 path API so content-store reference
  // fences and claim release apply.
  recordOperationPaths(
    app,
    intent.id,
    paths.map((p) => ({
      relPath: p.relPath,
      beforeIdentity: JSON.parse(p.beforeIdentity) as Record<string, unknown>,
      afterIdentity:
        p.operationType === 'delete'
          ? { kind: 'absent' }
          : { kind: 'file', digest: p.expectedPostimageDigest },
    })),
    options.contentOptions ?? {},
  );
  recordApplyPlan(
    app,
    intent.id,
    paths.map((p, i) => ({
      relPath: p.relPath,
      operationType: p.operationType,
      orderIndex: i,
      expectedPostimageDigest: p.expectedPostimageDigest,
    })),
  );
  return intent.id;
}

/** Crash recovery for the F6/aggregate boundary: an F6 operation
 *  can complete without the aggregate transition if the process dies
 *  between the two. This reconciles completed bridge operations whose
 *  aggregate is still 'accepted' to 'applied'. Call it at startup. */
export function reconcileF6AppliedAggregates(app: AppDatabase): number {
  const rows = app
    .prepare(
      `SELECT id, proposal_digest, decision_id, project_id, preflight_result FROM operations WHERE status = 'completed' AND preflight_result LIKE '%m1-5-aggregate-preflight%'`,
    )
    .all() as Array<{
    id: string;
    proposal_digest: string | null;
    decision_id: string | null;
    project_id: number;
    preflight_result: string;
  }>;
  let reconciled = 0;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.preflight_result) as { kind?: string; aggregateId?: string };
      const agg = getAggregate(app, parsed.aggregateId ?? '');
      if (parsed.kind !== 'm1-5-aggregate-preflight' || !parsed.aggregateId) {
        continue;
      }
      if (agg.digest !== row.proposal_digest) {
        continue;
      }
      if (agg.decisionId === null || agg.decisionId !== row.decision_id) {
        continue;
      }
      if (agg.projectId !== undefined && agg.projectId !== row.project_id) {
        continue;
      }
      if (parsed.kind !== 'm1-5-aggregate-preflight' || !parsed.aggregateId) {
        continue;
      }
      const res = app
        .prepare(
          "UPDATE integration_aggregates SET status = 'applied', updated_at = ? WHERE id = ? AND status = 'accepted'",
        )
        .run(new Date().toISOString(), parsed.aggregateId);
      if ((res as unknown as { changes?: number }).changes === 1) {
        reconciled++;
      }
    } catch {
      /* malformed preflight evidence: leave untouched */
    }
  }
  return reconciled;
}

/** Apply a previously planned operation: revalidates authority and
 *  live identities, then applies through F6 applyOperation. Split
 *  from applyAggregateViaF6 so the plan-then-apply TOCTOU window is
 *  explicit and testable. */
export function applyPlannedAggregate(
  app: AppDatabase,
  aggregateId: string,
  operationId: string,
  options: F6BridgeOptions & { backend: ApplyBackend },
): string {
  // Only an intent proven to belong to THIS aggregate may be
  // compensated; a foreign operation must never be deleted.
  let boundToAggregate = false;
  const refuse = (message: string): never => {
    // Compensate the just-planned intent so a post-plan refusal does
    // not strand the aggregate on the UNIQUE (run_id, proposal_digest)
    // constraint and block retries. Only pre-mutation intents are
    // removed; paths of an already-started operation are left alone.
    if (boundToAggregate) {
      try {
        const row = app.prepare('SELECT status FROM operations WHERE id = ?').get(operationId) as
          { status?: string } | undefined;
        if (row?.status === 'intent') {
          app.prepare('DELETE FROM operation_paths WHERE operation_id = ?').run(operationId);
          app.prepare("DELETE FROM operations WHERE id = ? AND status = 'intent'").run(operationId);
        }
      } catch {
        /* compensation is best-effort; the refusal still stands */
      }
    }
    throw new Error(message);
  };
  // Bind the operation to this aggregate before trusting it: digest,
  // acceptance decision, project, and preflight evidence must all
  // match, so a foreign operationId cannot be applied against it.
  const boundOp = app
    .prepare(
      'SELECT proposal_digest, decision_id, project_id, preflight_result, status FROM operations WHERE id = ?',
    )
    .get(operationId) as
    | {
        proposal_digest: string | null;
        decision_id: string | null;
        project_id: number;
        preflight_result: string | null;
        status: string;
      }
    | undefined;
  if (!boundOp) {
    refuse(`operation ${operationId} not found`);
  }
  let preflightAggregate: string | null = null;
  try {
    preflightAggregate =
      (JSON.parse(boundOp!.preflight_result ?? '{}') as { aggregateId?: string }).aggregateId ??
      null;
  } catch {
    /* malformed evidence refuses below */
  }
  if (
    preflightAggregate !== aggregateId ||
    boundOp!.proposal_digest !== getAggregate(app, aggregateId).digest ||
    boundOp!.decision_id !== getAggregate(app, aggregateId).decisionId ||
    boundOp!.project_id !== options.projectId
  ) {
    refuse(`operation ${operationId} is not bound to aggregate ${aggregateId}`);
  }
  boundToAggregate = true;
  // Revalidate authority immediately before mutation: a revocation or
  // evidence change between plan and apply must refuse, not write.
  const current = getAggregate(app, aggregateId);
  if (current.status !== 'accepted') {
    refuse(`aggregate ${aggregateId} is no longer accepted (status ${current.status})`);
  }
  try {
    assertStillAuthorized(app, current);
  } catch (e) {
    refuse((e as Error).message);
  }
  const decision = current.decisionId
    ? app.prepare('SELECT id FROM run_decisions WHERE id = ?').get(current.decisionId)
    : undefined;
  if (!decision) {
    refuse(`aggregate ${aggregateId} acceptance decision no longer exists`);
  }
  const planned = app
    .prepare('SELECT rel_path, before_identity FROM operation_paths WHERE operation_id = ?')
    .all(operationId) as Array<{ rel_path: string; before_identity: string }>;
  const project = app
    .prepare('SELECT root_path AS rootPath FROM projects WHERE id = ?')
    .get(options.projectId) as { rootPath: string } | undefined;
  if (!project) {
    refuse(`project ${options.projectId} not found`);
  }
  for (const p of planned) {
    if (liveBeforeIdentity(join(project!.rootPath, p.rel_path)) !== p.before_identity) {
      refuse(`live identity for ${p.rel_path} changed since planning; refusing to apply`);
    }
  }
  // Durable hold: fences the window between revalidation and F6
  // mutation. A second apply for this operation (or project) that
  // finds a live hold refuses instead of interleaving.
  const held = app
    .prepare(
      'INSERT OR IGNORE INTO integration_apply_holds (operation_id, project_id, acquired_at) VALUES (?, ?, ?)',
    )
    .run(operationId, options.projectId, new Date().toISOString());
  if ((held as unknown as { changes?: number }).changes !== 1) {
    throw new Error(
      `apply hold for operation ${operationId} is already held by a concurrent apply`,
    );
  }
  try {
    applyOperation(app, operationId, {
      backend: options.backend,
      contentOptions: options.contentOptions ?? {},
    });
  } finally {
    app.prepare('DELETE FROM integration_apply_holds WHERE operation_id = ?').run(operationId);
  }
  // Only a completed F6 operation transitions the aggregate; a failed
  // or uncertain operation leaves it 'accepted' for retry/reconcile.
  const op = app.prepare('SELECT status FROM operations WHERE id = ?').get(operationId) as
    { status: string } | undefined;
  if (op?.status === 'completed') {
    app
      .prepare(
        "UPDATE integration_aggregates SET status = 'applied', updated_at = ? WHERE id = ? AND status = 'accepted'",
      )
      .run(new Date().toISOString(), aggregateId);
  }
  return operationId;
}

export function applyAggregateViaF6(
  app: AppDatabase,
  aggregateId: string,
  options: F6BridgeOptions & { backend: ApplyBackend },
): string {
  reconcileF6AppliedAggregates(app);
  const operationId = createAggregateF6Plan(app, aggregateId, options);
  return applyPlannedAggregate(app, aggregateId, operationId, options);
}
