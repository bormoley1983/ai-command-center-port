/**
 * Shared CLI provider adapter boundary (M1-1a).
 *
 * probe → start → normalized events → cancel / decision response.
 * Native event identities are scoped to (invocation, session); the
 * host event sequence is separate and monotonic per invocation.
 *
 * Approval handling is in-memory in this slice (a durable store is
 * a later slice — see implementation-notes.md). Requests are
 * recorded in the ledger BEFORE any reply, bound to an active
 * invocation (session, expected run revision, allowed reads and
 * policy), and deduplicated by host key: duplicate input yields one
 * host decision, stale revisions are refused, unrecorded decisions
 * are denied, and out-of-scope actions are denied without
 * escalation.
 */

export interface CliStartRequest {
  invocationId: string;
  sessionId: string;
  runId: string;
  /** Expected run revision for approval binding. */
  runRevision: string;
  role: string;
  /** Local-only tasks must not launch external CLIs. */
  localOnly: boolean;
  /** Read-only enforcement: allowed reads, denied writes/shell. */
  profile: 'read-only' | 'permissive';
  /** Approved read scopes; reads outside this set are denied. */
  allowedReads: string[];
}

export interface NormalizedEvent {
  /** Host sequence, monotonic per invocation, separate from native ids. */
  hostSeq: number;
  invocationId: string;
  sessionId: string;
  /** Provider-native event id — meaningful only within invocation+session. */
  nativeId: string;
  kind: 'started' | 'output' | 'decision-request' | 'terminal' | 'interrupted';
  /** Allowlisted payload only — raw provider output never appears here. */
  payload: Record<string, unknown>;
}

export interface CliProbeResult {
  state:
    | 'missing-installation'
    | 'incompatible-version'
    | 'unverified-authentication'
    | 'authentication-failure'
    | 'ready-read-only';
  key: import('./capability.js').CliCapabilityKey;
  detail: string;
}

export interface CliApprovalRequest {
  /** Duplicate-safe host key: native correlation + invocation + revision. */
  hostKey: string;
  nativeCorrelation: string;
  invocationId: string;
  /** Session binding: decisions must match the invocation's session. */
  sessionId: string;
  runRevision: string;
  policy: string;
  action: 'read' | 'write' | 'shell' | 'tool';
  target?: string;
}

export type CliDecision =
  | { kind: 'approved' }
  | { kind: 'denied' }
  | { kind: 'denied-out-of-scope' }
  | { kind: 'stale' }
  | { kind: 'duplicate' };

export type InvocationStatus = 'running' | 'stopped' | 'terminal' | 'uncertain';

export interface CliInvocation {
  request: CliStartRequest;
  /** Normalized events in host-sequence order. */
  events: NormalizedEvent[];
  status: InvocationStatus;
  cancelled: boolean;
}

export interface CliProviderAdapter {
  readonly provider: import('./capability.js').CliProviderId;
  probe(): Promise<CliProbeResult>;
  start(request: CliStartRequest): Promise<CliInvocation>;
  finish(invocation: CliInvocation): Promise<void>;
  cancel(invocation: CliInvocation): Promise<void>;
  /** Record a provider approval request BEFORE any reply. */
  requestApproval(approval: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest;
  /** Decide a previously recorded request against trusted context. */
  respondDecision(hostKey: string, context: DecisionContext): Promise<CliDecision>;
}

/**
 * Fail-closed start guard: a local-only task never launches an
 * external CLI, and only the read-only profile is supported.
 */
export function assertLaunchable(request: CliStartRequest): void {
  if (request.localOnly) {
    throw new Error('Local-only task cannot use external CLI providers');
  }
  if (request.profile !== 'read-only') {
    throw new Error(`Unsupported CLI profile: ${request.profile}`);
  }
}

export function approvalHostKey(approval: Omit<CliApprovalRequest, 'hostKey'>): string {
  return JSON.stringify([
    approval.invocationId,
    approval.sessionId,
    approval.nativeCorrelation,
    approval.runRevision,
  ]);
}

export interface DecisionContext {
  /** Authoritative invocation state (adapter-internal, not a caller copy). */
  invocation: CliInvocation;
  /** Trusted current revision/policy — never taken from the request. */
  currentRunRevision: string;
  currentPolicy: string;
}

/**
 * Approval ledger: records requests before replies and deduplicates
 * by host key. A decision is only made against the authoritative
 * active invocation — its status, session, run revision, policy
 * and read scope are enforced. The first decision for a host key
 * wins; later inputs with the same key return 'duplicate'.
 */
export class CliApprovalLedger {
  private readonly pending = new Map<string, CliApprovalRequest>();
  private readonly decided = new Map<string, CliDecision>();

  record(approval: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    const hostKey = approvalHostKey(approval);
    const existing = this.pending.get(hostKey);
    if (existing) {
      return Object.freeze({ ...existing });
    }
    const full: CliApprovalRequest = { ...structuredClone(approval), hostKey };
    this.pending.set(hostKey, full);
    return Object.freeze({ ...full });
  }

  decide(hostKey: string, context: DecisionContext): CliDecision {
    if (this.decided.has(hostKey)) {
      return { kind: 'duplicate' };
    }
    const approval = this.pending.get(hostKey);
    if (!approval) {
      return { kind: 'denied' };
    }
    const { invocation } = context;
    const bound =
      invocation.request.invocationId === approval.invocationId &&
      invocation.request.sessionId === approval.sessionId &&
      invocation.status === 'running';
    if (!bound || approval.runRevision !== context.currentRunRevision) {
      this.decided.set(hostKey, { kind: 'stale' });
      return { kind: 'stale' };
    }
    const outOfScope =
      context.currentPolicy !== approval.policy ||
      invocation.request.profile !== 'read-only' ||
      approval.action !== 'read' ||
      approval.target === undefined ||
      !invocation.request.allowedReads.includes(approval.target);
    const decision: CliDecision = outOfScope
      ? { kind: 'denied-out-of-scope' }
      : { kind: 'approved' };
    this.decided.set(hostKey, decision);
    return decision;
  }
}
