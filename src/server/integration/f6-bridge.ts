import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { storeProposedContent, type ContentStoreOptions } from '../workspace/content-store.js';
import { applyOperation, type ApplyBackend } from '../workspace/apply.js';
import { recordApplyPlan } from '../workspace/operations.js';
import { getAggregate } from './store.js';

/**
 * F6 routing bridge (attempt-17, finding 2): convert an accepted
 * integration aggregate into an F6 operation plan and apply it through
 * the F6 guarded engine (applyOperation), which owns journaling,
 * preimage staging, identity verification and uncertainty handling.
 * The integration store's own applyAggregate remains the IntegrationFs
 * path; this bridge is the production-F6 path for real workspaces.
 *
 * Postimages are staged through the content store (digest-addressed);
 * before_identity records are derived from the LIVE file at plan time
 * (the same shape F6-1 preflight persists), so a concurrent edit
 * between plan and apply refuses through applyOperation.
 */

export interface F6BridgeOptions {
  runId: number;
  projectId: number;
  contentOptions?: ContentStoreOptions;
}

export function createAggregateF6Plan(app: AppDatabase, aggregateId: string, options: F6BridgeOptions): string {
  const agg = getAggregate(app, aggregateId);
  if (agg.status !== 'accepted') throw new Error(`aggregate ${aggregateId} must be accepted before F6 planning (status ${agg.status})`);
  const project = app.prepare('SELECT root_path AS rootPath FROM projects WHERE id = ?').get(options.projectId) as { rootPath: string } | undefined;
  if (!project) throw new Error(`project ${options.projectId} not found`);
  const postimages = agg.postimages as Record<string, string | null>;
  const paths: Array<{ relPath: string; beforeIdentity: string; operationType: string; expectedPostimageDigest: string | null }> = [];
  for (const [relPath, postimage] of Object.entries(postimages)) {
    if (postimage === null) continue; // deletions are not carried by the edit/create plan
    const staged = storeProposedContent(app, postimage, options.contentOptions ?? {});
    const abs = join(project.rootPath, relPath);
    let beforeIdentity: string;
    try {
      const st = lstatSync(abs);
      if (st.isFile()) {
        beforeIdentity = JSON.stringify({ kind: 'file', size: st.size, mode: st.mode, nlink: st.nlink, executable: (st.mode & 0o111) !== 0, digest: createHash('sha256').update(readFileSync(abs)).digest('hex') });
      } else {
        beforeIdentity = JSON.stringify({ kind: 'absent' });
      }
    } catch {
      beforeIdentity = JSON.stringify({ kind: 'absent' });
    }
    paths.push({ relPath, beforeIdentity, operationType: beforeIdentity.includes('"absent"') ? 'create' : 'edit', expectedPostimageDigest: staged.digest });
  }
  const operationId = randomUUID();
  app.prepare(`INSERT INTO operations (id, kind, run_id, project_id, status, intent_at, proposal_digest) VALUES (?, 'file_apply', ?, ?, 'intent', ?, ?)`)
    .run(operationId, options.runId, options.projectId, new Date().toISOString(), agg.digest);
  for (const p of paths) {
    app.prepare(`INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state) VALUES (?, ?, ?, NULL, 'pending')`).run(operationId, p.relPath, p.beforeIdentity);
  }
  recordApplyPlan(app, operationId, paths.map((p, i) => ({ relPath: p.relPath, operationType: p.operationType, orderIndex: i, expectedPostimageDigest: p.expectedPostimageDigest })));
  return operationId;
}

export function applyAggregateViaF6(app: AppDatabase, aggregateId: string, options: F6BridgeOptions & { backend: ApplyBackend }): string {
  const operationId = createAggregateF6Plan(app, aggregateId, options);
  applyOperation(app, operationId, { backend: options.backend, contentOptions: options.contentOptions ?? {} });
  return operationId;
}
