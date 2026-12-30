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
  worktreePath: string;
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
  remoteUrlHash?: string;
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
export type RemoteObservation =
  { kind: 'present'; tip: string } | { kind: 'absent' } | { kind: 'unavailable' };
export interface GitAdapter {
  perform(p: GitPreview): void;
  observeRemoteTip(p: GitPreview): string | null;
  observeRemoteTipState?(p: GitPreview): RemoteObservation;
}
export class GitStoreCorruptError extends Error {
  constructor() {
    super('Git permission state is corrupt; decisions blocked until recovery');
  }
}
export class GitStoreLockedError extends Error {
  constructor() {
    super('Git permission state is locked by another writer');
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
interface AutomaticScope {
  remoteId: string;
  destinationRef: string;
  remoteUrlHash?: string;
  revoked?: boolean;
}
interface State {
  revocations: string[];
  approvals: Approval[];
  intents: string[];
  completed: string[];
  uncertain: Uncertain[];
  automaticScopes: AutomaticScope[];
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
const HEX = /^[0-9a-f]{40,64}$/;

export function isHexObjectId(v: string | undefined): boolean {
  return !!v && HEX.test(v);
}
export function isCanonicalRef(v: string | undefined): boolean {
  return !!v && /^refs\/heads\/[A-Za-z0-9._/-]+$/.test(v) && !v.includes('..') && !v.endsWith('/');
}
export function isExactPath(v: string): boolean {
  return (
    v.length > 0 &&
    !v.startsWith('/') &&
    !/^[A-Za-z]:[\\/]/.test(v) &&
    !v.split('/').includes('..') &&
    !v.includes('\\')
  );
}

function isStrArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new GitStoreCorruptError();
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new GitStoreCorruptError();
  }
  const s = parsed as Partial<State>;
  if (
    !isStrArray(s.revocations) ||
    !isStrArray(s.intents) ||
    !isStrArray(s.completed) ||
    !Array.isArray(s.approvals) ||
    !Array.isArray(s.uncertain) ||
    !Array.isArray(s.automaticScopes) ||
    s.approvals.some(
      (a) => !a || typeof a.approvalId !== 'string' || typeof a.binding !== 'string',
    ) ||
    s.uncertain.some((u) => !u || typeof u.destinationRef !== 'string')
  ) {
    throw new GitStoreCorruptError();
  }
  return parsed as State;
}
function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
}
// Single-writer lock: exclusive-create a lock file so a second process
// cannot interleave read-modify-write and erase revocations.
function withLock<T>(path: string, fn: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch {
    throw new GitStoreLockedError();
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      /* lock already gone */
    }
  }
}
export function gitBinding(p: GitPreview): string {
  const copy: Record<string, unknown> = { ...(p as unknown as Record<string, unknown>) };
  delete copy.approvalId;
  delete copy.binding;
  // worktreePath IS included: the approval binds to this exact worktree.
  return createHash('sha256').update(JSON.stringify(copy)).digest('hex');
}
export function hashRemoteUrl(url: string): string {
  return createHash('sha256').update(url).digest('hex');
}
function validateFields(p: GitPreview): void {
  if (!p || typeof p !== 'object' || !p.repoId || !p.worktreePath) {
    throw new Error('Git preview requires repoId and worktreePath');
  }
  if (!['branch', 'commit', 'push'].includes(p.kind)) {
    throw new Error(`unsupported Git operation kind: ${p.kind}`);
  }
  if (p.kind === 'branch') {
    if (!p.sourceBranch || !p.targetBranch || !isHexObjectId(p.expectedTip)) {
      throw new Error('branch preview requires sourceBranch, targetBranch and expectedTip');
    }
  }
  if (p.kind === 'commit') {
    if (
      !p.branch ||
      !p.stagedPaths?.length ||
      !p.stagedPaths.every(isExactPath) ||
      !p.authorSource ||
      !isHexObjectId(p.reviewedTree)
    ) {
      throw new Error(
        'commit preview requires branch, exact stagedPaths, authorSource and reviewedTree',
      );
    }
  }
  if (p.kind === 'push') {
    if (
      !p.remoteId ||
      !isHexObjectId(p.sourceCommit) ||
      !isCanonicalRef(p.destinationRef) ||
      !(p.expectedRemoteTip === 'absent' || isHexObjectId(p.expectedRemoteTip))
    ) {
      throw new Error(
        'push preview requires remoteId, full sourceCommit, canonical destinationRef and expectedRemoteTip (full object id or absent)',
      );
    }
    if (PROTECTED.has(p.destinationRef!)) {
      throw new Error('protected branch push is unavailable');
    }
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
    validateFields(previewed.preview);
    return withLock(this.path, () => {
      const state = loadState(this.path);
      const approvalId = randomUUID();
      const binding = gitBinding(previewed.preview);
      state.approvals.push({
        approvalId,
        binding,
        preview: { ...previewed.preview },
        approvedBy,
      });
      saveState(this.path, state);
      return { preview: { ...previewed.preview, binding, approvalId }, shownBeforeExecution: true };
    });
  }
  registerAutomaticScope(remoteId: string, destinationRef: string, remoteUrlHash?: string): void {
    if (!isCanonicalRef(destinationRef) || PROTECTED.has(destinationRef)) {
      throw new Error('protected or non-canonical branch push is unavailable');
    }
    withLock(this.path, () => {
      const s = loadState(this.path);
      s.automaticScopes = s.automaticScopes.filter(
        (x) => !(x.remoteId === remoteId && x.destinationRef === destinationRef),
      );
      s.automaticScopes.push({ remoteId, destinationRef, remoteUrlHash });
      saveState(this.path, s);
    });
  }
  revokeAutomaticScope(remoteId: string, destinationRef: string): void {
    withLock(this.path, () => {
      const s = loadState(this.path);
      const scope = s.automaticScopes.find(
        (x) => x.remoteId === remoteId && x.destinationRef === destinationRef,
      );
      if (scope) {
        scope.revoked = true;
      }
      saveState(this.path, s);
    });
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
    validateFields(p);
    const binding = gitBinding(p);
    if (!adapter) {
      throw new Error('an authorized Git adapter is required to perform the operation');
    }
    withLock(this.path, () => {
      const state = loadState(this.path);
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
      if (mode === 'automatic') {
        const scope = state.automaticScopes.find(
          (x) => x.remoteId === p.remoteId && x.destinationRef === p.destinationRef,
        );
        if (
          p.kind !== 'push' ||
          !scope ||
          scope.revoked ||
          (scope.remoteUrlHash && scope.remoteUrlHash !== p.remoteUrlHash)
        ) {
          throw new Error('automatic Git operation requires a server-registered, unrevoked scope');
        }
      }
      if (mode === 'per-operation' && !approval.approvedBy) {
        throw new Error('per-operation Git decision requires explicit approval');
      }
      // Persist intent AND, for pushes, a destination hold before dispatch.
      if (!state.intents.includes(binding)) {
        state.intents.push(binding);
      }
      if (p.kind === 'push' && !state.uncertain.some((u) => u.binding === binding)) {
        state.uncertain.push({
          binding,
          destinationRef: p.destinationRef!,
          remoteId: p.remoteId!,
          expectedRemoteTip: p.expectedRemoteTip,
          sourceCommit: p.sourceCommit,
        });
      }
      saveState(this.path, state);
    });
    try {
      adapter.perform(p);
    } catch (err) {
      // Hold (for pushes) stays; for other kinds the intent remains for audit.
      if (p.kind === 'push' && !(err as Error & { preDispatch?: boolean }).preDispatch) {
        throw new Error('push outcome uncertain; reconcile before retry');
      }
      throw err instanceof Error ? err : new Error('Git adapter failed');
    }
    if (p.kind !== 'push') {
      withLock(this.path, () => {
        const s = loadState(this.path);
        if (!s.completed.includes(binding)) {
          s.completed.push(binding);
        }
        saveState(this.path, s);
      });
      return { binding, approvalId: opts.approvalId, status: 'completed' };
    }
    const observed: RemoteObservation = adapter.observeRemoteTipState
      ? adapter.observeRemoteTipState(p)
      : adapter.observeRemoteTip(p) !== null
        ? { kind: 'present', tip: adapter.observeRemoteTip(p)! }
        : { kind: 'unavailable' };
    if (observed.kind === 'present' && observed.tip === p.sourceCommit) {
      withLock(this.path, () => {
        const s = loadState(this.path);
        s.uncertain = s.uncertain.filter((u) => u.binding !== binding);
        if (!s.completed.includes(binding)) {
          s.completed.push(binding);
        }
        saveState(this.path, s);
      });
      return { binding, approvalId: opts.approvalId, status: 'completed' };
    }
    throw new Error('push outcome uncertain; reconcile before retry');
  }
  recordUncertain(binding: string, preview: GitPreview): void {
    if (preview.kind !== 'push') {
      throw new Error('only push outcome can be uncertain');
    }
    withLock(this.path, () => {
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
    });
  }
  reconcilePush(
    binding: string,
    observedTip: string | null,
  ): 'completed' | 'not-pushed' | 'divergent' | 'unavailable' {
    // observedTip: full object id, 'absent' for a known-absent ref, or null
    // when the remote could not be observed (hold stays).
    return withLock(this.path, () => {
      const s = loadState(this.path);
      const u = s.uncertain.find((x) => x.binding === binding);
      if (!u) {
        throw new Error('no uncertain push for binding');
      }
      if (observedTip === null) {
        return 'unavailable';
      }
      if (observedTip === u.sourceCommit) {
        s.uncertain = s.uncertain.filter((x) => x.binding !== binding);
        if (!s.completed.includes(binding)) {
          s.completed.push(binding);
        }
        saveState(this.path, s);
        return 'completed';
      }
      if (observedTip === (u.expectedRemoteTip ?? 'absent')) {
        s.uncertain = s.uncertain.filter((x) => x.binding !== binding);
        saveState(this.path, s);
        return 'not-pushed';
      }
      return 'divergent';
    });
  }
  reconcilePushByObservation(
    binding: string,
    adapter: GitAdapter,
  ): 'completed' | 'not-pushed' | 'divergent' | 'unavailable' {
    const held = withLock(this.path, () => {
      const s = loadState(this.path);
      const u = s.uncertain.find((x) => x.binding === binding);
      if (!u) {
        throw new Error('no uncertain push for binding');
      }
      return { ...u };
    });
    const preview: GitPreview = {
      kind: 'push',
      repoId: '',
      worktreePath: '',
      remoteId: held.remoteId,
      destinationRef: held.destinationRef,
      sourceCommit: held.sourceCommit,
    };
    const obs: RemoteObservation = adapter.observeRemoteTipState
      ? adapter.observeRemoteTipState(preview)
      : adapter.observeRemoteTip(preview) !== null
        ? { kind: 'present', tip: adapter.observeRemoteTip(preview)! }
        : { kind: 'unavailable' };
    if (obs.kind === 'unavailable') {
      return 'unavailable';
    }
    return this.reconcilePush(binding, obs.kind === 'present' ? obs.tip : 'absent');
  }
  revoke(approvalId: string): void {
    withLock(this.path, () => {
      const s = loadState(this.path);
      if (!s.revocations.includes(approvalId)) {
        s.revocations.push(approvalId);
      }
      saveState(this.path, s);
    });
  }
}
