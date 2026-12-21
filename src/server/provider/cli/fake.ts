/**
 * Fake CLI provider adapter (M1-1a handoff): a deterministic
 * process/provider surface for both adapters, driven by fixture
 * envelope classes. No real CLI, no authentication, no network.
 */

import {
  approvalHostKey,
  assertLaunchable,
  type CliApprovalRequest,
  type CliDecision,
  type CliInvocation,
  type CliProviderAdapter,
  type CliProbeResult,
  type CliStartRequest,
  type NormalizedEvent,
} from './adapter.js';
import type { CliCapabilityKey, CliProbeState, CliProfile, CliProviderId } from './capability.js';
import { boundFrame } from './redaction.js';

export interface FakeCliOptions {
  probeState: CliProbeState;
  binaryVersion: string;
  profile: CliProfile;
  os?: string;
  /** Output frames emitted on start (redacted + bounded by the adapter). */
  frames?: string[];
}

export class FakeCliProviderAdapter implements CliProviderAdapter {
  readonly provider: CliProviderId;
  private readonly ledger = new Map<string, CliApprovalRequest>();
  private readonly decided = new Map<string, CliDecision>();

  constructor(
    provider: CliProviderId,
    private readonly options: FakeCliOptions,
  ) {
    this.provider = provider;
  }

  key(binaryIdentity: string): CliCapabilityKey {
    return {
      provider: this.provider,
      binaryIdentity,
      binaryVersion: this.options.binaryVersion,
      os: this.options.os ?? process.platform,
      effectiveProfile: this.options.profile,
    };
  }

  async probe(): Promise<CliProbeResult> {
    return {
      state: this.options.probeState,
      key: this.key('fake://host-configured'),
      detail: `fake probe: ${this.options.probeState}`,
    };
  }

  async start(request: CliStartRequest): Promise<CliInvocation> {
    assertLaunchable(request);
    const events: NormalizedEvent[] = [];
    let seq = 0;
    const push = (
      kind: NormalizedEvent['kind'],
      nativeId: string,
      payload: Record<string, unknown>,
    ): void => {
      events.push({
        hostSeq: ++seq,
        invocationId: request.invocationId,
        sessionId: request.sessionId,
        nativeId,
        kind,
        payload,
      });
    };
    push('started', 'native-1', { role: request.role });
    for (const [index, frame] of (this.options.frames ?? []).entries()) {
      push('output', `native-${index + 2}`, { text: boundFrame(frame) });
    }
    push('terminal', `native-${(this.options.frames ?? []).length + 2}`, { status: 'completed' });
    return { request, events, cancelled: false };
  }

  async cancel(invocation: CliInvocation): Promise<void> {
    invocation.cancelled = true;
    invocation.events.push({
      hostSeq: invocation.events.length + 1,
      invocationId: invocation.request.invocationId,
      sessionId: invocation.request.sessionId,
      nativeId: 'native-cancel',
      kind: 'interrupted',
      payload: { reason: 'cancelled' },
    });
  }

  async respondDecision(approval: Omit<CliApprovalRequest, 'hostKey'>): Promise<CliDecision> {
    const hostKey = approvalHostKey(approval);
    if (this.decided.has(hostKey)) {
      return { kind: 'duplicate' };
    }
    if (!this.ledger.has(hostKey)) {
      this.ledger.set(hostKey, { ...approval, hostKey });
    }
    const decision: CliDecision =
      approval.action !== 'read' || this.options.profile !== 'read-only'
        ? { kind: 'denied-out-of-scope' }
        : { kind: 'approved' };
    this.decided.set(hostKey, decision);
    return decision;
  }
}
