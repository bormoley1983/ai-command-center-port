/**
 * Claude Code read-only adapter (M1-1c).
 *
 * Chosen transport: documented headless CLI (`-p --output-format
 * stream-json --verbose --include-partial-messages`). The
 * programmatic alternative (Claude Agent SDK) is not used: the CLI
 * stream exposes session_id, tool_use/tool_result correlation and
 * permission_denials, so request correlation is demonstrable from
 * the documented surface. Permission enforcement is by CLI flags
 * (--permission-mode dontAsk, --permission-prompts none,
 * --allowedTools Read,Grep,Glob, disallowed write/shell tools),
 * never by prompt wording; if the pinned version cannot prove
 * those controls, the probe fails closed.
 *
 * No `claude` installation was present on the trial host, so the
 * stream mapping is implemented against sanitized fixtures and
 * the installed-auth Windows smoke is recorded as unavailable
 * (see docs/second-deliverable-pack/m1-1c/evidence.md).
 */
import { existsSync } from 'node:fs';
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
import { FileCliIntentStore, type OperationIntent } from './intent-store.js';
import { binaryIdentityFor, isCompatibleVersion, type CliCapabilityKey } from './capability.js';
import { redactFrameStream } from './redaction.js';

export const CLAUDE_PINNED_VERSION = '2.1.302';
export const CLAUDE_ALLOWED_TOOLS = 'Read,Grep,Glob';
export const CLAUDE_DISALLOWED_TOOLS =
  'Edit,Write,NotebookEdit,Bash,PowerShell,WebFetch,WebSearch,Task,Agent';

export interface ClaudeProbeInfo {
  installed: boolean;
  version?: string;
  /** Distinct from binary availability: subscription/auth state. */
  auth: 'authenticated' | 'unauthenticated' | 'inaccessible';
  /** False when --permission-prompts none / dontAsk cannot be proven on this version. */
  permissionPromptsNone?: boolean;
}

export interface ClaudeCliOptions {
  binaryPath: string;
  pinnedVersion?: string;
  probeInfo?: () => ClaudeProbeInfo;
  scriptedFrames?: string[];
  intentStorePath?: string;
  approvalStorePath?: string;
  ownerAlive?: (ownerId: string) => boolean;
  os?: string;
}

export function buildClaudeArgs(
  _request: CliStartRequest,
  prompt: string,
  opts: { resumeSessionId?: string } = {},
): string[] {
  const args = [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--allowedTools',
    CLAUDE_ALLOWED_TOOLS,
    '--disallowedTools',
    CLAUDE_DISALLOWED_TOOLS,
  ];
  if (opts.resumeSessionId) {args.push('--resume', opts.resumeSessionId);}
  return args;
}

export interface ClaudeDiagnostics {
  malformed: number;
  oversized: number;
  duplicateUuid: number;
  stderrLines: number;
  terminalConflict: number;
}
export const emptyClaudeDiagnostics = (): ClaudeDiagnostics => ({
  malformed: 0,
  oversized: 0,
  duplicateUuid: 0,
  stderrLines: 0,
  terminalConflict: 0,
});

type ParsedLine =
  | { kind: 'init'; sessionId?: string; tools: unknown; plugins: unknown }
  | { kind: 'delta'; text: string; uuid?: string }
  | { kind: 'tool-use'; id: string; name: string; input: unknown }
  | { kind: 'tool-result'; id: string }
  | {
      kind: 'result';
      isError: boolean;
      subtype: string;
      sessionId?: string;
      usage?: unknown;
      costUsd?: number;
    }
  | { kind: 'other' };

export function parseClaudeLine(
  raw: string,
  diagnostics: ClaudeDiagnostics,
  maxBytes = 1_048_576,
): ParsedLine | undefined {
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    diagnostics.oversized += 1;
    return undefined;
  }
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    diagnostics.malformed += 1;
    return undefined;
  }
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.type !== 'string') {
    diagnostics.malformed += 1;
    return undefined;
  }
  if (p.type === 'system' && p.subtype === 'init') {
    return {
      kind: 'init',
      sessionId: typeof p.session_id === 'string' ? p.session_id : undefined,
      tools: p.tools,
      plugins: p.plugins,
    };
  }
  if (p.type === 'stream_event') {
    const ev = p.event as Record<string, unknown> | undefined;
    const delta = ev?.delta as Record<string, unknown> | undefined;
    if (
      ev?.type === 'content_block_delta' &&
      delta?.type === 'text_delta' &&
      typeof delta.text === 'string'
    ) {
      return {
        kind: 'delta',
        text: delta.text,
        uuid: typeof p.uuid === 'string' ? p.uuid : undefined,
      };
    }
    return { kind: 'other' };
  }
  if (p.type === 'assistant') {
    const content = (p.message as Record<string, unknown> | undefined)?.content;
    if (Array.isArray(content)) {
      const tu = content.find(
        (c): c is Record<string, unknown> =>
          !!c && typeof c === 'object' && (c as Record<string, unknown>).type === 'tool_use',
      );
      if (tu && typeof tu.id === 'string')
        {return {
          kind: 'tool-use',
          id: tu.id,
          name: typeof tu.name === 'string' ? tu.name : '',
          input: tu.input,
        };}
    }
    return { kind: 'other' };
  }
  if (p.type === 'user') {
    const content = (p.message as Record<string, unknown> | undefined)?.content;
    if (Array.isArray(content)) {
      const tr = content.find(
        (c): c is Record<string, unknown> =>
          !!c && typeof c === 'object' && (c as Record<string, unknown>).type === 'tool_result',
      );
      if (tr && typeof tr.tool_use_id === 'string')
        {return { kind: 'tool-result', id: tr.tool_use_id };}
    }
    return { kind: 'other' };
  }
  if (p.type === 'result') {
    return {
      kind: 'result',
      isError: p.is_error === true,
      subtype: typeof p.subtype === 'string' ? p.subtype : '',
      sessionId: typeof p.session_id === 'string' ? p.session_id : undefined,
      usage: p.usage,
      costUsd: typeof p.total_cost_usd === 'number' ? p.total_cost_usd : undefined,
    };
  }
  return { kind: 'other' };
}

export function mapClaudeStream(
  lines: string[],
  opts: { invocationId?: string; sessionId?: string; attempt?: number } = {},
): { events: NormalizedEvent[]; sessionId?: string; diagnostics: ClaudeDiagnostics } {
  const diagnostics = emptyClaudeDiagnostics();
  const events: NormalizedEvent[] = [];
  const seenUuid = new Set<string>();
  let seq = 0;
  let sessionId = opts.sessionId;
  const push = (
    kind: NormalizedEvent['kind'],
    nativeId: string,
    payload: Record<string, unknown>,
  ) => {
    events.push({
      hostSeq: ++seq,
      attempt: opts.attempt ?? 1,
      invocationId: opts.invocationId ?? '',
      sessionId: sessionId ?? opts.sessionId ?? '',
      nativeId,
      kind,
      payload,
    });
  };
  for (const line of lines) {
    const parsed = parseClaudeLine(line, diagnostics);
    if (!parsed) {continue;}
    if (parsed.kind === 'init') {
      if (parsed.sessionId) {sessionId = parsed.sessionId;}
      push('started', 'init', { tools: parsed.tools ?? [], plugins: parsed.plugins ?? [] });
    } else if (parsed.kind === 'delta') {
      if (parsed.uuid) {
        if (seenUuid.has(parsed.uuid)) {
          diagnostics.duplicateUuid += 1;
          continue;
        }
        seenUuid.add(parsed.uuid);
      }
      push('output', parsed.uuid ?? `delta-${seq}`, { textBytes: Buffer.byteLength(parsed.text) });
    } else if (parsed.kind === 'tool-use') {
      push('decision-request', parsed.id, { tool: parsed.name });
    } else if (parsed.kind === 'tool-result') {
      push('output', parsed.id, { toolResult: true });
    } else if (parsed.kind === 'result') {
      if (parsed.sessionId) {sessionId = parsed.sessionId;}
      const success = parsed.subtype === 'success' && !parsed.isError;
      const failure = parsed.isError || (parsed.subtype !== '' && parsed.subtype !== 'success');
      if (parsed.subtype === 'success' && parsed.isError) {diagnostics.terminalConflict += 1;}
      if (diagnostics.terminalConflict) {
        push('terminal', 'result', {
          status: 'uncertain',
          ...(parsed.usage ? { usage: parsed.usage } : {}),
          ...(parsed.costUsd !== undefined ? { totalCostUsd: parsed.costUsd } : {}),
          terminalConflict: true,
        });
        continue;
      }
      push('terminal', 'result', {
        status: success ? 'completed' : failure ? 'failed' : 'uncertain',
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        ...(parsed.costUsd !== undefined ? { totalCostUsd: parsed.costUsd } : {}),
        ...(diagnostics.terminalConflict ? { terminalConflict: true } : {}),
      });
    }
  }
  return { events, sessionId, diagnostics };
}

export class ClaudeCliProviderAdapter implements CliProviderAdapter {
  readonly provider = 'claude' as const;
  readonly ledger: CliApprovalLedger;
  readonly diagnostics: ClaudeDiagnostics = emptyClaudeDiagnostics();
  private readonly intentStore?: FileCliIntentStore;
  private readonly authoritative = new Map<string, CliInvocation>();
  private readonly seenInvocationIds = new Set<string>();
  private readonly attemptCounts = new Map<string, number>();
  private readonly hostSeqCounts = new Map<string, number>();

  constructor(private readonly options: ClaudeCliOptions) {
    this.ledger = options.approvalStorePath
      ? new CliApprovalLedger(new FileCliApprovalStore(options.approvalStorePath))
      : new CliApprovalLedger();
    this.intentStore = options.intentStorePath
      ? new FileCliIntentStore(options.intentStorePath, { ownerAlive: options.ownerAlive })
      : undefined;
  }
  private key(binaryIdentity: string, version: string): CliCapabilityKey {
    return {
      provider: 'claude',
      binaryIdentity,
      binaryVersion: version,
      os: this.options.os ?? process.platform,
      effectiveProfile: 'read-only',
    };
  }
  async probe(): Promise<CliProbeResult> {
    const pinned = this.options.pinnedVersion ?? CLAUDE_PINNED_VERSION;
    const info: ClaudeProbeInfo = this.options.probeInfo?.() ?? {
      installed: existsSync(this.options.binaryPath),
      auth: 'inaccessible',
    };
    const baseKey = this.key(
      `claude://host-configured@${this.options.binaryPath}`,
      info.version ?? pinned,
    );
    if (!info.installed) {
      return {
        state: 'missing-installation',
        key: baseKey,
        detail: `No Claude Code installation at host-configured path; installed-auth smoke unavailable (no binary on host). LiteLLM selection is unaffected.`,
      };
    }
    if (
      !info.version ||
      !isCompatibleVersion('claude', info.version, { codex: [], claude: [pinned] })
    ) {
      return {
        state: 'incompatible-version',
        key: baseKey,
        detail: `Claude Code version ${info.version ?? 'unknown'} is not the pinned supported version ${pinned}.`,
      };
    }
    if (info.auth === 'inaccessible') {
      return {
        state: 'authentication-failure',
        key: baseKey,
        detail:
          'Installed but authentication state cannot be verified without scraping/copying credentials.',
      };
    }
    if (info.auth === 'unauthenticated' || info.permissionPromptsNone !== true) {
      return {
        state: 'unverified-authentication',
        key: baseKey,
        detail:
          info.auth === 'unauthenticated'
            ? 'Installed and pinned, but not authenticated.'
            : 'Permission controls (--permission-prompts none / dontAsk) cannot be proven on this installation.',
      };
    }
    let identity = `claude://host-configured@${this.options.binaryPath}`;
    try {
      identity = await binaryIdentityFor(this.options.binaryPath);
    } catch {
      /* fake path in tests */
    }
    return {
      state: 'ready-read-only',
      key: this.key(identity, info.version),
      detail: `Claude Code ${info.version} ready read-only (dontAsk, permission-prompts none, allowed tools ${CLAUDE_ALLOWED_TOOLS}).`,
    };
  }
  async start(request: CliStartRequest): Promise<CliInvocation> {
    assertLaunchable(request);
    const probe = await this.probe();
    if (probe.state !== 'ready-read-only')
      {throw new Error(`Claude adapter not ready (${probe.state})`);}
    if (this.seenInvocationIds.has(request.invocationId)) {
      const prior = this.intentStore?.load().find((i) => i.invocationId === request.invocationId);
      if (prior?.state !== 'uncertain' || !prior?.reconciled) {
        throw new Error(
          `Invocation ${request.invocationId} was already used${prior?.state === 'uncertain' ? '; reconcile its uncertain outcome before retry' : ''}`,
        );
      }
    }
    let attempt = (this.attemptCounts.get(request.invocationId) ?? 0) + 1;
    if (this.intentStore) {
      attempt = this.intentStore.recordIntent(request).attempt;
      if (!this.intentStore.markRunning(request.invocationId, attempt))
        {throw new Error('Fail-closed: running transition did not commit');}
    }
    this.attemptCounts.set(request.invocationId, attempt);
    this.seenInvocationIds.add(request.invocationId);
    const mapped = mapClaudeStream(this.options.scriptedFrames ?? [], {
      invocationId: request.invocationId,
      sessionId: request.sessionId,
      attempt,
    });
    const internal: CliInvocation = {
      request: structuredClone(request),
      attempt,
      status: 'running',
      cancelled: false,
      bufferedOutput: redactFrameStream(this.options.scriptedFrames ?? []),
      events: mapped.events.map((e, i) => ({
        ...e,
        hostSeq: (this.hostSeqCounts.get(request.invocationId) ?? 0) + i + 1,
        sessionId: mapped.sessionId ?? request.sessionId,
      })),
    };
    this.hostSeqCounts.set(
      request.invocationId,
      internal.events.length
        ? internal.events.at(-1)!.hostSeq
        : (this.hostSeqCounts.get(request.invocationId) ?? 0),
    );
    this.authoritative.set(`${request.invocationId}#${attempt}`, internal);
    if (!internal.events.some((e) => e.kind === 'started')) {
      internal.events.push({
        hostSeq: (this.hostSeqCounts.get(request.invocationId) ?? 0) + 1,
        attempt,
        invocationId: request.invocationId,
        sessionId: mapped.sessionId ?? request.sessionId,
        nativeId: 'host-started',
        kind: 'started',
        payload: { role: request.role },
      });
      this.hostSeqCounts.set(request.invocationId, internal.events.at(-1)!.hostSeq);
    }
    return structuredClone(internal);
  }
  get(invocationId: string): CliInvocation {
    const attempt = this.attemptCounts.get(invocationId) ?? 1;
    const internal = this.authoritative.get(`${invocationId}#${attempt}`);
    if (!internal) {throw new Error(`Unknown invocation ${invocationId}`);}
    return structuredClone(internal);
  }
  private internal(inv: CliInvocation): CliInvocation {
    const found = this.authoritative.get(`${inv.request.invocationId}#${inv.attempt ?? 1}`);
    if (found?.request.sessionId === inv.request.sessionId) {return found;}
    throw new Error(`Stale or unknown invocation handle ${inv.request.invocationId}`);
  }
  async finish(inv: CliInvocation, evidence: CliFinishEvidence): Promise<void> {
    const internal = this.internal(inv);
    if (internal.status !== 'running') {return;}
    const outcome = classifyFinish(evidence);
    if (outcome === 'uncertain') {
      if (
        this.intentStore &&
        !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)
      )
        {return;}
      internal.status = 'uncertain';
      return;
    }
    if (
      this.intentStore &&
      !this.intentStore.markTerminal(internal.request.invocationId, internal.attempt)
    )
      {return;}
    internal.status = 'terminal';
    internal.events.push({
      hostSeq: (this.hostSeqCounts.get(internal.request.invocationId) ?? 0) + 1,
      attempt: internal.attempt,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: `native-${internal.attempt}-terminal`,
      kind: 'terminal',
      payload: { status: outcome },
    });
    this.hostSeqCounts.set(internal.request.invocationId, internal.events.at(-1)!.hostSeq);
  }
  async cancel(inv: CliInvocation): Promise<void> {
    const internal = this.internal(inv);
    if (internal.status !== 'running') {return;}
    if (
      this.intentStore &&
      !this.intentStore.markStopped(internal.request.invocationId, internal.attempt)
    )
      {return;}
    internal.status = 'stopped';
    internal.cancelled = true;
    internal.events.push({
      hostSeq: (this.hostSeqCounts.get(internal.request.invocationId) ?? 0) + 1,
      attempt: internal.attempt,
      invocationId: internal.request.invocationId,
      sessionId: internal.request.sessionId,
      nativeId: `native-${internal.attempt}-cancel`,
      kind: 'interrupted',
      payload: { reason: 'cancelled' },
    });
    this.hostSeqCounts.set(internal.request.invocationId, internal.events.at(-1)!.hostSeq);
  }
  async reconcileUncertain(invocationId: string): Promise<boolean> {
    if (!this.intentStore)
      {return (
        this.authoritative.get(`${invocationId}#${this.attemptCounts.get(invocationId) ?? 1}`)
          ?.status === 'uncertain'
      );}
    return this.intentStore.reconcile(invocationId);
  }
  recoverAbandoned(deadOwnerId: string, deadProof: 'verified-dead'): OperationIntent[] {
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
      .sort((a, b) => (b.attempt ?? 1) - (a.attempt ?? 1))[0];
    if (input.attempt !== undefined) {
      if (active?.attempt !== input.attempt) {
        const existing = this.ledger.findByIdentity(
          input.invocationId,
          input.sessionId,
          input.nativeCorrelation,
          input.attempt,
        );
        if (existing) {return this.ledger.record(existing);}
        throw new Error(`No active invocation for approval (invocation ${input.invocationId})`);
      }
      return this.ledger.record(structuredClone(input));
    }
    if (active) {return this.ledger.record({ ...structuredClone(input), attempt: active.attempt });}
    const existing = this.ledger.findByIdentity(
      input.invocationId,
      input.sessionId,
      input.nativeCorrelation,
    );
    if (existing) {return this.ledger.record(existing);}
    throw new Error(`No active invocation for approval (invocation ${input.invocationId})`);
  }
  async respondDecision(hostKey: string, context: DecisionContext): Promise<CliDecision> {
    const claimed = context.invocation as unknown as CliInvocation | undefined;
    const internal = claimed
      ? this.authoritative.get(`${claimed.request.invocationId}#${claimed.attempt ?? 1}`)
      : undefined;
    if (!claimed || internal?.request.sessionId !== claimed.request.sessionId)
      {return { kind: 'denied' };}
    return this.ledger.decide(
      hostKey,
      {
        invocation: internal,
        currentRunRevision: context.currentRunRevision,
        currentPolicy: context.currentPolicy,
      },
      this.intentStore
        ? () =>
            this.intentStore!.isCurrentAttempt(
              claimed.request.invocationId,
              claimed.attempt ?? 1,
              this.intentStore!.ownerId,
            )
        : undefined,
    );
  }
}
