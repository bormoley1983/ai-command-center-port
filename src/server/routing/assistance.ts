import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Preset = 'local-worker' | 'cloud-reviewer' | 'local-with-assistance';
export interface RouteGrant {
  destination: string;
  role: string;
  dataClasses: string[];
  triggers: string[];
  localOnlyCeiling: boolean;
  maxRoundsPerSegment: number;
}
export interface HandoffRequest {
  id: string;
  planSegment: string;
  preset: Preset | string;
  trigger: string;
  destination: string;
  dataClasses: string[];
  budgetRemaining: number;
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
export class RoutingStoreCorruptError extends Error {
  constructor() {
    super('Routing state is corrupt; decisions blocked until recovery');
  }
}
interface Pending {
  decision: RoutingDecision;
  granted: boolean;
}
interface State {
  revokedDestinations: string[];
  grants: RouteGrant[];
  pending: Record<string, Pending>;
  audit: AuditEntry[];
  roundsUsed: Record<string, number>;
}
const SUPPORTED: Preset[] = ['local-worker', 'cloud-reviewer', 'local-with-assistance'];
export const REVIEWER_RETRY_DELAYS_MS = [5000, 15000, 30000] as const;
export const REVIEWER_FALLBACK_AT_MS = 60000;

function load(path: string): State {
  if (!existsSync(path)) {
    return { revokedDestinations: [], grants: [], pending: {}, audit: [], roundsUsed: {} };
  }
  let p: State;
  try {
    p = JSON.parse(readFileSync(path, 'utf8')) as State;
  } catch {
    throw new RoutingStoreCorruptError();
  }
  if (!p || !Array.isArray(p.audit) || typeof p.pending !== 'object') {
    throw new RoutingStoreCorruptError();
  }
  return p;
}
function save(path: string, s: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.tmp-${process.pid}`;
  writeFileSync(t, JSON.stringify(s), 'utf8');
  renameSync(t, path);
}

export class AssistanceService {
  constructor(
    private readonly path: string,
    private readonly config: AssistanceConfig,
  ) {}
  registerRoute(grant: RouteGrant): void {
    const s = load(this.path);
    s.grants = [...s.grants.filter((g) => g.destination !== grant.destination), grant];
    save(this.path, s);
  }
  revoke(destination: string): void {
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
  }
  decide(req: HandoffRequest): RoutingDecision {
    if (!SUPPORTED.includes(req.preset as Preset)) {
      throw new Error(`unsupported routing mode: ${req.preset}`);
    }
    const s = load(this.path);
    const finish = (d: RoutingDecision): RoutingDecision => {
      s.audit.push({ ...d, at: new Date().toISOString() });
      save(this.path, s);
      if (d.decision === 'approved') {
        const s2 = load(this.path);
        s2.pending[req.id] = { decision: d, granted: true };
        save(this.path, s2);
      }
      return d;
    };
    if (req.preset === 'local-worker') {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'local-worker preset has no external handoff',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if (!this.config.assistanceEnabled) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'assistance disabled; zero external handoffs',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if (s.revokedDestinations.includes(req.destination)) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'destination permission revoked',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if (req.budgetRemaining <= 0) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'budget exhausted',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    const grant = s.grants.find((g) => g.destination === req.destination);
    if (!grant) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'unknown destination: no approved route grant',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if (grant.localOnlyCeiling) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'local-only ceiling active for this route',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if (!grant.triggers.includes(req.trigger)) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: `trigger ${req.trigger} not approved for this route (forbidden repair)`,
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if (req.dataClasses.some((c) => !grant.dataClasses.includes(c))) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'unapproved data class in handoff',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
    }
    if ((s.roundsUsed[req.planSegment] ?? 0) >= grant.maxRoundsPerSegment) {
      return finish({
        id: req.id,
        decision: 'paused',
        reason: 'assistance round limit for plan segment exhausted',
        dataClasses: [],
        destination: req.destination,
        trigger: req.trigger,
      });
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
    s.roundsUsed[req.planSegment] = (s.roundsUsed[req.planSegment] ?? 0) + 1;
    return finish(d);
  }
  complete(id: string, opts: { localReceiptId: string }): 'returned-to-local-worker' {
    const s = load(this.path);
    const pending = s.pending[id];
    if (!pending) {
      throw new Error('no valid pending handoff (revoked, replayed, or never approved)');
    }
    if (s.revokedDestinations.includes(pending.decision.destination)) {
      throw new Error('destination revoked while waiting');
    }
    if (!opts.localReceiptId) {
      throw new Error('local receipt required to verify return');
    }
    delete s.pending[id];
    save(this.path, s);
    return 'returned-to-local-worker';
  }
  audit(): AuditEntry[] {
    return load(this.path).audit;
  }
  static detectStuck(
    events: Array<{
      kind: 'failed-call' | 'failed-check' | 'no-change';
      revision?: string;
      atMs: number;
    }>,
    nowMs: number,
  ): boolean {
    const recent = events.filter((e) => nowMs - e.atMs <= 5 * 60_000);
    if (recent.filter((e) => e.kind === 'failed-call').length >= 3 && recent.length <= 5) {
      return true;
    }
    const byRev = new Map<string, number>();
    for (const e of recent) {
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
    if (
      attempt < REVIEWER_RETRY_DELAYS_MS.length &&
      elapsedMs < REVIEWER_RETRY_DELAYS_MS[attempt]!
    ) {
      return { action: 'retry' };
    }
    if (elapsedMs >= REVIEWER_FALLBACK_AT_MS && eligibleDestinations.length) {
      return { action: 'fallback', destination: eligibleDestinations[0] };
    }
    return { action: 'pause' };
  }
}
