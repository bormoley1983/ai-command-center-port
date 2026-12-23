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
  /** Host sequence, monotonic per invocation across attempts. */
  hostSeq: number;
  /** Launch attempt that produced this event. */
  attempt: number;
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
    | 'permission-mode-denied'
    | 'ready-read-only';
  key: import('./capability.js').CliCapabilityKey;
  detail: string;
  /** Effective config explicitly reports features.shell_tool false. */
  shellToolDisabled?: boolean;
}

export interface CliApprovalRequest {
  /** Duplicate-safe host key: native correlation + invocation + attempt. */
  hostKey: string;
  nativeCorrelation: string;
  invocationId: string;
  /** Launch attempt; a retry after reconciliation is a distinct identity. */
  attempt?: number;
  /** Session binding: decisions must match the invocation's session. */
  sessionId: string;
  runRevision: string;
  policy: string;
  action: 'read' | 'write' | 'shell' | 'tool';
  /** For shell approvals: whether the requested command appears to create or modify a file. */
  createsFile?: boolean;
  /** Redacted, length-bounded shell command text (shell approvals only). */
  command?: string;
  target?: string;
  /** Extra provider tools requested beyond the read-only role — always denied. */
  extraTools?: string[];
  /** Provider config overrides requested — always denied for read-only roles. */
  configOverrides?: string[];
  /** Provider-advertised profile; a permissive claim never widens host scope. */
  providerProfile?: string;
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
  /** Launch attempt number (1-based); distinct after a reconciled retry. */
  attempt: number;
  /** Normalized events in host-sequence order. */
  events: NormalizedEvent[];
  status: InvocationStatus;
  cancelled: boolean;
  /** Redacted, bounded buffered output (never raw provider text). */
  bufferedOutput: string[];
}

/**
 * Local process evidence paired with a provider terminal status.
 * A known successful completion requires a supported terminal
 * provider status AND consistent local evidence (clean exit, no
 * live child). Mismatched or unsupported evidence leaves the
 * invocation uncertain — never assumed successful.
 */
export interface CliFinishEvidence {
  providerStatus: string;
  exitCode: number | null;
  processAlive: boolean;
}

export const SUCCESS_TERMINAL_STATUSES = ['completed', 'success', 'ok'] as const;
export const FAILURE_TERMINAL_STATUSES = ['failed', 'error'] as const;

export function classifyFinish(evidence: CliFinishEvidence): 'completed' | 'failed' | 'uncertain' {
  if (
    (SUCCESS_TERMINAL_STATUSES as readonly string[]).includes(evidence.providerStatus) &&
    evidence.exitCode === 0 &&
    !evidence.processAlive
  ) {
    return 'completed';
  }
  if ((FAILURE_TERMINAL_STATUSES as readonly string[]).includes(evidence.providerStatus)) {
    return 'failed';
  }
  return 'uncertain';
}

export interface CliProviderAdapter {
  readonly provider: import('./capability.js').CliProviderId;
  probe(): Promise<CliProbeResult>;
  start(request: CliStartRequest): Promise<CliInvocation>;
  /** Authoritative current view of an invocation (latest attempt). */
  get(invocationId: string): CliInvocation;
  /** Evidence is required: no success is inferred without it. */
  finish(invocation: CliInvocation, evidence: CliFinishEvidence): Promise<void>;
  cancel(invocation: CliInvocation): Promise<void>;
  /** Reconcile an uncertain invocation so a retry may be attempted. */
  reconcileUncertain(invocationId: string): Promise<boolean>;
  /** Classify abandoned intent/running rows from a crashed process as uncertain. */
  /** Classify abandoned rows of a dead owner as uncertain; requires the dead owner's id. */
  recoverAbandoned(
    deadOwnerId: string,
    deadProof: 'verified-dead',
  ): import('./intent-store.js').OperationIntent[];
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

export function legacyApprovalHostKey(approval: Omit<CliApprovalRequest, 'hostKey'>): string {
  return JSON.stringify([approval.invocationId, approval.sessionId, approval.nativeCorrelation]);
}

export function approvalHostKey(approval: Omit<CliApprovalRequest, 'hostKey'>): string {
  // runRevision is deliberately NOT part of the dedup key: it is a
  // validation field stored on the first record, so a resubmission
  // with a different revision is a duplicate of the first record,
  // not a second decision opportunity. The attempt IS part of the
  // key: a reconciled retry is a distinct identity, so stale
  // requests from a previous attempt cannot bind to the replacement.
  return JSON.stringify([
    approval.invocationId,
    approval.sessionId,
    approval.attempt ?? 1,
    approval.nativeCorrelation,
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
  private readonly store?: import('./approval-store.js').FileCliApprovalStore;

  constructor(store?: import('./approval-store.js').FileCliApprovalStore) {
    this.store = store;
    if (store) {
      // Migrate legacy pending records (pre-attempt): stamp attempt 1
      // and recompute their host keys transactionally.
      const snap = store.load();
      if (snap.pending.some((r) => r.attempt === undefined)) {
        const { snapshot } = store.withTransaction((s) => {
          // Stamp attempt only; keep the stored host key until
          // record() migrates it, so pre-migration lookups still work.
          s.pending = s.pending.map((r) => ({ ...structuredClone(r), attempt: r.attempt ?? 1 }));
          return [undefined, true] as const;
        });
        this.publish(snapshot);
      }
      const snap2 = store.load();
      for (const r of snap2.pending) {
        this.pending.set(r.hostKey, structuredClone(r));
      }
      for (const d of snap2.decided) {
        this.decided.set(d.hostKey, structuredClone(d.decision));
      }
    }
  }

  /** Existing record by identity; attempt-scoped when attempt is given. */
  findByIdentity(
    invocationId: string,
    sessionId: string,
    nativeCorrelation: string,
    attempt?: number,
  ): CliApprovalRequest | undefined {
    const matches = (r: CliApprovalRequest): boolean =>
      r.invocationId === invocationId &&
      r.sessionId === sessionId &&
      r.nativeCorrelation === nativeCorrelation &&
      (attempt === undefined || (r.attempt ?? 1) === attempt);
    if (this.store) {
      return this.store.load().pending.find(matches);
    }
    return [...this.pending.values()].find(matches);
  }

  /** Remove pending records by identity (e.g. a native denial supersedes a tool use). */
  invalidateByIdentity(
    invocationId: string,
    sessionId: string,
    nativeCorrelation: string,
    attempt?: number,
  ): boolean {
    const matches = (r: CliApprovalRequest): boolean =>
      r.invocationId === invocationId &&
      r.sessionId === sessionId &&
      r.nativeCorrelation === nativeCorrelation &&
      (attempt === undefined || (r.attempt ?? 1) === attempt);
    if (this.store) {
      const { result, snapshot } = this.store.withTransaction((snap) => {
        const next = snap.pending.filter((r) => !matches(r));
        const changed = next.length !== snap.pending.length;
        snap.pending = next;
        return [changed, changed] as const;
      });
      if (result) {this.publish(snapshot);}
      return result;
    }
    let changed = false;
    for (const [key, r] of [...this.pending.entries()]) {
      if (matches(r)) { this.pending.delete(key); changed = true; }
    }
    return changed;
  }

  /**
   * Atomically replace any pending record for this identity with the
   * denial record: invalidation and insertion share one durable
   * transaction (or one in-memory pass), so no decision can observe
   * the gap and a failure cannot leave no durable denial.
   */
  recordDenial(input: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    const approval: Omit<CliApprovalRequest, 'hostKey'> = {
      ...structuredClone(input),
      attempt: input.attempt ?? 1,
    };
    const hostKey = approvalHostKey(approval);
    const matches = (r: CliApprovalRequest): boolean =>
      r.invocationId === approval.invocationId &&
      r.sessionId === approval.sessionId &&
      r.nativeCorrelation === approval.nativeCorrelation &&
      (r.attempt ?? 1) === (approval.attempt ?? 1);
    if (this.store) {
      const { result, snapshot } = this.store.withTransaction((snap) => {
        const kept = snap.pending.filter((r) => !matches(r));
        const existing = kept.find((r) => r.hostKey === hostKey);
        if (existing || snap.decided.some((d) => d.hostKey === hostKey)) {
          snap.pending = kept;
          return [existing ?? { ...structuredClone(approval), hostKey }, true] as const;
        }
        const full: CliApprovalRequest = { ...structuredClone(approval), hostKey };
        kept.push(structuredClone(full));
        snap.pending = kept;
        return [full, true] as const;
      });
      this.publish(snapshot);
      return Object.freeze(structuredClone(result));
    }
    for (const [key, r] of [...this.pending.entries()]) {
      if (matches(r)) { this.pending.delete(key); }
    }
    return this.record(approval);
  }

  has(hostKey: string): boolean {
    if (this.store) {
      const snap = this.store.load();
      return (
        snap.pending.some((r) => r.hostKey === hostKey) ||
        snap.decided.some((d) => d.hostKey === hostKey)
      );
    }
    return this.pending.has(hostKey) || this.decided.has(hostKey);
  }

  private publish(snapshot: import('./approval-store.js').ApprovalStoreSnapshot): void {
    this.pending.clear();
    this.decided.clear();
    for (const r of snapshot.pending) {
      this.pending.set(r.hostKey, structuredClone(r));
    }
    for (const d of snapshot.decided) {
      this.decided.set(d.hostKey, structuredClone(d.decision));
    }
  }

  record(input: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    const approval: Omit<CliApprovalRequest, 'hostKey'> = {
      ...structuredClone(input),
      attempt: input.attempt ?? 1,
    };
    const hostKey = approvalHostKey(approval);
    if (this.store) {
      const { result, snapshot } = this.store.withTransaction((snap) => {
        // Legacy (pre-attempt) entries canonicalize to attempt 1,
        // regardless of the attempt on the arriving request.
        const legacyKeys = [
          legacyApprovalHostKey(approval),
          JSON.stringify([
            approval.invocationId,
            approval.sessionId,
            0,
            approval.nativeCorrelation,
          ]),
        ];
        const canonical = { ...structuredClone(approval), attempt: 1 };
        const canonicalKey = approvalHostKey(canonical);
        snap.decided = snap.decided.map((d) =>
          legacyKeys.includes(d.hostKey) ? { ...d, hostKey: canonicalKey } : d,
        );
        const legacy = snap.pending.find((r) => legacyKeys.includes(r.hostKey));
        if (legacy) {
          const migrated = {
            ...structuredClone(legacy),
            attempt: 1,
            hostKey: canonicalKey,
          };
          snap.pending = snap.pending.map((r) => (legacyKeys.includes(r.hostKey) ? migrated : r));
        }
        const existing = snap.pending.find((r) => r.hostKey === hostKey);
        if (existing || snap.decided.some((d) => d.hostKey === hostKey)) {
          const result: CliApprovalRequest = existing ?? {
            ...structuredClone(approval),
            hostKey,
          };
          return [result, true] as const;
        }
        const full: CliApprovalRequest = { ...structuredClone(approval), hostKey };
        snap.pending.push(structuredClone(full));
        return [full, true] as const;
      });
      this.publish(snapshot);
      return Object.freeze(structuredClone(result));
    }
    const existing = this.pending.get(hostKey);
    if (existing) {
      return Object.freeze(structuredClone(existing));
    }
    const full: CliApprovalRequest = { ...structuredClone(approval), hostKey };
    this.pending.set(hostKey, full);
    return Object.freeze(structuredClone(full));
  }

  decide(hostKey: string, context: DecisionContext, recheck?: () => boolean): CliDecision {
    const compute = (approval: CliApprovalRequest | undefined): CliDecision => {
      if (!approval) {
        return { kind: 'denied' };
      }
      const { invocation } = context;
      const bound =
        invocation.request.invocationId === approval.invocationId &&
        invocation.request.sessionId === approval.sessionId &&
        (approval.attempt ?? 1) === (invocation.attempt ?? 1) &&
        invocation.status === 'running';
      if (!bound || approval.runRevision !== context.currentRunRevision) {
        return { kind: 'stale' };
      }
      const outOfScope =
        context.currentPolicy !== approval.policy ||
        invocation.request.profile !== 'read-only' ||
        (approval.providerProfile !== undefined && approval.providerProfile !== 'read-only') ||
        (approval.extraTools?.length ?? 0) > 0 ||
        (approval.configOverrides?.length ?? 0) > 0 ||
        approval.action !== 'read' ||
        approval.target === undefined ||
        !invocation.request.allowedReads.includes(approval.target);
      return outOfScope ? { kind: 'denied-out-of-scope' } : { kind: 'approved' };
    };
    if (this.store) {
      const { result, snapshot } = this.store.withTransaction((snap) => {
        if (snap.decided.some((d) => d.hostKey === hostKey)) {
          return [{ kind: 'duplicate' }, false] as const;
        }
        const approval = snap.pending.find((r) => r.hostKey === hostKey);
        if (!approval) {
          return [{ kind: 'denied' }, false] as const;
        }
        if (recheck && !recheck()) {
          return [{ kind: 'stale' }, false] as const;
        }
        const decision = compute(approval);
        snap.decided.push({ hostKey, decision: structuredClone(decision) });
        return [decision, true] as const;
      });
      this.publish(snapshot);
      return result;
    }
    if (this.decided.has(hostKey)) {
      return { kind: 'duplicate' };
    }
    const approval = this.pending.get(hostKey);
    const decision = compute(approval);
    if (decision.kind !== 'denied') {
      this.decided.set(hostKey, decision);
    }
    return decision;
  }
}
