/** Production write path for durable access policies. Callers are
 *  authenticated session actors (routes); only the owning project
 *  owner / run owner (checked by the route layer) may write. The
 *  service owns validation (via the store), the preview-before-write
 *  summary, and expansion-review recording. */
import {
  AccessPolicyStoreError,
  getTaskOverride,
  policyRevisionDigest,
  recordExpansionReview,
  revokeExpansionReview,
  setAccessPolicy,
} from './store.js';
import { platformCapabilityRecord, resolveEffectiveAccess, type AccessPolicy } from './policy.js';
import type { AppDatabase } from '../db/database.js';

export interface AccessPolicyServiceError extends Error {
  statusCode: number;
}

function fail(
  statusCode: number,
  message: string,
): AccessPolicyServiceError & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

export function setProjectDefaults(
  app: AppDatabase,
  projectId: number,
  policy: AccessPolicy,
  actor: string,
  now: Date,
): { policy: AccessPolicy; summary: string } {
  if (!actor) {
    throw fail(403, 'an authenticated actor is required to change project access defaults');
  }
  try {
    setAccessPolicy(app, 'project-default', projectId, policy, now);
  } catch (error) {
    if (error instanceof AccessPolicyStoreError) {
      throw fail(400, error.message);
    }
    throw error;
  }
  const effective = resolveEffectiveAccess({
    projectDefaults: policy,
    ceiling: {
      ...policy,
      accessMode: 'full-access',
      maxAccessMode: 'full-access',
      containment: 'none',
    },
    capabilities: platformCapabilityRecord('unknown'),
  });
  return { policy, summary: effective.summary.effective };
}

export function setTaskOverride(
  app: AppDatabase,
  runId: number,
  policy: Partial<AccessPolicy>,
  actor: string,
  now: Date,
): { policy: Partial<AccessPolicy>; requiresReview: boolean; summary: string } {
  if (!actor) {
    throw fail(403, 'an authenticated actor is required to change a task access override');
  }
  let merged: Partial<AccessPolicy>;
  try {
    merged = { ...getTaskOverride(app, runId), ...policy };
    setAccessPolicy(app, 'task-override', runId, merged, now);
  } catch (error) {
    if (error instanceof AccessPolicyStoreError) {
      throw fail(400, error.message);
    }
    throw error;
  }
  return {
    policy: merged,
    requiresReview: true,
    summary: `task override recorded for run ${String(runId)}`,
  };
}

export function reviewExpansion(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  reviewer: string,
  now: Date,
  projectId?: number,
): { policy: AccessPolicy; reviewed: boolean } {
  if (!reviewer) {
    throw fail(403, 'an authenticated reviewer is required to review an expansion');
  }
  try {
    recordExpansionReview(
      app,
      runId,
      policy,
      reviewer,
      now,
      projectId === undefined ? undefined : policyRevisionDigest(app, projectId, runId),
    );
  } catch (error) {
    if (error instanceof AccessPolicyStoreError) {
      throw fail(400, error.message);
    }
    throw error;
  }
  return { policy, reviewed: true };
}

export function revokeExpansionReviewService(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  actor: string,
  now: Date,
  projectId?: number,
): { policy: AccessPolicy; revoked: boolean } {
  if (!actor) {
    throw fail(403, 'an authenticated actor is required to revoke an expansion review');
  }
  try {
    revokeExpansionReview(
      app,
      runId,
      policy,
      actor,
      now,
      projectId === undefined ? undefined : policyRevisionDigest(app, projectId, runId),
    );
  } catch (error) {
    if (error instanceof AccessPolicyStoreError) {
      throw fail(400, error.message);
    }
    throw error;
  }
  return { policy, revoked: true };
}
