/**
 * Fake CLI provider adapter (M1-1a handoff): a deterministic
 * process/provider surface for both adapters, driven by fixture
 * envelope classes. No real CLI, no authentication, no network.
 *
 * Authoritative invocation state is kept adapter-internal; callers
 * receive snapshots. Lifecycle is explicit: start → running;
 * finish → terminal (once); cancel → stopped (idempotent, only
 * from running); markUncertain → uncertain. Decisions go through
 * the shared CliApprovalLedger, recorded before replying, against
 * trusted context — never against the request itself.
 *
 * Output events carry safe structured metadata only (frame counts
 * and byte lengths); provider text never enters normalized events.
 * Redaction is exercised separately by redactFrameStream tests.
 */

import {
  CliApprovalLedger,
  assertLaunchable,
  classifyFinish,
  type CliApprovalRequest,
  type CliDecision,
  type CliFinishEvidence,
  type CliInvocation,
  type CliProbeResult,
  type CliProviderAdapter,
  type CliStartRequest,
  type DecisionContext,
  type NormalizedEvent,
  approvalHostKey,
} from './adapter.js';
import { FileCliApprovalStore } from './approval-store.js';
import { FileCliIntentStore } from './intent-store.js';
import { redactFrameStream } from './redaction.js';
import type { CliCapabilityKey, CliProbeState, CliProfile, CliProviderId } from './capability.js';

export interface FakeCliOptions {
  probeState: CliProbeState;
  binaryVersion: string;
  profile: CliProfile;
  os?: string;
  /** Simulated provider frames (metadata only in emitted events). */
  frames?: string[];
  /** Durable approval store path; records/decisions persist before reply. */
  approvalStorePath?: string;
  /** Durable intent store path; intent persists before launch. */
  intentStorePath?: string;
}

export class FakeCliProviderAdapter implements CliProviderAdapter {
  readonly provider: CliProviderId;
  readonly ledger: CliApprovalLedger;
  constructor(
    provider: CliProviderId,
    private readonly options: FakeCliOptions,
  ) {
    this.provider = provider;
    this.ledger = options.approvalStorePath
      ? new CliApprovalLedger(new FileCliApprovalStore(options.approvalStorePath))
      : new CliApprovalLedger();
    this.intentStore = options.intentStorePath
      ? new FileCliIntentStore(options.intentStorePath)
      : undefined;
  }
  private readonly intentStore?: FileCliIntentStore;
  private readonly authoritative = new Map<string, CliInvocation>();
  private readonly seenInvocationIds = new Set<string>();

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
    // Invocation IDs are single-use unless a prior uncertain outcome
    // was reconciled: the ledger keys approvals by invocation +
    // session, and an ambiguous effect must be reconciled before
    // any retry reuses the identity.
    if (this.seenInvocationIds.has(request.invocationId)) {
      const prior = this.intentStore?.load().find((i) => i.invocationId === request.invocationId);
      // Only an explicitly reconciled uncertain outcome may retry;
      // every other reuse (including unreconciled uncertainty) is
      // rejected — reconciliation is never implicit.
      if (prior?.state !== 'uncertain' || !prior?.reconciled) {
        throw new Error(
          `Invocation ${request.invocationId} was already used` +
            (prior?.state === 'uncertain' ? '; reconcile its uncertain outcome before retry' : ''),
        );
      }
    }
    // Persist intent BEFORE any launch; a persistence failure is
    // fail-closed and no invocation becomes running.
    if (this.intentStore) {
      this.intentStore.recordIntent(request);
      this.intentStore.markRunning(request.invocationId);
    }
    this.seenInvocationIds.add(request.invocationId);
    const internal: CliInvocation = {
      request: structuredClone(request),
      events: [],
      status: 'running',
      cancelled: false,
      bufferedOutput: redactFrameStream(this.options.frames ?? []),
    };
    this.authoritative.set(request.invocationId, internal);
    const push = (
      kind: NormalizedEvent['kind'],
      nativeId: string,
      payload: Record<string, unknown>,
    ): void => {
      internal.events.push({
        hostSeq: internal.events.length + 1,
        invocationId: request.invocationId,
        sessionId: request.sessionId,
        nativeId,
        kind,
        payload,
      });
    };
    push('started', 'native-1', { role: request.role });
    (this.options.frames ?? []).forEach((text, index) => {
      push('output', `native-${index + 2}`, { frameBytes: Buffer.byteLength(text) });
    });
    return this.snapshot(request.invocationId);
  }

  /** Fresh snapshot of authoritative state (for tests/operators). */
  get(invocationId: string): CliInvocation {
    return this.snapshot(invocationId);
  }

  private snapshot(invocationId: string): CliInvocation {
    const internal = this.authoritative.get(invocationId)!;
    return structuredClone(internal);
  }

  private internal(invocation: CliInvocation): CliInvocation {
    const found = this.authoritative.get(invocation.request.invocationId);
    if (found?.request.sessionId !== invocation.request.sessionId) {
      throw new Error(`Unknown invocation ${invocation.request.invocationId}`);
    }
    return found;
  }

  async finish(
    invocation: CliInvocation,
    evidence: CliFinishEvidence = { providerStatus: 'completed', exitCode: 0, processAlive: false },
  ): Promise<void> {
    const internal = this.internal(invocation);
    if (internal.status !== 'running') {
      return;
    }
    const outcome = classifyFinish(evidence);
    if (outcome === 'uncertain') {
      // Provider status and local process evidence disagree (or the
      // status is unsupported): the effect is ambiguous, so record
      // uncertainty instead of a terminal success/failure.
      internal.status = 'uncertain';
      this.intentStore?.markUncertain(internal.request.invocationId);
      return;
    }
    internal.status = 'terminal';
    this.intentStore?.markTerminal(internal.request.invocationId);
    internal.events.push({
      hostSeq: internal.events.length + 1,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: 'native-terminal',
      kind: 'terminal',
      payload: { status: outcome },
    });
  }

  async cancel(invocation: CliInvocation): Promise<void> {
    const internal = this.internal(invocation);
    if (internal.status !== 'running') {
      return; // idempotent: cancelling a stopped/terminal/uncertain invocation is a no-op
    }
    internal.status = 'stopped';
    this.intentStore?.markStopped(internal.request.invocationId);
    internal.cancelled = true;
    internal.events.push({
      hostSeq: internal.events.length + 1,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: 'native-cancel',
      kind: 'interrupted',
      payload: { reason: 'cancelled' },
    });
  }

  /** Mark a running invocation uncertain (transport interruption, outcome unknown). */
  markUncertain(invocation: CliInvocation): void {
    const internal = this.internal(invocation);
    if (internal.status === 'running') {
      internal.status = 'uncertain';
      this.intentStore?.markUncertain(internal.request.invocationId);
    }
  }

  /** Reconcile an uncertain outcome; required before any retry. */
  async reconcileUncertain(invocationId: string): Promise<boolean> {
    if (!this.intentStore) {
      const internal = this.authoritative.get(invocationId);
      return internal?.status === 'uncertain' ? true : false;
    }
    return this.intentStore.reconcile(invocationId);
  }

  requestApproval(approval: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    // Idempotent re-record of an already-persisted request returns it
    // without requiring a (possibly new) active invocation.
    if (this.ledger.has(approvalHostKey(approval))) {
      return this.ledger.record(approval);
    }
    const internal = this.authoritative.get(approval.invocationId);
    if (internal?.request.sessionId !== approval.sessionId || internal?.status !== 'running') {
      throw new Error(`No active invocation for approval (invocation ${approval.invocationId})`);
    }
    return this.ledger.record(approval);
  }

  async respondDecision(hostKey: string, context: DecisionContext): Promise<CliDecision> {
    // Resolve the authoritative invocation by identity; never trust
    // the caller-supplied object for status, session or scope.
    const claimed = context.invocation?.request;
    const internal = claimed ? this.authoritative.get(claimed.invocationId) : undefined;
    if (!claimed || internal?.request.sessionId !== claimed.sessionId) {
      return { kind: 'denied' };
    }
    return this.ledger.decide(hostKey, {
      invocation: internal,
      currentRunRevision: context.currentRunRevision,
      currentPolicy: context.currentPolicy,
    });
  }
}
