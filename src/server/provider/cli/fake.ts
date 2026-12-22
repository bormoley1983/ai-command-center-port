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
} from './adapter.js';
import { FileCliApprovalStore } from './approval-store.js';
import { FileCliIntentStore } from './intent-store.js';
import { resolve } from 'node:path';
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
  ownerAlive?: (ownerId: string) => boolean;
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
      ? new FileCliIntentStore(options.intentStorePath, { ownerAlive: options.ownerAlive })
      : undefined;
  }
  private readonly intentStore?: FileCliIntentStore;
  /** Keyed by `${invocationId}#${attempt}`: retries are distinct handles. */
  private readonly authoritative = new Map<string, CliInvocation>();
  private readonly seenInvocationIds = new Set<string>();
  private readonly attemptCounts = new Map<string, number>();
  private readonly hostSeqCounts = new Map<string, number>();

  private attemptKey(invocationId: string, attempt: number): string {
    return `${invocationId}#${attempt}`;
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
    let attempt = (this.attemptCounts.get(request.invocationId) ?? 0) + 1;
    if (this.intentStore) {
      attempt = this.intentStore.recordIntent(request).attempt;
      if (!this.intentStore.markRunning(request.invocationId, attempt)) {
        throw new Error(
          `Fail-closed: running transition did not commit for ${request.invocationId}`,
        );
      }
    }
    this.attemptCounts.set(request.invocationId, attempt);
    this.seenInvocationIds.add(request.invocationId);
    const internal: CliInvocation = {
      request: structuredClone(request),
      attempt,
      events: [],
      status: 'running',
      cancelled: false,
      bufferedOutput: redactFrameStream(this.options.frames ?? []),
    };
    this.authoritative.set(this.attemptKey(request.invocationId, attempt), internal);
    let nextSeq = this.intentStore
      ? this.intentStore.nextHostSeq(request.invocationId)
      : (this.hostSeqCounts.get(request.invocationId) ?? 0) + 1;
    this.hostSeqCounts.set(request.invocationId, nextSeq);
    if (this.intentStore) {
      this.intentStore.advanceHostSeq(request.invocationId, nextSeq);
    }
    const push = (
      kind: NormalizedEvent['kind'],
      nativeId: string,
      payload: Record<string, unknown>,
    ): void => {
      internal.events.push({
        hostSeq: nextSeq++,
        attempt,
        invocationId: request.invocationId,
        sessionId: request.sessionId,
        nativeId: `native-${attempt}-${nativeId}`,
        kind,
        payload,
      });
      this.hostSeqCounts.set(request.invocationId, nextSeq - 1);
      if (this.intentStore) {
        this.intentStore.advanceHostSeq(request.invocationId, nextSeq - 1);
      }
    };
    push('started', '1', { role: request.role });
    (this.options.frames ?? []).forEach((text, index) => {
      push('output', `${index + 2}`, { frameBytes: Buffer.byteLength(text) });
    });
    return this.snapshot(request.invocationId, attempt);
  }

  /** Fresh snapshot of the latest attempt's authoritative state. */
  get(invocationId: string): CliInvocation {
    const attempt = this.attemptCounts.get(invocationId) ?? 1;
    return this.snapshot(invocationId, attempt);
  }

  private snapshot(invocationId: string, attempt: number): CliInvocation {
    const internal = this.authoritative.get(this.attemptKey(invocationId, attempt))!;
    return structuredClone(internal);
  }

  private internal(invocation: CliInvocation): CliInvocation {
    const found = this.authoritative.get(
      this.attemptKey(invocation.request.invocationId, invocation.attempt ?? 1),
    );
    if (found?.request.sessionId === invocation.request.sessionId) {
      return found;
    }
    const anyAttempt = [...this.authoritative.values()].some(
      (v) => v.request.invocationId === invocation.request.invocationId,
    );
    throw new Error(
      anyAttempt
        ? `Stale invocation handle ${invocation.request.invocationId}#${invocation.attempt ?? 1}`
        : `Unknown invocation ${invocation.request.invocationId}`,
    );
  }

  async finish(invocation: CliInvocation, evidence: CliFinishEvidence): Promise<void> {
    const internal = this.internal(invocation);
    if (internal.status !== 'running') {
      return;
    }
    const outcome = classifyFinish(evidence);
    // Persist the transition BEFORE mutating memory: a failed write
    // leaves the invocation running, never a false terminal state.
    if (outcome === 'uncertain') {
      if (
        this.intentStore &&
        !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)
      ) {
        return; // transition refused (not running / wrong owner): memory unchanged
      }
      internal.status = 'uncertain';
      return;
    }
    if (
      this.intentStore &&
      !this.intentStore.markTerminal(internal.request.invocationId, internal.attempt)
    ) {
      return;
    }
    internal.status = 'terminal';
    const terminalSeq = (this.hostSeqCounts.get(internal.request.invocationId) ?? 0) + 1;
    this.hostSeqCounts.set(internal.request.invocationId, terminalSeq);
    internal.events.push({
      hostSeq: terminalSeq,
      attempt: internal.attempt,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: `native-${internal.attempt}-terminal`,
      kind: 'terminal',
      payload: { status: outcome },
    });
  }

  async cancel(invocation: CliInvocation): Promise<void> {
    const internal = this.internal(invocation);
    if (internal.status !== 'running') {
      return; // idempotent: cancelling a stopped/terminal/uncertain invocation is a no-op
    }
    if (
      this.intentStore &&
      !this.intentStore.markStopped(internal.request.invocationId, internal.attempt)
    ) {
      return;
    }
    internal.status = 'stopped';
    internal.cancelled = true;
    const cancelSeq = (this.hostSeqCounts.get(internal.request.invocationId) ?? 0) + 1;
    this.hostSeqCounts.set(internal.request.invocationId, cancelSeq);
    internal.events.push({
      hostSeq: cancelSeq,
      attempt: internal.attempt,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: `native-${internal.attempt}-cancel`,
      kind: 'interrupted',
      payload: { reason: 'cancelled' },
    });
  }

  /** Mark a running invocation uncertain (transport interruption, outcome unknown). */
  markUncertain(invocation: CliInvocation): void {
    const internal = this.internal(invocation);
    if (internal.status === 'running') {
      if (
        this.intentStore &&
        !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)
      ) {
        return;
      }
      internal.status = 'uncertain';
    }
  }

  /** Owning intent-store id (undefined without a durable store). */
  get ownerId(): string | undefined {
    return this.intentStore?.ownerId;
  }

  recoverAbandoned(
    deadOwnerId: string,
    deadProof: 'verified-dead',
  ): import('./intent-store.js').OperationIntent[] {
    return this.intentStore?.recoverAbandoned(deadOwnerId, deadProof) ?? [];
  }

  /** Reconcile an uncertain outcome; required before any retry. */
  async reconcileUncertain(invocationId: string): Promise<boolean> {
    if (!this.intentStore) {
      const internal = this.authoritative.get(invocationId);
      return internal?.status === 'uncertain' ? true : false;
    }
    return this.intentStore.reconcile(invocationId);
  }

  requestApproval(input: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    // Resolve the current (latest running) attempt first so new work
    // is stamped with it, never the oldest matching attempt.
    const active = [...this.authoritative.values()]
      .filter(
        (v) =>
          v.request.invocationId === input.invocationId &&
          v.request.sessionId === input.sessionId &&
          v.status === 'running',
      )
      .sort((a, b) => (b.attempt ?? 1) - (a.attempt ?? 1))[0];
    if (input.attempt !== undefined) {
      const existing = this.ledger.findByIdentity(
        input.invocationId,
        input.sessionId,
        input.nativeCorrelation,
        input.attempt,
      );
      if (existing) {
        return this.ledger.record(existing);
      }
      if (active?.attempt !== input.attempt) {
        throw new Error(`No active invocation for approval (invocation ${input.invocationId})`);
      }
      return this.ledger.record(structuredClone(input));
    }
    if (active) {
      const stamped: Omit<CliApprovalRequest, 'hostKey'> = {
        ...structuredClone(input),
        attempt: active.attempt,
      };
      const existing = this.ledger.findByIdentity(
        input.invocationId,
        input.sessionId,
        input.nativeCorrelation,
        active.attempt,
      );
      if (existing) {
        return this.ledger.record(existing);
      }
      return this.ledger.record(stamped);
    }
    // No live invocation (e.g. fresh adapter): return a persisted
    // record as-is if one exists under this identity.
    const existing = this.ledger.findByIdentity(
      input.invocationId,
      input.sessionId,
      input.nativeCorrelation,
    );
    if (existing) {
      return this.ledger.record(existing);
    }
    throw new Error(`No active invocation for approval (invocation ${input.invocationId})`);
  }

  async respondDecision(hostKey: string, context: DecisionContext): Promise<CliDecision> {
    // Resolve the authoritative invocation by identity; never trust
    // the caller-supplied object for status, session or scope.
    const claimed = context.invocation as unknown as
      (CliInvocation & { request?: CliStartRequest }) | CliStartRequest | undefined;
    const claimedRequest =
      claimed && 'request' in claimed ? (claimed as CliInvocation).request : claimed;
    const claimedAttempt =
      claimed && 'request' in claimed ? ((claimed as CliInvocation).attempt ?? 1) : 1;
    const internal = claimedRequest
      ? this.authoritative.get(this.attemptKey(claimedRequest.invocationId, claimedAttempt))
      : undefined;
    if (!claimedRequest || internal?.request.sessionId !== claimedRequest.sessionId) {
      return { kind: 'denied' };
    }
    if (
      this.intentStore &&
      !this.intentStore.isCurrentAttempt(
        claimedRequest.invocationId,
        claimedAttempt,
        this.intentStore.ownerId,
      )
    ) {
      return { kind: 'stale' };
    }
    // When both tables share one SQLite database, the ledger's own
    // BEGIN IMMEDIATE write transaction is the fence: it excludes
    // ownership transitions from other connections. A separate
    // publication fence would deadlock the ledger write.
    const sharesDatabase =
      this.intentStore !== undefined &&
      this.options.approvalStorePath !== undefined &&
      resolve(this.intentStore.canonicalTarget()) ===
        resolve(new FileCliApprovalStore(this.options.approvalStorePath).canonicalTarget());
    const releasePublication =
      this.intentStore && !sharesDatabase ? this.intentStore.beginPublication() : undefined;
    try {
      return this.ledger.decide(
        hostKey,
        {
          invocation: internal,
          currentRunRevision: context.currentRunRevision,
          currentPolicy: context.currentPolicy,
        },
        this.intentStore
          ? (): boolean =>
              this.intentStore!.isCurrentAttempt(
                claimedRequest.invocationId,
                claimedAttempt,
                this.intentStore!.ownerId,
              )
          : undefined,
      );
    } finally {
      releasePublication?.();
    }
  }
}
