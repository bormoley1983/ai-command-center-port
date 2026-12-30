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
  worktreePath?: string;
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
  reviewedTree?: string;
}
export interface PreviewedGitOperation {
  preview: GitPreview & { binding: string; approvalId: string };
  shownBeforeExecution: true;
}
export interface ExecutionOutcome {
  binding: string;
  approvalId: string;
  status: 'completed';
}
export interface GitAdapter {
  perform(p: GitPreview): void;
  observeRemoteTip(p: GitPreview): string | null;
}
export class GitStoreCorruptError extends Error {
  constructor() {
    super('Git permission state is corrupt; decisions blocked until recovery');
  }
}
interface Approval {
  approvalId: string;
  binding: string;
  preview: GitPreview;
  approvedBy: string;
}
interface Uncertain {
  binding: string;
  destinationRef: string;
  remoteId: string;
  expectedRemoteTip?: string;
  sourceCommit?: string;
}
interface State {
  revocations: string[];
  approvals: Approval[];
  intents: string[];
  completed: string[];
  uncertain: Uncertain[];
  automaticScopes: Array<{ remoteId: string; destinationRef: string }>;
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
  if (!existsSync(path)) {
    return {
      revocations: [],
      approvals: [],
      intents: [],
      completed: [],
      uncertain: [],
      automaticScopes: [],
    };
  }
  let parsed: State;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as State;
  } catch {
    throw new GitStoreCorruptError();
  }
  if (!parsed || !Array.isArray(parsed.approvals) || !Array.isArray(parsed.uncertain)) {
    throw new GitStoreCorruptError();
  }
  return parsed;
}
// Synchronous read-modify-write: no await between load and save, so on the
// single-threaded event loop a stale snapshot cannot overwrite a revocation.
function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
}
export function gitBinding(p: GitPreview): string {
  const copy: Record<string, unknown> = { ...(p as unknown as Record<string, unknown>) };
  delete copy.worktreePath;
  delete copy.approvalId;
  delete copy.binding;
  return createHash('sha256').update(JSON.stringify(copy)).digest('hex');
}
function validateFields(p: GitPreview): void {
  if (p.kind === 'branch' && (!p.sourceBranch || !p.targetBranch || !p.expectedTip)) {
    throw new Error('branch preview requires sourceBranch, targetBranch and expectedTip');
  }
  if (
    p.kind === 'commit' &&
    (!p.branch || !p.stagedPaths?.length || !p.authorSource || !p.reviewedTree)
  ) {
    throw new Error('commit preview requires branch, stagedPaths, authorSource and reviewedTree');
  }
  if (
    p.kind === 'push' &&
    (!p.remoteId || !p.sourceCommit || !p.destinationRef || !p.expectedRemoteTip)
  ) {
    throw new Error(
      'push preview requires remoteId, sourceCommit, destinationRef and expectedRemoteTip',
    );
  }
  if (p.kind === 'push' && PROTECTED.has(p.destinationRef!)) {
    throw new Error('protected branch push is unavailable');
  }
  if (!['branch', 'commit', 'push'].includes(p.kind)) {
    throw new Error(`unsupported Git operation kind: ${p.kind}`);
  }
  if (p.kind === 'clone') {
    throw new Error('clone grant covers onboarding only, not Git operations');
  }
}

export class GitPermissionService {
  private taskPolicy: GitPolicy | undefined;
  constructor(
    private readonly path: string,
    private readonly projectPolicy: GitPolicy,
  ) {}
  preview(p: GitPreview): PreviewedGitOperation {
    loadState(this.path);
    validateFields(p);
    return {
      preview: { ...p, binding: gitBinding(p), approvalId: '' },
      shownBeforeExecution: true,
    };
  }
  approve(previewed: PreviewedGitOperation, approvedBy: string): PreviewedGitOperation {
    const state = loadState(this.path);
    const approvalId = randomUUID();
    const binding = gitBinding(previewed.preview);
    state.approvals.push({ approvalId, binding, preview: previewed.preview, approvedBy });
    saveState(this.path, state);
    return { preview: { ...previewed.preview, binding, approvalId }, shownBeforeExecution: true };
  }
  registerAutomaticScope(remoteId: string, destinationRef: string): void {
    if (PROTECTED.has(destinationRef)) {
      throw new Error('protected branch push is unavailable');
    }
    const s = loadState(this.path);
    if (
      !s.automaticScopes.some((x) => x.remoteId === remoteId && x.destinationRef === destinationRef)
    ) {
      s.automaticScopes.push({ remoteId, destinationRef });
    }
    saveState(this.path, s);
  }
  setTaskPolicy(policy: GitPolicy): void {
    for (const k of ['branch', 'commit', 'push'] as const) {
      if (RANK[policy[k]] > RANK[this.projectPolicy[k]]) {
        throw new Error(`task policy may only narrow project policy for ${k}`);
      }
    }
    this.taskPolicy = policy;
  }
  execute(p: GitPreview, opts: { approvalId: string }, adapter?: GitAdapter): ExecutionOutcome {
    const state = loadState(this.path);
    validateFields(p);
    const binding = gitBinding(p);
    if (state.completed.includes(binding)) {
      throw new Error('operation already completed; reconcile before retry');
    }
    if (
      p.kind === 'push' &&
      state.uncertain.some(
        (u) => u.destinationRef === p.destinationRef && u.remoteId === p.remoteId,
      )
    ) {
      throw new Error('uncertain push must be reconciled before retry for this destination');
    }
    if ((this.taskPolicy ?? this.projectPolicy)[p.kind as GitKind] === 'deny') {
      throw new Error(`Git ${p.kind} denied by policy`);
    }
    const approval = state.approvals.find((a) => a.approvalId === opts.approvalId);
    if (approval?.binding !== binding) {
      throw new Error('no matching server-recorded approval for this preview');
    }
    if (state.revocations.includes(approval.approvalId)) {
      throw new Error('approval revoked');
    }
    const mode = (this.taskPolicy ?? this.projectPolicy)[p.kind as GitKind];
    if (
      mode === 'automatic' &&
      !(
        p.kind === 'push' &&
        state.automaticScopes.some(
          (x) => x.remoteId === p.remoteId && x.destinationRef === p.destinationRef,
        )
      )
    ) {
      throw new Error('automatic Git operation requires a server-registered fixed scope');
    }
    if (mode === 'per-operation' && !approval.approvedBy) {
      throw new Error('per-operation Git decision requires explicit approval');
    }
    if (!adapter) {
      throw new Error('an authorized Git adapter is required to perform the operation');
    }
    state.intents.push(binding);
    saveState(this.path, state); // intent persisted before dispatch
    try {
      adapter.perform(p);
    } catch (err) {
      const safe = new Error('Git adapter failed');
      safe.cause = err;
      throw safe; // no credentials in visible errors
    }
    if (p.kind === 'push') {
      const observed = adapter.observeRemoteTip(p);
      if (observed !== p.sourceCommit) {
        const s2 = loadState(this.path);
        s2.uncertain.push({
          binding,
          destinationRef: p.destinationRef!,
          remoteId: p.remoteId!,
          expectedRemoteTip: p.expectedRemoteTip,
          sourceCommit: p.sourceCommit,
        });
        saveState(this.path, s2);
        throw new Error('push outcome uncertain; reconcile before retry');
      }
    }
    const s3 = loadState(this.path);
    s3.completed.push(binding);
    saveState(this.path, s3);
    return { binding, approvalId: opts.approvalId, status: 'completed' };
  }
  recordUncertain(binding: string, preview: GitPreview): void {
    if (preview.kind !== 'push') {
      throw new Error('only push outcome can be uncertain');
    }
    const s = loadState(this.path);
    if (!s.uncertain.some((u) => u.binding === binding)) {
      s.uncertain.push({
        binding,
        destinationRef: preview.destinationRef!,
        remoteId: preview.remoteId!,
        expectedRemoteTip: preview.expectedRemoteTip,
        sourceCommit: preview.sourceCommit,
      });
    }
    saveState(this.path, s);
  }
  reconcilePush(
    binding: string,
    observedTip: string | null,
  ): 'completed' | 'not-pushed' | 'divergent' {
    const s = loadState(this.path);
    const u = s.uncertain.find((x) => x.binding === binding);
    if (!u) {
      throw new Error('no uncertain push for binding');
    }
    if (observedTip === null) {
      return 'divergent';
    } // unavailable: hold stays
    if (observedTip === u.sourceCommit) {
      s.uncertain = s.uncertain.filter((x) => x.binding !== binding);
      if (!s.completed.includes(binding)) {
        s.completed.push(binding);
      }
      saveState(this.path, s);
      return 'completed';
    }
    if (observedTip === u.expectedRemoteTip) {
      s.uncertain = s.uncertain.filter((x) => x.binding !== binding);
      saveState(this.path, s);
      return 'not-pushed';
    }
    return 'divergent'; // hold stays across restart and changed requests
  }
  revoke(approvalId: string): void {
    const s = loadState(this.path);
    if (!s.revocations.includes(approvalId)) {
      s.revocations.push(approvalId);
    }
    saveState(this.path, s);
  }
}
