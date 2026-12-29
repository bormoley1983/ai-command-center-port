/**
 * M2 S1/S2 effective-access policy (docs/post-m1-design/safety-routing.md
 * "Effective access"). Pure decision module: project defaults seed a
 * request, a task override may narrow (or, within the operator ceiling,
 * expand with review), and the result is the single effective policy
 * that both the pre-execution preview and the enforcement boundary use.
 *
 * Three independent axes are kept separate throughout:
 *  - read authority (which paths/evidence may be read),
 *  - approvals (request-confirmation | never-ask | automatic-review),
 *  - containment (contained | none) — an OS boundary, not a preference.
 *
 * Fail-safe rules: an unsupported mode is explicitly refused; a
 * requested containment boundary that is missing yields a visible
 * 'paused' outcome, never a silent downgrade to no containment; a
 * reviewer is always read-only. The most restrictive applicable
 * outcome wins.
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
  /** Maximum access mode a task may request (ranked). */
  maxAccessMode: AccessMode;
}

export interface PlatformCapabilityRecord {
  platform: string;
  /** Each OS boundary separately; 'supported' only on live evidence. */
  filesystemIsolation: 'supported' | 'unavailable' | 'unknown';
  networkRestriction: 'supported' | 'unavailable' | 'unknown';
  processOwnership: 'supported' | 'unavailable' | 'unknown';
  descendantTermination: 'supported' | 'unavailable' | 'unknown';
  linkHandling: 'supported' | 'unavailable' | 'unknown';
  writeProof: 'supported' | 'unavailable' | 'unknown';
  /** Verified containment adapter present on this host. */
  containmentAdapterVerified: boolean;
  evidenceRef: string | null;
}

export type EffectiveStatus = 'ready' | 'paused' | 'refused';
export interface EffectiveAccess {
  status: EffectiveStatus;
  /** The policy actually enforced (for paused/refused: the requested
   *  effective shape, with the refusal reason — never a downgrade). */
  policy: AccessPolicy;
  requested: AccessPolicy;
  source: 'project-default' | 'task-override';
  reasons: string[];
  /** Three-line display contract: Requested / Effective / Verified. */
  summary: { requested: string; effective: string; verifiedOnThisMachine: string };
}

export type OperationKind = 'read' | 'write' | 'command' | 'network';
export interface OperationRequest {
  kind: OperationKind;
  /** Canonical project-relative path, target, or command identity. */
  target: string;
  plannedTargets?: readonly string[];
  grant?: { target: string; kind: OperationKind } | null;
  explicitOptIn?: boolean;
  approved?: boolean;
}

export type Evaluation =
  | { decision: 'allow'; reason: string }
  | { decision: 'deny'; reason: string }
  | { decision: 'pause'; reason: string };

const RANK: Record<AccessMode, number> = {
  'read-only': 0,
  workspace: 1,
  'planned-files': 2,
  'full-access': 3,
};

/** No verified OS boundary ships in this slice: all fail closed. */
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

function containmentReady(caps: PlatformCapabilityRecord): boolean {
  return (
    caps.containmentAdapterVerified === true &&
    caps.filesystemIsolation === 'supported' &&
    caps.networkRestriction === 'supported' &&
    caps.descendantTermination === 'supported' &&
    caps.writeProof === 'supported'
  );
}

export function resolveEffectiveAccess(input: {
  projectDefaults: AccessPolicy;
  taskOverride?: Partial<AccessPolicy> | null;
  ceiling: OperatorCeiling;
  role?: Role;
  capabilities: PlatformCapabilityRecord;
}): EffectiveAccess {
  const override = input.taskOverride ?? {};
  const requested: AccessPolicy = {
    accessMode: override.accessMode ?? input.projectDefaults.accessMode,
    approval: override.approval ?? input.projectDefaults.approval,
    containment: override.containment ?? input.projectDefaults.containment,
  };
  const reasons: string[] = [];
  const policy: AccessPolicy = { ...requested };

  if (input.role === 'reviewer' && requested.accessMode !== 'read-only') {
    policy.accessMode = 'read-only';
    reasons.push('reviewer invocations are always read-only');
  }
  if (RANK[policy.accessMode] > RANK[input.ceiling.maxAccessMode]) {
    policy.accessMode = input.ceiling.maxAccessMode;
    reasons.push(`access clamped to operator ceiling '${input.ceiling.maxAccessMode}'`);
  }
  if (RANK[policy.accessMode] > RANK[input.ceiling.accessMode]) {
    policy.accessMode = input.ceiling.accessMode;
    reasons.push(`access clamped to operator ceiling mode '${input.ceiling.accessMode}'`);
  }
  if (policy.accessMode === 'full-access' && policy.containment !== 'none') {
    reasons.push('full-access requires containment none (no containment is disclosed, not hidden)');
    policy.containment = 'none';
  }
  if (
    policy.accessMode !== 'read-only' &&
    policy.accessMode !== 'full-access' &&
    policy.containment === 'none'
  ) {
    policy.containment = 'contained';
    reasons.push('workspace/planned-files require containment; none is not silently accepted');
  }
  if (policy.accessMode === 'read-only' && policy.containment === 'none') {
    policy.containment = 'contained';
    reasons.push('read-only execution is contained by default');
  }

  let status: EffectiveStatus = 'ready';
  if (policy.accessMode === 'full-access' && !input.capabilities.containmentAdapterVerified) {
    // Full access discloses absence of containment; it is only usable
    // via explicit opt-in checked at operation time. Without any
    // verified boundary evidence it pauses rather than downgrades.
    if (input.capabilities.evidenceRef === null) {
      status = 'paused';
      reasons.push(
        'full-access requested but no verified OS boundary evidence on this machine; paused for explicit decision',
      );
    }
  }
  if (policy.containment === 'contained' && !containmentReady(input.capabilities)) {
    status = 'paused';
    reasons.push(
      `requested OS containment boundary is missing on ${input.capabilities.platform} (adapter verified: ${String(input.capabilities.containmentAdapterVerified)}); paused — no silent downgrade to no containment`,
    );
  }
  if (!ACCESS_MODES.includes(policy.accessMode) || !APPROVAL_POLICIES.includes(policy.approval)) {
    status = 'refused';
    reasons.push('unsupported access mode or approval policy refused');
  }

  const fmt = (p: AccessPolicy): string =>
    `${p.accessMode} / approvals=${p.approval} / containment=${p.containment}`;
  return {
    status,
    policy,
    requested,
    source: Object.keys(override).length > 0 ? 'task-override' : 'project-default',
    reasons,
    summary: {
      requested: `Requested: ${fmt(requested)}`,
      effective: `Effective: ${fmt(policy)} (${status})`,
      verifiedOnThisMachine: `Verified on this machine: containment=${containmentReady(input.capabilities) ? 'verified' : 'unavailable'} on ${input.capabilities.platform}`,
    },
  };
}

/** Enforcement-boundary check: re-evaluate every operation against the
 *  effective policy (never trust the preview alone). */
export function evaluateOperation(effective: EffectiveAccess, op: OperationRequest): Evaluation {
  if (effective.status === 'refused')
    {return { decision: 'deny', reason: effective.reasons.join('; ') || 'unsupported mode refused' };}
  if (effective.status === 'paused')
    {return {
      decision: 'pause',
      reason: effective.reasons.join('; ') || 'missing OS boundary — paused',
    };}
  const p = effective.policy;
  if (op.kind === 'read') {
    if (
      p.accessMode === 'planned-files' &&
      op.plannedTargets &&
      !op.plannedTargets.includes(op.target)
    ) {
      return { decision: 'deny', reason: `read target '${op.target}' is outside the planned set` };
    }
    return { decision: 'allow', reason: `read within ${p.accessMode}` };
  }
  if (op.kind === 'write') {
    if (p.accessMode === 'read-only')
      {return { decision: 'deny', reason: 'read-only policy denies writes' };}
    if (p.accessMode === 'planned-files' && !(op.plannedTargets ?? []).includes(op.target)) {
      return {
        decision: 'deny',
        reason: `write target '${op.target}' is not in the planned file set`,
      };
    }
    if (p.approval === 'never-ask' && !op.approved)
      {return { decision: 'deny', reason: 'never-ask policy denies unapproved writes' };}
    return { decision: 'allow', reason: `write within ${p.accessMode}` };
  }
  if (op.kind === 'network') {
    if (p.containment === 'contained')
      {return { decision: 'deny', reason: 'contained policy denies network access' };}
    return p.accessMode === 'full-access'
      ? { decision: 'allow', reason: 'full-access with no containment' }
      : { decision: 'deny', reason: 'network requires full-access' };
  }
  // command
  if (p.accessMode === 'read-only')
    {return { decision: 'deny', reason: 'read-only policy denies commands' };}
  if (p.approval === 'never-ask' && !op.approved)
    {return { decision: 'deny', reason: 'never-ask policy denies unapproved commands' };}
  if (p.approval === 'request-confirmation' && !op.approved) {
    return {
      decision: 'pause',
      reason: 'command requires individual confirmation before execution',
    };
  }
  if (p.accessMode === 'full-access' && !op.explicitOptIn) {
    return { decision: 'deny', reason: 'full-access commands require explicit opt-in' };
  }
  if (op.grant && (op.grant.target !== op.target || op.grant.kind !== op.kind)) {
    return {
      decision: 'deny',
      reason: 'grant is bound to a different target/kind and is unusable',
    };
  }
  return { decision: 'allow', reason: 'command approved within effective policy' };
}
