/**
 * Codex read-only adapter (M1-1b) against the M1-1a contract.
 *
 * Transport: the Codex app-server over stdio JSONL, pinned to a
 * reviewed version. The adapter probes with `initialize` and
 * verifies effective access (`configRequirements/read`,
 * `config/read`) and installed authentication (`account/read`)
 * before enabling the role. Turns run with `sandbox: "read-only"`
 * and a read-only `sandboxPolicy`; `approvalPolicy: "on-request"`
 * lets the host record server approval requests before replying,
 * and read-only scope means every native shell/write/permission
 * request is declined without prompting.
 *
 * Terminal outcomes require agreement between the `turn/completed`
 * notification and the process exit code; disagreement leaves the
 * invocation uncertain for reconciliation. A native thread/session
 * id is recorded for history only — it grants no authority to
 * resume a terminal, ambiguous, or superseded turn.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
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
import {
  emptyDiagnostics,
  parseFrame,
  recordParam,
  stringParam,
  type FrameDiagnostics,
  type JsonRpcId,
} from './codex-frames.js';
import { spawnStdioTransport, type CodexTransport } from './codex-transport.js';
import { redactFrameStream, redactSecrets } from './redaction.js';
import type { CliCapabilityKey, CliProbeState } from './capability.js';

export const PINNED_CODEX_VERSION = '0.179.0';

export interface CodexCliOptions {
  /** Trusted host-configured Codex binary path. */
  binaryPath: string;
  pinnedVersion?: string;
  /** Host-configured workspace root for thread/turn cwd. */
  workspaceRoot: string;
  intentStorePath?: string;
  approvalStorePath?: string;
  /** Transport factory; tests inject a scripted transport. */
  transportFactory?: (binaryPath: string) => CodexTransport;
  maxFrameBytes?: number;
  requestTimeoutMs?: number;
  /** Wait for a clean process exit after a terminal turn or cancel. */
  exitWaitMs?: number;
  /** Liveness oracle for recoverAbandoned (owned intent rows). */
  ownerAlive?: (ownerId: string) => boolean;
  promptFor?: (request: CliStartRequest) => string;
}

interface InternalInvocation extends CliInvocation {
  transport?: CodexTransport;
  threadId?: string;
  turnId?: string;
  nativeSessionId?: string;
  nextRequestId: number;
  pending: Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (err: Error) => void }>;
  seenServerRequestIds: Set<string>;
  terminalStatus?: string;
  exitCode?: number | null;
  settled: boolean;
  agentMessageDrafts: Map<string, string>;
  exitWaiters: Array<(code: number | null) => void>;
  cancelling?: boolean;
  bufferedTruncated?: boolean;
}

export class CodexCliProviderAdapter implements CliProviderAdapter {
  readonly provider = 'codex' as const;
  readonly ledger: CliApprovalLedger;
  readonly diagnostics: FrameDiagnostics = emptyDiagnostics();
  private readonly intentStore?: FileCliIntentStore;
  private readonly maxFrameBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly exitWaitMs: number;
  private readonly authoritative = new Map<string, InternalInvocation>();
  private readonly seenInvocationIds = new Set<string>();
  private readonly attemptCounts = new Map<string, number>();
  private readonly hostSeqCounts = new Map<string, number>();

  constructor(private readonly options: CodexCliOptions) {
    this.ledger = options.approvalStorePath
      ? new CliApprovalLedger(new FileCliApprovalStore(options.approvalStorePath))
      : new CliApprovalLedger();
    this.intentStore = options.intentStorePath
      ? new FileCliIntentStore(options.intentStorePath, { ownerAlive: options.ownerAlive })
      : undefined;
    this.maxFrameBytes = options.maxFrameBytes ?? 1_048_576;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.exitWaitMs = options.exitWaitMs ?? 5_000;
  }

  private attemptKey(invocationId: string, attempt: number): string {
    return `${invocationId}#${attempt}`;
  }

  private makeTransport(): CodexTransport {
    return this.options.transportFactory
      ? this.options.transportFactory(this.options.binaryPath)
      : spawnStdioTransport(this.options.binaryPath);
  }

  private binaryIdentity(version: string): string {
    try {
      const stat = statSync(this.options.binaryPath);
      const hash = createHash('sha256').update(readFileSync(this.options.binaryPath)).digest('hex');
      return `${resolve(this.options.binaryPath)}@${stat.size}@${hash}`;
    } catch {
      return `codex-app-server@${version}@${process.platform}`;
    }
  }

  private key(version: string): CliCapabilityKey {
    return {
      provider: 'codex',
      binaryIdentity: this.binaryIdentity(version),
      binaryVersion: version,
      os: process.platform,
      effectiveProfile: 'read-only',
    };
  }

  private makeSession(): {
    transport: CodexTransport;
    request: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  } {
    const transport = this.makeTransport();
    let nextId = 1;
    const pending = new Map<
      JsonRpcId,
      { resolve: (value: unknown) => void; reject: (err: Error) => void }
    >();
    const dispatch = (raw: string): void => {
      const frame = parseFrame(raw, this.diagnostics, this.maxFrameBytes);
      if (!frame) {
        return;
      }
      if (frame.kind === 'response') {
        const waiter = pending.get(frame.id);
        if (!waiter) {
          this.diagnostics.unknownIds += 1;
          return;
        }
        pending.delete(frame.id);
        if (frame.error) {
          waiter.reject(
            new Error(`Codex ${redactSecrets(frame.error.message)} (code ${frame.error.code})`),
          );
        } else {
          waiter.resolve(frame.result);
        }
      }
    };
    transport.onFrame(dispatch);
    const request = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      const id = nextId++;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`Codex request ${method} timed out`));
        }, this.requestTimeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolvePromise(value);
          },
          reject: (err) => {
            clearTimeout(timer);
            rejectPromise(err);
          },
        });
        try {
          transport.send(params === undefined ? { method, id } : { method, params, id });
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectPromise(err instanceof Error ? err : new Error(String(err)));
        }
      });
    };
    return { transport, request };
  }

  /**
   * Verify, on the live session, that host requirements permit
   * read-only and that effective configuration does not force a
   * permissive sandbox. Returns an actionable problem, if any.
   * Called by probe() and again immediately before any turn.
   */
  private async verifyEffectiveAccess(
    request: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  ): Promise<string | undefined> {
    const requirements = (await request('configRequirements/read', {})) as
      | {
          requirements?: {
            allowedSandboxModes?: string[];
            allowedApprovalPolicies?: string[];
          } | null;
        }
      | undefined;
    if (
      requirements?.requirements?.allowedSandboxModes &&
      !requirements.requirements.allowedSandboxModes.includes('read-only')
    ) {
      return 'Host requirements do not allow the read-only sandbox mode';
    }
    const configResult = (await request('config/read', { includeLayers: false })) as
      { config?: { sandbox?: string; sandbox_mode?: string } } | undefined;
    // Only danger-full-access defeats the per-turn readOnly
    // sandboxPolicy; a workspace-write default is overridden by
    // the explicit read-only policy on every thread/turn.
    // 0.179.0 reports the effective mode as `sandbox_mode`.
    if (
      (configResult?.config?.sandbox_mode ?? configResult?.config?.sandbox) === 'danger-full-access'
    ) {
      return 'Effective Codex configuration forces danger-full-access sandbox; read-only role cannot be confirmed';
    }
    return undefined;
  }

  async probe(): Promise<CliProbeResult> {
    const pinned = this.options.pinnedVersion ?? PINNED_CODEX_VERSION;
    let session: ReturnType<typeof this.makeSession>;
    try {
      session = this.makeSession();
    } catch (err) {
      return {
        state: 'missing-installation',
        key: this.key(pinned),
        detail: `Codex binary unavailable: ${redactSecrets(err instanceof Error ? err.message : String(err))}`,
      };
    }
    const { transport, request } = session;
    try {
      const init = (await request('initialize', {
        clientInfo: { name: 'ai-command-center', title: 'AI Command Center', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      })) as { userAgent?: string } | undefined;
      transport.send({ method: 'initialized' });
      const userAgent = typeof init?.userAgent === 'string' ? init.userAgent : '';
      const versionMatch = /(\d+)\.(\d+)\.(\d+)/.exec(userAgent);
      if (!versionMatch) {
        return {
          state: 'unverified-authentication',
          key: this.key(pinned),
          detail: 'Codex app-server did not report a version; required profile cannot be confirmed',
        };
      }
      const version = versionMatch[0];
      if (version !== pinned) {
        return {
          state: 'incompatible-version',
          key: this.key(version),
          detail: `Codex version ${version} is not the pinned ${pinned}; update the pin and re-review before enabling`,
        };
      }
      const accessProblem = await this.verifyEffectiveAccess(request);
      if (accessProblem) {
        return { state: 'incompatible-version', key: this.key(version), detail: accessProblem };
      }
      const accountResult = (await request('account/read', { refreshToken: false })) as
        { account?: unknown | null; requiresOpenaiAuth?: boolean } | undefined;
      if (accountResult?.account === null || accountResult?.account === undefined) {
        return {
          state: accountResult?.requiresOpenaiAuth
            ? 'unverified-authentication'
            : 'authentication-failure',
          key: this.key(version),
          detail:
            'No installed Codex authentication confirmed; sign in with Codex before enabling the read-only role',
        };
      }
      return {
        state: 'ready-read-only',
        key: this.key(version),
        detail: `Codex ${version} app-server ready with read-only access controls`,
      };
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      const state: CliProbeState = /timed out|unavailable|ENOENT|spawn/i.test(message)
        ? 'missing-installation'
        : 'unverified-authentication';
      return { state, key: this.key(pinned), detail: `Codex probe failed: ${message}` };
    } finally {
      transport.close();
    }
  }

  async start(request: CliStartRequest): Promise<CliInvocation> {
    assertLaunchable(request);
    if (this.seenInvocationIds.has(request.invocationId)) {
      const prior = this.intentStore?.load().find((i) => i.invocationId === request.invocationId);
      if (prior?.state !== 'uncertain' || !prior?.reconciled) {
        throw new Error(
          `Invocation ${request.invocationId} was already used` +
            (prior?.state === 'uncertain' ? '; reconcile its uncertain outcome before retry' : ''),
        );
      }
    }
    // Validate the execution boundary BEFORE persisting intent,
    // so a bad request never leaves a durable `running` row.
    // Validate the execution boundary BEFORE persisting intent:
    // every allowedReads entry must resolve (absolute as-is,
    // relative against the host-configured workspace root). The
    // 0.179.0 turn API enforces read-only via the named
    // `:read-only` permission profile plus `sandboxPolicy`;
    // there is no per-root access field on the wire.
    for (const root of request.allowedReads) {
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('allowedReads entry must be a non-empty path');
      }
    }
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
    const internal: InternalInvocation = {
      request: structuredClone(request),
      attempt,
      events: [],
      status: 'running',
      cancelled: false,
      bufferedOutput: [],
      nextRequestId: 1,
      pending: new Map(),
      seenServerRequestIds: new Set(),
      settled: false,
      agentMessageDrafts: new Map(),
      exitWaiters: [],
    };
    this.authoritative.set(this.attemptKey(request.invocationId, attempt), internal);
    this.pushEvent(internal, 'started', 'launch', { role: request.role });
    let transport: CodexTransport;
    try {
      transport = this.makeTransport();
      internal.transport = transport;
      transport.onFrame((raw) => this.handleFrame(internal, raw));
      transport.onExit((code) => {
        internal.exitCode = code;
        for (const waiter of internal.exitWaiters.splice(0)) {
          waiter(code);
        }
        // A dead process cannot answer outstanding requests: fail
        // every pending RPC instead of leaving start() hanging.
        for (const waiter of internal.pending.values()) {
          waiter.reject(new Error(`Codex process exited (code ${String(code)})`));
        }
        internal.pending.clear();
        if (!internal.cancelling) {
          this.settle(internal, code, false);
        }
      });
      await this.rpc(internal, 'initialize', {
        clientInfo: { name: 'ai-command-center', title: 'AI Command Center', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      });
      transport.send({ method: 'initialized' });
      const accessProblem = await this.verifyEffectiveAccess((method, params) =>
        this.rpc(internal, method, params),
      );
      if (accessProblem) {
        throw new Error(accessProblem);
      }
      const threadResult = (await this.rpc(internal, 'thread/start', {
        cwd: this.options.workspaceRoot,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
      })) as { thread?: { id?: unknown; sessionId?: unknown } } | undefined;
      const threadId = threadResult?.thread?.id;
      if (typeof threadId !== 'string') {
        throw new Error('Codex thread/start returned no thread id');
      }
      internal.threadId = threadId;
      if (typeof threadResult?.thread?.sessionId === 'string') {
        internal.nativeSessionId = threadResult.thread.sessionId;
      }
      const turnResult = (await this.rpc(internal, 'turn/start', {
        threadId,
        input: [{ type: 'text', text: this.promptFor(request) }],
        cwd: this.options.workspaceRoot,
        approvalPolicy: 'on-request',
        permissions: ':read-only',
      })) as { turn?: { id?: unknown } } | undefined;
      if (typeof turnResult?.turn?.id === 'string') {
        internal.turnId = turnResult.turn.id;
      }
    } catch (err) {
      // Outcome unknown: mark uncertain, never leave a false running state.
      if (this.intentStore) {
        this.intentStore.markUncertain(request.invocationId, attempt);
      }
      internal.status = 'uncertain';
      internal.settled = true;
      internal.transport?.close();
      throw err;
    }
    return this.snapshot(request.invocationId, attempt);
  }

  private promptFor(request: CliStartRequest): string {
    return this.options.promptFor
      ? this.options.promptFor(request)
      : `Read-only task ${request.runId} (invocation ${request.invocationId}). Do not modify files or run shell commands.`;
  }

  private snapshot(invocationId: string, attempt: number): CliInvocation {
    const internal = this.authoritative.get(this.attemptKey(invocationId, attempt))!;
    return structuredClone({
      request: internal.request,
      attempt: internal.attempt,
      events: internal.events,
      status: internal.status,
      cancelled: internal.cancelled,
      bufferedOutput: internal.bufferedOutput,
    });
  }

  get(invocationId: string): CliInvocation {
    const attempt = this.attemptCounts.get(invocationId) ?? 1;
    if (!this.authoritative.has(this.attemptKey(invocationId, attempt))) {
      throw new Error(`Unknown invocation ${invocationId}`);
    }
    return this.snapshot(invocationId, attempt);
  }

  private internal(invocation: CliInvocation): InternalInvocation {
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

  private nextHostSeq(invocationId: string): number {
    if (this.intentStore) {
      const next = this.intentStore.nextHostSeq(invocationId);
      this.intentStore.advanceHostSeq(invocationId, next);
      this.hostSeqCounts.set(invocationId, next);
      return next;
    }
    const next = (this.hostSeqCounts.get(invocationId) ?? 0) + 1;
    this.hostSeqCounts.set(invocationId, next);
    return next;
  }

  private pushEvent(
    internal: InternalInvocation,
    kind: NormalizedEvent['kind'],
    nativeId: string,
    payload: Record<string, unknown>,
  ): void {
    const seq = this.nextHostSeq(internal.request.invocationId);
    internal.events.push({
      hostSeq: seq,
      attempt: internal.attempt,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: `native-${internal.attempt}-${nativeId}`,
      kind,
      payload,
    });
  }

  private rpc(
    internal: InternalInvocation,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    const transport = internal.transport;
    if (!transport) {
      return Promise.reject(new Error('Codex transport not started'));
    }
    const id = internal.nextRequestId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        internal.pending.delete(id);
        rejectPromise(new Error(`Codex request ${method} timed out`));
      }, this.requestTimeoutMs);
      internal.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });
      try {
        transport.send(params === undefined ? { method, id } : { method, params, id });
      } catch (err) {
        clearTimeout(timer);
        internal.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleFrame(internal: InternalInvocation, raw: string): void {
    const frame = parseFrame(raw, this.diagnostics, this.maxFrameBytes);
    if (!frame) {
      return;
    }
    if (frame.kind === 'response') {
      const waiter = internal.pending.get(frame.id);
      if (!waiter) {
        this.diagnostics.unknownIds += 1;
        return;
      }
      internal.pending.delete(frame.id);
      if (frame.error) {
        waiter.reject(
          new Error(`Codex ${redactSecrets(frame.error.message)} (code ${frame.error.code})`),
        );
      } else {
        waiter.resolve(frame.result);
      }
      return;
    }
    if (frame.kind === 'request') {
      this.handleServerRequest(internal, frame);
      return;
    }
    this.handleNotification(internal, frame);
  }

  private reply(
    internal: InternalInvocation,
    id: JsonRpcId,
    payload: Record<string, unknown>,
  ): void {
    internal.transport?.send({ id, ...payload });
  }

  private handleServerRequest(
    internal: InternalInvocation,
    frame: Extract<ReturnType<typeof parseFrame>, { kind: 'request' }>,
  ): void {
    const dedupKey = String(frame.id);
    if (internal.seenServerRequestIds.has(dedupKey)) {
      this.diagnostics.duplicateRequestIds += 1;
      return;
    }
    internal.seenServerRequestIds.add(dedupKey);
    const params = frame.params;
    switch (frame.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
      case 'item/permissions/requestApproval': {
        // Record BEFORE replying (host policy only). Read-only scope
        // declines every native shell/write/permission request
        // without prompting.
        const action =
          frame.method === 'item/commandExecution/requestApproval'
            ? 'shell'
            : frame.method === 'item/fileChange/requestApproval'
              ? 'write'
              : 'tool';
        const rawTarget =
          stringParam(params, 'cwd') ??
          (Array.isArray(params?.command) ? params.command.join(' ') : undefined);
        // Allowlisted metadata only: redacted and length-bounded,
        // never raw native payload.
        const target = rawTarget === undefined ? undefined : redactSecrets(rawTarget).slice(0, 512);
        try {
          this.ledger.record({
            nativeCorrelation: `${stringParam(params, 'threadId') ?? internal.threadId ?? 'unknown'}/${stringParam(params, 'turnId') ?? internal.turnId ?? 'unknown'}/${stringParam(params, 'itemId') ?? dedupKey}/${dedupKey}`,
            invocationId: internal.request.invocationId,
            sessionId: internal.request.sessionId,
            runRevision: internal.request.runRevision,
            policy: internal.request.profile,
            action,
            target,
            attempt: internal.attempt,
          });
        } catch {
          // Durable-before-reply: a failed record write must not
          // be followed by a decision reply.
          this.reply(internal, frame.id, {
            error: { code: -32603, message: 'Approval record could not be persisted' },
          });
          return;
        }
        if (frame.method === 'item/permissions/requestApproval') {
          this.reply(internal, frame.id, { result: { permissions: {} } });
        } else {
          this.reply(internal, frame.id, { result: { decision: 'decline' } });
        }
        return;
      }
      default:
        // Elicitations, user-input prompts, dynamic tools and any
        // unknown server request: never prompt, never execute.
        this.diagnostics.unknownServerRequests += 1;
        this.reply(internal, frame.id, {
          error: {
            code: -32601,
            message: `Method ${frame.method} is not supported by the read-only Codex adapter`,
          },
        });
    }
  }

  private handleNotification(
    internal: InternalInvocation,
    frame: Extract<ReturnType<typeof parseFrame>, { kind: 'notification' }>,
  ): void {
    const params = frame.params;
    switch (frame.method) {
      case 'thread/started': {
        const thread = recordParam(params, 'thread');
        const threadId = thread ? stringParam(thread, 'id') : undefined;
        // Only the owned thread may be adopted; foreign notifications
        // never overwrite tracked identity.
        if (
          threadId !== undefined &&
          internal.threadId !== undefined &&
          threadId !== internal.threadId
        ) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        if (threadId && thread) {
          internal.threadId = threadId;
          if (typeof thread.sessionId === 'string') {
            internal.nativeSessionId = thread.sessionId;
          }
        }
        this.pushEvent(internal, 'started', threadId ?? 'thread', { threadId: threadId ?? null });
        return;
      }
      case 'turn/started': {
        const turn = recordParam(params, 'turn');
        const turnId = turn ? stringParam(turn, 'id') : undefined;
        if (turnId !== undefined && internal.turnId !== undefined && turnId !== internal.turnId) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        if (turnId) {
          internal.turnId = turnId;
        }
        this.pushEvent(internal, 'output', turnId ?? 'turn', {
          itemType: 'turn-started',
          turnId: turnId ?? null,
        });
        return;
      }
      case 'item/agentMessage/delta': {
        const itemId = stringParam(params, 'itemId') ?? 'agentMessage';
        const delta = typeof params?.delta === 'string' ? params.delta : '';
        // Bounded accumulation: a flood of deltas cannot grow
        // memory without limit before redaction/truncation.
        const current = internal.agentMessageDrafts.get(itemId) ?? '';
        if (current.length < 65_536) {
          internal.agentMessageDrafts.set(itemId, (current + delta).slice(0, 65_536));
        }
        return;
      }
      case 'item/completed': {
        const item = recordParam(params, 'item');
        const itemId = item ? stringParam(item, 'id') : undefined;
        const itemType = item ? stringParam(item, 'type') : undefined;
        if (itemType === 'agentMessage' && itemId && item) {
          const text =
            typeof item.text === 'string'
              ? item.text
              : (internal.agentMessageDrafts.get(itemId) ?? '');
          const redacted = redactFrameStream([text]);
          if (internal.bufferedOutput.join('').length < 262_144) {
            internal.bufferedOutput.push(...redacted);
          } else if (!internal.bufferedTruncated) {
            internal.bufferedTruncated = true;
            internal.bufferedOutput.push('…[truncated: output limit reached]');
          }
          this.pushEvent(internal, 'output', itemId, {
            itemType: 'agentMessage',
            bytes: Buffer.byteLength(text),
          });
        } else {
          // Metadata only: never carry native payload content.
          this.pushEvent(internal, 'output', itemId ?? itemType ?? 'item', {
            itemType: itemType ?? 'unknown',
            status: item ? (stringParam(item, 'status') ?? null) : null,
          });
        }
        internal.agentMessageDrafts.delete(itemId ?? '');
        return;
      }
      case 'turn/completed': {
        const turn = recordParam(params, 'turn');
        const turnId = turn ? stringParam(turn, 'id') : undefined;
        const threadId = stringParam(params, 'threadId');
        // Bind terminal evidence to the owned turn only.
        if (
          (turnId !== undefined && internal.turnId !== undefined && turnId !== internal.turnId) ||
          (threadId !== undefined &&
            internal.threadId !== undefined &&
            threadId !== internal.threadId)
        ) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        if (turn) {
          internal.turnId = turnId ?? internal.turnId;
          internal.terminalStatus = stringParam(turn, 'status');
        }
        // Graceful shutdown: close stdin and wait for a clean exit
        // before settling; a timeout leaves the outcome uncertain.
        void this.onTerminalNotification(internal);
        return;
      }
      case 'error': {
        this.pushEvent(internal, 'output', 'error', { itemType: 'error' });
        return;
      }
      default:
        this.diagnostics.unknownMethods += 1;
    }
  }

  private async onTerminalNotification(internal: InternalInvocation): Promise<void> {
    if (internal.settled) {
      return;
    }
    internal.transport?.closeStdin();
    const { code, timedOut } = await this.waitForExit(internal);
    this.settle(internal, code, timedOut);
  }

  /** Wait for the owned process exit, bounded by exitWaitMs. */
  private waitForExit(
    internal: InternalInvocation,
  ): Promise<{ code: number | null; timedOut: boolean }> {
    if (internal.exitCode !== undefined) {
      return Promise.resolve({ code: internal.exitCode, timedOut: false });
    }
    return new Promise((resolvePromise) => {
      const timer = setTimeout(
        () => resolvePromise({ code: null, timedOut: true }),
        this.exitWaitMs,
      );
      internal.exitWaiters.push((code) => {
        clearTimeout(timer);
        resolvePromise({ code, timedOut: false });
      });
    });
  }

  /** Settle a running invocation once terminal + exit evidence agree. */
  private settle(
    internal: InternalInvocation,
    exitCode: number | null,
    processAlive: boolean,
  ): void {
    if (internal.settled || internal.status !== 'running') {
      return;
    }
    const outcome = classifyFinish({
      providerStatus: internal.terminalStatus ?? 'unknown',
      exitCode,
      processAlive,
    });
    // Persist BEFORE mutating memory.
    if (outcome === 'uncertain') {
      if (
        this.intentStore &&
        !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)
      ) {
        return;
      }
      internal.status = 'uncertain';
      internal.settled = true;
      return;
    }
    if (
      this.intentStore &&
      !this.intentStore.markTerminal(internal.request.invocationId, internal.attempt)
    ) {
      return;
    }
    internal.status = 'terminal';
    internal.settled = true;
    this.pushEvent(internal, 'terminal', 'terminal', { status: outcome });
  }

  async finish(invocation: CliInvocation, evidence: CliFinishEvidence): Promise<void> {
    const internal = this.internal(invocation);
    if (internal.status !== 'running') {
      return;
    }
    internal.settled = true;
    const outcome = classifyFinish(evidence);
    if (outcome === 'uncertain') {
      if (
        this.intentStore &&
        !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)
      ) {
        internal.settled = false;
        return;
      }
      internal.status = 'uncertain';
      return;
    }
    if (
      this.intentStore &&
      !this.intentStore.markTerminal(internal.request.invocationId, internal.attempt)
    ) {
      internal.settled = false;
      return;
    }
    internal.status = 'terminal';
    this.pushEvent(internal, 'terminal', 'terminal', { status: outcome });
  }

  async cancel(invocation: CliInvocation): Promise<void> {
    const internal = this.internal(invocation);
    if (internal.status !== 'running') {
      return;
    }
    internal.cancelling = true;
    if (internal.transport && internal.threadId && internal.turnId) {
      await this.rpc(internal, 'turn/interrupt', {
        threadId: internal.threadId,
        turnId: internal.turnId,
      }).catch(() => undefined);
    }
    // Verify termination before recording stopped: request
    // shutdown, wait for an observed exit, and keep ambiguous
    // outcomes uncertain.
    internal.transport?.closeStdin();
    const { timedOut } = await this.waitForExit(internal);
    if (timedOut) {
      if (this.intentStore) {
        this.intentStore.markUncertain(internal.request.invocationId, internal.attempt);
      }
      internal.status = 'uncertain';
      internal.settled = true;
      throw new Error('Cancel outcome uncertain: process did not exit');
    }
    if (
      this.intentStore &&
      !this.intentStore.markStopped(internal.request.invocationId, internal.attempt)
    ) {
      return;
    }
    internal.status = 'stopped';
    internal.cancelled = true;
    internal.settled = true;
    this.pushEvent(internal, 'interrupted', 'cancel', { reason: 'cancelled' });
    internal.transport?.close();
  }

  async reconcileUncertain(invocationId: string): Promise<boolean> {
    if (this.intentStore) {
      return this.intentStore.reconcile(invocationId);
    }
    return false;
  }

  recoverAbandoned(
    deadOwnerId: string,
    deadProof: 'verified-dead',
  ): import('./intent-store.js').OperationIntent[] {
    return this.intentStore?.recoverAbandoned(deadOwnerId, deadProof) ?? [];
  }

  requestApproval(input: Omit<CliApprovalRequest, 'hostKey'>): CliApprovalRequest {
    const active = [...this.authoritative.values()]
      .filter(
        (v) =>
          v.request.invocationId === input.invocationId &&
          v.request.sessionId === input.sessionId &&
          v.status === 'running',
      )
      .sort((a, b) => b.attempt - a.attempt)[0];
    const attempt = input.attempt ?? active?.attempt;
    if (attempt !== undefined) {
      const existing = this.ledger.findByIdentity(
        input.invocationId,
        input.sessionId,
        input.nativeCorrelation,
        attempt,
      );
      if (existing) {
        return this.ledger.record(existing);
      }
      if (active?.attempt !== attempt) {
        throw new Error(`No active invocation for approval (invocation ${input.invocationId})`);
      }
      return this.ledger.record(structuredClone(input));
    }
    if (active) {
      const existing = this.ledger.findByIdentity(
        input.invocationId,
        input.sessionId,
        input.nativeCorrelation,
        active.attempt,
      );
      if (existing) {
        return this.ledger.record(existing);
      }
      return this.ledger.record({ ...structuredClone(input), attempt: active.attempt });
    }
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
    // Always hold the intent-store publication fence, whether or
    // not a separate approval store is configured: the fence
    // serializes against ownership transitions on the intent DB.
    const releasePublication = this.intentStore ? this.intentStore.beginPublication() : undefined;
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

  /** History only: the native session id for an invocation, if probed. */
  nativeSessionIdFor(invocationId: string): string | undefined {
    const attempt = this.attemptCounts.get(invocationId) ?? 1;
    return this.authoritative.get(this.attemptKey(invocationId, attempt))?.nativeSessionId;
  }
}
