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
 * path-scoped --allowedTools, disallowed write/shell tools),
 * never by prompt wording; if the pinned version cannot prove
 * those controls, the probe fails closed.
 *
 * No `claude` installation was present on the trial host, so the
 * stream mapping is implemented against sanitized fixtures and
 * the installed-auth Windows smoke is recorded as unavailable
 * (see docs/second-deliverable-pack/m1-1c/evidence.md). The real
 * probe/launch/cancel transport is implemented behind injectable
 * runner/launch seams so it is exercised with fakes here and
 * usable with the installed binary on a real host.
 */
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, copyFileSync, lstatSync, realpathSync, readdirSync, mkdirSync, rmSync } from 'node:fs';
import { sep } from 'node:path';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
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
/** Bare read tool names (only ever used with path scopes in argv). */
export const CLAUDE_READ_TOOLS = ['Read', 'Grep', 'Glob'] as const;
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
  /** True when the installation denies the required permission mode. */
  deniedMode?: boolean;
  /** True when effective isolation (scoped reads, no host settings/MCP, confined cwd) is verified. */
  effectiveIsolation?: boolean;
}

export interface ClaudeProbeRunnerResult {
  stdout: string;
  exitCode: number | null;
}
export type ClaudeProbeRunner = (
  binaryPath: string,
  args: string[],
) => Promise<ClaudeProbeRunnerResult>;

export interface ClaudeLaunchResult {
  stdoutChunks: string[];
  stderrChunks: string[];
  exitCode: number | null;
  truncated: boolean;
}
export interface ClaudeLaunchHandle {
  pid: number;
  /** Resolves on child 'close' (stdio flushed), not 'exit'. */
  whenDone: Promise<ClaudeLaunchResult>;
  kill(): void;
}
export type ClaudeLaunchProcess = (
  binaryPath: string,
  args: string[],
  launchCwd?: string,
) => ClaudeLaunchHandle | Promise<ClaudeLaunchHandle>;

/**
 * Installed, positive/negative smoke evidence for the read-only
 * boundary. Caller-provided path strings alone are not evidence:
 * the record must bind a binary digest, the launch cwd and the
 * verified read scope, and attest that a read succeeded while
 * write and shell actions were denied. No production path fabricates
 * this record; without it live launches fail closed.
 */
export interface ClaudeIsolationEvidence {
  binaryPath: string;
  launchCwd: string;
  sourceRoot: string;
  binarySha256: string;
  scope: readonly string[];
  positiveRead: boolean;
  negativeOutOfScopeReadDenied: boolean;
  negativeWriteDenied: boolean;
  negativeShellDenied: boolean;
  verifiedAt: string;
}

export interface ClaudeCliOptions {
  binaryPath: string;
  pinnedVersion?: string;
  probeInfo?: () => ClaudeProbeInfo;
  probeRunner?: ClaudeProbeRunner;
  /** Inject a fake handle in tests; use 'default' for the real child_process transport. */
  launchProcess?: ClaudeLaunchProcess | 'default';
  scriptedFrames?: string[];
  intentStorePath?: string;
  approvalStorePath?: string;
  ownerAlive?: (ownerId: string) => boolean;
  os?: string;
  /** Isolated launch cwd; no user settings are loaded (see --setting-sources none). */
  launchCwd?: string;
  /** Root under which allowedReads resolve for the real-transport staging cwd. */
  stagingSourceRoot?: string;
  /** Opt into the default live launch when no launchProcess seam is given. */
  liveLaunch?: boolean;
  /** Only resume this exact session id; otherwise launch a fresh native session. */
  resumeSessionId?: string;
  /**
   * Installed evidence binding isolation to this exact binary and launch
   * cwd. Without it a live launch fails closed: the capability stays
   * unavailable until installed positive/negative read evidence exists.
   */
  isolationEvidence?: ClaudeIsolationEvidence;
}

/** Path-scoped allow rules, one per allowed read and read tool. */
export function buildScopedToolRules(allowedReads: readonly string[]): string[] {
  const rules: string[] = [];
  for (const read of allowedReads) {
    for (const tool of CLAUDE_READ_TOOLS) {
      rules.push(`${tool}(${read})`);
    }
  }
  return rules;
}

export function buildClaudeArgs(
  request: CliStartRequest,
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
    '--setting-sources',
    'none',
    '--strict-mcp-config',
    '--permission-mode',
    'dontAsk',
    '--permission-prompts',
    'none',
    '--allowedTools',
    buildScopedToolRules(request.allowedReads).join(','),
    '--disallowedTools',
    CLAUDE_DISALLOWED_TOOLS,
  ];
  if (opts.resumeSessionId) {
    args.push('--resume', opts.resumeSessionId);
  }
  return args;
}

/** Fail closed: argv must carry only scoped reads and all write/shell denials. */
export function validateLaunchScope(
  args: readonly string[],
  allowedReads: readonly string[],
): boolean {
  const value = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const allowed = (value('--allowedTools') ?? '').split(',').filter(Boolean);
  const expected = buildScopedToolRules(allowedReads);
  if (allowed.length === 0 || allowed.some((a) => !expected.includes(a))) {
    return false;
  }
  const denied = new Set((value('--disallowedTools') ?? '').split(',').filter(Boolean));
  return (
    CLAUDE_DISALLOWED_TOOLS.split(',').every((t) => denied.has(t)) &&
    value('--setting-sources') === 'none' &&
    value('--strict-mcp-config') !== undefined
  );
}

export interface ClaudeDiagnostics {
  malformed: number;
  oversized: number;
  duplicateUuid: number;
  duplicateToolUse: number;
  stderrLines: number;
  terminalConflict: number;
  unexpectedTools: number;
}
export const emptyClaudeDiagnostics = (): ClaudeDiagnostics => ({
  malformed: 0,
  oversized: 0,
  duplicateUuid: 0,
  duplicateToolUse: 0,
  stderrLines: 0,
  terminalConflict: 0,
  unexpectedTools: 0,
});

export interface ClaudePendingTerminal {
  sessionId?: string;
  subtype: string;
  /** null when the frame omitted is_error — never assumed false. */
  isError: boolean | null;
  usage?: unknown;
  costUsd?: number;
  terminalConflict: boolean;
}

type ParsedLine =
  | { kind: 'init'; sessionId?: string; tools: unknown; plugins: unknown }
  | { kind: 'delta'; text: string; uuid?: string }
  | { kind: 'tool-uses'; uses: { id: string; name: string; input: unknown }[] }
  | { kind: 'tool-results'; ids: string[] }
  | { kind: 'permission-denied'; id: string; tool?: string }
  | { kind: 'result'; pending: ClaudePendingTerminal }
  | { kind: 'other' };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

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
  if (!isRecord(p) || typeof p.type !== 'string') {
    diagnostics.malformed += 1;
    return undefined;
  }
  if (p.type === 'system') {
    if (p.subtype === 'init') {
      return {
        kind: 'init',
        sessionId: typeof p.session_id === 'string' ? p.session_id : undefined,
        tools: p.tools,
        plugins: p.plugins,
      };
    }
    if (p.subtype === 'permission_denied') {
      const id =
        typeof p.tool_use_id === 'string'
          ? p.tool_use_id
          : typeof p.id === 'string'
            ? p.id
            : 'permission-denied';
      return {
        kind: 'permission-denied',
        id,
        ...(typeof p.tool_name === 'string' ? { tool: p.tool_name } : {}),
      };
    }
    return { kind: 'other' };
  }
  if (p.type === 'stream_event') {
    const ev = isRecord(p.event) ? p.event : undefined;
    const delta = isRecord(ev?.delta) ? ev.delta : undefined;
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
    const content = isRecord(p.message) ? p.message.content : undefined;
    const uses = Array.isArray(content)
      ? content
          .filter(isRecord)
          .filter((c) => c.type === 'tool_use' && typeof c.id === 'string')
          .map((c) => ({
            id: c.id as string,
            name: typeof c.name === 'string' ? c.name : '',
            input: c.input,
          }))
      : [];
    return uses.length ? { kind: 'tool-uses', uses } : { kind: 'other' };
  }
  if (p.type === 'user') {
    const content = isRecord(p.message) ? p.message.content : undefined;
    const ids = Array.isArray(content)
      ? content
          .filter(isRecord)
          .filter((c) => c.type === 'tool_result' && typeof c.tool_use_id === 'string')
          .map((c) => c.tool_use_id as string)
      : [];
    return ids.length ? { kind: 'tool-results', ids } : { kind: 'other' };
  }
  if (p.type === 'result') {
    return {
      kind: 'result',
      pending: {
        sessionId: typeof p.session_id === 'string' ? p.session_id : undefined,
        subtype: typeof p.subtype === 'string' ? p.subtype : '',
        isError: typeof p.is_error === 'boolean' ? p.is_error : null,
        ...(p.usage !== undefined ? { usage: p.usage } : {}),
        ...(typeof p.total_cost_usd === 'number' ? { costUsd: p.total_cost_usd } : {}),
        terminalConflict: false,
      },
    };
  }
  return { kind: 'other' };
}

/**
 * Split arbitrary byte/text chunks into complete lines, buffering a
 * trailing partial line; stderr chunks are counted as diagnostics
 * and never enter machine output.
 */
export function feedClaudeChunks(
  chunks: readonly string[],
  stderrChunks: readonly string[] = [],
  diagnostics: ClaudeDiagnostics = emptyClaudeDiagnostics(),
): string[] {
  for (const chunk of stderrChunks) {
    diagnostics.stderrLines += chunk.split('\n').filter((l) => l.trim().length > 0).length;
  }
  const lines: string[] = [];
  let buffer = '';
  for (const chunk of chunks) {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line.trim().length > 0) {
        lines.push(line);
      }
    }
  }
  // A trailing partial line without a newline is still a complete
  // record only when it parses; keep it so split-frame handling is
  // observable rather than silently dropping the tail.
  if (buffer.trim().length > 0) {
    lines.push(buffer.replace(/\r$/, ''));
  }
  return lines;
}

export function mapClaudeStream(
  lines: string[],
  opts: { invocationId?: string; sessionId?: string; attempt?: number } = {},
  diagnostics: ClaudeDiagnostics = emptyClaudeDiagnostics(),
): {
  events: NormalizedEvent[];
  sessionId?: string;
  diagnostics: ClaudeDiagnostics;
  pendingTerminal?: ClaudePendingTerminal;
  initSessionId?: string;
  consumedLines: number;
} {
  const events: NormalizedEvent[] = [];
  const seenUuid = new Set<string>();
  const seenToolIds = new Set<string>();
  let seq = 0;
  let sessionId = opts.sessionId;
  let pendingTerminal: ClaudePendingTerminal | undefined;
  let initSessionId: string | undefined;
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
    if (!parsed) {
      continue;
    }
    if (parsed.kind === 'init') {
      if (parsed.sessionId) {
        sessionId = parsed.sessionId;
        initSessionId = parsed.sessionId;
      }
      if (Array.isArray(parsed.tools)) {
        const unexpected = parsed.tools.filter(
          (t) => typeof t !== 'string' || !(CLAUDE_READ_TOOLS as readonly string[]).includes(t),
        );
        if (unexpected.length > 0) {
          diagnostics.unexpectedTools += unexpected.length;
        }
      } else {
        // Missing or malformed tools: the read boundary is unproven.
        diagnostics.unexpectedTools += 1;
      }
      if (Array.isArray(parsed.plugins) && parsed.plugins.length > 0) {
        // No plugins are approved by the read-only role.
        diagnostics.unexpectedTools += parsed.plugins.length;
      }
      push('started', 'init', {
        tools: Array.isArray(parsed.tools) ? parsed.tools : [],
        plugins: Array.isArray(parsed.plugins) ? parsed.plugins : [],
      });
    } else if (parsed.kind === 'delta') {
      if (parsed.uuid) {
        if (seenUuid.has(parsed.uuid)) {
          diagnostics.duplicateUuid += 1;
          continue;
        }
        seenUuid.add(parsed.uuid);
      }
      push('output', parsed.uuid ?? `delta-${seq}`, { textBytes: Buffer.byteLength(parsed.text) });
    } else if (parsed.kind === 'tool-uses') {
      for (const use of parsed.uses) {
        if (seenToolIds.has(use.id)) {
          diagnostics.duplicateToolUse += 1;
          continue;
        }
        seenToolIds.add(use.id);
        push('decision-request', use.id, {
          tool: use.name,
          target: typeof (use.input as {file_path?: unknown})?.file_path === 'string' ? (use.input as {file_path: string}).file_path : typeof (use.input as {path?: unknown})?.path === 'string' ? (use.input as {path: string}).path : undefined,
          inputKeys: isRecord(use.input) ? Object.keys(use.input).sort() : [],
        });
      }
    } else if (parsed.kind === 'tool-results') {
      for (const id of parsed.ids) {
        push('output', id, { toolResult: true });
      }
    } else if (parsed.kind === 'permission-denied') {
      push('decision-request', parsed.id, {
        tool: parsed.tool ?? 'unknown',
        permissionDenied: true,
      });
    } else if (parsed.kind === 'result') {
      if (pendingTerminal) {
        diagnostics.terminalConflict += 1;
        pendingTerminal.terminalConflict = true;
        parsed.pending.terminalConflict = true;
        continue;
      }
      if (parsed.pending.subtype === 'success' && parsed.pending.isError === true) {
        diagnostics.terminalConflict += 1;
        parsed.pending.terminalConflict = true;
      }
      pendingTerminal = parsed.pending;
      // No terminal event here: completion is only recorded by
      // finish() once native evidence is bound to process evidence.
    }
  }
  return {
    events,
    sessionId,
    diagnostics,
    pendingTerminal,
    initSessionId,
    consumedLines: lines.length,
  };
}

function derivePendingStatus(pending: ClaudePendingTerminal): 'completed' | 'failed' | 'uncertain' {
  if (pending.terminalConflict || pending.isError === null) {
    return 'uncertain';
  }
  if (pending.isError) {
    return 'failed';
  }
  if (pending.subtype === 'success') {
    return 'completed';
  }
  if (pending.subtype === 'error' || pending.subtype === 'failure') {
    return 'failed';
  }
  return 'uncertain';
}

export const defaultProbeRunner: ClaudeProbeRunner = (binaryPath, args) =>
  new Promise((resolve) => {
    execFile(binaryPath, args, { timeout: 10_000 }, (error, stdout) => {
      if (error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'number') {
          // Nonzero exit (e.g. unauthenticated auth status) is a
          // probe result, not a runner failure.
          resolve({ stdout: String(stdout ?? ''), exitCode: code });
        } else {
          // ENOENT etc.: surface as missing so the probe distinguishes it.
          resolve({ stdout: String(stdout ?? ''), exitCode: null });
        }
        return;
      }
      resolve({ stdout: String(stdout ?? ''), exitCode: 0 });
    });
  });

export const MAX_STREAM_BYTES = 1_048_576;
export const defaultLaunchProcess: ClaudeLaunchProcess = (binaryPath, args, launchCwd) => {
  const child = spawn(binaryPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(launchCwd ? { cwd: launchCwd } : {}),
  });
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let truncated = false;
  const makeDecoder = () => new TextDecoder('utf-8');
  const outDec = makeDecoder();
  const errDec = makeDecoder();
  const collect = (sink: string[], current: number, decoder: TextDecoder, d: Buffer): number => {
    if (current >= MAX_STREAM_BYTES) { truncated = true; return current; }
    const text = decoder.decode(d, { stream: true });
    const next = current + Buffer.byteLength(text, 'utf8');
    if (next > MAX_STREAM_BYTES) {
      truncated = true;
      const allowed = MAX_STREAM_BYTES - current;
      sink.push(Buffer.from(text, 'utf8').subarray(0, allowed).toString('utf8'));
      return MAX_STREAM_BYTES;
    }
    sink.push(text);
    return next;
  };
  child.stdout?.on('data', (d: Buffer) => { stdoutBytes = collect(stdoutChunks, stdoutBytes, outDec, d); });
  child.stderr?.on('data', (d: Buffer) => { stderrBytes = collect(stderrChunks, stderrBytes, errDec, d); });
  let settle!: (result: ClaudeLaunchResult) => void;
  const whenDone = new Promise<ClaudeLaunchResult>((resolve) => { settle = resolve; });
  const finishCollect = (sink: string[], current: number, decoder: TextDecoder) => {
    const tail = decoder.decode();
    if (tail) {collect(sink, current, decoder, Buffer.from(tail, 'utf8'));}
  };
  child.on('error', () => settle({ stdoutChunks, stderrChunks, exitCode: null, truncated }));
  child.on('close', (code) => { finishCollect(stdoutChunks, stdoutBytes, outDec); finishCollect(stderrChunks, stderrBytes, errDec); settle({ stdoutChunks, stderrChunks, exitCode: code, truncated }); });
  return { pid: child.pid ?? -1, whenDone, kill: () => child.kill() };
};

interface InternalState {
  pendingTerminal?: ClaudePendingTerminal;
  initSessionId?: string;
  consumedLines: number;
  scopeViolation: boolean;
  handle?: ClaudeLaunchHandle;
  stagingDir?: string;
  /** Exactly one of finish/cancel may claim the terminal transition. */
  claimed?: boolean;
  cancelRequested?: boolean;
  /** Collected live evidence: null/truncated exit cannot prove completion. */
  handleBadEvidence?: boolean;
  handleExitCode?: number | null;
}


function claudeApprovalFromEvent(
  event: NormalizedEvent,
  request: CliStartRequest,
  _sessionId: string | undefined,
  attempt: number,
): Omit<CliApprovalRequest, 'hostKey'> {
  const payload = event.payload as { tool?: unknown; target?: unknown; permissionDenied?: unknown };
  const tool = typeof payload.tool === 'string' ? payload.tool : 'unknown';
  // Only a scope-bearing filesystem target counts (file_path/path).
  // A search pattern is not a target, and missing targets are never
  // replaced with an approved path.
  const target = typeof payload.target === 'string' ? payload.target : undefined;
  const action: CliApprovalRequest['action'] =
    tool === 'Read' || tool === 'Grep' || tool === 'Glob'
      ? 'read'
      : tool === 'Bash' || tool === 'PowerShell'
        ? 'shell'
        : tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit'
          ? 'write'
          : 'tool';
  return {
    invocationId: request.invocationId,
    // Host ledger correlation always uses the request session id;
    // the native session id is preserved on the events themselves.
    sessionId: request.sessionId,
    runRevision: request.runRevision,
    policy: 'read-only',
    action,
    target,
    nativeCorrelation: event.nativeId,
    attempt,
    // A native denial is not an authorizable request: force out-of-scope.
    ...(action !== 'read' || payload.permissionDenied === true ? { extraTools: [tool] } : {}),
  };
}

export class ClaudeCliProviderAdapter implements CliProviderAdapter {
  readonly provider = 'claude' as const;
  readonly ledger: CliApprovalLedger;
  readonly diagnostics: ClaudeDiagnostics = emptyClaudeDiagnostics();
  private readonly intentStore?: FileCliIntentStore;
  private readonly lifecycle = new Map<string, Promise<unknown>>();
  private readonly authoritative = new Map<string, CliInvocation>();
  private readonly internalState = new Map<string, InternalState>();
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
  private async probeFromInfo(info: ClaudeProbeInfo, pinned: string): Promise<CliProbeResult> {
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
    if (info.auth === 'unauthenticated') {
      return {
        state: 'unverified-authentication',
        key: baseKey,
        detail: 'Installed and pinned, but not authenticated.',
      };
    }
    if (
      info.deniedMode ||
      info.permissionPromptsNone !== true ||
      info.effectiveIsolation !== true
    ) {
      return {
        state: 'permission-mode-denied',
        key: baseKey,
        detail:
          'The required read-only permission mode (--permission-prompts none / dontAsk) or effective cwd/settings/MCP isolation could not be proven on this installation.',
      };
    }
    let identity: string;
    try {
      identity = await binaryIdentityFor(this.options.binaryPath);
    } catch {
      return {
        state: 'missing-installation',
        key: baseKey,
        detail:
          'Binary identity could not be verified for the configured path; ready evidence requires verified file identity.',
      };
    }
    return {
      state: 'ready-read-only',
      key: this.key(identity, info.version),
      detail: `Claude Code ${info.version} ready read-only (dontAsk, permission-prompts none, path-scoped read tools).`,
    };
  }
  async probe(): Promise<CliProbeResult> {
    const pinned = this.options.pinnedVersion ?? CLAUDE_PINNED_VERSION;
    if (this.options.probeInfo) {
      return this.probeFromInfo(this.options.probeInfo(), pinned);
    }
    const runner = this.options.probeRunner ?? defaultProbeRunner;
    let versionOut: ClaudeProbeRunnerResult;
    try {
      versionOut = await runner(this.options.binaryPath, ['--version']);
    } catch {
      return {
        state: 'missing-installation',
        key: this.key(`claude://host-configured@${this.options.binaryPath}`, pinned),
        detail: 'Claude Code probe runner failed to launch the binary.',
      };
    }
    const versionMatch = versionOut.stdout.match(/(\d+\.\d+\.\d+)/);
    if (!versionMatch) {
      return {
        state: 'missing-installation',
        key: this.key(`claude://host-configured@${this.options.binaryPath}`, pinned),
        detail:
          'Claude Code binary produced no parseable version (treated as not installed/usable).',
      };
    }
    if (versionOut.exitCode !== 0) {
      return {
        state: 'missing-installation',
        key: this.key(`claude://host-configured@${this.options.binaryPath}`, pinned),
        detail: 'Claude Code binary did not launch (treated as not installed/usable).',
      };
    }
    // Verify installed authentication via the documented `auth status`
    // surface only — never scrape or copy credentials. A fixture seam
    // (probeInfo) is the only other source.
    let auth: ClaudeProbeInfo['auth'] = 'inaccessible';
    try {
      const authOut = await runner(this.options.binaryPath, ['auth', 'status']);
      if (authOut.exitCode !== null) {
        let loggedIn: boolean | undefined;
        try {
          const parsed = JSON.parse(authOut.stdout) as { loggedIn?: unknown };
          if (typeof parsed.loggedIn === 'boolean') {loggedIn = parsed.loggedIn;}
        } catch { /* fall through to text heuristic */ }
        if (loggedIn === undefined && /not logged in|unauthenticated/i.test(authOut.stdout)) {loggedIn = false;}
        else if (loggedIn === undefined && /logged in/i.test(authOut.stdout)) {loggedIn = true;}
        // Documented: `claude auth status` exit code 1 means logged out,
        // regardless of any positive-looking stdout text.
        if (authOut.exitCode === 1) {
          auth = 'unauthenticated';
        } else {
          auth = loggedIn === true ? 'authenticated' : loggedIn === false ? 'unauthenticated' : 'inaccessible';
        }
      }
    } catch {
      auth = 'inaccessible';
    }
    // No effectiveIsolation evidence on the default path: fail closed until
    // cwd/settings/MCP isolation is verified, not just asserted.
    return this.probeFromInfo(
      { installed: true, version: versionMatch[1], auth, permissionPromptsNone: true, effectiveIsolation: false },
      pinned,
    );
  }
  async start(request: CliStartRequest): Promise<CliInvocation> {
    assertLaunchable(request);
    if (request.allowedReads.length === 0) {
      throw new Error('Claude read-only launch requires at least one allowedReads scope');
    }
    const probe = await this.probe();
    if (probe.state !== 'ready-read-only') {
      throw new Error(`Claude adapter not ready (${probe.state})`);
    }
    if (this.seenInvocationIds.has(request.invocationId)) {
      const prior = this.intentStore?.load().find((i) => i.invocationId === request.invocationId);
      if (prior?.state !== 'uncertain' || !prior?.reconciled) {
        throw new Error(
          `Invocation ${request.invocationId} was already used${prior?.state === 'uncertain' ? '; reconcile its uncertain outcome before retry' : ''}`,
        );
      }
    }
    // Live preflight before any durable intent mutation: an absolute
    // confinement cwd plus isolation evidence bound to this exact
    // binary and cwd. The probe Boolean alone never enables a launch.
    if (this.options.launchProcess || this.options.liveLaunch) {
      const cwd = this.options.launchCwd;
      if (!cwd || !/^([A-Za-z]:[\\/]|\\)|\//.test(cwd)) {
        throw new Error('Fail-closed: live launch requires an absolute launchCwd confinement');
      }
      const ev = this.options.isolationEvidence;
      // Measure the executable being launched and bind the evidence
      // digest to it; an unmeasured or mismatched binary fails closed.
      let measuredDigest: string | undefined;
      try {
        measuredDigest = createHash('sha256').update(readFileSync(this.options.binaryPath)).digest('hex');
      } catch { /* unreadable binary: fall through to fail-closed */ }
      // Multiset equality: duplicates in either list cannot conceal
      // an extra entry in the attested scope.
      const scopeExact =
        !!ev &&
        ev.scope.length === request.allowedReads.length &&
        [...ev.scope].sort().join('\0') === [...request.allowedReads].sort().join('\0');
      if (
        !ev ||
        ev.binaryPath !== this.options.binaryPath ||
        ev.launchCwd !== cwd ||
        ev.sourceRoot !== (this.options.stagingSourceRoot ?? process.cwd()) ||
        !measuredDigest ||
        ev.binarySha256 !== measuredDigest ||
        !ev.positiveRead ||
        !ev.negativeOutOfScopeReadDenied ||
        !ev.negativeWriteDenied ||
        !ev.negativeShellDenied ||
        !scopeExact
      ) {
        throw new Error('Fail-closed: live launch requires installed isolation evidence bound to the measured binary digest, cwd and exact read scope, with positive read and denied out-of-scope read/write/shell results');
      }
    }
    // Validate the grant and launch argv before any durable intent
    // mutation, so a rejected launch cannot strand a running record.
    if (
      request.allowedReads.some(
        (r) => !r || r.startsWith('/') || /^[A-Za-z]:/.test(r) || r.split(/[\\/]/).includes('..'),
      )
    ) {
      throw new Error('Fail-closed: allowedReads must be relative paths within the launch cwd');
    }
    const args = buildClaudeArgs(request, 'Read the allowed files and summarize them.', {
      resumeSessionId: this.options.resumeSessionId === request.sessionId ? request.sessionId : undefined,
    });
    if (!validateLaunchScope(args, request.allowedReads)) {
      throw new Error('Fail-closed: generated launch args do not match the approved read scope');
    }
    let attempt = (this.attemptCounts.get(request.invocationId) ?? 0) + 1;
    if (this.intentStore) {
      attempt = this.intentStore.recordIntent(request).attempt;
      if (!this.intentStore.markRunning(request.invocationId, attempt)) {
        throw new Error('Fail-closed: running transition did not commit');
      }
    }
    this.attemptCounts.set(request.invocationId, attempt);
    this.seenInvocationIds.add(request.invocationId);
    let lines: string[] = [];
    let buffered: string[] = [];
    let handle: ClaudeLaunchHandle | undefined;
    let stagingDir: string | undefined;
    if (this.options.scriptedFrames) {
      lines = feedClaudeChunks(this.options.scriptedFrames, [], this.diagnostics);
      buffered = redactFrameStream(this.options.scriptedFrames);
    } else if (this.options.launchProcess || this.options.liveLaunch) {
      // Default live path: launch the real binary when a launch seam
      // is supplied or liveLaunch is opted into; otherwise keep the
      // empty fixture surface used by contract suites.
      // Preflight already validated cwd and isolation evidence.
      let cwd = this.options.launchCwd!;
      const realTransport =
        this.options.launchProcess === 'default' || !this.options.launchProcess;
      if (realTransport) {
        // Preventive confinement: stage a fresh cwd holding verified
        // snapshot copies of only the granted reads, so cwd reads
        // (permitted by dontAsk) cannot reach outside the grant.
        try {
          const root = this.options.stagingSourceRoot ?? process.cwd();
          const realRoot = realpathSync(root);
          stagingDir = mkdtempSync(join(tmpdir(), 'claude-scope-'));
          const copyChecked = (src: string, dest: string): void => {
            const info = lstatSync(src);
            if (info.isSymbolicLink()) { throw new Error('unsafe link in granted source'); }
            const real = realpathSync(src);
            if (real !== realRoot && !real.startsWith(realRoot + sep)) { throw new Error('granted source escapes staging root'); }
            if (info.isDirectory()) {
              mkdirSync(dest, { recursive: true });
              for (const entry of readdirSync(src)) { copyChecked(join(src, entry), join(dest, entry)); }
            } else if (info.isFile()) {
              mkdirSync(dirname(dest), { recursive: true });
              copyFileSync(src, dest);
            } else {
              throw new Error('unsupported granted source entry');
            }
          };
          for (const read of request.allowedReads) { copyChecked(join(root, read), join(stagingDir, read)); }
          cwd = stagingDir;
        } catch (e) {
          if (stagingDir) { this.removeStaging(stagingDir); stagingDir = undefined; }
          this.intentStore?.markUncertain(request.invocationId, attempt);
          this.seenInvocationIds.delete(request.invocationId);
          throw new Error('Fail-closed: staging confinement failed for the granted reads');
        }
      }
      const launch = realTransport ? defaultLaunchProcess : (this.options.launchProcess as ClaudeLaunchProcess);
      // Register the handle immediately: start() must not await the
      // child, or cancel() could never kill a live process.
      try {
        handle = await launch(this.options.binaryPath, args, cwd);
      } catch (e) {
        // Settle as uncertain (reconcileable) so a rejected launch
        // cannot leave a running record behind and can be retried.
        if (stagingDir) { this.removeStaging(stagingDir); stagingDir = undefined; }
        this.intentStore?.markUncertain(request.invocationId, attempt);
        this.seenInvocationIds.delete(request.invocationId);
        throw e;
      }
    } else {
      lines = [];
      buffered = [];
    }
    const localDiag = this.localDiag();
    const mapped = handle
      ? { events: [] as NormalizedEvent[], sessionId: undefined, pendingTerminal: undefined, initSessionId: undefined, consumedLines: 0, diagnostics: localDiag }
      : mapClaudeStream(
          lines,
          { invocationId: request.invocationId, sessionId: request.sessionId, attempt },
          localDiag,
        );
    this.mergeDiag(this.diagnostics, localDiag);
    const internal: CliInvocation = {
      request: structuredClone(request),
      attempt,
      status: 'running',
      cancelled: false,
      bufferedOutput: buffered,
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
    this.internalState.set(`${request.invocationId}#${attempt}`, {
      pendingTerminal: mapped.pendingTerminal,
      initSessionId: mapped.initSessionId,
      consumedLines: mapped.consumedLines,
      scopeViolation: localDiag.unexpectedTools > 0,
      ...(handle ? { handle } : {}),
      ...(stagingDir ? { stagingDir } : {}),
    });
    // Native tool/denial requests enter the ledger (once each),
    // preserving the actual tool and input target.
    for (const event of internal.events) {
      if (event.kind !== 'decision-request') {
        continue;
      }
      try {
        this.recordNativeApproval(event, request, mapped.sessionId, attempt);
      } catch {
        /* duplicate native delivery already recorded by the ledger */
      }
    }
    return structuredClone(internal);
  }
  get(invocationId: string): CliInvocation {
    const attempt = this.attemptCounts.get(invocationId) ?? 1;
    const internal = this.authoritative.get(`${invocationId}#${attempt}`);
    if (!internal) {
      throw new Error(`Unknown invocation ${invocationId}`);
    }
    return structuredClone(internal);
  }
  private internal(inv: CliInvocation): CliInvocation {
    const found = this.authoritative.get(`${inv.request.invocationId}#${inv.attempt ?? 1}`);
    if (found?.request.sessionId === inv.request.sessionId) {
      return found;
    }
    throw new Error(`Stale or unknown invocation handle ${inv.request.invocationId}`);
  }
  private localDiag(): ClaudeDiagnostics {
    return { malformed: 0, oversized: 0, duplicateUuid: 0, stderrLines: 0, unexpectedTools: 0, duplicateToolUse: 0, terminalConflict: 0 };
  }
  private mergeDiag(target: ClaudeDiagnostics, source: ClaudeDiagnostics): void {
    for (const k of Object.keys(source) as (keyof ClaudeDiagnostics)[]) {target[k] += source[k];}
  }
  /** Record a native decision-request; a denial supersedes any earlier eligible record for the same correlation. */
  private recordNativeApproval(
    event: NormalizedEvent,
    request: CliStartRequest,
    sessionId: string | undefined,
    attempt: number,
  ): void {
    const approval = claudeApprovalFromEvent(event, request, sessionId, attempt);
    if (event.payload.permissionDenied === true) {
      // One atomic replacement: the prior eligible entry and the
      // denial record cannot be observed separately.
      this.ledger.recordDenial(approval);
      return;
    }
    this.requestApproval(approval);
  }
  private removeStaging(dir: string): void {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* cleanup is best-effort; never block settling */ }
  }
  private queueLifecycle(key: string, fn: () => Promise<void>): Promise<void> {
    const prior = this.lifecycle.get(key) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    this.lifecycle.set(key, run.catch(() => undefined));
    return run;
  }
  async finish(inv: CliInvocation, evidence: CliFinishEvidence): Promise<void> {
    return this.queueLifecycle(`${inv.request.invocationId}#${inv.attempt ?? 1}`, () =>
      this.settleFinish(inv, evidence),
    );
  }
  private async settleFinish(inv: CliInvocation, evidence: CliFinishEvidence): Promise<void> {
    const internal = this.internal(inv);
    if (internal.status !== 'running') {
      return;
    }
    const key = `${internal.request.invocationId}#${internal.attempt}`;
    let state = this.internalState.get(key);
    if (state?.claimed) {
      return;
    }
    // Claim before awaiting the child so a queued cancel cannot
    // claim the transition while evidence is collected. All event,
    // ledger and evidence mutation happens here, inside the queue.
    if (state) state.claimed = true;
    if (state?.handle) {
      const result = await state.handle.whenDone;
      if (state.stagingDir) { this.removeStaging(state.stagingDir); state.stagingDir = undefined; }
      if (internal.status !== 'running') {
        return;
      }
      if (this.internalState.get(key)?.cancelRequested) {
        // Cancel signalled while finish was collecting evidence: the
        // stop wins, exactly once, instead of an evidence outcome.
        if (this.intentStore && !this.intentStore.markStopped(internal.request.invocationId, internal.attempt)) { return; }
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
        return;
      }
      const localDiag = this.localDiag();
      if (result.truncated) { localDiag.oversized += 1; }
      const lines = feedClaudeChunks(result.stdoutChunks, result.stderrChunks, localDiag);
      const mapped = mapClaudeStream(
        lines,
        { invocationId: internal.request.invocationId, sessionId: internal.request.sessionId, attempt: internal.attempt },
        localDiag,
      );
      this.mergeDiag(this.diagnostics, localDiag);
      for (const e of mapped.events) {
        internal.events.push({ ...e, hostSeq: (this.hostSeqCounts.get(internal.request.invocationId) ?? 0) + 1, sessionId: mapped.sessionId ?? internal.request.sessionId });
        this.hostSeqCounts.set(internal.request.invocationId, internal.events.at(-1)!.hostSeq);
      }
      internal.bufferedOutput = redactFrameStream(lines);
      state = { ...this.internalState.get(key)!, pendingTerminal: mapped.pendingTerminal, initSessionId: mapped.initSessionId, consumedLines: mapped.consumedLines, scopeViolation: localDiag.unexpectedTools > 0, claimed: true };
      this.internalState.set(key, state);
      for (const event of mapped.events) {
        if (event.kind !== 'decision-request') {continue;}
        try {
          this.recordNativeApproval(event, internal.request, mapped.sessionId, internal.attempt);
        } catch { /* duplicate native delivery already recorded */ }
      }
      state.handleBadEvidence = result.exitCode === null || result.truncated;
      state.handleExitCode = result.exitCode;
    }
    if (state?.handle && (state.handleBadEvidence || !state.pendingTerminal)) {
      if (this.intentStore && !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)) {return;}
      internal.status = 'uncertain';
      return;
    }
    let exitCode = state?.handle ? (state.handleExitCode ?? evidence.exitCode) : evidence.exitCode;
    let processAlive = state?.handle ? false : evidence.processAlive;
    let outcome: 'completed' | 'failed' | 'uncertain';
    if (state?.pendingTerminal) {
      const pending = state.pendingTerminal;
      // Live (handle) evidence must be positively correlated: both
      // init and result native session ids, and they must agree.
      const hadHandle = this.internalState.get(`${internal.request.invocationId}#${internal.attempt}`)?.handle !== undefined;
      const resumed = this.options.resumeSessionId === internal.request.sessionId;
      const sessionMismatch = resumed
        ? state.initSessionId !== internal.request.sessionId || pending.sessionId !== internal.request.sessionId
        : hadHandle
          ? state.initSessionId === undefined || pending.sessionId === undefined || pending.sessionId !== state.initSessionId
          : state.initSessionId !== undefined && pending.sessionId !== undefined && pending.sessionId !== state.initSessionId;
      if (state.scopeViolation || sessionMismatch || pending.isError === null) {
        outcome = 'uncertain';
      } else {
        outcome = classifyFinish({
          providerStatus: derivePendingStatus(pending),
          exitCode,
          processAlive,
        });
        // A native failure with a clean exit is still a failure,
        // not an uncertain state: classifyFinish only returns
        // 'failed' for failure statuses, so preserve it.
        if (derivePendingStatus(pending) === 'failed') {
          outcome = 'failed';
        }
      }
    } else if ((state?.consumedLines ?? 0) > 0) {
      outcome = 'uncertain'; // stream consumed but no native terminal frame
    } else {
      outcome = classifyFinish(evidence);
    }
    if (outcome === 'uncertain') {
      if (
        this.intentStore &&
        !this.intentStore.markUncertain(internal.request.invocationId, internal.attempt)
      ) {
        return;
      }
      internal.status = 'uncertain';
      return;
    }
    if (
      this.intentStore &&
      !this.intentStore.markTerminal(internal.request.invocationId, internal.attempt)
    ) {
      return;
    }
    internal.status = 'terminal';
    internal.events.push({
      hostSeq: (this.hostSeqCounts.get(internal.request.invocationId) ?? 0) + 1,
      attempt: internal.attempt,
      invocationId: internal.request.invocationId,
      sessionId: state?.initSessionId ?? internal.request.sessionId,
      nativeId: `native-${internal.attempt}-terminal`,
      kind: 'terminal',
      payload: {
        status: outcome,
        ...(state?.pendingTerminal?.usage ? { usage: state.pendingTerminal.usage } : {}),
        ...(state?.pendingTerminal?.costUsd !== undefined
          ? { totalCostUsd: state.pendingTerminal.costUsd }
          : {}),
      },
    });
    this.hostSeqCounts.set(internal.request.invocationId, internal.events.at(-1)!.hostSeq);
  }
  async cancel(inv: CliInvocation): Promise<void> {
    // Signal immediately, outside the transition queue, so a finish
    // awaiting whenDone cannot starve cancellation.
    const internal = this.internal(inv);
    const key = `${internal.request.invocationId}#${internal.attempt}`;
    const st = this.internalState.get(key);
    // Kill even when finish has claimed: the stop request must reach
    // the child; settleFinish honours cancelRequested exactly once.
    if (internal.status === 'running') {
      if (st) st.cancelRequested = true;
      st?.handle?.kill();
    }
    return this.queueLifecycle(key, () => this.cancelLocked(inv));
  }
  private async cancelLocked(inv: CliInvocation): Promise<void> {
    const internal = this.internal(inv);
    if (internal.status !== 'running') {
      return;
    }
    const state = this.internalState.get(`${internal.request.invocationId}#${internal.attempt}`);
    if (state?.claimed) {
      return;
    }
    // Verify termination before reporting stopped.
    if (state?.handle) {
      await state.handle.whenDone;
      if (state.stagingDir) { this.removeStaging(state.stagingDir); state.stagingDir = undefined; }
    }
    if (internal.status !== 'running' || state?.claimed) {
      return;
    }
    state!.claimed = true;
    if (
      this.intentStore &&
      !this.intentStore.markStopped(internal.request.invocationId, internal.attempt)
    ) {
      return;
    }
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
    if (!this.intentStore) {
      return (
        this.authoritative.get(`${invocationId}#${this.attemptCounts.get(invocationId) ?? 1}`)
          ?.status === 'uncertain'
      );
    }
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
        if (existing) {
          return this.ledger.record(existing);
        }
        throw new Error(`No active invocation for approval (invocation ${input.invocationId})`);
      }
      return this.ledger.record(structuredClone(input));
    }
    if (active) {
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
    const claimed = context.invocation as unknown as CliInvocation | undefined;
    const internal = claimed
      ? this.authoritative.get(`${claimed.request.invocationId}#${claimed.attempt ?? 1}`)
      : undefined;
    if (!claimed || internal?.request.sessionId !== claimed.request.sessionId) {
      return { kind: 'denied' };
    }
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
