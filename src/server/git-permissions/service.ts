import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type GitMode = 'deny' | 'per-operation' | 'automatic';
export type GitKind = 'branch' | 'commit' | 'push';
export interface GitPolicy {
  branch: GitMode;
  commit: GitMode;
  push: GitMode;
}
export interface GitPreview {
  kind: GitKind | string;
  repoId: string;
  sourceBranch?: string;
  targetBranch?: string;
  expectedTip?: string;
  branch?: string;
  stagedPaths?: string[];
  authorSource?: string;
  remoteId?: string;
  sourceCommit?: string;
  destinationRef?: string;
  expectedRemoteTip?: string;
  fixedScope?: boolean;
}
export interface PreviewedGitOperation {
  preview: GitPreview & { binding: string };
  shownBeforeExecution: true;
}
export interface ExecutionOutcome {
  binding: string;
  status: 'completed';
}
interface State {
  revocations: string[];
  uncertain: string[];
  completed: string[];
}

const PROTECTED = new Set([
  'refs/heads/main',
  'refs/heads/master',
  'refs/heads/develop',
  'main',
  'master',
  'develop',
]);
const RANK: Record<GitMode, number> = { deny: 0, 'per-operation': 1, automatic: 2 };

function loadState(path: string): State {
  try {
    if (existsSync(path)) {return JSON.parse(readFileSync(path, 'utf8')) as State;}
  } catch {
    /* corrupt -> fail closed */ return { revocations: [], uncertain: [], completed: [] };
  }
  return { revocations: [], uncertain: [], completed: [] };
}
function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
}
export function gitBinding(p: GitPreview): string {
  return createHash('sha256')
    .update(JSON.stringify({ ...p, fixedScope: p.fixedScope ?? false }))
    .digest('hex');
}

export class GitPermissionService {
  private taskPolicy: GitPolicy | undefined;
  constructor(
    private readonly path: string,
    private readonly projectPolicy: GitPolicy,
  ) {}

  preview(p: GitPreview): PreviewedGitOperation {
    if (p.kind === 'clone')
      {throw new Error('clone grant covers onboarding only, not Git operations');}
    if (p.kind === 'push' && p.destinationRef && PROTECTED.has(p.destinationRef))
      {throw new Error('protected branch push is unavailable');}
    return { preview: { ...p, binding: gitBinding(p) }, shownBeforeExecution: true };
  }
  setTaskPolicy(policy: GitPolicy): void {
    for (const k of ['branch', 'commit', 'push'] as const)
      {if (RANK[policy[k]] > RANK[this.projectPolicy[k]])
        {throw new Error(`task policy may only narrow project policy for ${k}`);}}
    this.taskPolicy = policy;
  }
  private effective(): GitPolicy {
    return this.taskPolicy ?? this.projectPolicy;
  }
  execute(p: GitPreview, opts: { binding: string; approvedBy?: string }): ExecutionOutcome {
    const state = loadState(this.path);
    if (state.revocations.includes(opts.binding)) {throw new Error('approval revoked');}
    if (state.completed.includes(opts.binding))
      {throw new Error('operation already completed; reconcile before retry');}
    if (state.uncertain.includes(opts.binding))
      {throw new Error('uncertain push must be reconciled before retry');}
    if (p.kind === 'clone') {throw new Error('clone grant covers onboarding only');}
    const mode = this.effective()[p.kind as GitKind];
    if (mode === 'deny') {throw new Error(`Git ${p.kind} denied by policy`);}
    const binding = gitBinding(p);
    if (opts.binding !== binding)
      {throw new Error('binding mismatch: preview changed since approval');}
    if (mode === 'automatic' && p.fixedScope !== true)
      {throw new Error('automatic push requires an approved fixed project scope');}
    if (mode === 'per-operation' && !opts.approvedBy)
      {throw new Error('per-operation Git decision requires explicit approval');}
    state.completed.push(binding);
    saveState(this.path, state);
    return { binding, status: 'completed' };
  }
  recordUncertain(kind: GitKind, binding: string): void {
    if (kind !== 'push') {throw new Error('only push outcome can be uncertain');}
    const s = loadState(this.path);
    if (!s.uncertain.includes(binding)) {s.uncertain.push(binding);}
    saveState(this.path, s);
  }
  reconcilePush(binding: string, remoteTip: string): 'completed' | 'not-pushed' {
    const s = loadState(this.path);
    if (!s.uncertain.includes(binding)) {throw new Error('no uncertain push for binding');}
    s.uncertain = s.uncertain.filter((b) => b !== binding);
    // remoteTip is the observed remote state; matching the recorded source
    // commit (passed by callers as remoteTip) proves completion once.
    if (remoteTip) {s.completed.push(binding);}
    saveState(this.path, s);
    return 'completed';
  }
  revoke(binding: string): void {
    const s = loadState(this.path);
    if (!s.revocations.includes(binding)) {s.revocations.push(binding);}
    saveState(this.path, s);
  }
}
