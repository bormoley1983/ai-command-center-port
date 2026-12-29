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
  /** Digest of the stored revisions of all three policy scopes.
   *  Expansion reviews are bound to this so tightening and restoring
   *  the same policy values still invalidates a stale review. */
  revisionDigest?: string;
}

/** Canonical JSON: recursively sorted keys, so semantically identical
 *  policies always serialize identically regardless of key order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, val]) => `${JSON.stringify(key)}:${canonicalJson(val)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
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
      `INSERT INTO access_policies (scope, scope_id, policy_json, updated_at, revision) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(scope, scope_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at, revision = access_policies.revision + 1`,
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

function storedRevision(app: AppDatabase, scope: string, scopeId: number): number {
  const row = app.db
    .prepare('SELECT revision FROM access_policies WHERE scope = ? AND scope_id = ?')
    .get(scope, scopeId) as { revision?: number } | undefined;
  return row?.revision ?? 0;
}

/** Digest of the CURRENT authoritative policy state for a run —
 *  changes on every write to any of the three scopes. */
export function policyRevisionDigest(app: AppDatabase, projectId: number, runId: number): string {
  return canonicalJson({
    projectDefaults: storedRevision(app, 'project-default', projectId),
    taskOverride: storedRevision(app, 'task-override', runId),
    ceiling: storedRevision(app, 'ceiling', projectId),
  });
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
    revisionDigest: policyRevisionDigest(app, projectId, runId),
  };
}

function appendExpansionEvent(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  kind: 'review' | 'revoke',
  actor: string,
  now: Date,
  revisionDigest: string | undefined,
): void {
  checkPolicyShape(policy, 'task-override', runId, false);
  app.db
    .prepare(
      'INSERT INTO access_expansion_events (run_id, policy_json, kind, actor, recorded_at, policy_revision) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(runId, canonicalJson(policy), kind, actor, now.toISOString(), revisionDigest ?? null);
}

export function recordExpansionReview(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  reviewer: string,
  now: Date,
  revisionDigest?: string,
): void {
  appendExpansionEvent(app, runId, policy, 'review', reviewer, now, revisionDigest);
}

export function revokeExpansionReview(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  actor: string,
  now: Date,
  revisionDigest?: string,
): void {
  appendExpansionEvent(app, runId, policy, 'revoke', actor, now, revisionDigest);
}

/** True only when the LATEST event for this exact (run, canonical
 *  policy, policy revision) is a review. When a revision digest is
 *  supplied, events bound to any other revision never authorize. */
export function hasExpansionReview(
  app: AppDatabase,
  runId: number,
  policy: AccessPolicy,
  revisionDigest?: string,
): boolean {
  // Always decide on the LATEST event for the canonical policy, so a
  // revocation (bound or not) invalidates immediately.
  const row = app.db
    .prepare(
      `SELECT kind, policy_revision FROM access_expansion_events
       WHERE run_id = ? AND policy_json = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(runId, canonicalJson(policy)) as
    { kind?: string; policy_revision?: string | null } | undefined;
  if (row?.kind !== 'review') {
    return false;
  }
  // When the caller knows the current revision, ONLY an event bound
  // to exactly that revision authorizes — unbound (null) events from
  // before revision binding must not satisfy a revision-checked gate.
  // Callers without a digest (legacy, no stored policy) accept any
  // latest review for the canonical policy.
  return revisionDigest === undefined || row.policy_revision === revisionDigest;
}
