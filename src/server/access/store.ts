/** Durable access-policy storage (migrations v79/v80). The preview and
 *  enforcement boundaries both read through `loadAccessPolicyInput`,
 *  so a policy tightened after approval is honoured at launch.
 *
 *  Stored records are validated on read: a malformed or partial
 *  record is a distinct failure (AccessPolicyStoreError) from an
 *  absent row — a damaged read-only override or restrictive ceiling
 *  must never silently fall back to looser defaults. */
import type { AppDatabase } from '../db/database.js';
import {
  ACCESS_MODES,
  APPROVAL_POLICIES,
  CONTAINMENT_LEVELS,
  type AccessPolicy,
  type OperatorCeiling,
  type Role,
} from './policy.js';

export interface AccessPolicyInput {
  projectDefaults: AccessPolicy;
  taskOverride?: Partial<AccessPolicy>;
  ceiling: OperatorCeiling;
  role?: Role;
}

export class AccessPolicyStoreError extends Error {
  constructor(
    public readonly scope: string,
    public readonly scopeId: number,
    detail: string,
  ) {
    super(`stored access policy (${scope}/${scopeId}) is invalid: ${detail}`);
    this.name = 'AccessPolicyStoreError';
  }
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

function checkPolicyShape(
  value: unknown,
  scope: string,
  scopeId: number,
  partial: boolean,
): AccessPolicy | Partial<AccessPolicy> | OperatorCeiling {
  const o = value as Record<string, unknown>;
  if (o === null || typeof o !== 'object' || Array.isArray(o)) {
    throw new AccessPolicyStoreError(scope, scopeId, 'record is not an object');
  }
  const required = partial ? [] : (['accessMode', 'approval', 'containment'] as const);
  for (const field of required) {
    if (!(field in o)) {
      throw new AccessPolicyStoreError(scope, scopeId, `missing ${field}`);
    }
  }
  if ('accessMode' in o && !ACCESS_MODES.includes(o.accessMode as never)) {
    throw new AccessPolicyStoreError(scope, scopeId, `invalid accessMode=${String(o.accessMode)}`);
  }
  if ('approval' in o && !APPROVAL_POLICIES.includes(o.approval as never)) {
    throw new AccessPolicyStoreError(scope, scopeId, `invalid approval=${String(o.approval)}`);
  }
  if ('containment' in o && !CONTAINMENT_LEVELS.includes(o.containment as never)) {
    throw new AccessPolicyStoreError(
      scope,
      scopeId,
      `invalid containment=${String(o.containment)}`,
    );
  }
  if ('maxAccessMode' in o && !ACCESS_MODES.includes(o.maxAccessMode as never)) {
    throw new AccessPolicyStoreError(
      scope,
      scopeId,
      `invalid maxAccessMode=${String(o.maxAccessMode)}`,
    );
  }
  return value as AccessPolicy;
}

function readStored<T>(
  app: AppDatabase,
  scope: string,
  scopeId: number,
  partial: boolean,
): T | undefined {
  const row = app.db
    .prepare(
      'SELECT policy_json AS policyJson FROM access_policies WHERE scope = ? AND scope_id = ?',
    )
    .get(scope, scopeId) as { policyJson?: string } | undefined;
  if (row?.policyJson === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.policyJson);
  } catch {
    throw new AccessPolicyStoreError(scope, scopeId, 'unparseable JSON');
  }
  return checkPolicyShape(parsed, scope, scopeId, partial) as T;
}

export function setAccessPolicy(
  app: AppDatabase,
  scope: 'project-default' | 'task-override' | 'ceiling',
  scopeId: number,
  policy: AccessPolicy | OperatorCeiling | Partial<AccessPolicy>,
  now: Date,
): void {
  checkPolicyShape(policy, scope, scopeId, scope === 'task-override');
  if (scope === 'ceiling' && !('maxAccessMode' in policy)) {
    throw new AccessPolicyStoreError(scope, scopeId, 'ceiling missing maxAccessMode');
  }
  app.db
    .prepare(
      `INSERT INTO access_policies (scope, scope_id, policy_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(scope, scope_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
    )
    .run(scope, scopeId, JSON.stringify(policy), now.toISOString());
}

export function getProjectDefaults(app: AppDatabase, projectId: number): AccessPolicy {
  return readStored<AccessPolicy>(app, 'project-default', projectId, false) ?? DEFAULT_PROJECT;
}

export function getTaskOverride(
  app: AppDatabase,
  runId: number,
): Partial<AccessPolicy> | undefined {
  return readStored<Partial<AccessPolicy>>(app, 'task-override', runId, true);
}

export function getCeiling(app: AppDatabase, projectId: number): OperatorCeiling {
  const stored = readStored<OperatorCeiling>(app, 'ceiling', projectId, false);
  if (stored === undefined) {
    return DEFAULT_CEILING;
  }
  if (!('maxAccessMode' in stored)) {
    throw new AccessPolicyStoreError('ceiling', projectId, 'ceiling missing maxAccessMode');
  }
  return stored;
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

function appendExpansionEvent(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  kind: 'review' | 'revoke',
  actor: string,
  now: Date,
): void {
  checkPolicyShape(policy, 'task-override', runId, false);
  app.db
    .prepare(
      'INSERT INTO access_expansion_events (run_id, policy_json, kind, actor, recorded_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(runId, JSON.stringify(policy), kind, actor, now.toISOString());
}

export function recordExpansionReview(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  reviewer: string,
  now: Date,
): void {
  appendExpansionEvent(app, runId, policy, 'review', reviewer, now);
}

export function revokeExpansionReview(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  actor: string,
  now: Date,
): void {
  appendExpansionEvent(app, runId, policy, 'revoke', actor, now);
}

/** True only when the LATEST event for this exact (run, policy) is a
 *  review — revocation invalidates stale authority immediately. */
export function hasExpansionReview(app: AppDatabase, runId: number, policy: AccessPolicy): boolean {
  const row = app.db
    .prepare(
      `SELECT kind FROM access_expansion_events
       WHERE run_id = ? AND policy_json = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(runId, JSON.stringify(policy)) as { kind?: string } | undefined;
  return row?.kind === 'review';
}
