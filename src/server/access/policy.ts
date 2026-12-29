/**
 * M2 S1/S2 effective-access policy (docs/post-m1-design/safety-routing.md
 * "Effective access"). Pure decision module: project defaults seed a
 * request, a task override may narrow (or, within the operator ceiling,
 * expand — flagged for review), and the result is the single effective
 * policy that both the pre-execution preview and the enforcement
 * boundary use.
 *
 * Three independent axes are intersected separately:
 *  - read authority / scope (accessMode): read-only < planned-files
 *    (narrower than workspace, not a superset) < workspace < full-access
 *  - approvals (request-confirmation | never-ask | automatic-review)
 *  - containment (contained | none) — an OS boundary, not a preference
 *
 * Fail-safe rules: invalid/unsupported inputs are refused BEFORE any
 * coercion; a requested containment boundary that is missing yields a
 * visible 'paused' outcome, never a silent downgrade; a reviewer is
 * always read-only; automatic-review is only usable with recorded
 * review evidence inside the plan.
 */

export const ACCESS_MODES = ['read-only', 'workspace', 'planned-files', 'full-access'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];
export const APPROVAL_POLICIES = ['request-confirmation', 'never-ask', 'automatic-review'] as const;
export type ApprovalPolicy = (typeof APPROVAL_POLICIES)[number];
export const CONTAINMENT_LEVELS = ['contained', 'none'] as const;
export type ContainmentLevel = (typeof CONTAINMENT_LEVELS)[number];
export type Role = 'worker' | 'reviewer' | 'assistant';

export interface AccessPolicy {
  accessMode: AccessMode;
  approval: ApprovalPolicy;
  containment: ContainmentLevel;
}

export interface OperatorCeiling extends AccessPolicy {
  /** Maximum scope a task may request (planned-files is narrower than workspace). */
  maxAccessMode: AccessMode;
}

export interface PlatformCapabilityRecord {
  platform: string;
  filesystemIsolation: 'supported' | 'unavailable' | 'unknown';
  networkRestriction: 'supported' | 'unavailable' | 'unknown';
  processOwnership: 'supported' | 'unavailable' | 'unknown';
  descendantTermination: 'supported' | 'unavailable' | 'unknown';
  linkHandling: 'supported' | 'unavailable' | 'unknown';
  writeProof: 'supported' | 'unavailable' | 'unknown';
  containmentAdapterVerified: boolean;
  evidenceRef: string | null;
}

export type EffectiveStatus = 'ready' | 'paused' | 'refused';
export interface EffectiveAccess {
  status: EffectiveStatus;
  policy: AccessPolicy;
  requested: AccessPolicy;
  source: 'project-default' | 'task-override';
  reasons: string[];
  /** True when a task override expands scope, loosens approvals, or
   *  drops containment relative to the project defaults — requires
   *  explicit review before execution. */
  requiresReview: boolean;
  /** Current authoritative policy revision digest, when the gate
   *  was fed stored policy. Expansion reviews bind to this. */
  revisionDigest?: string;
  summary: { requested: string; effective: string; verifiedOnThisMachine: string };
}

export type OperationKind = 'read' | 'write' | 'command' | 'network';
export interface OperationRequest {
  kind: OperationKind;
  target: string;
  plannedTargets?: readonly string[];
  grant?: { target: string; kind: OperationKind } | null;
  explicitOptIn?: boolean;
  approved?: boolean;
  /** Recorded automatic-review evidence (reviewer provenance). */
  reviewEvidence?: boolean;
  /** A recorded review bound to the expanded effective policy. */
  expansionReviewed?: boolean;
}

export type Evaluation =
  | { decision: 'allow'; reason: string }
  | { decision: 'deny'; reason: string }
  | { decision: 'pause'; reason: string };

/** Scope narrowness: planned-files is a strict subset of workspace. */
const SCOPE_RANK: Record<string, number> = {
  'read-only': 0,
  'planned-files': 1,
  workspace: 2,
  'full-access': 3,
};
const CONTAINMENT_RANK: Record<string, number> = { none: 0, contained: 1 };
const APPROVAL_LOOSENESS: Record<string, number> = {
  'request-confirmation': 0,
  'automatic-review': 1,
  'never-ask': 2,
};

export function platformCapabilityRecord(
  platform: string,
  verifiedEvidence?: Partial<PlatformCapabilityRecord>,
): PlatformCapabilityRecord {
  return {
    platform,
    filesystemIsolation: 'unavailable',
    networkRestriction: 'unavailable',
    processOwnership: 'unavailable',
    descendantTermination: 'unavailable',
    linkHandling: 'unavailable',
    writeProof: 'unavailable',
    containmentAdapterVerified: false,
    evidenceRef: null,
    ...verifiedEvidence,
  };
}

/** Containment is ready only when EVERY requested boundary has
 *  independent evidence: verified adapter + filesystem isolation +
 *  network restriction + process ownership + descendant termination
 *  + link handling + write proof. One probe never stands in for
 *  another. */
function containmentReady(caps: PlatformCapabilityRecord): boolean {
  return (
    caps.containmentAdapterVerified === true &&
    caps.filesystemIsolation === 'supported' &&
    caps.networkRestriction === 'supported' &&
    caps.processOwnership === 'supported' &&
    caps.descendantTermination === 'supported' &&
    caps.linkHandling === 'supported' &&
    caps.writeProof === 'supported'
  );
}

function invalidFields(p: unknown): string[] {
  const o = (p ?? {}) as Record<string, unknown>;
  const bad: string[] = [];
  if (!ACCESS_MODES.includes(o.accessMode as AccessMode)) {
    bad.push(`accessMode=${String(o.accessMode)}`);
  }
  if (!APPROVAL_POLICIES.includes(o.approval as ApprovalPolicy)) {
    bad.push(`approval=${String(o.approval)}`);
  }
  if (!CONTAINMENT_LEVELS.includes(o.containment as ContainmentLevel)) {
    bad.push(`containment=${String(o.containment)}`);
  }
  if ('maxAccessMode' in o && !ACCESS_MODES.includes(o.maxAccessMode as AccessMode)) {
    bad.push(`maxAccessMode=${String(o.maxAccessMode)}`);
  }
  return bad;
}

export function resolveEffectiveAccess(input: {
  projectDefaults: AccessPolicy;
  taskOverride?: Partial<AccessPolicy> | null;
  ceiling: OperatorCeiling;
  role?: Role;
  revisionDigest?: string;
  capabilities: PlatformCapabilityRecord;
}): EffectiveAccess {
  const override = input.taskOverride ?? {};
  const requested: AccessPolicy = {
    accessMode: override.accessMode ?? input.projectDefaults.accessMode,
    approval: override.approval ?? input.projectDefaults.approval,
    containment: override.containment ?? input.projectDefaults.containment,
  };
  const reasons: string[] = [];
  // Refuse unsupported inputs BEFORE any coercion/clamping.
  const bad = [...invalidFields(requested), ...invalidFields(input.ceiling)];
  if (input.role !== undefined && !['worker', 'reviewer', 'assistant'].includes(input.role)) {
    bad.push(`role=${String(input.role)}`);
  }
  if (bad.length > 0) {
    return {
      status: 'refused',
      policy: requested,
      requested,
      source: Object.keys(override).length > 0 ? 'task-override' : 'project-default',
      reasons: [`unsupported access policy refused: ${bad.join(', ')}`],
      requiresReview: true,
      ...(input.revisionDigest !== undefined ? { revisionDigest: input.revisionDigest } : {}),
      summary: {
        requested: `Requested: ${requested.accessMode} / approvals=${requested.approval} / containment=${requested.containment}`,
        effective: 'Effective: refused',
        verifiedOnThisMachine: `Verified on this machine: containment=${containmentReady(input.capabilities) ? 'verified' : 'unavailable'} on ${input.capabilities.platform}`,
      },
    };
  }

  const policy: AccessPolicy = { ...requested };
  const requiresReview =
    SCOPE_RANK[policy.accessMode] > SCOPE_RANK[input.projectDefaults.accessMode] ||
    APPROVAL_LOOSENESS[policy.approval] > APPROVAL_LOOSENESS[input.projectDefaults.approval] ||
    CONTAINMENT_RANK[policy.containment] < CONTAINMENT_RANK[input.projectDefaults.containment];

  if (input.role === 'reviewer' && policy.accessMode !== 'read-only') {
    policy.accessMode = 'read-only';
    reasons.push('reviewer invocations are always read-only');
  }
  // Scope: clamp independently against both ceiling bounds.
  for (const bound of [input.ceiling.maxAccessMode, input.ceiling.accessMode]) {
    if (SCOPE_RANK[policy.accessMode] > SCOPE_RANK[bound]) {
      policy.accessMode = bound;
      reasons.push(`scope clamped to ceiling '${bound}'`);
    }
  }
  // Approval: intersect independently against the operator ceiling
  // (stricter approval wins — never-ask/automatic-review cannot slip
  // past a request-confirmation ceiling).
  if (APPROVAL_LOOSENESS[policy.approval] > APPROVAL_LOOSENESS[input.ceiling.approval]) {
    policy.approval = input.ceiling.approval;
    reasons.push(`approval tightened to ceiling '${input.ceiling.approval}'`);
  }
  // Containment: intersect independently (stricter of request and ceiling).
  if (CONTAINMENT_RANK[policy.containment] < CONTAINMENT_RANK[input.ceiling.containment]) {
    policy.containment = input.ceiling.containment;
    reasons.push(`containment raised to ceiling requirement '${input.ceiling.containment}'`);
  }
  // Full-access means no containment: if the intersected containment is
  // 'contained', full-access cannot hold — clamp scope, never rewrite
  // containment to none silently.
  if (policy.accessMode === 'full-access' && policy.containment === 'contained') {
    policy.accessMode = 'workspace';
    reasons.push(
      'full-access requires no containment; containment is contained, so scope clamped to workspace',
    );
  }

  let status: EffectiveStatus = 'ready';
  if (policy.containment === 'contained' && !containmentReady(input.capabilities)) {
    status = 'paused';
    reasons.push(
      `requested OS containment boundary is missing on ${input.capabilities.platform} (adapter verified: ${String(input.capabilities.containmentAdapterVerified)}); paused — no silent downgrade to no containment`,
    );
  }
  if (
    policy.containment === 'none' &&
    (policy.accessMode === 'workspace' || policy.accessMode === 'planned-files')
  ) {
    status = 'paused';
    reasons.push(
      `${policy.accessMode} scope requires containment; containment is none — paused for explicit decision`,
    );
  }
  if (policy.accessMode === 'full-access' && input.capabilities.evidenceRef === null) {
    status = 'paused';
    reasons.push(
      'full-access requested but no verified OS boundary evidence on this machine; paused for explicit decision',
    );
  }
  if (policy.approval === 'automatic-review') {
    reasons.push(
      'automatic-review is only usable with recorded review evidence inside the plan; otherwise it pauses',
    );
  }

  const fmt = (p: AccessPolicy): string =>
    `${p.accessMode} / approvals=${p.approval} / containment=${p.containment}`;
  return {
    status,
    policy,
    requested,
    source: Object.keys(override).length > 0 ? 'task-override' : 'project-default',
    reasons,
    requiresReview,
    ...(input.revisionDigest !== undefined ? { revisionDigest: input.revisionDigest } : {}),
    summary: {
      requested: `Requested: ${fmt(requested)}`,
      effective: `Effective: ${fmt(policy)} (${status})`,
      verifiedOnThisMachine: `Verified on this machine: containment=${containmentReady(input.capabilities) ? 'verified' : 'unavailable'} on ${input.capabilities.platform}`,
    },
  };
}

function grantCheck(op: OperationRequest): Evaluation | null {
  if (op.grant === undefined || op.grant === null) {
    return {
      decision: 'pause',
      reason: 'operation requires a grant bound to its exact target and kind',
    };
  }
  if (op.grant.target !== op.target || op.grant.kind !== op.kind) {
    return {
      decision: 'deny',
      reason: 'grant is bound to a different target/kind and is unusable',
    };
  }
  return null;
}

function approvalCheck(effective: EffectiveAccess, op: OperationRequest): Evaluation | null {
  const p = effective.policy;
  if (p.approval === 'never-ask' && !op.approved) {
    return { decision: 'deny', reason: 'never-ask policy denies unapproved operations' };
  }
  if (p.approval === 'request-confirmation' && !op.approved) {
    return {
      decision: 'pause',
      reason: 'operation requires individual confirmation before execution',
    };
  }
  if (p.approval === 'automatic-review') {
    if (!op.approved || !op.reviewEvidence) {
      return {
        decision: 'pause',
        reason: 'automatic-review requires approval and recorded review evidence',
      };
    }
    if (!(op.plannedTargets ?? []).includes(op.target)) {
      return {
        decision: 'deny',
        reason: 'automatic-review requires positive plan membership for the target',
      };
    }
  }
  return null;
}

export function evaluateOperation(effective: EffectiveAccess, op: OperationRequest): Evaluation {
  if (effective.status === 'refused') {
    return { decision: 'deny', reason: effective.reasons.join('; ') || 'unsupported mode refused' };
  }
  if (effective.status === 'paused') {
    return {
      decision: 'pause',
      reason: effective.reasons.join('; ') || 'missing OS boundary — paused',
    };
  }
  const p = effective.policy;
  if (effective.requiresReview && !op.expansionReviewed) {
    return {
      decision: 'pause',
      reason:
        'effective policy expands beyond project defaults; a recorded review bound to the expanded policy is required before execution',
    };
  }
  if (op.kind === 'read') {
    if (p.accessMode === 'planned-files' && !(op.plannedTargets ?? []).includes(op.target)) {
      return { decision: 'deny', reason: `read target '${op.target}' is outside the planned set` };
    }
    return { decision: 'allow', reason: `read within ${p.accessMode}` };
  }
  if (op.kind === 'write') {
    if (p.accessMode === 'read-only') {
      return { decision: 'deny', reason: 'read-only policy denies writes' };
    }
    if (p.accessMode === 'planned-files' && !(op.plannedTargets ?? []).includes(op.target)) {
      return {
        decision: 'deny',
        reason: `write target '${op.target}' is not in the planned file set`,
      };
    }
    if (p.accessMode === 'full-access' && !op.explicitOptIn) {
      return { decision: 'deny', reason: 'full-access writes require explicit opt-in' };
    }
    const a = approvalCheck(effective, op);
    if (a) {
      return a;
    }
    const g = grantCheck(op);
    if (g) {
      return g;
    }
    return { decision: 'allow', reason: `write within ${p.accessMode}` };
  }
  if (op.kind === 'network') {
    if (p.containment === 'contained') {
      return { decision: 'deny', reason: 'contained policy denies network access' };
    }
    if (p.accessMode !== 'full-access') {
      return { decision: 'deny', reason: 'network requires full-access' };
    }
    if (!op.explicitOptIn) {
      return { decision: 'deny', reason: 'full-access network access requires explicit opt-in' };
    }
    const a = approvalCheck(effective, op);
    if (a) {
      return a;
    }
    const g = grantCheck(op);
    if (g) {
      return g;
    }
    return { decision: 'allow', reason: 'full-access network access with opt-in and exact grant' };
  }
  // command
  if (p.accessMode === 'read-only') {
    return { decision: 'deny', reason: 'read-only policy denies commands' };
  }
  if (p.accessMode === 'planned-files') {
    return {
      decision: 'pause',
      reason:
        'planned-files commands cannot be constrained to the approved file set by any shipped launch contract; paused until a narrower file-restricted boundary exists',
    };
  }
  if (p.accessMode === 'full-access' && !op.explicitOptIn) {
    return { decision: 'deny', reason: 'full-access commands require explicit opt-in' };
  }
  const a = approvalCheck(effective, op);
  if (a) {
    return a;
  }
  const g = grantCheck(op);
  if (g) {
    return g;
  }
  return { decision: 'allow', reason: 'command approved within effective policy' };
}
