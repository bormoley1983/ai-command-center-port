/** Durable access-policy storage (migration v79). The preview and
 *  enforcement boundaries both read through `loadAccessPolicyInput`,
 *  so a policy tightened after approval is honoured at launch. */
import type { AppDatabase } from '../db/database.js';
import type { AccessPolicy, OperatorCeiling, Role } from './policy.js';

export interface AccessPolicyInput {
  projectDefaults: AccessPolicy;
  taskOverride?: Partial<AccessPolicy>;
  ceiling: OperatorCeiling;
  role?: Role;
}

const DEFAULT_PROJECT: AccessPolicy = {
  accessMode: 'workspace',
  approval: 'request-confirmation',
  containment: 'contained',
};
const DEFAULT_CEILING: OperatorCeiling = {
  accessMode: 'full-access',
  approval: 'request-confirmation',
  containment: 'none',
  maxAccessMode: 'full-access',
};

function readJson<T>(app: AppDatabase, scope: string, scopeId: number): T | undefined {
  const row = app.db
    .prepare(
      'SELECT policy_json AS policyJson FROM access_policies WHERE scope = ? AND scope_id = ?',
    )
    .get(scope, scopeId) as { policyJson?: string } | undefined;
  if (!row?.policyJson) {
    return undefined;
  }
  try {
    return JSON.parse(row.policyJson) as T;
  } catch {
    return undefined;
  }
}

export function setAccessPolicy(
  app: AppDatabase,
  scope: 'project-default' | 'task-override' | 'ceiling',
  scopeId: number,
  policy: AccessPolicy | OperatorCeiling | Partial<AccessPolicy>,
  now: Date,
): void {
  app.db
    .prepare(
      `INSERT INTO access_policies (scope, scope_id, policy_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(scope, scope_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
    )
    .run(scope, scopeId, JSON.stringify(policy), now.toISOString());
}

export function getProjectDefaults(app: AppDatabase, projectId: number): AccessPolicy {
  return readJson<AccessPolicy>(app, 'project-default', projectId) ?? DEFAULT_PROJECT;
}

export function getTaskOverride(
  app: AppDatabase,
  runId: number,
): Partial<AccessPolicy> | undefined {
  return readJson<Partial<AccessPolicy>>(app, 'task-override', runId);
}

export function getCeiling(app: AppDatabase, projectId: number): OperatorCeiling {
  return readJson<OperatorCeiling>(app, 'ceiling', projectId) ?? DEFAULT_CEILING;
}

export function loadAccessPolicyInput(
  app: AppDatabase,
  projectId: number,
  runId: number,
): AccessPolicyInput {
  const override = getTaskOverride(app, runId);
  return {
    projectDefaults: getProjectDefaults(app, projectId),
    ...(override !== undefined ? { taskOverride: override } : {}),
    ceiling: getCeiling(app, projectId),
    role: 'worker',
  };
}

export function recordExpansionReview(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  reviewer: string,
  now: Date,
): void {
  app.db
    .prepare(
      'INSERT INTO access_expansion_reviews (run_id, policy_json, reviewer, reviewed_at) VALUES (?, ?, ?, ?)',
    )
    .run(runId, JSON.stringify(policy), reviewer, now.toISOString());
}

export function hasExpansionReview(app: AppDatabase, runId: number, policy: AccessPolicy): boolean {
  const row = app.db
    .prepare(
      'SELECT 1 AS found FROM access_expansion_reviews WHERE run_id = ? AND policy_json = ? LIMIT 1',
    )
    .get(runId, JSON.stringify(policy)) as { found?: number } | undefined;
  return row?.found === 1;
}
