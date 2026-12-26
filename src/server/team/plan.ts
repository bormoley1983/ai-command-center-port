/**
 * M1-4 plan revisions: immutable identity, validation and approval
 * binding. A plan revision is identified by (project, team attempt,
 * revision) plus a graph digest over its canonical form; approval is
 * bound to both the revision and the digest, so any graph change
 * outside the granted scope, route or authority requires renewal.
 */
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export type TaskRole = 'coordinator' | 'reviewer' | 'writer';
export type TaskMode = 'read-only' | 'writer';

export interface TaskSpec {
  id: string;
  role: TaskRole;
  mode: TaskMode;
  /** Proposed operations (e.g. 'file.write', 'shell.exec'). */
  operations: string[];
  /** Proposed canonical paths (project-relative or absolute). */
  paths: string[];
  /** Shared verification resource names. */
  resources: string[];
  /** Task IDs that must be checkpointed before this task starts. */
  dependencies: string[];
}

export interface PlanRevision {
  projectId: number;
  teamAttemptId: string;
  revision: number;
  tasks: TaskSpec[];
  verificationSteps: string[];
  sharedResources: string[];
  policyRefs: string[];
}

export interface ApprovalGrant {
  approvalId: string;
  revision: number;
  graphDigest: string;
  /** Granted operations; an empty list grants none. */
  grantedOperations: string[];
  /** Granted canonical path prefixes. */
  grantedPaths: string[];
  authority: string;
}

export class PlanValidationError extends Error {
  readonly code = 'plan_invalid';
  constructor(message: string) {
    super(message);
  }
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function graphDigest(plan: PlanRevision): string {
  return createHash('sha256').update(canonical(plan)).digest('hex');
}

export function canonicalPath(projectRoot: string, p: string): string {
  return resolve(projectRoot, p);
}

/** True when `child` is `parent` or nested under it. */
export function pathOverlaps(a: string, b: string): boolean {
  const na = resolve(a);
  const nb = resolve(b);
  return na === nb || na.startsWith(nb + sep) || nb.startsWith(na + sep);
}

const SHELL_OPERATIONS = new Set(['shell.exec', 'shell', 'process.exec']);

/** Operations a read-only role may perform. Anything else is a write. */
export const READ_OPERATIONS = new Set([
  'file.read',
  'file.list',
  'git.status',
  'git.log',
  'git.diff',
  'git.show',
]);

/**
 * Validate a plan before approval. Fails closed on missing or
 * duplicate task IDs, unknown dependencies, cycles, invalid scope
 * (paths escaping the project root), and unsupported authority
 * (coordinators/reviewers must be read-only without shell access).
 */
export function validatePlan(plan: PlanRevision, projectRoot: string): void {
  const seen = new Set<string>();
  for (const task of plan.tasks) {
    if (typeof task.id !== 'string' || task.id.length === 0) {
      throw new PlanValidationError('task id must be a non-empty string');
    }
    if (seen.has(task.id)) {
      throw new PlanValidationError(`duplicate task id: ${task.id}`);
    }
    seen.add(task.id);
  }
  for (const task of plan.tasks) {
    for (const dep of task.dependencies) {
      if (!seen.has(dep)) {
        throw new PlanValidationError(`task ${task.id} depends on unknown task ${dep}`);
      }
    }
    for (const p of task.paths) {
      const abs = canonicalPath(projectRoot, p);
      if (!isWithinRoot(projectRoot, abs)) {
        throw new PlanValidationError(`task ${task.id} path escapes project scope: ${p}`);
      }
    }
    if (task.role !== 'writer' && task.mode !== 'read-only') {
      throw new PlanValidationError(`role ${task.role} must be read-only (task ${task.id})`);
    }
    if (task.mode !== 'read-only' && task.mode !== 'writer') {
      throw new PlanValidationError(`unsupported mode for task ${task.id}: ${task.mode}`);
    }
    if (task.role !== 'writer' && task.operations.some((op) => SHELL_OPERATIONS.has(op))) {
      throw new PlanValidationError(
        `role ${task.role} must not have shell access (task ${task.id})`,
      );
    }
    // Mode, not role, governs the write gate: any read-only task
    // may only perform read operations, whatever its role.
    if (task.mode === 'read-only' && task.operations.some((op) => !READ_OPERATIONS.has(op))) {
      throw new PlanValidationError(`read-only task ${task.id} must not perform write operations`);
    }
    if (task.operations.includes('file.write') && task.paths.length === 0) {
      throw new PlanValidationError(
        `file.write task ${task.id} requires an approved destination path`,
      );
    }
    if (task.mode === 'writer' && task.role !== 'writer') {
      throw new PlanValidationError(`only writer role may use writer mode (task ${task.id})`);
    }
  }
  // Cycle detection (DFS).
  const byId = new Map(plan.tasks.map((t) => [t.id, t]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): void => {
    if (done.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      throw new PlanValidationError(`dependency cycle involving task ${id}`);
    }
    visiting.add(id);
    for (const dep of byId.get(id)!.dependencies) {
      visit(dep);
    }
    visiting.delete(id);
    done.add(id);
  };
  for (const task of plan.tasks) {
    visit(task.id);
  }
}

/** True when `abs` is `root` or nested under it (component-wise). */
export function isWithinRoot(root: string, abs: string): boolean {
  const rel = relative(resolve(root), resolve(abs));
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

/** Check a child task stays inside the approval grant (no widening). */
export function checkGrantScope(task: TaskSpec, grant: ApprovalGrant, projectRoot: string): void {
  if (task.mode === 'read-only' && task.operations.some((op) => !READ_OPERATIONS.has(op))) {
    throw new PlanValidationError(`read-only task ${task.id} must not perform write operations`);
  }
  if (task.operations.includes('file.write') && task.paths.length === 0) {
    throw new PlanValidationError(
      `file.write task ${task.id} requires an approved destination path`,
    );
  }
  for (const op of task.operations) {
    if (!grant.grantedOperations.includes(op)) {
      throw new PlanValidationError(
        `operation ${op} for task ${task.id} is outside the granted scope`,
      );
    }
  }
  for (const p of task.paths) {
    const abs = canonicalPath(projectRoot, p);
    if (!grant.grantedPaths.some((prefix) => isWithinRoot(resolve(projectRoot, prefix), abs))) {
      throw new PlanValidationError(`path ${p} for task ${task.id} is outside the granted scope`);
    }
  }
}

export function checkApproval(plan: PlanRevision, grant: ApprovalGrant): void {
  if (grant.revision !== plan.revision) {
    throw new PlanValidationError(
      'approval revision does not match the plan revision; renewed approval required',
    );
  }
  if (grant.graphDigest !== graphDigest(plan)) {
    throw new PlanValidationError(
      'approval graph digest does not match the plan; renewed approval required',
    );
  }
}
