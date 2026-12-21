/**
 * Fake CLI provider adapter (M1-1a handoff): a deterministic
 * process/provider surface for both adapters, driven by fixture
 * envelope classes. No real CLI, no authentication, no network.
 *
 * Lifecycle is explicit: start → running; finish → terminal (once);
 * cancel → stopped (idempotent, only from running); markUncertain
 * → uncertain. Decisions go through the shared CliApprovalLedger
 * bound to the active invocation.
 */

import {
  CliApprovalLedger,
  assertLaunchable,
  type CliApprovalRequest,
  type CliDecision,
  type CliInvocation,
  type CliProbeResult,
  type CliProviderAdapter,
  type CliStartRequest,
} from './adapter.js';
import type { CliCapabilityKey, CliProbeState, CliProfile, CliProviderId } from './capability.js';
import { redactFrameStream } from './redaction.js';

export interface FakeCliOptions {
  probeState: CliProbeState;
  binaryVersion: string;
  profile: CliProfile;
  os?: string;
  /** Output frames emitted on start (redacted as a stream, bounded). */
  frames?: string[];
}

export class FakeCliProviderAdapter implements CliProviderAdapter {
  readonly provider: CliProviderId;
  readonly ledger = new CliApprovalLedger();
  private readonly invocations = new Map<string, CliInvocation>();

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
    const invocation: CliInvocation = { request, events: [], status: 'running', cancelled: false };
    this.invocations.set(request.invocationId, invocation);
    const push = (
      kind: import('./adapter.js').NormalizedEvent['kind'],
      nativeId: string,
      payload: Record<string, unknown>,
    ): void => {
      invocation.events.push({
        hostSeq: invocation.events.length + 1,
        invocationId: request.invocationId,
        sessionId: request.sessionId,
        nativeId,
        kind,
        payload,
      });
    };
    push('started', 'native-1', { role: request.role });
    for (const [index, text] of redactFrameStream(this.options.frames ?? []).entries()) {
      push('output', `native-${index + 2}`, { text });
    }
    return invocation;
  }

  async finish(invocation: CliInvocation): Promise<void> {
    if (invocation.status !== 'running') {
      return;
    }
    invocation.status = 'terminal';
    invocation.events.push({
      hostSeq: invocation.events.length + 1,
      invocationId: invocation.request.invocationId,
      sessionId: invocation.request.sessionId,
      nativeId: 'native-terminal',
      kind: 'terminal',
      payload: { status: 'completed' },
    });
  }

  async cancel(invocation: CliInvocation): Promise<void> {
    if (invocation.status !== 'running') {
      return; // idempotent: cancelling a stopped/terminal/uncertain invocation is a no-op
    }
    invocation.status = 'stopped';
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

  /** Mark a running invocation uncertain (transport interruption, outcome unknown). */
  markUncertain(invocation: CliInvocation): void {
    if (invocation.status === 'running') {
      invocation.status = 'uncertain';
    }
  }

  async respondDecision(approval: Omit<CliApprovalRequest, 'hostKey'>): Promise<CliDecision> {
    const invocation = this.invocations.get(approval.invocationId);
    if (!invocation) {
      return { kind: 'denied' };
    }
    const recorded = this.ledger.record(approval);
    return this.ledger.decide(recorded.hostKey, {
      invocation,
      currentRunRevision: invocation.request.runRevision,
      currentPolicy: approval.policy,
    });
  }
}
