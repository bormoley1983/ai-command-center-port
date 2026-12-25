import { createHash } from 'node:crypto';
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
  const intent = recordOperationIntent(app, { kind: 'file_apply', runId: options.runId, projectId: options.projectId, proposalDigest: agg.digest, decisionId: agg.id, preflightResult });
  for (const p of paths) {
    app.prepare(`INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state) VALUES (?, ?, ?, NULL, 'pending')`).run(intent.id, p.relPath, p.beforeIdentity);
  }
  recordApplyPlan(app, intent.id, paths.map((p, i) => ({ relPath: p.relPath, operationType: p.operationType, orderIndex: i, expectedPostimageDigest: p.expectedPostimageDigest })));
  return intent.id;
}

export function applyAggregateViaF6(app: AppDatabase, aggregateId: string, options: F6BridgeOptions & { backend: ApplyBackend }): string {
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
