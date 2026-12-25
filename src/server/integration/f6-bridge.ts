import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { storeProposedContent, type ContentStoreOptions } from '../workspace/content-store.js';
import { applyOperation, type ApplyBackend } from '../workspace/apply.js';
import { recordApplyPlan, recordOperationIntent } from '../workspace/operations.js';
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
      return JSON.stringify({ kind: 'file', size: st.size, mode: st.mode, nlink: st.nlink, executable: (st.mode & 0o111) !== 0, digest: createHash('sha256').update(readFileSync(abs)).digest('hex') });
    }
    return JSON.stringify({ kind: 'absent' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return JSON.stringify({ kind: 'absent' });
    throw e; // only a proven absence may be recorded; other I/O errors refuse
  }
}

export function createAggregateF6Plan(app: AppDatabase, aggregateId: string, options: F6BridgeOptions): string {
  const agg = getAggregate(app, aggregateId);
  if (agg.status !== 'accepted') throw new Error(`aggregate ${aggregateId} must be accepted before F6 planning (status ${agg.status})`);
  if (agg.projectId === undefined || agg.projectId === null) throw new Error(`aggregate ${aggregateId} has no bound projectId`);
  if (agg.projectId !== options.projectId) {
    throw new Error(`aggregate ${aggregateId} is bound to project ${agg.projectId}, not project ${options.projectId}`);
  }
  assertStillAuthorized(app, agg);
  const project = app.prepare('SELECT root_path AS rootPath FROM projects WHERE id = ?').get(options.projectId) as { rootPath: string } | undefined;
  if (!project) throw new Error(`project ${options.projectId} not found`);
  const postimages = agg.postimages as Record<string, string | null>;
  const preimages = agg.preimages as Record<string, string | null>;
  const paths: Array<{ relPath: string; beforeIdentity: string; operationType: string; expectedPostimageDigest: string | null }> = [];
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
      if (!isAbsent) throw new Error(`aggregate ${aggregateId} preflight refused: ${relPath} is expected absent but a live file exists`);
    } else {
      if (isAbsent) throw new Error(`aggregate ${aggregateId} preflight refused: ${relPath} is expected to contain the approved preimage but is absent`);
      const live = JSON.parse(beforeIdentity) as { digest?: string };
      if (live.digest !== createHash('sha256').update(preimage).digest('hex')) {
        throw new Error(`aggregate ${aggregateId} preflight refused: ${relPath} does not match the approved preimage`);
      }
    }
    if (postimage === undefined || postimage === null) {
      paths.push({ relPath, beforeIdentity, operationType: 'delete', expectedPostimageDigest: null });
      continue;
    }
    const staged = storeProposedContent(app, postimage, options.contentOptions ?? {});
    paths.push({ relPath, beforeIdentity, operationType: beforeIdentity.includes('"absent"') ? 'create' : 'edit', expectedPostimageDigest: staged.digest });
  }
  // Durable preflight evidence: the three-way comparison (approved
  // preimage vs live identity vs staged postimage) for every path,
  // persisted on the operation itself via recordOperationIntent.
  const preflightResult = { kind: 'm1-5-aggregate-preflight', aggregateId: agg.id, digest: agg.digest, paths: paths.map((p) => ({ relPath: p.relPath, preimage: preimages[p.relPath] ?? null, beforeIdentity: p.beforeIdentity, operationType: p.operationType, expectedPostimageDigest: p.expectedPostimageDigest })) };
  // operations.decision_id references run_decisions(id): record a real
  // acceptance decision rather than linking the aggregate id directly.
  const decisionId = randomUUID();
  app.prepare(`INSERT INTO run_decisions (id, run_id, actor, kind, decision, target_digest, expected_run_version, reason, created_at, outcome) VALUES (?, ?, ?, 'integration_aggregate_acceptance', 'apply', ?, 0, 'accepted aggregate applied through the F6 bridge', ?, 'recorded')`)
    .run(decisionId, options.runId, 'integration-bridge', agg.digest, new Date().toISOString());
  const intent = recordOperationIntent(app, { kind: 'file_apply', runId: options.runId, projectId: options.projectId, proposalDigest: agg.digest, decisionId, preflightResult });
  for (const p of paths) {
    app.prepare(`INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state) VALUES (?, ?, ?, NULL, 'pending')`).run(intent.id, p.relPath, p.beforeIdentity);
  }
  recordApplyPlan(app, intent.id, paths.map((p, i) => ({ relPath: p.relPath, operationType: p.operationType, orderIndex: i, expectedPostimageDigest: p.expectedPostimageDigest })));
  return intent.id;
}

/** Crash recovery for the F6/aggregate boundary: an F6 operation
 *  can complete without the aggregate transition if the process dies
 *  between the two. This reconciles completed bridge operations whose
 *  aggregate is still 'accepted' to 'applied'. Call it at startup. */
export function reconcileF6AppliedAggregates(app: AppDatabase): number {
  const rows = app.prepare(`SELECT id AS operationId, preflight_result AS preflightResult FROM operations WHERE status = 'completed' AND preflight_result LIKE '%m1-5-aggregate-preflight%'`).all() as Array<{ operationId: string; preflightResult: string }>;
  let reconciled = 0;
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.preflightResult) as { kind?: string; aggregateId?: string };
      if (parsed.kind !== 'm1-5-aggregate-preflight' || !parsed.aggregateId) continue;
      const res = app.prepare("UPDATE integration_aggregates SET status = 'applied', updated_at = ? WHERE id = ? AND status = 'accepted'").run(new Date().toISOString(), parsed.aggregateId);
      if ((res as unknown as { changes?: number }).changes === 1) reconciled++;
    } catch { /* malformed preflight evidence: leave untouched */ }
  }
  return reconciled;
}

export function applyAggregateViaF6(app: AppDatabase, aggregateId: string, options: F6BridgeOptions & { backend: ApplyBackend }): string {
  reconcileF6AppliedAggregates(app);
  const operationId = createAggregateF6Plan(app, aggregateId, options);
  applyOperation(app, operationId, { backend: options.backend, contentOptions: options.contentOptions ?? {} });
  // Only a completed F6 operation transitions the aggregate; a failed
  // or uncertain operation leaves it 'accepted' for retry/reconcile.
  const op = app.prepare('SELECT status FROM operations WHERE id = ?').get(operationId) as { status: string } | undefined;
  if (op?.status === 'completed') {
    app.prepare("UPDATE integration_aggregates SET status = 'applied', updated_at = ? WHERE id = ? AND status = 'accepted'").run(new Date().toISOString(), aggregateId);
  }
  return operationId;
}
