import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Preset = 'local-worker' | 'cloud-reviewer' | 'local-with-assistance';
export interface HandoffRequest {
  id: string;
  preset: Preset | string;
  trigger: string;
  destination: string;
  dataClasses: string[];
  budgetRemaining: number;
}
export interface AssistanceConfig {
  assistanceEnabled: boolean;
  approvedDataClasses: string[];
  quotaFresh?: boolean;
}
export interface RoutingDecision {
  id: string;
  decision: 'approved' | 'paused';
  reason: string;
  returnTo?: 'local-worker';
  dataClasses: string[];
}
export interface AuditEntry extends RoutingDecision {
  at: string;
}
interface State {
  revokedDestinations: string[];
  audit: AuditEntry[];
}
const SUPPORTED: Preset[] = ['local-worker', 'cloud-reviewer', 'local-with-assistance'];

function load(path: string): State {
  try {
    if (existsSync(path)) {return JSON.parse(readFileSync(path, 'utf8')) as State;}
  } catch {
    return { revokedDestinations: [], audit: [] };
  }
  return { revokedDestinations: [], audit: [] };
}
function save(path: string, s: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const t = `${path}.tmp-${process.pid}`;
  writeFileSync(t, JSON.stringify(s), 'utf8');
  renameSync(t, path);
}

export class AssistanceService {
  private readonly pending = new Map<string, RoutingDecision>();
  constructor(
    private readonly path: string,
    private readonly config: AssistanceConfig,
  ) {}
  revoke(destination: string): void {
    const s = load(this.path);
    if (!s.revokedDestinations.includes(destination)) {s.revokedDestinations.push(destination);}
    save(this.path, s);
  }
  decide(req: HandoffRequest): RoutingDecision {
    if (!SUPPORTED.includes(req.preset as Preset))
      {throw new Error(`unsupported routing mode: ${req.preset}`);}
    const s = load(this.path);
    let d: RoutingDecision;
    if (req.preset === 'local-worker')
      {d = {
        id: req.id,
        decision: 'paused',
        reason: 'local-worker preset has no external handoff',
        dataClasses: [],
      };}
    else if (!this.config.assistanceEnabled)
      {d = {
        id: req.id,
        decision: 'paused',
        reason: 'assistance disabled; zero external handoffs',
        dataClasses: [],
      };}
    else if (s.revokedDestinations.includes(req.destination))
      {d = {
        id: req.id,
        decision: 'paused',
        reason: 'destination permission revoked',
        dataClasses: [],
      };}
    else if (req.budgetRemaining <= 0)
      {d = { id: req.id, decision: 'paused', reason: 'budget exhausted', dataClasses: [] };}
    else if (req.dataClasses.some((c) => !this.config.approvedDataClasses.includes(c)))
      {d = {
        id: req.id,
        decision: 'paused',
        reason: 'unapproved data class in handoff',
        dataClasses: [],
      };}
    else
      {d = {
        id: req.id,
        decision: 'approved',
        reason: 'approved data classes, consent and budget present',
        returnTo: 'local-worker',
        dataClasses: [...req.dataClasses],
      };}
    s.audit.push({ ...d, at: new Date().toISOString() });
    save(this.path, s);
    if (d.decision === 'approved') {this.pending.set(req.id, d);}
    return d;
  }
  complete(id: string, _result: string): 'returned-to-local-worker' {
    if (!this.pending.delete(id)) {throw new Error('no approved pending handoff');}
    return 'returned-to-local-worker';
  }
  audit(): AuditEntry[] {
    return load(this.path).audit;
  }
}
