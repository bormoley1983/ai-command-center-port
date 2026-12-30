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
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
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

/** Verify the effective node_repl MCP server is the bundled
 * runtime shipped beside the trusted binary: the command must
 * resolve to a real file inside the trusted binary's directory
 * tree, and no extra arguments may alter its execution policy.
 * Returns a failure reason or null. */
export function verifyNodeReplIdentity(entry: unknown, trustedBinaryPath: string): string | null {
  if (entry === undefined || entry === null) {
    return null; // No node_repl configured: no MCP tool surface.
  }
  const record = entry as { command?: unknown; args?: unknown };
  const command = record.command;
  if (typeof command !== 'string' || command.length === 0) {
    return 'Effective node_repl MCP server does not declare a command; read-only role cannot be confirmed';
  }
  if (record.args !== undefined && (!Array.isArray(record.args) || record.args.length > 0)) {
    return 'Effective node_repl MCP server declares launch arguments; read-only role cannot be confirmed';
  }
  const expected = process.platform === 'win32' ? 'node_repl.exe' : 'node_repl';
  if (!command.replaceAll('\\', '/').toLowerCase().endsWith(expected)) {
    return `Effective node_repl command is not the bundled ${expected} runtime; read-only role cannot be confirmed`;
  }
  if (!isAbsolute(command)) {
    return 'Effective node_repl command is not an absolute path; read-only role cannot be confirmed';
  }
  if (!existsSync(command)) {
    return 'Effective node_repl command does not resolve to a real file; read-only role cannot be confirmed';
  }
  // Canonicalize through the filesystem so a junction or symlink
  // cannot smuggle an outside binary under a trusted-looking
  // lexical path; compare canonical targets only.
  let canonicalCommand: string;
  let canonicalTrustedRoot: string;
  try {
    canonicalCommand = realpathSync(command);
    canonicalTrustedRoot = realpathSync(resolve(trustedBinaryPath, '..'));
  } catch {
    return 'Effective node_repl command cannot be canonicalized; read-only role cannot be confirmed';
  }
  const commandPath = canonicalCommand;
  const trustedRoot = canonicalTrustedRoot;
  const inTrustedTree = commandPath === trustedRoot || commandPath.startsWith(trustedRoot + sep);
  // The Store install ships node_repl.exe under the WindowsApps
  // OpenAI.Codex package, separate from the codex.exe shim dir.
  // Package identity is the canonical path segment, not a raw
  // substring of the user-supplied string.
  const normalized = commandPath.replaceAll('\\', '/').toLowerCase();
  const inStorePackage = /\/windowsapps\/openai\.codex_[^/]+\/app\/resources\//.test(normalized);
  if (!inTrustedTree && !inStorePackage) {
    return 'Effective node_repl command is outside the trusted Codex installation tree; read-only role cannot be confirmed';
  }
  return null;
}

/** Build the PowerShell CIM parent-walk script. Uses a queue
 * (no $ids[1..] slicing) and lets Get-CimInstance errors fail
 * the process so a partial walk cannot be accepted. */
export function buildTreeSnapshotScript(rootPid: number): string {
  return (
    `$ErrorActionPreference='Stop'; ` +
    `$root=Get-CimInstance Win32_Process -Filter "ProcessId=${rootPid}"; ` +
    `if ($null -eq $root) { exit 1 }; ` +
    `Write-Output ("root:" + $root.CreationDate.ToString('o')); ` +
    `$seen=@{}; $q=New-Object System.Collections.Queue; ` +
    `$q.Enqueue(${rootPid}); ` +
    `while ($q.Count -gt 0) { $p=[int]$q.Dequeue(); ` +
    `if ($seen.ContainsKey($p)) { continue }; $seen[$p]=1; ` +
    `Write-Output $p; ` +
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=$p" | ` +
    `ForEach-Object { $q.Enqueue([int]$_.ProcessId) } }`
  );
}

/** Parse a PowerShell CIM tree-snapshot listing; null when the
 * root PID is absent (snapshot unverifiable). The leading
 * `root:<CreationDate>` line binds the snapshot to the process
 * instance that existed at snapshot time. */
export function parseTreeSnapshotPids(out: string, rootPid: number): number[] | null {
  return parseTreeSnapshotEvidence(out, rootPid)?.pids ?? null;
}

export function parseTreeSnapshotEvidence(
  out: string,
  rootPid: number,
): { pids: number[]; rootCreationDate?: string } | null {
  const lines = out.split(/\r?\n/);
  const rootLine = lines.find((l) => l.trim().startsWith('root:'));
  const rootCreationDate = rootLine?.trim().slice('root:'.length) ?? undefined;
  const pids = lines
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((n) => Number.isInteger(n) && n > 0);
  return pids.includes(rootPid) ? { pids, rootCreationDate } : null;
}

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
  /** Tree-stop probe for reconcileUncertain (tests inject). */
  confirmTreeStopped?: (pid: number) => Promise<boolean>;
  /**
   * Isolated CODEX_HOME for real transports (host-configured,
   * trusted). Required for real spawns: the read-only policy
   * cannot be enforced against the host's live configuration,
   * so a real transport without it fails closed.
   */
  codexHome?: string;
  /** Host opt-in for the bundled node_repl MCP runtime. Without
   * it, an effective config containing node_repl keeps the role
   * unavailable: the wire carries no readable-root field, so
   * node_repl authority is gated by this explicit declaration
   * plus the per-turn allowedReads boundary. */
  allowNodeRepl?: boolean;
  /** Tree-PID snapshot oracle (tests inject); null = snapshot unavailable. */
  snapshotTreePids?: (pid: number) => Promise<number[] | null>;
  promptFor?: (request: CliStartRequest) => string;
}

interface InternalInvocation extends CliInvocation {
  transport?: CodexTransport;
  executionRoot?: string;
  launchValidated?: boolean;
  heldFrames?: Array<{ raw: string; bytes: number }>;
  /** A lifecycle frame was lost before identity validation. */
  ambiguous?: boolean;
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
  pid?: number;
  cancelling?: boolean;
  bufferedTruncated?: boolean;
}

/** Truncate by UTF-8 bytes, cutting on code-point boundaries (never a surrogate half). */
function truncateUtf8(text: string, maxBytes: number): string {
  let out = '';
  let used = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > maxBytes) {
      break;
    }
    out += ch;
    used += len;
  }
  return out;
}

/** Whether a requested shell command appears to create or modify a file (metadata classification only). */
function commandCreatesFile(command: unknown): boolean {
  const parts = Array.isArray(command)
    ? command.filter((p): p is string => typeof p === 'string')
    : typeof command === 'string'
      ? [command]
      : [];
  const joined = parts.join(' ');
  return /\b(Set-Content|Out-File|Add-Content|New-Item|tee|touch|mkdir|cp|copy|move|mv|rm|del|erase|redirection|apply_patch)\b|\s>>?\s*[^\s]/.test(
    joined,
  );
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
  private lastSnapshotRootCreationDate?: string;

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

  /**
   * Frame loss at the transport boundary (oversized line) can
   * discard lifecycle evidence — including the only terminal
   * frame. Mark ONLY the owning attempt ambiguous and start a
   * bounded recovery: close stdin and settle uncertain if no
   * terminal/exit evidence arrives within exitWaitMs.
   */
  private markFrameLost(internal: InternalInvocation): void {
    if (internal.settled || internal.status !== 'running' || internal.ambiguous) {
      return;
    }
    internal.ambiguous = true;
    setTimeout(() => {
      if (internal.settled || internal.status !== 'running') {
        return;
      }
      internal.transport?.closeStdin();
      void this.waitForExit(internal).then(({ code, timedOut }) => {
        this.settle(internal, code, timedOut);
      });
    }, this.exitWaitMs).unref();
  }

  private makeTransport(internal?: InternalInvocation): CodexTransport {
    if (!this.options.transportFactory && !this.options.codexHome) {
      throw new Error(
        'Refusing to spawn Codex against the host CODEX_HOME: an isolated codexHome is required to enforce the read-only policy',
      );
    }
    if (!this.options.transportFactory && this.options.codexHome) {
      this.ensureManagedConfig(this.options.codexHome);
    }
    const transport = this.options.transportFactory
      ? this.options.transportFactory(this.options.binaryPath)
      : spawnStdioTransport(this.options.binaryPath, spawn, this.maxFrameBytes, {
          codexHome: this.options.codexHome,
          binaryPath: this.options.binaryPath,
        });
    if (internal) {
      transport.onFrameLoss?.(() => this.markFrameLost(internal));
    }
    return transport;
  }

  /** Seed a managed read-only config in an isolated home when absent. */
  private ensureManagedConfig(codexHome: string): void {
    const configPath = resolve(codexHome, 'config.toml');
    if (existsSync(configPath)) {
      return;
    }
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      configPath,
      'sandbox_mode = "read-only"\napproval_policy = "on-request"\n',
      'utf8',
    );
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
   * permissive sandbox. Returns an actionable problem, if any,
   * plus whether the effective config explicitly disables the
   * shell tool. Called by probe() and again before any turn.
   */
  private async verifyEffectiveAccess(
    request: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
    cwd?: string,
  ): Promise<{ problem?: string; shellToolDisabled: boolean }> {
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
      return {
        problem: 'Host requirements do not allow the read-only sandbox mode',
        shellToolDisabled: false,
      };
    }
    if (
      requirements?.requirements?.allowedApprovalPolicies &&
      !requirements.requirements.allowedApprovalPolicies.includes('on-request')
    ) {
      return {
        problem: 'Host requirements do not allow on-request approval; read-only role unavailable',
        shellToolDisabled: false,
      };
    }
    // Tool scope: any effective MCP server configuration would
    // expose out-of-scope tools; verified via the effective
    // config below.
    const configResult = (await request('config/read', {
      includeLayers: false,
      ...(cwd ? { cwd } : {}),
    })) as
      | {
          config?: {
            sandbox?: string;
            sandbox_mode?: string;
            approval_policy?: string | null;
            mcp_servers?: Record<string, unknown>;
            features?: { shell_tool?: boolean | null } | null;
          };
        }
      | undefined;
    // Tool scope gate: only the host-trusted local node_repl
    // runtime (file reading) is permitted; any other effective
    // MCP server exposes out-of-scope tools and the read-only
    // role stays unavailable (fail closed).
    const mcpServers = configResult?.config?.mcp_servers;
    if (mcpServers) {
      const disallowed = Object.keys(mcpServers).filter((name) => name !== 'node_repl');
      if (disallowed.length > 0) {
        return {
          problem: `Effective configuration includes disallowed MCP servers: ${disallowed.join(', ')}`,
          shellToolDisabled: false,
        };
      }
      if ('node_repl' in mcpServers && !this.options.allowNodeRepl) {
        return {
          problem:
            'Effective configuration includes the node_repl MCP server but the host has not opted in ' +
            '(allowNodeRepl); the read-only role cannot be confirmed',
          shellToolDisabled: false,
        };
      }
      const replIdentity = verifyNodeReplIdentity(mcpServers['node_repl'], this.options.binaryPath);
      if (replIdentity) {
        return { problem: replIdentity, shellToolDisabled: false };
      }
    }
    // An effective approval_policy of 'never' would execute
    // without any approval gate, defeating the read-only role's
    // denial discipline; fail closed. (The role always requests
    // approvalPolicy 'on-request' per thread/turn.)
    if (configResult?.config?.approval_policy === 'never') {
      return {
        problem:
          "Effective Codex configuration sets approval_policy 'never'; read-only role cannot be confirmed",
        shellToolDisabled: false,
      };
    }
    const effective = configResult?.config?.sandbox_mode ?? configResult?.config?.sandbox;
    if (typeof effective !== 'string' || effective.length === 0) {
      // Missing/empty config is not evidence: the effective
      // sandbox cannot be confirmed, so fail closed.
      return {
        problem:
          'Codex config/read did not report an effective sandbox mode; read-only role cannot be confirmed',
        shellToolDisabled: false,
      };
    }
    // Positive evidence: the reported mode must be a known mode.
    // danger-full-access and unrecognized modes fail closed; a
    // workspace-write default is overridden by the explicit
    // read-only policy on every thread/turn. 0.179.0 reports the
    // effective mode as `sandbox_mode`.
    if (!['read-only', 'workspace-write'].includes(effective)) {
      return {
        problem: `Effective Codex configuration reports sandbox mode '${effective}'; read-only role cannot be confirmed`,
        shellToolDisabled: false,
      };
    }
    // Effective shell-tool state must be explicitly reported
    // disabled in the execution context; missing, null or
    // unrecognized values cannot confirm the shell gate and
    // fail closed.
    const shellTool = configResult?.config?.features?.shell_tool;
    if (shellTool !== false) {
      return {
        problem:
          'Effective Codex configuration does not explicitly disable the shell tool; read-only role cannot be confirmed',
        shellToolDisabled: false,
      };
    }
    return { shellToolDisabled: true };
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
      const access = await this.verifyEffectiveAccess(request, this.options.workspaceRoot);
      if (access.problem) {
        return { state: 'incompatible-version', key: this.key(version), detail: access.problem };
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
        shellToolDisabled: access.shellToolDisabled,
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
    if (request.allowedReads.length === 0) {
      throw new Error('allowedReads must name at least one permitted read root');
    }
    const workspace = resolve(this.options.workspaceRoot);
    for (const root of request.allowedReads) {
      if (typeof root !== 'string' || root.length === 0) {
        throw new Error('allowedReads entry must be a non-empty path');
      }
    }
    // Execution boundary: the turn cwd is confined to the longest
    // allowedReads entry that is an ancestor-or-equal of the
    // workspace root. A grant that does not cover the workspace
    // root cannot bound execution, so the launch is refused
    // instead of starting under an unbounded default. Subdirectory
    // and whole-workspace invocations then run under the same,
    // explicitly granted execution root.
    const candidates = request.allowedReads
      .map((root) => resolve(isAbsolute(root) ? root : workspace, root))
      .filter((resolved) => resolved === workspace || workspace.startsWith(resolved + sep));
    if (candidates.length === 0) {
      throw new Error('allowedReads must name a root that contains the workspace root');
    }
    const executionRoot = candidates.sort((a, b) => b.length - a.length)[0];
    // The node_repl opt-in enlarges the tool surface, so its
    // grant must not extend beyond the execution root: any
    // allowedReads entry outside it would widen what the JS
    // tool can reach beyond the confinement the turn runs in.
    if (this.options.allowNodeRepl) {
      const outside = request.allowedReads
        .map((root) => resolve(isAbsolute(root) ? root : workspace, root))
        .some(
          (resolved) => resolved !== executionRoot && !resolved.startsWith(executionRoot + sep),
        );
      if (outside) {
        throw new Error(
          'node_repl opt-in requires every allowedReads entry to stay inside the execution root',
        );
      }
    }
    if (!this.options.transportFactory && (!this.intentStore || !this.options.approvalStorePath)) {
      // Real launches must be durable: intent and approval
      // records are required before a managed child can act.
      throw new Error('Real Codex launches require durable intentStorePath and approvalStorePath');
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
    internal.executionRoot = executionRoot;
    this.authoritative.set(this.attemptKey(request.invocationId, attempt), internal);
    this.pushEvent(internal, 'started', 'launch', { role: request.role });
    let transport: CodexTransport;
    try {
      transport = this.makeTransport(internal);
      internal.transport = transport;
      if (transport.pid !== undefined) {
        internal.pid = transport.pid;
        // Durable ownership evidence: a fresh adapter can prove
        // whether the owned child is still alive before reconciling.
        // A refused persistence is a launch failure: the child must
        // not run without durable ownership evidence.
        if (
          this.intentStore &&
          !this.intentStore.recordPid(request.invocationId, attempt, transport.pid)
        ) {
          transport.close();
          throw new Error('Fail-closed: owned child pid did not commit to durable intent store');
        }
      }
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
      const initResult = (await this.rpc(internal, 'initialize', {
        clientInfo: { name: 'ai-command-center', title: 'AI Command Center', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      })) as { userAgent?: unknown } | undefined;
      transport.send({ method: 'initialized' });
      const reportedVersion =
        typeof initResult?.userAgent === 'string'
          ? /(\d+)\.(\d+)\.(\d+)/.exec(initResult.userAgent)?.[0]
          : undefined;
      const pinned = this.options.pinnedVersion ?? PINNED_CODEX_VERSION;
      if (!reportedVersion) {
        throw new Error(
          'Codex app-server did not report a version; required profile cannot be confirmed',
        );
      }
      if (reportedVersion !== pinned) {
        throw new Error(`Codex version ${reportedVersion} is not the pinned ${pinned}`);
      }
      const access = await this.verifyEffectiveAccess(
        (method, params) => this.rpc(internal, method, params),
        internal.executionRoot ?? this.options.workspaceRoot,
      );
      if (access.problem) {
        throw new Error(access.problem);
      }
      const accountResult = (await this.rpc(internal, 'account/read', { refreshToken: false })) as
        { account?: unknown | null } | undefined;
      if (accountResult?.account === null || accountResult?.account === undefined) {
        throw new Error(
          'No installed Codex authentication confirmed; sign in with Codex before starting a turn',
        );
      }
      // Disable the unconfined node_repl runtime for this
      // thread by merging enabled:false into its effective
      // definition (a bare override is invalid when the
      // server is undefined in the base config).
      let threadConfig: Record<string, unknown> | undefined;
      const liveConfig = (await this.rpc(internal, 'config/read', {
        includeLayers: false,
        cwd: internal.executionRoot ?? this.options.workspaceRoot,
      })) as { config?: { mcp_servers?: Record<string, Record<string, unknown>> } } | undefined;
      const replDef = liveConfig?.config?.mcp_servers?.['node_repl'];
      if (replDef && typeof replDef['command'] !== 'string') {
        // A node_repl definition without a launch-valid
        // command cannot be disabled reliably; fail closed
        // instead of proceeding without the override.
        throw new Error('node_repl definition cannot be disabled safely');
      }
      if (replDef) {
        // config/read returns some fields in a read-only
        // representation (e.g. string timeouts); rebuild a
        // launch-valid definition from the typed fields.
        threadConfig = {
          mcp_servers: {
            node_repl: {
              command: replDef['command'],
              args: Array.isArray(replDef['args']) ? replDef['args'] : [],
              ...(replDef['env'] && typeof replDef['env'] === 'object'
                ? { env: replDef['env'] }
                : {}),
              ...(typeof replDef['startup_timeout_sec'] === 'number'
                ? { startup_timeout_sec: replDef['startup_timeout_sec'] }
                : {}),
              ...(typeof replDef['tool_timeout_sec'] === 'number'
                ? { tool_timeout_sec: replDef['tool_timeout_sec'] }
                : {}),
              enabled: false,
            },
          },
        };
      }
      const threadResult = (await this.rpc(internal, 'thread/start', {
        cwd: internal.executionRoot ?? this.options.workspaceRoot,
        sandbox: 'read-only',
        approvalPolicy: 'on-request',
        ...(threadConfig ? { config: threadConfig } : {}),
      })) as
        | {
            thread?: {
              id?: unknown;
              cwd?: unknown;
              sessionId?: unknown;
              sandbox?: { type?: unknown };
            };
          }
        | undefined;
      // The thread must be anchored at the permitted execution
      // root: a drifted cwd would widen the read grant beyond the
      // validated allowedReads boundary.
      const expectedRoot = resolve(internal.executionRoot ?? this.options.workspaceRoot);
      if (
        typeof threadResult?.thread?.cwd === 'string' &&
        resolve(threadResult.thread.cwd) !== expectedRoot
      ) {
        throw new Error(
          `Codex thread/start anchored cwd ${threadResult.thread.cwd}, not the permitted execution root ${expectedRoot}`,
        );
      }
      // 0.179.0 does not echo a sandbox in thread/start; when it
      // does report one, a non-readOnly report fails closed.
      // Enforcement rests on the requested sandbox, the
      // :read-only permission profile and effective-access
      // verification above, not on this echo.
      const reportedSandboxType = threadResult?.thread?.sandbox?.type;
      if (reportedSandboxType !== undefined && reportedSandboxType !== 'readOnly') {
        throw new Error(
          `Codex thread/start reported sandbox ${String(reportedSandboxType)}, not readOnly`,
        );
      }
      const threadId = threadResult?.thread?.id;
      if (typeof threadId !== 'string') {
        throw new Error('Codex thread/start returned no thread id');
      }
      internal.threadId = threadId;
      // Verify the launched thread's MCP surface: node_repl
      // must report disabled (or be absent) before any turn
      // starts. Paginate through every page and fail closed
      // on a response without the required data array —
      // missing or incomplete evidence is not proof of
      // absence.
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      const replStatuses: Array<{ runtimeStatus?: unknown }> = [];
      do {
        const page = (await this.rpc(internal, 'mcpServerStatus/list', {
          threadId,
          ...(cursor ? { cursor } : {}),
        })) as
          | { data?: Array<{ name?: unknown; runtimeStatus?: unknown }>; nextCursor?: unknown }
          | undefined;
        if (!Array.isArray(page?.data)) {
          throw new Error(
            'mcpServerStatus/list returned no data array; cannot verify node_repl state',
          );
        }
        for (const entry of page.data) {
          if (entry.name === 'node_repl') {
            replStatuses.push(entry);
          }
        }
        const next = page.nextCursor;
        if (next === undefined || next === null) {
          cursor = undefined;
        } else if (typeof next === 'string' && next.length > 0 && !seenCursors.has(next)) {
          seenCursors.add(next);
          cursor = next;
        } else {
          throw new Error(`mcpServerStatus/list returned invalid nextCursor ${String(next)}`);
        }
      } while (cursor);
      for (const replStatus of replStatuses) {
        if (replStatus.runtimeStatus !== 'disabled') {
          throw new Error(
            `node_repl is ${String(replStatus.runtimeStatus)} on the launched thread, not disabled`,
          );
        }
      }
      if (typeof threadResult?.thread?.sessionId === 'string') {
        internal.nativeSessionId = threadResult.thread.sessionId;
      }
      const turnResult = (await this.rpc(internal, 'turn/start', {
        threadId,
        input: [{ type: 'text', text: this.promptFor(request) }],
        cwd: internal.executionRoot ?? this.options.workspaceRoot,
        approvalPolicy: 'on-request',
        // Explicit per-turn read-only sandbox policy (schema:
        // ReadOnlySandboxPolicy, no write roots). 0.179.0 rejects
        // combining `permissions` with `sandboxPolicy`, so the
        // sandbox policy is the sole scope carrier.
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      })) as { turn?: { id?: unknown } } | undefined;
      // Only the turn/start response may establish the owned turn
      // identity; turn/started notifications never seed it.
      if (typeof turnResult?.turn?.id !== 'string') {
        throw new Error('Codex turn/start response did not establish an owned turn id');
      }
      internal.turnId = turnResult.turn.id;
      internal.launchValidated = true;
      // Replay frames that arrived before the response established
      // identity, so early lifecycle/output events are not lost.
      const held = internal.heldFrames ?? [];
      internal.heldFrames = undefined;
      for (const frame of held) {
        this.handleFrame(internal, frame.raw);
      }
      if (internal.ambiguous) {
        throw new Error(
          'Early lifecycle frame lost before identity validation; turn outcome ambiguous',
        );
      }
    } catch (err) {
      // Outcome unknown: mark uncertain, never leave a false
      // running state. Cleanup must be exception-safe: a failed
      // durable write must never leave the child open.
      try {
        if (this.intentStore) {
          this.intentStore.markUncertain(request.invocationId, attempt);
        }
      } catch {
        // best-effort only; the child is still closed below
      }
      internal.status = 'uncertain';
      internal.settled = true;
      try {
        internal.transport?.close();
      } catch {
        // transport close is best-effort on the error path
      }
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
    // Oversized frames are rejected by parseFrame before the held
    // path runs; still flag a lost lifecycle frame so the launch
    // fails ambiguous instead of running without terminal evidence.
    if (Buffer.byteLength(raw, 'utf8') > this.maxFrameBytes && !internal.launchValidated) {
      try {
        const sniffed = JSON.parse(raw) as { method?: unknown };
        if (
          typeof sniffed.method === 'string' &&
          (sniffed.method.startsWith('turn/') || sniffed.method.includes('requestApproval'))
        ) {
          internal.ambiguous = true;
        }
      } catch {
        // unparseable oversized frame: diagnostics only
      }
    }
    const frame = parseFrame(raw, this.diagnostics, this.maxFrameBytes);
    if (!frame) {
      return;
    }
    // Before the turn/start response establishes thread/turn
    // identity, hold non-response frames (bounded) instead of
    // dropping or mis-correlating them; the launch flushes them
    // once identity is validated.
    if (!internal.launchValidated && frame.kind !== 'response') {
      const held = internal.heldFrames ?? [];
      const bytes = Buffer.byteLength(raw, 'utf8');
      const heldBytes = held.reduce((sum, h) => sum + h.bytes, 0);
      if (held.length >= 256 || heldBytes + bytes > this.maxFrameBytes) {
        // Discarding a lifecycle frame (terminal / approval /
        // turn) loses outcome evidence: fail the launch as
        // ambiguous rather than settling from incomplete input.
        if (
          frame.method?.startsWith('turn/') ||
          frame.method?.includes('requestApproval') ||
          frame.method?.includes('/completed')
        ) {
          internal.ambiguous = true;
        }
        this.diagnostics.oversizedFrames += 1;
        return;
      }
      held.push({ raw, bytes });
      internal.heldFrames = held;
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
    const requestThreadId = stringParam(params, 'threadId');
    const requestTurnId = stringParam(params, 'turnId');
    const owned =
      internal.launchValidated === true &&
      typeof requestThreadId === 'string' &&
      requestThreadId === internal.threadId &&
      typeof requestTurnId === 'string' &&
      requestTurnId === internal.turnId &&
      (!this.intentStore ||
        this.intentStore.isCurrentAttempt(
          internal.request.invocationId,
          internal.attempt,
          this.intentStore.ownerId,
        ));
    if (!owned) {
      // Foreign or stale invocation: never record or decide.
      this.diagnostics.unknownServerRequests += 1;
      this.reply(internal, frame.id, {
        error: { code: -32601, message: 'Request does not belong to the current invocation' },
      });
      return;
    }
    switch (frame.method) {
      case 'mcpServer/elicitation/request': {
        // MCP tool execution is unavailable in the supported
        // role: the node_repl JS runtime cannot be confined
        // to the read grant at the filesystem boundary, so
        // every elicitation is denied without prompting.
        this.diagnostics.mcpElicitationsDenied += 1;
        this.reply(internal, frame.id, {
          error: { code: -32601, message: 'MCP elicitation from a disallowed server' },
        });
        return;
      }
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
        // CWD only: never carry native command content into host metadata.
        const rawTarget = stringParam(params, 'cwd');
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
            ...(action === 'shell' && params?.command !== undefined
              ? {
                  command: redactSecrets(
                    (Array.isArray(params.command)
                      ? params.command.filter((p): p is string => typeof p === 'string').join(' ')
                      : String(params.command)
                    ).slice(0, 512),
                  ),
                  createsFile: commandCreatesFile(params.command),
                }
              : {}),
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
        // Never seed identity from a notification: only the
        // turn/start response validates thread/turn correlation.
        if (
          !internal.launchValidated ||
          stringParam(params, 'threadId') !== internal.threadId ||
          (turnId !== undefined && turnId !== internal.turnId)
        ) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        this.pushEvent(internal, 'output', turnId ?? 'turn', {
          itemType: 'turn-started',
          turnId: turnId ?? null,
        });
        return;
      }
      case 'item/agentMessage/delta': {
        // Output must be bound to the owned thread/turn.
        if (
          stringParam(params, 'threadId') !== internal.threadId ||
          stringParam(params, 'turnId') !== internal.turnId
        ) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        const itemId = stringParam(params, 'itemId') ?? 'agentMessage';
        const delta = typeof params?.delta === 'string' ? params.delta : '';
        // Bounded accumulation, per-item AND aggregate: a flood
        // of deltas across many items cannot grow memory.
        if (delta.length === 0) {
          return;
        }
        // Admission limit applies only to NEW item ids: updates to
        // already-admitted drafts must not be dropped by the cap.
        if (!internal.agentMessageDrafts.has(itemId) && internal.agentMessageDrafts.size >= 64) {
          return;
        }
        const current = internal.agentMessageDrafts.get(itemId) ?? '';
        let aggregateBytes = 0;
        for (const draft of internal.agentMessageDrafts.values()) {
          aggregateBytes += Buffer.byteLength(draft, 'utf8');
        }
        const roomBytes = Math.max(
          0,
          Math.min(65_536 - Buffer.byteLength(current, 'utf8'), 262_144 - aggregateBytes),
        );
        if (roomBytes > 0) {
          internal.agentMessageDrafts.set(itemId, current + truncateUtf8(delta, roomBytes));
        }
        return;
      }
      case 'item/completed': {
        if (
          stringParam(params, 'threadId') !== internal.threadId ||
          stringParam(params, 'turnId') !== internal.turnId
        ) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        const item = recordParam(params, 'item');
        const itemId = item ? stringParam(item, 'id') : undefined;
        const itemType = item ? stringParam(item, 'type') : undefined;
        // Read boundary: the wire carries no read-root field, so
        // absolute paths named by an item must fall inside a
        // granted allowedReads root; an out-of-grant path makes
        // the turn ambiguous instead of completed.
        if (item) {
          const roots = internal.request.allowedReads.map((root) =>
            resolve(isAbsolute(root) ? root : resolve(this.options.workspaceRoot), root),
          );
          const scan = (value: unknown, depth: number): void => {
            if (depth > 2 || typeof value !== 'object' || value === null) {
              return;
            }
            for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
              if (
                typeof child === 'string' &&
                /^(path|filePath|filename|file_name|target)$/i.test(key) &&
                isAbsolute(child)
              ) {
                const abs = resolve(child);
                if (!roots.some((root) => abs === root || abs.startsWith(root + sep))) {
                  internal.ambiguous = true;
                }
              } else if (typeof child === 'object') {
                scan(child, depth + 1);
              }
            }
          };
          scan(item, 0);
        }
        if (itemType === 'agentMessage' && itemId && item) {
          const text =
            typeof item.text === 'string'
              ? item.text
              : (internal.agentMessageDrafts.get(itemId) ?? '');
          const redacted = redactFrameStream([text]);
          const currentBytes = Buffer.byteLength(internal.bufferedOutput.join(''), 'utf8');
          const nextBytes = Buffer.byteLength(redacted.join(''), 'utf8');
          if (currentBytes + nextBytes <= 262_144) {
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
        // Bind terminal evidence to the owned turn only: BOTH
        // IDs must be present and equal the owned thread/turn.
        if (
          internal.threadId === undefined ||
          internal.turnId === undefined ||
          turnId !== internal.turnId ||
          threadId !== internal.threadId
        ) {
          this.diagnostics.unknownMethods += 1;
          return;
        }
        if (turn) {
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
    // Frame loss at any point (including after start) means the
    // terminal evidence is incomplete: never publish a settled
    // outcome, keep the attempt open for reconciliation.
    if (internal.ambiguous) {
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
      // Carry descendant evidence on the uncertain row so
      // reconciliation can verify the whole owned tree.
      if (this.intentStore && internal.pid !== undefined) {
        const snapshot = await this.snapshotTreePids(internal.pid);
        if (snapshot !== null) {
          this.intentStore.recordDescendants(
            internal.request.invocationId,
            internal.attempt,
            snapshot,
            this.lastSnapshotRootCreationDate,
          );
        }
      }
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
    // Snapshot the owned tree before any termination so stop
    // proof can cover descendants, not just the parent PID.
    const snapshot = internal.pid !== undefined ? await this.snapshotTreePids(internal.pid) : [];
    if (snapshot === null) {
      internal.transport?.close();
      await internal.transport?.whenClosed?.();
      if (this.intentStore) {
        this.intentStore.markUncertain(internal.request.invocationId, internal.attempt);
      }
      internal.status = 'uncertain';
      internal.settled = true;
      throw new Error('Cancel outcome uncertain: process tree snapshot unavailable');
    }
    const treePids = snapshot;
    if (
      this.intentStore &&
      !this.intentStore.recordDescendants(
        internal.request.invocationId,
        internal.attempt,
        treePids,
        this.lastSnapshotRootCreationDate,
      )
    ) {
      internal.transport?.close();
      await internal.transport?.whenClosed?.();
      internal.status = 'uncertain';
      internal.settled = true;
      throw new Error('Cancel outcome uncertain: tree snapshot could not be persisted');
    }
    internal.transport?.closeStdin();
    const { timedOut } = await this.waitForExit(internal);
    const treeConfirmed = async (): Promise<boolean> => {
      if (this.lastSnapshotRootCreationDate !== undefined) {
        internal.transport?.setExpectedRootCreationDate?.(this.lastSnapshotRootCreationDate);
      }
      internal.transport?.close();
      const confirmed = await internal.transport?.whenClosed?.();
      if (confirmed !== true) {
        return false;
      }
      for (const pid of treePids.length > 0
        ? treePids
        : internal.pid !== undefined
          ? [internal.pid]
          : []) {
        if (!(await this.confirmTreeStopped(pid))) {
          return false;
        }
      }
      return true;
    };
    if (timedOut) {
      // No exit observed: terminate the owned tree (awaited) and
      // keep the outcome uncertain rather than recording stopped
      // on a possibly-still-running child.
      await treeConfirmed();
      if (this.intentStore) {
        this.intentStore.markUncertain(internal.request.invocationId, internal.attempt);
      }
      internal.status = 'uncertain';
      internal.settled = true;
      throw new Error('Cancel outcome uncertain: process did not exit');
    }
    // Exit of the direct child does not prove descendants
    // stopped: kill the tree, await confirmed termination, then
    // require a non-destructive stop proof before recording
    // stopped.
    if (!(await treeConfirmed())) {
      if (this.intentStore) {
        this.intentStore.markUncertain(internal.request.invocationId, internal.attempt);
      }
      internal.status = 'uncertain';
      internal.settled = true;
      throw new Error('Cancel outcome uncertain: process tree stop not confirmed');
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
  }

  /** Persist an owned-tree snapshot for an attempt (owner store). */
  recordTreeSnapshot(invocationId: string, attempt: number, pids: number[]): boolean {
    return this.intentStore?.recordDescendants(invocationId, attempt, pids) ?? false;
  }

  async reconcileUncertain(invocationId: string): Promise<boolean> {
    if (!this.intentStore) {
      return false;
    }
    // Durable ownership evidence: use the persisted pid for the
    // exact attempt (works from a fresh adapter), never an
    // in-memory map entry. A PID-less uncertain row cannot prove
    // the child is gone, so it stays open. Only a definitive
    // ESRCH proves death; EPERM or any other probe error means
    // termination is unproven, so keep it open.
    const rows = this.intentStore
      .listUnreconciledUncertain()
      .filter((r) => r.invocationId === invocationId);
    if (rows.length === 0) {
      return false;
    }
    const row = rows[0];
    if (row.pid === undefined) {
      return false;
    }
    try {
      process.kill(row.pid, 0);
      return false; // still alive
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
        return false;
      }
    }
    // Parent death alone does not prove the owned tree stopped,
    // and reconciliation must never kill by a possibly-reused
    // numeric PID: require a non-destructive stop proof (two
    // consecutive dead observations) before clearing the attempt.
    if (!(await this.confirmTreeStopped(row.pid))) {
      return false;
    }
    // When the cancel path snapshotted the owned tree, every
    // recorded descendant must also be definitively dead.
    if (row.descendantPids === undefined) {
      return false;
    }
    for (const pid of row.descendantPids) {
      if (!(await this.confirmTreeStopped(pid))) {
        return false;
      }
    }
    return this.intentStore.reconcile(invocationId, row.attempt);
  }

  /**
   * Non-destructive stop proof: the stored PID must be observed
   * definitively dead (ESRCH) twice in succession. Never kills:
   * a reused PID must not receive a destructive signal.
   */
  /** Snapshot owned-tree PIDs. Windows: PowerShell CIM parent
   * walk (tasklist /T is rejected on this host). Returns null
   * when the snapshot cannot be verified. */
  // (parser below, exported for unit testing)
  private async snapshotTreePids(rootPid: number): Promise<number[] | null> {
    if (this.options.snapshotTreePids) {
      return this.options.snapshotTreePids(rootPid);
    }
    if (process.platform !== 'win32') {
      return [rootPid];
    }
    try {
      const { execFile } = await import('node:child_process');
      const script = buildTreeSnapshotScript(rootPid);
      const out = await new Promise<string>((resolvePromise, rejectPromise) => {
        // Bound the spawn: PowerShell+CIM startup is ~0.4-1.3s locally
        // but unbounded under full-suite CPU contention, which used
        // to hang cancel past the test timeout. A timeout rejects
        // into the catch below and fails closed (null snapshot).
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { timeout: 3000, killSignal: 'SIGKILL' },
          (err, stdout) => (err ? rejectPromise(err) : resolvePromise(stdout)),
        );
      });
      const evidence = parseTreeSnapshotEvidence(out, rootPid);
      this.lastSnapshotRootCreationDate = evidence?.rootCreationDate;
      return evidence?.pids ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Non-destructive stop proof: the stored PID must be observed
   * definitively dead (ESRCH) twice in succession. Never kills:
   * a reused PID must not receive a destructive signal.
   */
  private async confirmTreeStopped(pid: number): Promise<boolean> {
    if (this.options.confirmTreeStopped) {
      return this.options.confirmTreeStopped(pid);
    }
    const dead = (): boolean => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ESRCH';
      }
    };
    if (!dead()) {
      return false;
    }
    await new Promise((r) => setTimeout(r, 50));
    return dead();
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
    // When both tables share one SQLite database, the ledger's own
    // BEGIN IMMEDIATE write transaction is the fence: it excludes
    // ownership transitions from other connections. A separate
    // publication fence would deadlock the ledger write.
    const sharesDatabase =
      this.intentStore !== undefined &&
      this.options.approvalStorePath !== undefined &&
      resolve(this.intentStore.canonicalTarget()) ===
        resolve(new FileCliApprovalStore(this.options.approvalStorePath).canonicalTarget());
    const releasePublication =
      this.intentStore && !sharesDatabase ? this.intentStore.beginPublication() : undefined;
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
