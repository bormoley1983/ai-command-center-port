import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { StoreLockedError, withStoreLock } from '../store-lock.js';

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
  parentCommit?: string;
  reviewedTree?: string;
  /** SHA-256 of the resolved PUSH URL (single push endpoint). Required for push. */
  pushUrlHash?: string;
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
  /** Optional sidecar path set by the service before perform(): the adapter writes the publishing child's pid there. */
  publicationSidecarPath?: string;
  /** Durable attempt proof set by the service before perform(): the adapter verifies it before git can start. */
  publicationProofPath?: string;
  /** Nonce matching the proof file's nonce. */
  publicationProofNonce?: string;
  perform(p: GitPreview): void;
  observeRemoteTip(p: GitPreview): string | null;
  observeRemoteTipState?(p: GitPreview): RemoteObservation;
}
export class GitStoreCorruptError extends Error {
  constructor() {
    super('Git permission state is corrupt; decisions blocked until recovery');
  }
}
export { StoreLockedError as GitStoreLockedError };
interface Approval {
  approvalId: string;
  binding: string;
  preview: GitPreview;
  approvedBy: string;
}
/** Hold keyed by canonical destination (push URL hash + ref), never by alias alone. */
/** Trusted registry of repositories: canonical worktree + optional per-repo policy ceiling. */
export interface RepositoryRecord {
  repoId: string;
  worktreePath: string;
  policy?: GitPolicy;
}
export interface RepositoryRegistry {
  resolve(repoId: string): RepositoryRecord | undefined;
}
interface Uncertain {
  binding: string;
  destinationRef: string;
  remoteId: string;
  pushUrlHash: string;
  worktreePath: string;
  repoId: string;
  expectedRemoteTip?: string;
  sourceCommit?: string;
  attemptId?: string;
}
interface AutomaticScope {
  remoteId: string;
  destinationRef: string;
  pushUrlHash: string;
  revoked?: boolean;
}
interface ShownPreview {
  binding: string;
  preview: GitPreview;
  shownAt: string;
}
interface State {
  revocations: string[];
  approvals: Approval[];
  previewed: ShownPreview[];
  intents: string[];
  completed: string[];
  uncertain: Uncertain[];
  automaticScopes: AutomaticScope[];
  activePushes: Record<
    string,
    {
      attemptId: string;
      pid: number;
      sourceCommit: string;
      destinationRef: string;
      pushUrlHash: string;
      startedAt: number;
      stage?: 'dispatching' | 'finalizing' | 'proof-failed';
      publicationPid?: number;
      finalizingSince?: number;
      proofNonce?: string;
    }
  >;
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
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function validPreviewShape(p: unknown): p is GitPreview {
  return (
    isPlainObject(p) &&
    typeof p.kind === 'string' &&
    typeof p.repoId === 'string' &&
    typeof p.worktreePath === 'string'
  );
}
function loadState(path: string): State {
  if (!existsSync(path)) {
    return {
      revocations: [],
      approvals: [],
      previewed: [],
      intents: [],
      completed: [],
      uncertain: [],
      automaticScopes: [],
      activePushes: {},
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new GitStoreCorruptError();
  }
  if (!isPlainObject(parsed)) {
    throw new GitStoreCorruptError();
  }
  const s = parsed as Partial<State>;
  const valid =
    isStrArray(s.revocations) &&
    isStrArray(s.intents) &&
    isStrArray(s.completed) &&
    Array.isArray(s.approvals) &&
    Array.isArray(s.uncertain) &&
    Array.isArray(s.automaticScopes) &&
    s.approvals.every(
      (a) =>
        isPlainObject(a) &&
        typeof a.approvalId === 'string' &&
        typeof a.binding === 'string' &&
        typeof a.approvedBy === 'string' &&
        validPreviewShape(a.preview),
    ) &&
    s.uncertain.every(
      (u) =>
        isPlainObject(u) &&
        typeof u.binding === 'string' &&
        typeof u.destinationRef === 'string' &&
        typeof u.remoteId === 'string' &&
        typeof u.pushUrlHash === 'string' &&
        typeof u.worktreePath === 'string' &&
        typeof u.repoId === 'string' &&
        (u.expectedRemoteTip === undefined || typeof u.expectedRemoteTip === 'string') &&
        (u.sourceCommit === undefined || typeof u.sourceCommit === 'string'),
    ) &&
    s.automaticScopes.every(
      (x) =>
        isPlainObject(x) &&
        typeof x.remoteId === 'string' &&
        typeof x.destinationRef === 'string' &&
        typeof x.pushUrlHash === 'string' &&
        (x.revoked === undefined || typeof x.revoked === 'boolean'),
    ) &&
    Array.isArray(s.previewed) &&
    s.previewed.every(
      (x) =>
        isPlainObject(x) &&
        typeof x.binding === 'string' &&
        typeof x.shownAt === 'string' &&
        validPreviewShape(x.preview),
    );
  if (!valid) {
    throw new GitStoreCorruptError();
  }
  return {
    ...(parsed as unknown as State),
    activePushes: (parsed as Partial<State>).activePushes ?? {},
  };
}
function saveState(path: string, state: State): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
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
  return withStoreLock(path, fn, 'Git permission state is locked by another writer');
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
      !isHexObjectId(p.parentCommit) ||
      !isHexObjectId(p.reviewedTree)
    ) {
      throw new Error(
        'commit preview requires branch, exact stagedPaths, authorSource, parentCommit and reviewedTree',
      );
    }
  }
  if (p.kind === 'push') {
    if (
      !p.remoteId ||
      !isHexObjectId(p.sourceCommit) ||
      !isCanonicalRef(p.destinationRef) ||
      !(p.expectedRemoteTip === 'absent' || isHexObjectId(p.expectedRemoteTip)) ||
      !p.pushUrlHash
    ) {
      throw new Error(
        'push preview requires remoteId, full sourceCommit, canonical destinationRef, expectedRemoteTip (full object id or absent) and pushUrlHash',
      );
    }
    if (PROTECTED.has(p.destinationRef!)) {
      throw new Error('protected branch push is unavailable');
    }
  }
}

export class GitPermissionService {
  private taskPolicy: GitPolicy | undefined;
  private pendingProofNonce: string | undefined;
  private readonly finalizationGraceMs: number;
  constructor(
    private readonly path: string,
    private readonly projectPolicy: GitPolicy,
    private readonly registry?: RepositoryRegistry,
    options?: { finalizationGraceMs?: number },
  ) {
    this.finalizationGraceMs = options?.finalizationGraceMs ?? 10000;
  }
  /**
   * True while a marker fences the binding: a live publishing child
   * always fences; a live server fences unless it has been stuck in
   * `finalizing` past the grace period (retry bound exhausted).
   */
  /** Proof state for an attempt: 'disclosed' while the helper may still start git, 'finished'/'cancelled' once it has ended. Absence (ENOENT) maps to undefined; any other read error propagates so a transient I/O fault can never look like a safe absence. */
  private proofState(attemptId: string): 'disclosed' | 'finished' | 'cancelled' | undefined {
    let raw: string;
    try {
      raw = readFileSync(join(dirname(this.path), `publication-${attemptId}.proof`), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw e;
    }
    try {
      const parsed = JSON.parse(raw) as { state?: unknown };
      return parsed.state === 'disclosed' ||
        parsed.state === 'finished' ||
        parsed.state === 'cancelled'
        ? parsed.state
        : undefined;
    } catch {
      return undefined;
    }
  }
  /** Only written when dispatch has provably never reached a publisher.
   * Exclusive creation makes presence conclusive even on a failed proof rename. */
  private recordNonLaunch(attemptId: string): void {
    writeFileSync(join(dirname(this.path), 'publication-' + attemptId + '.unstarted'), '', {
      flag: 'wx',
    });
  }
  private writeProof(
    attemptId: string,
    state: 'disclosed' | 'finished' | 'cancelled',
    nonce: string,
  ): void {
    const target = join(dirname(this.path), `publication-${attemptId}.proof`);
    const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify({ attemptId, nonce, state }));
    renameSync(tmp, target);
  }
  /** Fail closed: only ENOENT means absent. A transient read error or a malformed record throws, so cancellation never proceeds on unreadable ownership evidence. */
  private sidecarPid(attemptId: string): number | undefined {
    let raw: string;
    try {
      raw = readFileSync(join(dirname(this.path), `publication-${attemptId}.pid`), 'utf8').trim();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw e;
    }
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error('malformed publication sidecar');
    }
    return pid;
  }
  /** Exclusive launch lock serializing helper launch against reconcile cancellation for one attempt. Returns false when a helper already holds it. */
  private acquireLaunchLock(attemptId: string): boolean {
    const target = join(dirname(this.path), `publication-${attemptId}.launch`);
    // Reconcilers already serialize on the store lock. A helper cannot
    // replace a dead owner until we remove its link and race to acquire.
    const tmp = target + '.tmp-' + randomUUID();
    writeFileSync(
      tmp,
      JSON.stringify({ pid: process.pid, role: 'reconciler', token: randomUUID() }),
    );
    try {
      if (existsSync(target)) {
        const owner = JSON.parse(readFileSync(target, 'utf8')) as { pid: number; phase?: string };
        if (pidAlive(owner.pid)) {
          return false;
        }
        // Death during spawn may leave an unrecorded Git process.
        // Require exit evidence or a completed child PID handoff.
        const child = this.sidecarPid(attemptId);
        const status = join(dirname(this.path), 'publication-' + attemptId + '.pid.status');
        if (
          owner.phase === 'spawning' &&
          (child === undefined || child === owner.pid) &&
          !existsSync(status)
        ) {
          return false;
        }
        unlinkSync(target);
      }
      linkSync(tmp, target);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw e;
    } finally {
      unlinkSync(tmp);
    }
  }
  private releaseLaunchLock(attemptId: string): void {
    unlinkSync(join(dirname(this.path), 'publication-' + attemptId + '.launch'));
  }
  private isMarkerLive(
    marker: {
      attemptId: string;
      pid: number;
      stage?: 'dispatching' | 'finalizing' | 'proof-failed';
      publicationPid?: number;
      finalizingSince?: number;
      startedAt?: number;
    },
    nowMs: number = Date.now(),
  ): boolean {
    const publicationPid = marker.publicationPid ?? this.sidecarPid(marker.attemptId);
    if (publicationPid !== undefined && pidAlive(publicationPid)) {
      return true;
    }
    if (!pidAlive(marker.pid)) {
      return false;
    }
    if (marker.stage === 'finalizing' && marker.finalizingSince !== undefined) {
      return nowMs - marker.finalizingSince <= this.finalizationGraceMs;
    }
    // A live server pid fences while dispatching regardless of age:
    // preflight (ls-remote) may legitimately outlast the grace
    // period, and only this process knows whether perform() has
    // returned. Termination is established by a dead pid, a live
    // publishing child, or a terminal attempt proof (checked by the
    // caller before releasing).
    return true;
  }
  /** Canonical preview: when a registry is configured, the worktree comes from the registry, never the caller. */
  canonicalize(p: GitPreview): GitPreview {
    validateFields(p);
    if (!this.registry) {
      return { ...p };
    }
    const record = this.registry.resolve(p.repoId);
    if (!record) {
      throw new Error(`unknown repository: ${p.repoId}`);
    }
    return { ...p, repoId: record.repoId, worktreePath: record.worktreePath };
  }
  /** Effective policy for a preview: registry record policy (narrowing-enforced) over task/project policy. */
  effectivePolicy(p: GitPreview): GitPolicy {
    const base = this.taskPolicy ?? this.projectPolicy;
    if (!this.registry) {
      return base;
    }
    const record = this.registry.resolve(p.repoId);
    if (!record?.policy) {
      return base;
    }
    // The effective ceiling is the narrowest of project, task, and
    // repository policies: a task `deny` can never be widened by a
    // repository `per-operation` entry (and vice versa).
    const result = {} as GitPolicy;
    for (const k of ['branch', 'commit', 'push'] as const) {
      const candidates = [this.projectPolicy[k], this.taskPolicy?.[k], record.policy[k]].filter(
        (v): v is GitPolicy['branch'] => v !== undefined,
      );
      result[k] = candidates.reduce((a, b) => (RANK[b] < RANK[a] ? b : a), candidates[0]!);
    }
    return result;
  }
  preview(input: GitPreview): PreviewedGitOperation {
    const p = this.canonicalize(input);
    return withLock(this.path, () => {
      const state = loadState(this.path);
      const binding = gitBinding(p);
      if (!state.previewed.some((x) => x.binding === binding)) {
        state.previewed.push({ binding, preview: { ...p }, shownAt: new Date().toISOString() });
        saveState(this.path, state);
      }
      return {
        preview: { ...p, binding, approvalId: '' },
        shownBeforeExecution: true,
      };
    });
  }
  approve(previewed: PreviewedGitOperation, approvedBy: string): PreviewedGitOperation {
    validateFields(previewed.preview);
    return withLock(this.path, () => {
      const state = loadState(this.path);
      const binding = gitBinding(previewed.preview);
      // Approval must bind to a preview this server previously displayed.
      if (!state.previewed.some((x) => x.binding === binding)) {
        throw new Error('approval requires a prior server-side preview of the exact snapshot');
      }
      const approvalId = randomUUID();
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
  /** Server-recorded preview for an approval, or undefined if unknown. */
  approvedPreview(approvalId: string): GitPreview | undefined {
    const state = loadState(this.path);
    const approval = state.approvals.find((a) => a.approvalId === approvalId);
    return approval ? { ...approval.preview } : undefined;
  }
  /** Stored uncertain hold for a binding, or undefined. */
  storedUncertain(binding: string): Uncertain | undefined {
    const u = loadState(this.path).uncertain.find((x) => x.binding === binding);
    return u ? { ...u } : undefined;
  }
  registerAutomaticScope(remoteId: string, destinationRef: string, pushUrlHash: string): void {
    if (!isCanonicalRef(destinationRef) || PROTECTED.has(destinationRef) || !pushUrlHash) {
      throw new Error(
        'automatic scope requires a canonical, unprotected destination and pushUrlHash',
      );
    }
    withLock(this.path, () => {
      const s = loadState(this.path);
      s.automaticScopes = s.automaticScopes.filter(
        (x) => !(x.remoteId === remoteId && x.destinationRef === destinationRef),
      );
      s.automaticScopes.push({ remoteId, destinationRef, pushUrlHash });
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
  execute(input: GitPreview, opts: { approvalId: string }, adapter?: GitAdapter): ExecutionOutcome {
    const p = this.canonicalize(input);
    const binding = gitBinding(p);
    if (!adapter) {
      throw new Error('an authorized Git adapter is required to perform the operation');
    }
    const attemptId = randomUUID();
    this.pendingProofNonce = p.kind === 'push' ? randomUUID() : undefined;
    withLock(this.path, () => {
      const state = loadState(this.path);
      if (state.completed.includes(binding)) {
        throw new Error('operation already completed; reconcile before retry');
      }
      if (p.kind === 'push' && state.activePushes[binding]) {
        // A live publishing child or live owner fences the binding;
        // a dead owner (or a finalizing marker past the grace period)
        // is a crashed dispatch and is recovered here.
        if (this.isMarkerLive(state.activePushes[binding]!)) {
          throw new Error('push dispatch already in progress for this binding');
        }
        delete state.activePushes[binding];
      }
      if (
        p.kind === 'push' &&
        state.uncertain.some(
          (u) => u.destinationRef === p.destinationRef && u.pushUrlHash === p.pushUrlHash,
        )
      ) {
        throw new Error('uncertain push must be reconciled before retry for this destination');
      }
      if (this.effectivePolicy(p)[p.kind as GitKind] === 'deny') {
        throw new Error(`Git ${p.kind} denied by policy`);
      }
      const approval = state.approvals.find((a) => a.approvalId === opts.approvalId);
      if (approval?.binding !== binding) {
        throw new Error('no matching server-recorded approval for this preview');
      }
      if (state.revocations.includes(approval.approvalId)) {
        throw new Error('approval revoked');
      }
      const mode = this.effectivePolicy(p)[p.kind as GitKind];
      if (mode === 'automatic') {
        const scope = state.automaticScopes.find(
          (x) => x.remoteId === p.remoteId && x.destinationRef === p.destinationRef,
        );
        if (p.kind !== 'push' || !scope || scope.revoked || scope.pushUrlHash !== p.pushUrlHash) {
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
      if (p.kind === 'push') {
        if (state.activePushes[binding]) {
          throw new Error('push dispatch already in progress for this binding');
        }
        // Persist the in-flight attempt so a second instance (or a
        // reconcile from another process) sees it under the same lock.
        state.activePushes[binding] = {
          attemptId,
          stage: 'dispatching',
          pid: process.pid,
          proofNonce: this.pendingProofNonce,
          sourceCommit: p.sourceCommit!,
          destinationRef: p.destinationRef!,
          pushUrlHash: p.pushUrlHash!,
          startedAt: Date.now(),
        };
        if (!state.uncertain.some((u) => u.binding === binding)) {
          state.uncertain.push({
            binding,
            destinationRef: p.destinationRef!,
            remoteId: p.remoteId!,
            pushUrlHash: p.pushUrlHash!,
            worktreePath: p.worktreePath!,
            repoId: p.repoId!,
            expectedRemoteTip: p.expectedRemoteTip,
            sourceCommit: p.sourceCommit,
            attemptId,
          });
        }
      }
      saveState(this.path, state);
    });
    // Finalization under a busy store lock retries a bounded number
    // of times instead of leaving a live-pid marker behind; the
    // adapter is synchronous (execFileSync), so once perform() has
    // returned the publication lifetime is over.
    const finalizeWithRetry = <T>(fn: () => T): T => {
      for (let i = 0; i < 50; i += 1) {
        try {
          return fn();
        } catch (e) {
          if (!(e instanceof StoreLockedError) || i === 49) {
            throw e;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      }
      throw new Error('unreachable');
    };
    const clearActive = (): void =>
      finalizeWithRetry(() =>
        withLock(this.path, () => {
          const s = loadState(this.path);
          if (s.activePushes[binding]?.attemptId === attemptId) {
            delete s.activePushes[binding];
            saveState(this.path, s);
          }
        }),
      );
    const markFinalizing = (): void =>
      finalizeWithRetry(() =>
        withLock(this.path, () => {
          const s = loadState(this.path);
          if (s.activePushes[binding]?.attemptId === attemptId) {
            s.activePushes[binding]!.stage = 'finalizing';
            s.activePushes[binding]!.finalizingSince = Date.now();
            saveState(this.path, s);
          }
        }),
      );
    // Point the adapter at a sidecar file so it records the
    // publishing child's pid before git starts; recovery then fences
    // the actual publication, not just the server process.
    const sidecarPath =
      p.kind === 'push' ? join(dirname(this.path), `publication-${attemptId}.pid`) : undefined;
    adapter.publicationSidecarPath = sidecarPath;
    // Durable attempt proof, written before dispatch: the helper
    // must verify it before git can start, and reconciliation may
    // release the hold only once it is terminal.
    const proofNonce = this.pendingProofNonce;
    adapter.publicationProofPath =
      p.kind === 'push' ? join(dirname(this.path), `publication-${attemptId}.proof`) : undefined;
    adapter.publicationProofNonce = proofNonce;
    let proofWritten = false;
    try {
      // Durable attempt proof, written before dispatch and inside the
      // dispatch fence: a failure here means no helper was ever
      // started, which is recorded as proven non-launch below.
      if (p.kind === 'push') {
        this.writeProof(attemptId, 'disclosed', proofNonce!);
        proofWritten = true;
      }
      adapter.perform(p);
      // Best-effort: mirror the sidecar pid into the marker for
      // recovery paths that do not consult the sidecar file.
      const childPid = sidecarPath ? this.sidecarPid(attemptId) : undefined;
      if (childPid !== undefined) {
        try {
          finalizeWithRetry(() =>
            withLock(this.path, () => {
              const s = loadState(this.path);
              if (s.activePushes[binding]?.attemptId === attemptId) {
                s.activePushes[binding]!.publicationPid = childPid;
                saveState(this.path, s);
              }
            }),
          );
        } catch {
          /* recovery falls back to the sidecar file */
        }
      }
    } catch (err) {
      if (p.kind === 'push' && !proofWritten) {
        // The disclosed-proof write itself failed (adapter.perform
        // was never reached): proven non-launch. Record it durably so
        // reconciliation can clear ownership without observing, even
        // if this process dies before cleanup completes.
        // This attempt-local record survives contention on the state file.
        this.recordNonLaunch(attemptId);
        try {
          finalizeWithRetry(() =>
            withLock(this.path, () => {
              const s = loadState(this.path);
              if (s.activePushes[binding]?.attemptId === attemptId) {
                s.activePushes[binding]!.stage = 'proof-failed';
                saveState(this.path, s);
              }
            }),
          );
        } catch {
          /* The terminal proof survives exhausted store retries. */
        }
        throw err;
      }
      const isPreDispatch = !!(err as Error & { preDispatch?: boolean }).preDispatch;
      // A present sidecar means the publication handshake happened:
      // retain the fence (ambiguous hold) even if the error is flagged
      // pre-dispatch, until termination is established.
      const publicationStarted = !!sidecarPath && existsSync(sidecarPath);
      if (p.kind === 'push' && isPreDispatch && !publicationStarted) {
        this.recordNonLaunch(attemptId);
        // Proven unstarted: clear ownership and the hold in ONE locked
        // write, conditional on both attempt IDs, so no reconciler can
        // slip between the two and release a newer attempt's hold.
        finalizeWithRetry(() =>
          withLock(this.path, () => {
            const s = loadState(this.path);
            if (s.activePushes[binding]?.attemptId !== attemptId) {
              return;
            }
            delete s.activePushes[binding];
            s.uncertain = s.uncertain.filter(
              (u) => !(u.binding === binding && u.attemptId === attemptId),
            );
            saveState(this.path, s);
          }),
        );
        throw err;
      }
      if (p.kind === 'push' && !publicationStarted) {
        clearActive();
      }
      // Ambiguous publication: hold stays for reconciliation.
      if (p.kind === 'push') {
        throw new Error('push outcome uncertain; reconcile before retry');
      }
      throw err instanceof Error ? err : new Error('Git adapter failed');
    }
    adapter.publicationSidecarPath = undefined;
    adapter.publicationProofPath = undefined;
    adapter.publicationProofNonce = undefined;
    if (p.kind === 'push' && proofNonce) {
      // Publication has returned; close the proof if the helper has
      // not already marked it terminal.
      try {
        if (this.proofState(attemptId) === 'disclosed') {
          this.writeProof(attemptId, 'finished', proofNonce);
        }
      } catch {
        /* proof unreadable; reconciliation treats the error as blocked */
      }
    }
    if (p.kind !== 'push') {
      finalizeWithRetry(() =>
        withLock(this.path, () => {
          const s = loadState(this.path);
          if (!s.completed.includes(binding)) {
            s.completed.push(binding);
          }
          saveState(this.path, s);
        }),
      );
      return { binding, approvalId: opts.approvalId, status: 'completed' };
    }
    // Publication is over (synchronous adapter); fence finalization
    // before observing so a busy lock cannot strand the marker.
    markFinalizing();
    const observed: RemoteObservation = adapter.observeRemoteTipState
      ? adapter.observeRemoteTipState(p)
      : adapter.observeRemoteTip(p) !== null
        ? { kind: 'present', tip: adapter.observeRemoteTip(p)! }
        : { kind: 'unavailable' };
    if (observed.kind === 'present' && observed.tip === p.sourceCommit) {
      const outcome = finalizeWithRetry(() =>
        withLock(this.path, () => {
          const s = loadState(this.path);
          // Re-verify under the lock that this attempt is still the
          // in-flight one before marking completion; a superseding
          // attempt's write must not be cleared by this observation.
          if (s.activePushes[binding]?.attemptId !== attemptId) {
            return 'superseded' as const;
          }
          delete s.activePushes[binding];
          s.uncertain = s.uncertain.filter((u) => u.binding !== binding);
          if (!s.completed.includes(binding)) {
            s.completed.push(binding);
          }
          saveState(this.path, s);
          return 'completed' as const;
        }),
      );
      if (outcome === 'completed') {
        return { binding, approvalId: opts.approvalId, status: 'completed' };
      }
    } else {
      clearActive();
    }
    throw new Error('push outcome uncertain; reconcile before retry');
  }
  recordUncertain(binding: string, preview: GitPreview): void {
    if (
      preview.kind !== 'push' ||
      !preview.pushUrlHash ||
      !preview.worktreePath ||
      !preview.repoId
    ) {
      throw new Error('only push outcome can be uncertain, with full destination identity');
    }
    withLock(this.path, () => {
      const s = loadState(this.path);
      if (!s.uncertain.some((u) => u.binding === binding)) {
        s.uncertain.push({
          binding,
          destinationRef: preview.destinationRef!,
          remoteId: preview.remoteId!,
          pushUrlHash: preview.pushUrlHash!,
          worktreePath: preview.worktreePath!,
          repoId: preview.repoId!,
          expectedRemoteTip: preview.expectedRemoteTip,
          sourceCommit: preview.sourceCommit,
        });
      }
      saveState(this.path, s);
    });
  }
  /**
   * Trusted reconciliation only: observes the ORIGINAL destination stored in
   * the hold (worktree, remote alias, push URL hash). Caller-supplied tips
   * are not accepted; a repointed alias yields 'unavailable' and the hold stays.
   */
  reconcilePushByObservation(
    binding: string,
    adapter: GitAdapter,
    attemptId?: string,
  ): 'completed' | 'not-pushed' | 'divergent' | 'unavailable' {
    const captured = withLock(this.path, () => {
      const s = loadState(this.path);
      const active = s.activePushes[binding];
      if (active) {
        // Terminal proof evidence ends dispatch ownership once
        // publication has stopped, even with a live server pid or an
        // exhausted finalizing grace period. A disclosed proof with
        // a dead server and no live publishing child is cancelled
        // first (coordinated cancellation fences any delayed helper
        // launch via its launch gate), then termination is judged.
        // A failed initial rename can leave the proof path unreadable.
        // Proven non-launch is independent of the publication records.
        const unstarted =
          active.stage === 'proof-failed' ||
          existsSync(join(dirname(this.path), 'publication-' + active.attemptId + '.unstarted'));
        let proof = unstarted ? 'cancelled' : this.proofState(active.attemptId);
        if (proof === 'disclosed' && !pidAlive(active.pid) && active.proofNonce) {
          if (!this.acquireLaunchLock(active.attemptId)) {
            throw new Error(
              'push dispatch in progress; reconciliation blocked until it terminates',
            );
          }
          try {
            // A full handoff can occur before linkSync. Read both records
            // under the gate, while the store lock pins the attempt.
            proof = this.proofState(active.attemptId);
            const publisher = this.sidecarPid(active.attemptId);
            if (proof === 'disclosed' && (publisher === undefined || !pidAlive(publisher))) {
              this.writeProof(active.attemptId, 'cancelled', active.proofNonce);
              proof = 'cancelled';
            }
          } finally {
            this.releaseLaunchLock(active.attemptId);
          }
        }
        const terminal = proof === 'finished' || proof === 'cancelled';
        if (!terminal && (proof === 'disclosed' || this.isMarkerLive(active))) {
          throw new Error('push dispatch in progress; reconciliation blocked until it terminates');
        }
        delete s.activePushes[binding];
        saveState(this.path, s);
      }
      const u = s.uncertain.find((x) => x.binding === binding);
      if (!u) {
        throw new Error('no uncertain push for binding');
      }
      return { hold: { ...u }, capturedAttempt: active?.attemptId ?? u.attemptId };
    });
    const held = captured.hold;
    const expectedAttempt = attemptId ?? captured.capturedAttempt;
    if (expectedAttempt && held.attemptId && held.attemptId !== expectedAttempt) {
      throw new Error('stale observation for a superseded dispatch attempt');
    }
    const preview: GitPreview = {
      kind: 'push',
      repoId: held.repoId,
      worktreePath: held.worktreePath,
      remoteId: held.remoteId,
      destinationRef: held.destinationRef,
      sourceCommit: held.sourceCommit,
      expectedRemoteTip: held.expectedRemoteTip,
      pushUrlHash: held.pushUrlHash,
    };
    const obs: RemoteObservation = adapter.observeRemoteTipState
      ? adapter.observeRemoteTipState(preview)
      : adapter.observeRemoteTip(preview) !== null
        ? { kind: 'present', tip: adapter.observeRemoteTip(preview)! }
        : { kind: 'unavailable' };
    if (obs.kind === 'unavailable') {
      return 'unavailable';
    }
    return withLock(this.path, () => {
      const s = loadState(this.path);
      const u = s.uncertain.find((x) => x.binding === binding);
      if (!u) {
        throw new Error('no uncertain push for binding');
      }
      if (s.activePushes[binding]) {
        throw new Error('push dispatch in progress; reconciliation blocked until it terminates');
      }
      // Re-check the attempt under the lock at the final write, using
      // the attempt captured at observation time even when the caller
      // supplied no optional ID.
      if (expectedAttempt && u.attemptId && u.attemptId !== expectedAttempt) {
        throw new Error('stale observation for a superseded dispatch attempt');
      }
      if (obs.kind === 'present' && obs.tip === u.sourceCommit) {
        s.uncertain = s.uncertain.filter((x) => x.binding !== binding);
        if (!s.completed.includes(binding)) {
          s.completed.push(binding);
        }
        saveState(this.path, s);
        return 'completed' as const;
      }
      if (
        (u.expectedRemoteTip === 'absent' && obs.kind === 'absent') ||
        (u.expectedRemoteTip &&
          u.expectedRemoteTip !== 'absent' &&
          obs.kind === 'present' &&
          obs.tip === u.expectedRemoteTip)
      ) {
        s.uncertain = s.uncertain.filter((x) => x.binding !== binding);
        saveState(this.path, s);
        return 'not-pushed' as const;
      }
      return 'divergent' as const;
    });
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
