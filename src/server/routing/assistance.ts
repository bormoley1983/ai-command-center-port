import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { StoreLockedError, withStoreLock } from '../store-lock.js';
import type { AppDatabase } from '../db/database.js';

export type Preset = 'local-worker' | 'cloud-reviewer' | 'local-with-assistance';
export interface RouteGrant {
  destination: string;
  role: string;
  dataClasses: string[];
  triggers: string[];
  localOnlyCeiling: boolean;
  maxRoundsPerSegment: number;
  /** When set, only these evidence identifiers may leave the local worker. */
  evidenceIds?: string[];
  revision?: number;
}
export interface HandoffRequest {
  id: string;
  planSegment: string;
  preset: Preset | string;
  trigger: string;
  destination: string;
  dataClasses: string[];
  budgetRemaining: number;
  role: string;
  evidence?: string[];
}
export interface AssistanceConfig {
  assistanceEnabled: boolean;
  reviewerRetryDelaysMs?: readonly number[];
  reviewerFallbackAtMs?: number;
  /** Authoritative budget source, keyed by plan segment. When set, it overrides caller-supplied budget figures. */
  budgetReader?: (planSegment: string) => number | undefined;
}
/** Server-held reviewer outage window (never caller-supplied). */
export interface ReviewerOutage {
  destination: string;
  startedAtMs: number;
}
export interface RoutingDecision {
  id: string;
  decision: 'approved' | 'paused';
  reason: string;
  returnTo?: 'local-worker';
  dataClasses: string[];
  destination: string;
  trigger: string;
}
export interface AuditEntry extends RoutingDecision {
  at: string;
}
/** Scoped outbound payload: only approved fields, never the raw request. */
export interface OutboundManifest {
  id: string;
  planSegment: string;
  preset: string;
  trigger: string;
  destination: string;
  dataClasses: string[];
  role: string;
  evidence: string[];
  evidenceHash: string;
}
export interface ReceiptContext {
  handoffId: string;
  resultDigest: string;
}
export type LocalReceiptVerifier = (receiptId: string, ctx: ReceiptContext) => boolean;
export class RoutingStoreCorruptError extends Error {
  constructor() {
    super('Routing state is corrupt; decisions blocked until recovery');
  }
}
export { StoreLockedError as RoutingStoreLockedError };
interface Pending {
  decision: RoutingDecision;
  granted: boolean;
  grantRevision: number;
  role: string;
  preset: string;
  trigger: string;
  dataClasses: string[];
  evidenceHash: string;
  evidence: string[];
  planSegment: string;
  budgetRemaining: number;
}
interface State {
  revokedDestinations: string[];
  grants: RouteGrant[];
  pending: Record<string, Pending>;
  audit: AuditEntry[];
  roundsUsed: Record<string, number>;
  usedReceiptIds: string[];
  outages: Record<string, number>;
  /** Persisted exclusive dispatch leases: one in-flight dispatch per handoff. */
  dispatchLeases: Record<
    string,
    {
      leaseId: string;
      pid: number;
      stage: 'claimed' | 'sending' | 'disclosed' | 'ambiguous';
      startedAt: number;
    }
  >;
  /** Recorded reviewer retries per destination; attempt = count, not elapsed-derived. */
  retryCounts: Record<string, number>;
}
const SUPPORTED: Preset[] = ['local-worker', 'cloud-reviewer', 'local-with-assistance'];
export const REVIEWER_RETRY_DELAYS_MS = [5000, 15000, 30000] as const;
export const REVIEWER_FALLBACK_AT_MS = 60000;

export function evidenceHash(evidence: string[] | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify(evidence ?? []))
    .digest('hex');
}
export function resultDigest(result: string): string {
  return createHash('sha256').update(result).digest('hex');
}
function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function validGrant(g: unknown): g is RouteGrant {
  return (
    isPlainObject(g) &&
    typeof g.destination === 'string' &&
    typeof g.role === 'string' &&
    isStrArray(g.dataClasses) &&
    isStrArray(g.triggers) &&
    typeof g.localOnlyCeiling === 'boolean' &&
    typeof g.maxRoundsPerSegment === 'number' &&
    (g.evidenceIds === undefined || isStrArray(g.evidenceIds)) &&
    (g.revision === undefined || typeof g.revision === 'number')
  );
}
function validPending(p: unknown): p is Pending {
  return (
    isPlainObject(p) &&
    isPlainObject(p.decision) &&
    typeof p.decision.id === 'string' &&
    (p.decision.decision === 'approved' || p.decision.decision === 'paused') &&
    typeof p.granted === 'boolean' &&
    typeof p.grantRevision === 'number' &&
    typeof p.role === 'string' &&
    typeof p.preset === 'string' &&
    (p.trigger === undefined || typeof p.trigger === 'string') &&
    (p.dataClasses === undefined || isStrArray(p.dataClasses)) &&
    typeof p.evidenceHash === 'string' &&
    isStrArray(p.evidence) &&
    typeof p.planSegment === 'string' &&
    typeof p.budgetRemaining === 'number'
  );
}
function load(path: string): State {
  if (!existsSync(path)) {
    return {
      revokedDestinations: [],
      grants: [],
      pending: {},
      audit: [],
      roundsUsed: {},
      usedReceiptIds: [],
      outages: {},
      dispatchLeases: {},
      retryCounts: {},
    };
  }
  let p: unknown;
  try {
    p = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new RoutingStoreCorruptError();
  }
  if (!isPlainObject(p)) {
    throw new RoutingStoreCorruptError();
  }
  const s = p as Partial<State>;
  const valid =
    isStrArray(s.revokedDestinations) &&
    isStrArray(s.usedReceiptIds) &&
    Array.isArray(s.grants) &&
    s.grants.every(validGrant) &&
    Array.isArray(s.audit) &&
    s.audit.every(
      (a) => isPlainObject(a) && typeof a.id === 'string' && typeof a.at === 'string',
    ) &&
    isPlainObject(s.pending) &&
    Object.values(s.pending).every(validPending) &&
    isPlainObject(s.roundsUsed) &&
    Object.values(s.roundsUsed).every((v) => typeof v === 'number') &&
    (s.outages === undefined ||
      (isPlainObject(s.outages) && Object.values(s.outages).every((v) => typeof v === 'number'))) &&
    (s.dispatchLeases === undefined ||
      (isPlainObject(s.dispatchLeases) &&
        Object.values(s.dispatchLeases).every(
          (v) =>
            isPlainObject(v) &&
            typeof v.leaseId === 'string' &&
            typeof v.pid === 'number' &&
            (v.stage === 'claimed' ||
              v.stage === 'sending' ||
              v.stage === 'disclosed' ||
              v.stage === 'ambiguous') &&
            typeof v.startedAt === 'number',
        ))) &&
    (s.retryCounts === undefined ||
      (isPlainObject(s.retryCounts) &&
        Object.values(s.retryCounts).every((v) => typeof v === 'number')));
  if (!valid) {
    throw new RoutingStoreCorruptError();
  }
  return {
    ...(p as unknown as State),
    outages: (p as Partial<State>).outages ?? {},
    dispatchLeases: (p as Partial<State>).dispatchLeases ?? {},
    retryCounts: (p as Partial<State>).retryCounts ?? {},
  };
}
function save(path: string, s: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(t, JSON.stringify(s), 'utf8');
  renameSync(t, path);
}
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
function withLock<T>(path: string, fn: () => T): T {
  return withStoreLock(path, fn, 'Routing state is locked by another writer');
}

export class AssistanceService {
  constructor(
    private readonly path: string,
    private readonly config: AssistanceConfig,
    private readonly drainBlocked?: () => boolean,
    private readonly db?: AppDatabase,
  ) {}
  /** Strict request validation, before any state write. */
  validateRequest(req: unknown): HandoffRequest {
    if (!isPlainObject(req)) {
      throw new Error('handoff request must be an object');
    }
    const r = req as Record<string, unknown>;
    const str = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
    if (
      !str(r.id) ||
      !str(r.planSegment) ||
      !str(r.destination) ||
      !str(r.trigger) ||
      !str(r.role)
    ) {
      throw new Error(
        'handoff request requires string id, planSegment, destination, trigger and role',
      );
    }
    if (!SUPPORTED.includes(r.preset as Preset)) {
      throw new Error(`unsupported routing mode: ${String(r.preset)}`);
    }
    if (!Array.isArray(r.dataClasses) || !r.dataClasses.every((x) => typeof x === 'string')) {
      throw new Error('handoff request requires dataClasses as an array of strings');
    }
    if (r.evidence !== undefined && !isStrArray(r.evidence)) {
      throw new Error('handoff request evidence must be an array of strings');
    }
    if (typeof r.budgetRemaining !== 'number' || !Number.isFinite(r.budgetRemaining)) {
      throw new Error('handoff request requires a numeric budgetRemaining');
    }
    return req as unknown as HandoffRequest;
  }
  /** Authoritative current budget for a segment, when a budgetReader is configured. */
  authoritativeBudget(planSegment: string): number | undefined {
    return this.config.budgetReader?.(planSegment);
  }
  /** True when an approved pending handoff already exists for this exact request binding. */
  pendingMatches(req: HandoffRequest): boolean {
    const p = load(this.path).pending[req.id];
    return (
      !!p?.granted &&
      p.decision.destination === req.destination &&
      p.planSegment === req.planSegment &&
      p.role === req.role &&
      p.preset === req.preset &&
      p.trigger === req.trigger &&
      JSON.stringify(p.dataClasses ?? null) ===
        JSON.stringify([...(req.dataClasses ?? [])].sort()) &&
      p.evidenceHash === evidenceHash(req.evidence)
    );
  }
  /**
   * Claim the exclusive dispatch lease for a handoff under the store
   * lock. Returns the lease token, or null when another dispatch is
   * already in flight for this handoff (across processes too). A lease
   * left by a dead process in 'claimed' stage (provider never
   * disclosed) is recoverable; a 'disclosed' lease from a dead process
   * is ambiguous — it pauses instead of re-sending.
   */
  claimDispatch(id: string): string | null {
    return withLock(this.path, () => {
      const s = load(this.path);
      const existing = s.dispatchLeases[id];
      if (existing) {
        if (pidAlive(existing.pid)) {
          return null;
        }
        if (pidAlive(existing.pid) || existing.stage !== 'claimed') {
          return null;
        }
        // Dead owner, never sent: reclaim.
        delete s.dispatchLeases[id];
      }
      const leaseId = randomUUID();
      s.dispatchLeases[id] = {
        leaseId,
        pid: process.pid,
        stage: 'claimed',
        startedAt: Date.now(),
      };
      save(this.path, s);
      return leaseId;
    });
  }
  /** Persist the ambiguous 'sending' stage before any provider I/O. */
  markDispatchSending(id: string, leaseId: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      if (s.dispatchLeases[id]?.leaseId === leaseId && s.dispatchLeases[id]!.stage === 'claimed') {
        s.dispatchLeases[id]!.stage = 'sending';
        save(this.path, s);
      }
    });
  }
  /** Persist that the provider has been disclosed the manifest. */
  markDispatchDisclosed(id: string, leaseId: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      if (s.dispatchLeases[id]?.leaseId === leaseId) {
        s.dispatchLeases[id]!.stage = 'disclosed';
        save(this.path, s);
      }
    });
  }
  releaseDispatch(id: string, leaseId: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      if (s.dispatchLeases[id]?.leaseId === leaseId) {
        delete s.dispatchLeases[id];
        save(this.path, s);
      }
    });
  }
  /**
   * Trusted recovery for an ambiguous (sending/disclosed) lease: the
   * operator confirms the provider did not act, so the lease may be
   * cleared. Returns false when no ambiguous lease exists for the id.
   */
  releaseAmbiguousDispatch(id: string): boolean {
    // The JSON lease and the host_assistance_calls row are cleared
    // together INSIDE the routing-store lock: a concurrent
    // claimDispatchAttempt for the same id also takes this lock, so it
    // cannot insert/replace the accounting row between the lease
    // delete and the row delete and lose lifecycle tracking.
    return withLock(this.path, () => {
      const s = load(this.path);
      const existing = s.dispatchLeases[id];
      if (!existing || existing.stage === 'claimed') {
        return false;
      }
      delete s.dispatchLeases[id];
      save(this.path, s);
      // Trusted clearing also releases the in-flight lifecycle accounting
      // so drain reconcile/confirm/release see activeAssistanceCalls === 0.
      this.clearDispatchCall(id);
      return true;
    });
  }
  /**
   * Read-only outage scheduling status for a destination, computed
   * from server-held state. Used to gate decide/dispatch before any
   * round is spent.
   */
  outageAction(
    destination: string,
    nowMs: number,
  ): 'none' | 'not-due' | 'retry-due' | 'fallback-required' {
    const s = load(this.path);
    const started = s.outages[destination];
    if (started === undefined) {
      return 'none';
    }
    const delays = this.config.reviewerRetryDelaysMs ?? REVIEWER_RETRY_DELAYS_MS;
    const fallbackAt = this.config.reviewerFallbackAtMs ?? REVIEWER_FALLBACK_AT_MS;
    const attempt = s.retryCounts[destination] ?? 0;
    const elapsed = nowMs - started;
    // The fallback deadline is enforced before any retry slot: past
    // the deadline the failed destination is refused even with unused
    // slots, so overdue slots cannot run back to back.
    if (elapsed >= fallbackAt) {
      return 'fallback-required';
    }
    if (attempt < delays.length) {
      return elapsed >= delays[attempt]! ? 'retry-due' : 'not-due';
    }
    return 'not-due';
  }
  /**
   * Atomic persisted attempt reservation per destination: in ONE
   * locked transaction, enforces the retry schedule, checks the
   * per-ID lease, and consumes a due retry attempt. Exactly one
   * concurrent caller can win a due slot.
   */
  claimDispatchAttempt(
    id: string,
    destination: string,
    nowMs: number = Date.now(),
  ):
    | { status: 'leased'; leaseId: string; isRetry: boolean }
    | { status: 'in-flight' | 'ambiguous' | 'not-due' | 'fallback-required' } {
    if (this.drainBlocked?.() === true) {
      // A drain blocks new assistance claims: no lease, no owner change,
      // no external call while shutdown is in progress.
      return { status: 'not-due' };
    }
    return withLock(this.path, () => {
      // Re-check inside the lock: a drain created between the fast
      // check above and lock acquisition must still refuse the claim.
      if (this.drainBlocked?.() === true) {
        return { status: 'not-due' } as const;
      }
      const s = load(this.path);
      const existing = s.dispatchLeases[id];
      if (existing) {
        // A settled ambiguous lease (the provider call has ended
        // without a proven outcome) is ambiguous regardless of pid
        // liveness; an active sending/disclosed call is in-flight.
        if (existing.stage === 'ambiguous') {
          return { status: 'ambiguous' };
        }
        if (pidAlive(existing.pid) || existing.stage !== 'claimed') {
          return { status: pidAlive(existing.pid) ? 'in-flight' : 'ambiguous' };
        }
        delete s.dispatchLeases[id];
      }
      const started = s.outages[destination];
      let isRetry = false;
      if (started !== undefined) {
        const delays = this.config.reviewerRetryDelaysMs ?? REVIEWER_RETRY_DELAYS_MS;
        const fallbackAt = this.config.reviewerFallbackAtMs ?? REVIEWER_FALLBACK_AT_MS;
        const attempt = s.retryCounts[destination] ?? 0;
        const elapsed = nowMs - started;
        if (elapsed >= fallbackAt) {
          return { status: 'fallback-required' };
        }
        if (attempt >= delays.length) {
          return { status: 'not-due' };
        }
        if (elapsed < delays[attempt]!) {
          return { status: 'not-due' };
        }
        // Due retry: consume this attempt atomically with the lease.
        s.retryCounts[destination] = attempt + 1;
        isRetry = true;
      }
      const leaseId = randomUUID();
      s.dispatchLeases[id] = {
        leaseId,
        pid: process.pid,
        stage: 'claimed',
        startedAt: nowMs,
      };
      save(this.path, s);
      // Account the in-flight call in the lifecycle store so drain
      // confirmation cannot race an external provider call.
      if (this.db) {
        this.db
          .prepare(
            'INSERT OR REPLACE INTO host_assistance_calls (call_key, destination, created_at) VALUES (?, ?, ?)',
          )
          .run(id, destination, new Date(nowMs).toISOString());
      }
      return { status: 'leased', leaseId, isRetry };
    });
  }
  /** Whether the host-drain gate currently blocks new claims. */
  isDrainBlocked(): boolean {
    return this.drainBlocked?.() === true;
  }
  /** Clear the in-flight accounting for a settled dispatch. */
  clearDispatchCall(id: string): void {
    this.db?.prepare('DELETE FROM host_assistance_calls WHERE call_key = ?').run(id);
  }
  /** Mark a settled provider failure ambiguous: the call has ended
   * without a proven outcome, so retries pause until trusted
   * reconciliation (releaseAmbiguousDispatch) clears the lease. */
  markDispatchAmbiguous(id: string, leaseId: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      if (
        s.dispatchLeases[id]?.leaseId === leaseId &&
        (s.dispatchLeases[id]!.stage === 'sending' || s.dispatchLeases[id]!.stage === 'disclosed')
      ) {
        s.dispatchLeases[id]!.stage = 'ambiguous';
        save(this.path, s);
      }
    });
  }
  /** Record one completed retry for a destination (advances its attempt). */
  recordRetry(destination: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      s.retryCounts[destination] = (s.retryCounts[destination] ?? 0) + 1;
      save(this.path, s);
    });
  }
  recordOutage(destination: string, startedAtMs: number): void {
    withLock(this.path, () => {
      const s = load(this.path);
      // Anchor the outage at the FIRST failure: ADR 0008 delays and the
      // fallback deadline run from first failure, never from a retry.
      if (s.outages[destination] === undefined) {
        s.outages = { ...s.outages, [destination]: startedAtMs };
        save(this.path, s);
      }
    });
  }
  clearOutage(destination: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      delete s.outages[destination];
      // A new outage cycle starts from attempt zero: never inherit
      // retry accounting from the previous outage.
      delete s.retryCounts[destination];
      save(this.path, s);
    });
  }
  /** Reviewer action from server-held outage state; caller supplies only `nowMs`. */
  nextReviewerActionFor(
    destination: string,
    nowMs: number,
  ): ReturnType<typeof AssistanceService.reviewerFallback> {
    const s = load(this.path);
    const started = s.outages[destination];
    if (started === undefined) {
      return { action: 'pause' };
    }
    const eligible = s.grants
      .filter(
        (g) =>
          // Fallback goes only to eligible reviewer alternatives, in
          // grant registration order — never to non-reviewers.
          g.role === 'reviewer' &&
          g.destination !== destination &&
          !s.revokedDestinations.includes(g.destination) &&
          !g.localOnlyCeiling,
      )
      .map((g) => g.destination);
    const elapsed = nowMs - started;
    // Attempt is the number of retries already recorded for this
    // destination, never derived from elapsed time: a repeated poll
    // between retries re-requests the same attempt, not a later one.
    const attempt = s.retryCounts[destination] ?? 0;
    return AssistanceService.reviewerFallback(attempt, elapsed, eligible, {
      delaysMs: this.config.reviewerRetryDelaysMs,
      fallbackAtMs: this.config.reviewerFallbackAtMs,
    });
  }
  /** True when a retry dispatch for this destination is due (or no outage). */
  isRetryDue(destination: string, nowMs: number): boolean {
    if (load(this.path).outages[destination] === undefined) {
      return true;
    }
    return this.nextReviewerActionFor(destination, nowMs).action !== 'pause';
  }
  registerRoute(grant: RouteGrant): void {
    if (
      !grant.destination ||
      !grant.role ||
      !isStrArray(grant.dataClasses) ||
      !isStrArray(grant.triggers) ||
      typeof grant.localOnlyCeiling !== 'boolean' ||
      typeof grant.maxRoundsPerSegment !== 'number'
    ) {
      throw new Error(
        'route grant requires destination, role, dataClasses, triggers, localOnlyCeiling and maxRoundsPerSegment',
      );
    }
    withLock(this.path, () => {
      const s = load(this.path);
      const prior = s.grants.find((g) => g.destination === grant.destination);
      const revision = (prior?.revision ?? 0) + 1;
      s.grants = [
        ...s.grants.filter((g) => g.destination !== grant.destination),
        { ...grant, revision },
      ];
      save(this.path, s);
    });
  }
  revoke(destination: string): void {
    withLock(this.path, () => {
      const s = load(this.path);
      if (!s.revokedDestinations.includes(destination)) {
        s.revokedDestinations.push(destination);
      }
      for (const k of Object.keys(s.pending)) {
        if (s.pending[k]!.decision.destination === destination) {
          s.pending[k]!.granted = false;
        }
      }
      save(this.path, s);
    });
  }
  decide(input: HandoffRequest): RoutingDecision {
    const req = this.validateRequest(input);
    return withLock(this.path, () => {
      const s = load(this.path);
      const paused = (reason: string): RoutingDecision => {
        const d: RoutingDecision = {
          id: req.id,
          decision: 'paused',
          reason,
          dataClasses: [],
          destination: req.destination,
          trigger: req.trigger,
        };
        s.audit.push({ ...d, at: new Date().toISOString() });
        save(this.path, s);
        return d;
      };
      if (req.preset === 'local-worker') {
        return paused('local-worker preset has no external handoff');
      }
      if (!this.config.assistanceEnabled) {
        return paused('assistance disabled; zero external handoffs');
      }
      if (s.revokedDestinations.includes(req.destination)) {
        return paused('destination permission revoked');
      }
      const budget = this.config.budgetReader
        ? this.config.budgetReader(req.planSegment)
        : req.budgetRemaining;
      if (budget === undefined) {
        return paused('authoritative budget unavailable for plan segment');
      }
      if (budget <= 0) {
        return paused('budget exhausted');
      }
      const grant = s.grants.find((g) => g.destination === req.destination);
      if (!grant) {
        return paused('unknown destination: no approved route grant');
      }
      if (grant.role !== req.role) {
        return paused('role not approved for this route');
      }
      if (grant.localOnlyCeiling) {
        return paused('local-only ceiling active for this route');
      }
      if (!grant.triggers.includes(req.trigger)) {
        return paused(`trigger ${req.trigger} not approved for this route (forbidden repair)`);
      }
      if (req.dataClasses.some((c) => !grant.dataClasses.includes(c))) {
        return paused('unapproved data class in handoff');
      }
      if (grant.evidenceIds) {
        if ((req.evidence ?? []).some((e) => !grant.evidenceIds!.includes(e))) {
          return paused('evidence identifier not approved for this route');
        }
      } else if ((req.evidence ?? []).length > 0) {
        // No evidence allowlist on the grant: disclose nothing.
        return paused('route grant has no evidence allowlist; evidence disclosure refused');
      }
      if ((s.roundsUsed[req.planSegment] ?? 0) >= grant.maxRoundsPerSegment) {
        return paused('assistance round limit for plan segment exhausted');
      }
      if (s.pending[req.id]) {
        // Idempotent re-decide: a request that exactly matches the
        // bound pending returns its stored approval without spending
        // another round; a divergent request with a reused id is refused.
        if (this.pendingMatches(req)) {
          return s.pending[req.id]!.decision;
        }
        return paused('duplicate handoff id');
      }
      const d: RoutingDecision = {
        id: req.id,
        decision: 'approved',
        reason: 'approved route, data classes, consent and budget present',
        returnTo: 'local-worker',
        dataClasses: [...req.dataClasses],
        destination: req.destination,
        trigger: req.trigger,
      };
      // Single transaction: round reservation and pending creation are atomic.
      s.roundsUsed[req.planSegment] = (s.roundsUsed[req.planSegment] ?? 0) + 1;
      s.pending[req.id] = {
        decision: d,
        granted: true,
        grantRevision: grant.revision ?? 1,
        role: req.role,
        preset: req.preset,
        trigger: req.trigger,
        dataClasses: [...(req.dataClasses ?? [])].sort(),
        evidenceHash: evidenceHash(req.evidence),
        evidence: [...(req.evidence ?? [])],
        planSegment: req.planSegment,
        budgetRemaining: budget,
      };
      s.audit.push({ ...d, at: new Date().toISOString() });
      save(this.path, s);
      return d;
    });
  }
  /** Scoped manifest for an approved, still-granted handoff; throws otherwise. */
  buildManifest(id: string): OutboundManifest {
    return withLock(this.path, () => {
      const s = load(this.path);
      const pending = s.pending[id];
      if (!pending?.granted) {
        throw new Error('no valid pending handoff (revoked, replayed, or never approved)');
      }
      if (s.revokedDestinations.includes(pending.decision.destination)) {
        throw new Error('destination revoked while waiting');
      }
      const grant = s.grants.find((g) => g.destination === pending.decision.destination);
      if (!grant || (grant.revision ?? 1) !== pending.grantRevision) {
        throw new Error('route grant changed since approval');
      }
      return {
        id,
        planSegment: pending.planSegment,
        preset: pending.preset,
        trigger: pending.decision.trigger,
        destination: pending.decision.destination,
        dataClasses: [...pending.decision.dataClasses],
        role: pending.role,
        evidence: [...pending.evidence],
        evidenceHash: pending.evidenceHash,
      };
    });
  }
  /** Live revalidation before any delivery; rechecks consent, grant, budget. */
  revalidate(
    id: string,
    expectedEvidenceHash: string,
    currentBudgetRemaining?: number,
    planSegment?: string,
  ): void {
    withLock(this.path, () => {
      const s = load(this.path);
      const pending = s.pending[id];
      if (!pending?.granted) {
        throw new Error('no valid pending handoff (revoked, replayed, or never approved)');
      }
      if (!this.config.assistanceEnabled) {
        throw new Error('assistance disabled; handoff cannot proceed');
      }
      if (s.revokedDestinations.includes(pending.decision.destination)) {
        throw new Error('destination revoked while waiting');
      }
      const grant = s.grants.find((g) => g.destination === pending.decision.destination);
      if (
        !grant ||
        (grant.revision ?? 1) !== pending.grantRevision ||
        grant.role !== pending.role ||
        grant.localOnlyCeiling
      ) {
        throw new Error('route grant changed (narrowed or revoked) since approval');
      }
      const authoritative =
        planSegment !== undefined ? this.config.budgetReader?.(planSegment) : undefined;
      if (this.config.budgetReader && authoritative === undefined) {
        // An authoritative reader that cannot answer fails closed:
        // never disclose or deliver against an unknown budget.
        throw new Error('authoritative budget unavailable for plan segment');
      }
      if (
        pending.budgetRemaining <= 0 ||
        (currentBudgetRemaining !== undefined && currentBudgetRemaining <= 0) ||
        (authoritative !== undefined && authoritative <= 0)
      ) {
        throw new Error('budget exhausted while waiting');
      }
      if (pending.evidenceHash !== expectedEvidenceHash) {
        throw new Error('evidence changed while waiting');
      }
    });
  }
  complete(
    id: string,
    opts: { localReceiptId: string; result: string; verifyReceipt: LocalReceiptVerifier },
  ): 'returned-to-local-worker' {
    return withLock(this.path, () => {
      const s = load(this.path);
      const pending = s.pending[id];
      if (!pending?.granted) {
        throw new Error('no valid pending handoff (revoked, replayed, or never approved)');
      }
      if (s.revokedDestinations.includes(pending.decision.destination)) {
        throw new Error('destination revoked while waiting');
      }
      if (!this.config.assistanceEnabled) {
        throw new Error('assistance disabled; handoff cannot return');
      }
      const grant = s.grants.find((g) => g.destination === pending.decision.destination);
      if (
        !grant ||
        (grant.revision ?? 1) !== pending.grantRevision ||
        grant.role !== pending.role ||
        grant.localOnlyCeiling
      ) {
        throw new Error('route grant changed (narrowed or revoked) since approval');
      }
      if (!opts.localReceiptId) {
        throw new Error('local receipt required to verify return');
      }
      if (s.usedReceiptIds.includes(opts.localReceiptId)) {
        throw new Error('local receipt already used (replay)');
      }
      // Receipt must be bound to this handoff and its result; verifier required.
      if (
        !opts.verifyReceipt(opts.localReceiptId, {
          handoffId: id,
          resultDigest: resultDigest(opts.result),
        })
      ) {
        throw new Error('local receipt not verified for this handoff and result');
      }
      delete s.pending[id];
      s.usedReceiptIds.push(opts.localReceiptId);
      save(this.path, s);
      return 'returned-to-local-worker';
    });
  }
  audit(): AuditEntry[] {
    return load(this.path).audit;
  }
  /** Production caller for reviewer retry/fallback timing (ADR 0008). */
  nextReviewerAction(
    attempt: number,
    elapsedMs: number,
    eligibleDestinations: string[],
    schedule?: { delaysMs?: readonly number[]; fallbackAtMs?: number },
  ): { action: 'retry' | 'fallback' | 'pause'; destination?: string } {
    return AssistanceService.reviewerFallback(attempt, elapsedMs, eligibleDestinations, schedule);
  }
  static detectStuck(
    events: Array<{
      kind: 'failed-call' | 'failed-check' | 'no-change';
      revision?: string;
      atMs: number;
      callId?: string;
    }>,
    nowMs: number,
    waitIntervals: Array<{ startMs: number; endMs: number }> = [],
  ): boolean {
    // Sliding window: only the last five events count. Failed calls only
    // count when they are the same call (same callId, else same revision);
    // three unrelated failures do not indicate a stuck loop.
    const last5 = events.slice(-5);
    const groups = new Map<string, number>();
    for (const e of last5) {
      if (e.kind !== 'failed-call') {
        continue;
      }
      const key = e.callId ?? e.revision ?? 'anonymous';
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    if ([...groups.values()].some((n) => n >= 3)) {
      return true;
    }
    const byRev = new Map<string, number>();
    for (const e of last5) {
      if (e.kind === 'failed-check' && e.revision) {
        byRev.set(e.revision, (byRev.get(e.revision) ?? 0) + 1);
      }
    }
    if ([...byRev.values()].some((n) => n >= 2)) {
      return true;
    }
    const last = [...events].reverse().find((e) => e.kind !== 'no-change');
    if (!last) {
      return false;
    }
    let elapsed = nowMs - last.atMs;
    for (const w of waitIntervals) {
      const overlap = Math.max(0, Math.min(w.endMs, nowMs) - Math.max(w.startMs, last.atMs));
      elapsed -= overlap;
    }
    return (
      elapsed >= 10 * 60_000 && events.some((e) => e.kind === 'no-change' && e.atMs > last.atMs)
    );
  }
  static reviewerFallback(
    attempt: number,
    elapsedMs: number,
    eligibleDestinations: string[],
    schedule: { delaysMs?: readonly number[]; fallbackAtMs?: number } = {},
  ): { action: 'retry' | 'fallback' | 'pause'; destination?: string } {
    const delays = schedule.delaysMs ?? REVIEWER_RETRY_DELAYS_MS;
    const fallbackAt = schedule.fallbackAtMs ?? REVIEWER_FALLBACK_AT_MS;
    // The fallback deadline is enforced first: past it, fall back
    // (when eligible) even with unused retry slots.
    if (elapsedMs >= fallbackAt) {
      return eligibleDestinations.length
        ? { action: 'fallback', destination: eligibleDestinations[0] }
        : { action: 'pause' };
    }
    if (attempt < delays.length) {
      return elapsedMs >= delays[attempt]! ? { action: 'retry' } : { action: 'pause' };
    }
    return { action: 'pause' };
  }
}
