/**
 * Shared CLI provider adapter boundary (M1-1a).
 *
 * probe → start → normalized events → cancel / decision response.
 * Native event identities are scoped to (invocation, session); the
 * host event sequence is separate and monotonic per invocation.
 * Approval requests are persisted (here: in-memory ledger) with
 * native correlation, active invocation, expected run revision and
 * current policy BEFORE any reply. Duplicate input yields one host
 * decision; stale revisions are refused. Out-of-scope writes/shell
 * are denied without offering escalation.
 */

import type { CliCapabilityKey, CliProbeState, CliProfile, CliProviderId } from './capability.js';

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
  profile: CliProfile;
}

export interface NormalizedEvent {
  /** Host sequence, monotonic per invocation, separate from native ids. */
  hostSeq: number;
  invocationId: string;
  sessionId: string;
  /** Provider-native event id — meaningful only within invocation+session. */
  nativeId: string;
  kind: 'started' | 'output' | 'decision-request' | 'terminal' | 'interrupted';
  /** Redacted payload only. */
  payload: Record<string, unknown>;
}

export interface CliProbeResult {
  state: CliProbeState;
  key: CliCapabilityKey;
  detail: string;
}

export interface CliApprovalRequest {
  /** Duplicate-safe host key: native correlation + invocation + revision. */
  hostKey: string;
  nativeCorrelation: string;
  invocationId: string;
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

export interface CliInvocation {
  request: CliStartRequest;
  /** Normalized events in host-sequence order. */
  events: NormalizedEvent[];
  cancelled: boolean;
}

export interface CliProviderAdapter {
  readonly provider: CliProviderId;
  probe(): Promise<CliProbeResult>;
  start(request: CliStartRequest): Promise<CliInvocation>;
  cancel(invocation: CliInvocation): Promise<void>;
  respondDecision(approval: CliApprovalRequest): Promise<CliDecision>;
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
  return `${approval.invocationId}::${approval.nativeCorrelation}::${approval.runRevision}`;
}

/**
 * Approval ledger: persists requests before replies and deduplicates
 * by host key. The first decision for a host key wins; later inputs
 * with the same key return the stored decision (duplicate) and a
 * mismatched run revision is stale. Out-of-scope actions (write,
 * shell, or tools under the read-only profile) are denied without
 * escalation — approval is never offered for them.
 */
export class CliApprovalLedger {
  private readonly pending = new Map<string, CliApprovalRequest>();
  private readonly decided = new Map<string, CliDecision>();

  record(approval: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    const hostKey = approvalHostKey(approval);
    const existing = this.pending.get(hostKey);
    if (existing) {
      return existing;
    }
    const full: CliApprovalRequest = { ...approval, hostKey };
    this.pending.set(hostKey, full);
    return full;
  }

  decide(hostKey: string, currentRunRevision: string, profile: CliProfile): CliDecision {
    const prior = this.decided.get(hostKey);
    if (prior) {
      return { kind: 'duplicate' };
    }
    const approval = this.pending.get(hostKey);
    if (!approval) {
      return { kind: 'denied' };
    }
    if (approval.runRevision !== currentRunRevision) {
      this.decided.set(hostKey, { kind: 'stale' });
      return { kind: 'stale' };
    }
    if (profile !== 'read-only' || approval.action !== 'read') {
      this.decided.set(hostKey, { kind: 'denied-out-of-scope' });
      return { kind: 'denied-out-of-scope' };
    }
    this.decided.set(hostKey, { kind: 'approved' });
    return { kind: 'approved' };
  }
}
