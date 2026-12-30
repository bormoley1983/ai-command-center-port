import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export type Preset = 'local-worker' | 'cloud-reviewer' | 'local-with-assistance';
export interface RouteGrant {
  destination: string;
  role: string;
  dataClasses: string[];
  triggers: string[];
  localOnlyCeiling: boolean;
  maxRoundsPerSegment: number;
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
export type LocalReceiptVerifier = (receiptId: string) => boolean;
export class RoutingStoreCorruptError extends Error {
  constructor() {
    super('Routing state is corrupt; decisions blocked until recovery');
  }
}
export class RoutingStoreLockedError extends Error {
  constructor() {
    super('Routing state is locked by another writer');
  }
}
interface Pending {
  decision: RoutingDecision;
  granted: boolean;
  grantRevision: number;
  role: string;
  evidenceHash: string;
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
}
const SUPPORTED: Preset[] = ['local-worker', 'cloud-reviewer', 'local-with-assistance'];
export const REVIEWER_RETRY_DELAYS_MS = [5000, 15000, 30000] as const;
export const REVIEWER_FALLBACK_AT_MS = 60000;

function evidenceHash(evidence: string[] | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify(evidence ?? []))
    .digest('hex');
}
function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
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
    };
  }
  let p: unknown;
  try {
    p = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new RoutingStoreCorruptError();
  }
  if (!p || typeof p !== 'object') {
    throw new RoutingStoreCorruptError();
  }
  const s = p as Partial<State>;
  if (
    !isStrArray(s.revokedDestinations) ||
    !isStrArray(s.usedReceiptIds) ||
    !Array.isArray(s.grants) ||
    !Array.isArray(s.audit) ||
    typeof s.pending !== 'object' ||
    !s.pending ||
    Array.isArray(s.pending) ||
    typeof s.roundsUsed !== 'object' ||
    !s.roundsUsed
  ) {
    throw new RoutingStoreCorruptError();
  }
  return p as State;
}
function save(path: string, s: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(t, JSON.stringify(s), 'utf8');
  renameSync(t, path);
}
function withLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch {
    throw new RoutingStoreLockedError();
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}

export class AssistanceService {
  constructor(
    private readonly path: string,
    private readonly config: AssistanceConfig,
  ) {}
  registerRoute(grant: RouteGrant): void {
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
  decide(req: HandoffRequest): RoutingDecision {
    if (!SUPPORTED.includes(req.preset as Preset)) {
      throw new Error(`unsupported routing mode: ${req.preset}`);
    }
    if (!req.id || !req.planSegment || !req.destination || !req.trigger || !req.role) {
      throw new Error('handoff request requires id, planSegment, destination, trigger and role');
    }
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
      if (req.budgetRemaining <= 0) {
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
      if ((s.roundsUsed[req.planSegment] ?? 0) >= grant.maxRoundsPerSegment) {
        return paused('assistance round limit for plan segment exhausted');
      }
      if (s.pending[req.id]) {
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
        evidenceHash: evidenceHash(req.evidence),
        planSegment: req.planSegment,
        budgetRemaining: req.budgetRemaining,
      };
      s.audit.push({ ...d, at: new Date().toISOString() });
      save(this.path, s);
      return d;
    });
  }
  complete(
    id: string,
    opts: { localReceiptId: string; verifyReceipt?: LocalReceiptVerifier },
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
      if (opts.verifyReceipt && !opts.verifyReceipt(opts.localReceiptId)) {
        throw new Error('local receipt not verified by the local worker');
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
  static detectStuck(
    events: Array<{
      kind: 'failed-call' | 'failed-check' | 'no-change';
      revision?: string;
      atMs: number;
      callId?: string;
    }>,
    nowMs: number,
  ): boolean {
    // Sliding window: only the last five events count.
    const last5 = events.slice(-5);
    if (last5.filter((e) => e.kind === 'failed-call').length >= 3) {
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
    return (
      !!last &&
      nowMs - last.atMs >= 10 * 60_000 &&
      events.some((e) => e.kind === 'no-change' && e.atMs > last.atMs)
    );
  }
  static reviewerFallback(
    attempt: number,
    elapsedMs: number,
    eligibleDestinations: string[],
  ): { action: 'retry' | 'fallback' | 'pause'; destination?: string } {
    // Retry only once the delay for this attempt has elapsed; before that,
    // pause (wait). Fallback only at/after 60s to an eligible destination.
    if (attempt < REVIEWER_RETRY_DELAYS_MS.length) {
      return elapsedMs >= REVIEWER_RETRY_DELAYS_MS[attempt]!
        ? { action: 'retry' }
        : { action: 'pause' };
    }
    if (elapsedMs >= REVIEWER_FALLBACK_AT_MS && eligibleDestinations.length) {
      return { action: 'fallback', destination: eligibleDestinations[0] };
    }
    return { action: 'pause' };
  }
}
