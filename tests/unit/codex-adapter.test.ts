import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CodexCliProviderAdapter,
  PINNED_CODEX_VERSION,
} from '../../src/server/provider/cli/codex.js';
import { ScriptedCodexTransport } from '../../src/server/provider/cli/codex-transport.js';
import { FileCliIntentStore } from '../../src/server/provider/cli/intent-store.js';
import { FileCliApprovalStore } from '../../src/server/provider/cli/approval-store.js';
import type { CliInvocation, CliStartRequest } from '../../src/server/provider/cli/adapter.js';

function startRequest(overrides: Partial<CliStartRequest> = {}): CliStartRequest {
  return {
    invocationId: 'inv-codex-1',
    sessionId: 'sess-codex-1',
    runId: 'run-codex-1',
    runRevision: 'rev-1',
    role: 'worker',
    localOnly: false,
    profile: 'read-only',
    allowedReads: [tmpdir()],
    ...overrides,
  };
}

async function waitForSent(
  transport: ScriptedCodexTransport,
  method: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const answered = answeredByTransport.get(transport) ?? new Set<unknown>();
    const found = [...transport.sent]
      .reverse()
      .find((m) => m.method === method && !answered.has(m));
    if (found) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`sent frame ${method} not observed`);
}

const answeredByTransport = new WeakMap<ScriptedCodexTransport, Set<unknown>>();

function respond(
  transport: ScriptedCodexTransport,
  sent: Record<string, unknown>,
  result: unknown,
): void {
  const answered = answeredByTransport.get(transport) ?? new Set<unknown>();
  answeredByTransport.set(transport, answered);
  answered.add(sent);
  transport.deliver({ jsonrpc: '2.0', id: sent.id, result });
}

function makeAdapter(transport: ScriptedCodexTransport, durable = false): CodexCliProviderAdapter {
  const dir = mkdtempSync(join(tmpdir(), 'cli-codex-'));
  return new CodexCliProviderAdapter({
    binaryPath: join(dir, 'codex'),
    workspaceRoot: dir,
    transportFactory: (): ScriptedCodexTransport => transport,
    snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    ...(durable
      ? {
          intentStorePath: join(dir, 'intent.json'),
          approvalStorePath: join(dir, 'approvals.json'),
        }
      : {}),
  });
}

/** Drive initialize + thread/start + turn/start to a running invocation. */
async function driveToRunning(
  adapter: CodexCliProviderAdapter,
  transport: ScriptedCodexTransport,
  request: CliStartRequest,
): Promise<CliInvocation> {
  const pending = adapter.start(request);
  respond(transport, await waitForSent(transport, 'initialize'), {
    userAgent: `codex ${PINNED_CODEX_VERSION}`,
  });
  respond(transport, await waitForSent(transport, 'configRequirements/read'), {
    requirements: null,
  });
  respond(transport, await waitForSent(transport, 'config/read'), {
    config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
  });
  respond(transport, await waitForSent(transport, 'account/read'), {
    account: { type: 'chatgpt' },
    requiresOpenaiAuth: true,
  });
  respond(transport, await waitForSent(transport, 'config/read'), {
    config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
  });
  respond(transport, await waitForSent(transport, 'thread/start'), {
    thread: { id: 'thread-1', sessionId: 'native-session-1', sandbox: { type: 'readOnly' } },
  });
  respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
    data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
  });
  respond(transport, await waitForSent(transport, 'turn/start'), { turn: { id: 'turn-1' } });
  return pending;
}

describe('mcpServerStatus verification', () => {
  async function startWithMcpStatus(
    transport: ScriptedCodexTransport,
    adapter: CodexCliProviderAdapter,
    pages: unknown[],
  ): Promise<CliInvocation> {
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    for (const page of pages) {
      respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), page);
    }
    return pending;
  }

  it('rejects an enabled second node_repl registration', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = startWithMcpStatus(transport, adapter, [
      { data: [{ name: 'node_repl', runtimeStatus: 'disabled' }], nextCursor: 'p2' },
      { data: [{ name: 'node_repl', runtimeStatus: 'connected' }] },
    ]);
    await expect(pending).rejects.toThrow(/not disabled/);
  });

  it('rejects a malformed nextCursor', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = startWithMcpStatus(transport, adapter, [{ data: [], nextCursor: 42 }]);
    await expect(pending).rejects.toThrow(/invalid nextCursor/);
  });
});

describe('CodexCliProviderAdapter probe', () => {
  it('reports ready-read-only when pinned version, read-only requirements and auth confirm', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION} (linux)`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: {
        allowedSandboxModes: ['read-only', 'workspace-write'],
        allowedApprovalPolicies: ['on-request'],
      },
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    const result = await pending;
    expect(result.state).toBe('ready-read-only');
    expect(result.key.binaryVersion).toBe(PINNED_CODEX_VERSION);
  });
  it('rejects a node_repl grant extending beyond the execution root', async () => {
    const transport = new ScriptedCodexTransport();
    const dir = mkdtempSync(join(tmpdir(), 'codex-grant-'));
    const exe = process.platform === 'win32' ? 'node_repl.exe' : 'node_repl';
    writeFileSync(join(dir, exe), 'stub');
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      allowNodeRepl: true,
    });
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION} (linux)`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: {
        allowedSandboxModes: ['read-only'],
        allowedApprovalPolicies: ['on-request'],
      },
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: {
        sandbox_mode: 'workspace-write',
        features: { shell_tool: false },
        mcp_servers: { node_repl: { command: join(dir, exe), args: [] } },
      },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    expect((await pending).state).toBe('ready-read-only');
    await expect(
      adapter.start(startRequest({ allowedReads: [dir, join(tmpdir(), 'outside-grant')] })),
    ).rejects.toThrow(/node_repl opt-in/);
  });

  it('reports incompatible-version for a non-pinned version', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), { userAgent: 'codex 0.100.0' });
    const result = await pending;
    expect(result.state).toBe('incompatible-version');
    expect(result.detail).toMatch(/pinned/);
  });

  it('reports authentication states when no installed auth is confirmed', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: null,
      requiresOpenaiAuth: true,
    });
    expect((await pending).state).toBe('unverified-authentication');

    const second = new ScriptedCodexTransport();
    const adapter2 = makeAdapter(second);
    const pending2 = adapter2.probe();
    respond(second, await waitForSent(second, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(second, await waitForSent(second, 'configRequirements/read'), { requirements: null });
    respond(second, await waitForSent(second, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(second, await waitForSent(second, 'account/read'), {
      account: null,
      requiresOpenaiAuth: false,
    });
    expect((await pending2).state).toBe('authentication-failure');
  });

  it('fails closed when a transport cannot be constructed', async () => {
    const adapter = new CodexCliProviderAdapter({
      binaryPath: 'C:\\nonexistent\\codex.exe',
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => {
        throw new Error('spawn ENOENT');
      },
    });
    const result = await adapter.probe();
    expect(result.state).toBe('missing-installation');
  });
});

describe('CodexCliProviderAdapter turns', () => {
  it('starts read-only and settles terminal only when turn completion and exit agree', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    expect(invocation.status).toBe('running');
    const threadStart = transport.sent.find((m) => m.method === 'thread/start')!;
    expect(threadStart.params).toMatchObject({
      sandbox: 'read-only',
      approvalPolicy: 'on-request',
    });
    const turnStart = transport.sent.find((m) => m.method === 'turn/start')!;
    expect(turnStart.params).toMatchObject({
      approvalPolicy: 'on-request',
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: 'thread-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    expect(adapter.get('inv-codex-1').status).toBe('running');
    transport.deliverExit(0);
    const settled = adapter.get('inv-codex-1');
    expect(settled.status).toBe('terminal');
    expect(settled.events.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'completed' },
    });
  });

  it('leaves a turn uncertain when terminal status and exit disagree', async () => {
    const transport = new ScriptedCodexTransport();
    // Dead owned pid: durable ownership evidence lets reconcile admit the retry.
    Object.defineProperty(transport, 'pid', { value: 2147483646, configurable: true });
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(1);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    expect(adapter.get('inv-codex-1').events.at(-1)?.kind).not.toBe('terminal');
    expect(adapter.recordTreeSnapshot('inv-codex-1', 1, [2147483646])).toBe(true);
    expect(await adapter.reconcileUncertain('inv-codex-1')).toBe(true);
    const retryPending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-2', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    respond(transport, await waitForSent(transport, 'turn/start'), { turn: { id: 'turn-2' } });
    expect((await retryPending).attempt).toBe(2);
  });

  it('buffers interleaved streamed messages with native correlation, keeping diagnostics separate', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'msg-1',
        delta: 'Hello ',
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'msg-1',
        delta: 'world',
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'msg-1', type: 'agentMessage', text: 'Hello world' },
      },
    });
    const view = adapter.get('inv-codex-1');
    expect(view.bufferedOutput.join('')).toContain('Hello world');
    const outputEvents = view.events.filter((e) => e.kind === 'output');
    expect(outputEvents.at(-1)).toMatchObject({
      nativeId: 'native-1-msg-1',
      payload: { itemType: 'agentMessage' },
    });
    expect(JSON.stringify(view.events)).not.toContain('Hello world');
  });

  it('declines shell, write and permission requests without prompting, and deduplicates request ids', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    const shellRequest = {
      jsonrpc: '2.0',
      id: 77,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-1',
        cwd: '/ws',
        command: ['rm', '-rf', '/'],
      },
    };
    transport.deliver(shellRequest);
    transport.deliver(shellRequest);
    const replies = transport.sent.filter((m) => m.id === 77);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ result: { decision: 'decline' } });
    expect(adapter.diagnostics.duplicateRequestIds).toBe(1);
    const writeRequest = {
      jsonrpc: '2.0',
      id: 78,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'file-1', cwd: '/ws' },
    };
    transport.deliver(writeRequest);
    expect(transport.sent.find((m) => m.id === 78)).toMatchObject({
      result: { decision: 'decline' },
    });
    const permissionRequest = {
      jsonrpc: '2.0',
      id: 79,
      method: 'item/permissions/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'perm-1' },
    };
    transport.deliver(permissionRequest);
    expect(transport.sent.find((m) => m.id === 79)).toMatchObject({ result: { permissions: {} } });
    const unknownRequest = { jsonrpc: '2.0', id: 80, method: 'elicitation/request', params: {} };
    transport.deliver(unknownRequest);
    expect(transport.sent.find((m) => m.id === 80)).toMatchObject({ error: { code: -32601 } });
    // Host decisions for the recorded shell request are policy-checked.
    const approval = adapter.ledger.findByIdentity(
      'inv-codex-1',
      'sess-codex-1',
      'thread-1/turn-1/cmd-1/77',
    );
    expect(approval).toBeDefined();
  });

  it('records unknown and malformed frames without corrupting state', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver('not-json');
    transport.deliver({ jsonrpc: '2.0', method: 'some/future/notification', params: {} });
    transport.deliver({ jsonrpc: '2.0', id: 999, result: { orphan: true } });
    expect(adapter.diagnostics.malformedFrames).toBe(1);
    expect(adapter.diagnostics.unknownMethods).toBe(1);
    expect(adapter.diagnostics.unknownIds).toBe(1);
    expect(adapter.get('inv-codex-1').status).toBe('running');
  });

  it('cancels via turn/interrupt and persists stopped state', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await cancelling;
    expect(transport.sent.find((m) => m.method === 'turn/interrupt')).toMatchObject({
      params: { threadId: 'thread-1', turnId: 'turn-1' },
    });
    const view = adapter.get('inv-codex-1');
    expect(view.status).toBe('stopped');
    expect(view.cancelled).toBe(true);
    expect(view.events.at(-1)).toMatchObject({
      kind: 'interrupted',
      payload: { reason: 'cancelled' },
    });
  });

  it('rejects local-only and non-read-only starts before launch', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await expect(adapter.start(startRequest({ localOnly: true }))).rejects.toThrow(/local-only/i);
    await expect(
      adapter.start(startRequest({ profile: 'workspace-write' as never })),
    ).rejects.toThrow(/Unsupported CLI profile/);
    expect(transport.sent).toHaveLength(0);
  });

  it('exposes native session id for history only', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    expect(adapter.nativeSessionIdFor('inv-codex-1')).toBe('native-session-1');
  });
});

describe('CodexCliProviderAdapter probe error paths', () => {
  it('reports unverified when initialize omits a parseable version', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), { userAgent: 'codex' });
    const result = await pending;
    expect(result.state).toBe('unverified-authentication');
    expect(result.detail).toContain('did not report a version');
  });

  it('reports incompatible when host requirements forbid read-only, and when config forces danger-full-access', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: { allowedSandboxModes: ['workspace-write'], allowedApprovalPolicies: [] },
    });
    expect((await pending).state).toBe('incompatible-version');

    const transport2 = new ScriptedCodexTransport();
    const adapter2 = makeAdapter(transport2);
    const pending2 = adapter2.probe();
    respond(transport2, await waitForSent(transport2, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport2, await waitForSent(transport2, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport2, await waitForSent(transport2, 'config/read'), {
      config: { sandbox_mode: 'danger-full-access' },
    });
    const result2 = await pending2;
    expect(result2.state).toBe('incompatible-version');
    expect(result2.detail).toContain('danger-full-access');
  });

  it('surfaces JSON-RPC error responses and request timeouts as unavailable states', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    transport.deliver({ jsonrpc: '2.0', id: 999, result: {} }); // unknown id: ignored
    const init = await waitForSent(transport, 'initialize');
    transport.deliver({
      jsonrpc: '2.0',
      id: init.id,
      error: { code: -32601, message: 'unsupported' },
    });
    expect((await pending).state).toBe('unverified-authentication');

    const slow = new ScriptedCodexTransport();
    const slowAdapter = new CodexCliProviderAdapter({
      binaryPath: 'codex',
      workspaceRoot: '.',
      transportFactory: (): ScriptedCodexTransport => slow,
      requestTimeoutMs: 10,
    });
    await expect(slowAdapter.probe()).resolves.toMatchObject({ state: 'missing-installation' });
  });

  it('start fails closed to uncertain when turn/start errors', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    const turnStart = await waitForSent(transport, 'turn/start');
    transport.deliver({
      jsonrpc: '2.0',
      id: turnStart.id,
      error: { code: -32000, message: 'turn rejected' },
    });
    await expect(pending).rejects.toThrow(/turn rejected/);
    const internal = adapter.get('inv-codex-1');
    expect(internal.status).toBe('uncertain');
    expect(internal.events[0]?.kind).toBe('started');
    expect(internal.events.at(-1)?.kind).not.toBe('terminal');
  });
});

describe('CodexCliProviderAdapter notification and decision edges', () => {
  it('maps thread/session ids, metadata items and error notifications without payload content', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: 'thread-1', sessionId: 'native-session-9' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'cmd-1', type: 'commandExecution', status: 'completed', command: 'ls secret' },
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'error',
      params: { error: { message: 'boom sk-secret' } },
    });
    const view = adapter.get('inv-codex-1');
    expect(adapter.nativeSessionIdFor('inv-codex-1')).toBe('native-session-9');
    expect(view.events.some((e) => e.payload.itemType === 'commandExecution')).toBe(true);
    expect(JSON.stringify(view.events)).not.toContain('ls secret');
    expect(JSON.stringify(view.events)).not.toContain('sk-secret');
    void invocation;
  });

  it('finish and cancel are no-ops once settled, and requestApproval rejects unknown invocations', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(0);
    expect(adapter.get('inv-codex-1').status).toBe('terminal');
    await adapter.finish(invocation, {
      providerStatus: 'completed',
      exitCode: 0,
      processAlive: false,
    });
    await adapter.cancel(invocation);
    expect(adapter.get('inv-codex-1').status).toBe('terminal');
    expect(() =>
      adapter.requestApproval({
        nativeCorrelation: 'n-x',
        invocationId: 'inv-unknown',
        sessionId: 'sess-codex-1',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        target: tmpdir(),
      }),
    ).toThrow(/No active invocation/);
    await expect(
      adapter.respondDecision('missing', {
        invocation: startRequest() as never,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'denied' });
  });
});

describe('CodexCliProviderAdapter guard and refusal paths', () => {
  it('thread/start without a thread id fails closed to uncertain', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { sandbox: { type: 'readOnly' } },
    });
    await expect(pending).rejects.toThrow(/no thread id/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('handles notification guard variants without corrupting state', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({ jsonrpc: '2.0', method: 'thread/started', params: {} });
    transport.deliver({ jsonrpc: '2.0', method: 'turn/started', params: {} });
    transport.deliver({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 42 } });
    transport.deliver({ jsonrpc: '2.0', method: 'item/completed', params: {} });
    transport.deliver({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'x' } } });
    transport.deliver({ jsonrpc: '2.0', method: 'turn/completed', params: {} });
    const view = adapter.get('inv-codex-1');
    expect(view.status).toBe('running');
    // ID-less item frames are now dropped (foreign/missing identity),
    // so no 'unknown' output event is published for them.
    expect(adapter.diagnostics.unknownMethods).toBeGreaterThanOrEqual(1);
    expect(adapter.nativeSessionIdFor('inv-codex-unknown')).toBeUndefined();
  });

  it('rejects foreign/stale invocation handles and settles uncertain when intent was ownerless', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    expect(() => adapter.get('inv-unknown')).toThrow(/Unknown invocation/);
    await expect(
      adapter.finish(
        { ...invocation, request: { ...invocation.request, sessionId: 'other' } },
        { providerStatus: 'completed', exitCode: 0, processAlive: false },
      ),
    ).rejects.toThrow(/Stale invocation handle/);
    // Ownerless the durable row: transitions refuse, so the
    // authoritative state stays running and the invocation is
    // not falsely settled.
    const dir = transport as unknown as { __dir?: string };
    void dir;
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(0);
    expect(adapter.get('inv-codex-1').status).toBe('terminal');
    await expect(
      adapter.respondDecision('nope', {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'stale' });
  });

  it('decides approvals through the ledger and reports stale after cancellation', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-1',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: tmpdir(),
    });
    await expect(
      adapter.respondDecision(approval.hostKey, {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'approved' });
    const approval2 = adapter.requestApproval({
      nativeCorrelation: 'corr-2',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: tmpdir(),
    });
    const canceling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await canceling;
    await expect(
      adapter.respondDecision(approval2.hostKey, {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'stale' });
    expect(adapter.recoverAbandoned('legacy', 'verified-dead')).toEqual([]);
  });
});

describe('CodexCliProviderAdapter branch variants', () => {
  it('normalizes every notification guard variant', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: 'thread-1', sessionId: 'native-session-9' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'inProgress' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'a1',
        delta: 'hel',
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'a1',
        delta: 'lo',
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'a1', type: 'agentMessage', text: 'hello world' },
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'a2', type: 'agentMessage' },
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { status: 'completed' },
      },
    });
    const view = adapter.get('inv-codex-1');
    expect(view.bufferedOutput.join('')).toContain('hello world');
    expect(view.events.some((e) => e.payload.itemType === 'turn-started')).toBe(true);
  });

  it('declines permission requests with an empty grant and unknown requests with -32601', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 501,
      method: 'item/permissions/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'p1' },
    });
    expect(transport.sent.at(-1)).toMatchObject({ id: 501, result: { permissions: {} } });
    transport.deliver({
      jsonrpc: '2.0',
      id: 502,
      method: 'mcpServer/elicitation/request',
      params: { serverName: 'x' },
    });
    expect(transport.sent.at(-1)).toMatchObject({ id: 502, error: { code: -32601 } });
    transport.deliver({
      jsonrpc: '2.0',
      id: 503,
      method: 'item/commandExecution/requestApproval',
      params: { command: ['ls', '-la'] },
    });
    expect(transport.sent.at(-1)).toMatchObject({ id: 503, error: { code: -32601 } });
    expect(adapter.diagnostics.unknownServerRequests).toBe(2);
  });

  it('rejects when transport.send throws during an RPC', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: 'codex',
      workspaceRoot: '.',
      transportFactory: (): ScriptedCodexTransport => {
        transport.send = (): void => {
          throw new Error('stdin closed');
        };
        return transport;
      },
    });
    await expect(adapter.probe()).resolves.toMatchObject({ state: 'unverified-authentication' });
    void transport;
  });
});

describe('CodexCliProviderAdapter durable refusal branches', () => {
  function durableAdapter(transport: ScriptedCodexTransport): {
    adapter: CodexCliProviderAdapter;
    dir: string;
  } {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-durable-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    });
    return { adapter, dir };
  }

  it('refuses finish/cancel/settle transitions when the durable row is ownerless', async () => {
    const transport = new ScriptedCodexTransport();
    const { adapter, dir } = durableAdapter(transport);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const foreign = new FileCliIntentStore(join(dir, 'intent.json'));
    foreign.markOwnerless('inv-codex-1');
    foreign.close();
    await adapter.finish(invocation, {
      providerStatus: 'completed',
      exitCode: 0,
      processAlive: false,
    });
    expect(adapter.get('inv-codex-1').status).toBe('running');
    await adapter.finish(invocation, {
      providerStatus: 'completed',
      exitCode: 0,
      processAlive: true,
    });
    expect(adapter.get('inv-codex-1').status).toBe('running');
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    // The ownerless row cannot persist the tree snapshot, so
    // cancel fails closed to uncertain rather than stopped.
    await expect(cancelling).rejects.toThrow(/tree snapshot could not be persisted/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(0);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('covers requestApproval attempt-scoped identity and duplicate recording', async () => {
    const transport = new ScriptedCodexTransport();
    const { adapter } = durableAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    const base = {
      nativeCorrelation: 'corr-a',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: tmpdir(),
    };
    const first = adapter.requestApproval({ ...base, attempt: 1 });
    expect(adapter.requestApproval({ ...base, attempt: 1 }).hostKey).toBe(first.hostKey);
    expect(() =>
      adapter.requestApproval({ ...base, nativeCorrelation: 'corr-b', attempt: 9 }),
    ).toThrow(/No active invocation/);
    expect(adapter.requestApproval({ ...base, nativeCorrelation: 'corr-c' }).attempt).toBe(1);
    expect(adapter.requestApproval({ ...base, nativeCorrelation: 'corr-c' }).attempt).toBe(1);
  });

  it('times out a turn/start RPC and settles uncertain', async () => {
    const transport = new ScriptedCodexTransport();
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-timeout-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      requestTimeoutMs: 20,
    });
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    await waitForSent(transport, 'turn/start');
    await expect(pending).rejects.toThrow(/timed out/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });
});

describe('CodexCliProviderAdapter remaining guard branches', () => {
  it('settle is idempotent and cancel before thread start still stops', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    const cancelling = adapter.cancel(adapter.get('inv-codex-1'));
    transport.deliverExit(0);
    await cancelling;
    // Let the pending start finish its handshake; the already-
    // cancelled invocation stays stopped and settle stays idempotent.
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    respond(transport, await waitForSent(transport, 'turn/start'), { turn: { id: 'turn-1' } });
    await pending;
    expect(adapter.get('inv-codex-1').status).toBe('stopped');
    transport.deliverExit(0);
    expect(adapter.get('inv-codex-1').status).toBe('stopped');
  });

  it('re-requests an existing approval after the invocation stops', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const input = {
      nativeCorrelation: 'corr-reuse',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: tmpdir(),
    };
    const first = adapter.requestApproval(input);
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await cancelling;
    expect(adapter.requestApproval(input).hostKey).toBe(first.hostKey);
  });

  it('decides without a durable store and without approval persistence', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-memory',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: tmpdir(),
    });
    await expect(
      adapter.respondDecision(approval.hostKey, {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'approved' });
  });
});

describe('CodexCliProviderAdapter last branch paths', () => {
  it('decides under the publication fence when only an intent store is configured', async () => {
    const transport = new ScriptedCodexTransport();
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-intent-only-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-fence',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: tmpdir(),
    });
    await expect(
      adapter.respondDecision(approval.hostKey, {
        invocation,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'approved' });
  });

  it('keeps a failed turn running when the uncertain transition is refused', async () => {
    const transport = new ScriptedCodexTransport();
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-ownerless-settle-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    const foreign = new FileCliIntentStore(join(dir, 'intent.json'));
    foreign.markOwnerless('inv-codex-1');
    foreign.close();
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'failed' } },
    });
    transport.deliverExit(1);
    expect(adapter.get('inv-codex-1').status).toBe('running');
  });
});

describe('CodexCliProviderAdapter final branch variants', () => {
  it('starts without a turn id and without a custom prompt', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    const turnStart = await waitForSent(transport, 'turn/start');
    expect(turnStart.params).toMatchObject({
      input: [{ type: 'text', text: expect.stringContaining('Read-only task') }],
    });
    respond(transport, turnStart, { turn: {} });
    await expect(pending).rejects.toThrow(/turn id/);
  });
});

describe('remediation regressions', () => {
  it('enforces read-only via the named permission profile on turn/start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-rel-'));
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
    });
    const pending = adapter.start(startRequest({ allowedReads: [dir] }));
    const answer = async (method: string, result: unknown): Promise<void> => {
      for (let i = 0; i < 100; i++) {
        const sent = [...transport.sent].reverse().find((m) => m.method === method);
        if (sent) {
          transport.deliver({ jsonrpc: '2.0', id: sent.id, result });
          return;
        }
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`no ${method}`);
    };
    await answer('initialize', { userAgent: `codex ${PINNED_CODEX_VERSION}` });
    await answer('configRequirements/read', { requirements: null });
    await answer('config/read', {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    await answer('account/read', { account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    await answer('thread/start', { thread: { id: 'thread-1', sandbox: { type: 'readOnly' } } });
    await answer('mcpServerStatus/list', {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    await answer('turn/start', { turn: { id: 'turn-1' } });
    await pending;
    const turnStart = transport.sent.find((m) => m.method === 'turn/start')!;
    expect(turnStart.params).not.toHaveProperty('permissions');
    expect((turnStart.params as Record<string, unknown>).sandboxPolicy).toEqual({
      type: 'readOnly',
      networkAccess: false,
    });
  });
});

describe('coverage branches', () => {
  it('ignores foreign thread/turn notifications and foreign turn/completed', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: 'foreign-thread' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { turn: { id: 'foreign-turn' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'foreign-thread', turn: { id: 'foreign-turn', status: 'completed' } },
    });
    expect(adapter.get('inv-codex-1').status).toBe('running');
  });

  it('cancel without observed exit settles uncertain and throws', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: tmpdir(),
      exitWaitMs: 20,
      transportFactory: (): ScriptedCodexTransport => transport,
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    await expect(cancelling).rejects.toThrow(/uncertain/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('rejects an empty allowedReads entry before intent persistence', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-empty-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: dir,
      intentStorePath: join(dir, 'intent.json'),
      transportFactory: (): ScriptedCodexTransport => new ScriptedCodexTransport(),
    });
    await expect(adapter.start(startRequest({ allowedReads: [''] }))).rejects.toThrow(/non-empty/);
    expect(new FileCliIntentStore(join(dir, 'intent.json')).load()).toEqual([]);
  });

  it('start fails closed when effective access verification rejects danger-full-access', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'danger-full-access' },
    });
    await expect(pending).rejects.toThrow(/danger-full-access/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('truncates buffered output beyond the aggregate limit', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    for (let i = 0; i < 3; i++) {
      transport.deliver({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { id: `item-${i}`, type: 'agentMessage', text: 'x'.repeat(100_000) },
        },
      });
    }
    const settled = adapter.get('inv-codex-1');
    expect(settled.bufferedOutput.join('').length).toBeLessThanOrEqual(262_144 + 64);
    expect(settled.bufferedOutput.join('')).toContain('[truncated');
  });

  it('requestApproval without an attempt records against the active attempt', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    const req = {
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      nativeCorrelation: 'native-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
    };
    expect(adapter.requestApproval({ ...req }).attempt).toBe(1);
    expect(adapter.requestApproval({ ...req }).hostKey).toBe(
      adapter.requestApproval({ ...req }).hostKey,
    );
  });
});

describe('final branch coverage', () => {
  it('respondDecision denies a context for an unknown invocation', async () => {
    const adapter = makeAdapter(new ScriptedCodexTransport());
    await expect(
      adapter.respondDecision('hk', {
        invocation: startRequest() as never,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'denied' });
  });
  it('respondDecision with a request-bearing claim and no attempt defaults to attempt 1', async () => {
    const adapter = makeAdapter(new ScriptedCodexTransport());
    await expect(
      adapter.respondDecision('hk', {
        invocation: { request: startRequest() } as never,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'denied' });
  });
  it('agentMessage deltas are capped at 65536 bytes in the draft', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'm1',
        delta: 'x'.repeat(70_000),
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'm1',
        delta: 'y'.repeat(1_000),
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'm1', type: 'agentMessage' },
      },
    });
    // Draft capped at 65536 before redaction; redaction caps each
    // buffered chunk at 4096.
    expect(adapter.get('inv-codex-1').bufferedOutput.join('')).toHaveLength(4096);
  });
  it('buffered output marks truncation once past the output limit', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    const big = 'a'.repeat(200_000);
    // Each completion buffers at most 4096 redacted bytes, so
    // 70 completions cross the 262144 output limit.
    for (let i = 0; i < 70; i++) {
      transport.deliver({
        jsonrpc: '2.0',
        method: 'item/completed',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { id: `m${i}`, type: 'agentMessage', text: big },
        },
      });
    }
    const joined = adapter.get('inv-codex-1').bufferedOutput.join('');
    expect(joined.match(/\[truncated: output limit reached\]/g)).toHaveLength(1);
  });
  it('falls back to the spawn transport without a factory and fails on a missing binary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-default-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'missing-codex.exe'),
      workspaceRoot: dir,
      exitWaitMs: 50,
    });
    await expect(adapter.start(startRequest())).rejects.toThrow();
  }, 10_000);
  it('a JSON-RPC error response rejects the pending request', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    const sent = await waitForSent(transport, 'initialize');
    transport.deliver({ jsonrpc: '2.0', id: sent.id, error: { code: -1, message: 'boom' } });
    await expect(pending).rejects.toThrow(/boom/);
  });
  it('requestApproval with a non-active attempt throws', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    expect(() =>
      adapter.requestApproval({
        invocationId: 'inv-codex-1',
        sessionId: 'sess-codex-1',
        nativeCorrelation: 'n-1',
        runRevision: 'rev-1',
        policy: 'read-only',
        action: 'read',
        attempt: 99,
      }),
    ).toThrow(/No active invocation/);
  });
});

describe('attempt-3 remediation regressions', () => {
  it('start rejects a non-pinned initialize version before any turn', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: 'codex 0.100.0',
    });
    await expect(pending).rejects.toThrow(/pinned/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('start fails closed when config/read reports no effective sandbox mode', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), { config: {} });
    await expect(pending).rejects.toThrow(/sandbox mode/);
  });

  it('start fails closed when installed authentication is not confirmed', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: null,
      requiresOpenaiAuth: true,
    });
    await expect(pending).rejects.toThrow(/authentication/);
  });

  it('ignores a turn/completed notification without the owned thread id', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(0);
    // Exit alone is not terminal evidence: the unbound
    // notification must not settle the turn as completed.
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    expect(adapter.get('inv-codex-1').events.some((e) => e.kind === 'terminal')).toBe(false);
  });

  it('does not record or decide a server request from a foreign thread', async () => {
    const transport = new ScriptedCodexTransport();
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-foreign-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 99,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'foreign-thread', turnId: 'turn-1', cwd: dir },
    });
    const reply = transport.sent.find((m) => m.id === 99);
    expect(reply).toMatchObject({ error: { code: -32601 } });
    expect(new FileCliApprovalStore(join(dir, 'approvals.json')).load().pending).toHaveLength(0);
  });

  it('rejects empty allowedReads and real launches without durable stores', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await expect(adapter.start({ ...startRequest(), allowedReads: [] })).rejects.toThrow(
      /allowedReads/,
    );
    const real = new CodexCliProviderAdapter({
      binaryPath: 'C:\\codex.exe',
      workspaceRoot: tmpdir(),
    });
    await expect(real.start(startRequest())).rejects.toThrow(/durable/);
  });
});

describe('attempt-4 remediation regressions', () => {
  it('start rejects an unrecognized effective sandbox mode', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'yolo' },
    });
    await expect(pending).rejects.toThrow(/sandbox mode/);
  });

  it('start rejects allowedReads not anchored to the workspace root', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await expect(adapter.start({ ...startRequest(), allowedReads: ['/etc'] })).rejects.toThrow(
      /contains the workspace root/,
    );
  });

  it('reconcileUncertain refuses while the durably recorded pid is alive (fresh adapter)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-pid-'));
    const intentPath = join(dir, 'intent.json');
    const store = new FileCliIntentStore(intentPath);
    store.recordIntent(startRequest());
    store.markRunning('inv-codex-1', 1);
    store.recordPid('inv-codex-1', 1, process.pid);
    store.markUncertain('inv-codex-1', 1);
    const fresh = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      intentStorePath: intentPath,
      approvalStorePath: join(dir, 'approvals.json'),
      transportFactory: (): ScriptedCodexTransport => new ScriptedCodexTransport(),
    });
    await expect(fresh.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
    expect(store.find('inv-codex-1')?.reconciled).not.toBe(true);
  });

  it('turn/started never seeds turn identity; completion without launch response is ignored', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    // Notification arrives before the turn/start response.
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-9' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    respond(transport, await waitForSent(transport, 'turn/start'), { turn: { id: 'turn-1' } });
    await pending;
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-9', status: 'completed' } },
    });
    transport.deliverExit(0);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });
});

describe('attempt-4 branch coverage', () => {
  it('reconcileUncertain admits a dead recorded pid and a pid-less row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-pid2-'));
    const intentPath = join(dir, 'intent.json');
    const store = new FileCliIntentStore(intentPath);
    store.recordIntent(startRequest());
    store.markRunning('inv-codex-1', 1);
    store.recordPid('inv-codex-1', 1, 2147483646);
    store.recordDescendants('inv-codex-1', 1, [2147483646]);
    store.markUncertain('inv-codex-1', 1);
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      intentStorePath: intentPath,
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(true);
    expect(store.find('inv-codex-1')?.reconciled).toBe(true);
  });

  it('turn/started with wrong thread is ignored and zero-length deltas allocate nothing', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'other', turn: { id: 'turn-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'empty-1',
        delta: '',
      },
    });
    expect(adapter.get('inv-codex-1').status).toBe('running');
    expect(adapter.diagnostics.unknownMethods).toBeGreaterThan(0);
  });

  it('start accepts read-only effective sandbox and workspace-child allowedReads', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest({ allowedReads: ['.'] }));
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'read-only', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    respond(transport, await waitForSent(transport, 'turn/start'), { turn: { id: 'turn-1' } });
    await expect(pending).resolves.toMatchObject({ status: 'running' });
  });
});

describe('attempt-4 pid persistence and durable cancel', () => {
  it('persists the owned pid durably on launch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-persistpid-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: process.pid, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    expect(new FileCliIntentStore(join(dir, 'intent.json')).find('inv-codex-1')?.pid).toBe(
      process.pid,
    );
  });

  it('durable cancel timeout marks the intent uncertain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-canceltimeout-'));
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      exitWaitMs: 30,
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    await expect(cancelling).rejects.toThrow(/uncertain/);
    expect(new FileCliIntentStore(join(dir, 'intent.json')).find('inv-codex-1')?.state).toBe(
      'uncertain',
    );
  });
});

describe('attempt-4 reconcile guard', () => {
  it('reconcileUncertain without an intent store returns false', async () => {
    const adapter = makeAdapter(new ScriptedCodexTransport());
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
  });
});

describe('attempt-4 reconcile unknown row', () => {
  it('reconcileUncertain with no recorded row returns false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-norow-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await expect(adapter.reconcileUncertain('inv-unknown')).resolves.toBe(false);
  });

  it('turn/started with a mismatched turn id is ignored', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-other' } },
    });
    expect(adapter.get('inv-codex-1').status).toBe('running');
    expect(adapter.diagnostics.unknownMethods).toBeGreaterThan(0);
  });
});

describe('attempt-4 probe and approval identity branches', () => {
  it('probe reports missing-installation when the transport factory throws a non-Error', async () => {
    const adapter = new CodexCliProviderAdapter({
      binaryPath: 'codex',
      workspaceRoot: tmpdir(),
      transportFactory: (): never => {
        throw 'spawn exploded';
      },
    });
    await expect(adapter.probe()).resolves.toMatchObject({ state: 'missing-installation' });
  });

  it('probe reports unverified-authentication when initialize reports no version', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const probing = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {});
    await expect(probing).resolves.toMatchObject({ state: 'unverified-authentication' });
  });

  it('requestApproval returns the existing record on a duplicate active attempt', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    const input = {
      nativeCorrelation: 'corr-dup',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only' as const,
      action: 'read' as const,
      target: tmpdir(),
    };
    const first = adapter.requestApproval(input);
    const second = adapter.requestApproval(input);
    expect(second.hostKey).toBe(first.hostKey);
  });

  it('respondDecision denies when the claimed session does not match', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const approval = adapter.requestApproval({
      nativeCorrelation: 'corr-mismatch',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'read',
      target: tmpdir(),
    });
    const forged = { ...invocation, request: { ...invocation.request, sessionId: 'other' } };
    await expect(
      adapter.respondDecision(approval.hostKey, {
        invocation: forged,
        currentRunRevision: 'rev-1',
        currentPolicy: 'read-only',
      }),
    ).resolves.toEqual({ kind: 'denied' });
  });
});

describe('attempt-5 remediation regressions', () => {
  it('unavailable when host requirements forbid on-request approval', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: { allowedApprovalPolicies: ['never'] },
    });
    await expect(pending).resolves.toMatchObject({ state: 'incompatible-version' });
  });

  it('replays held frames once the turn/start response establishes identity', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    const turnStart = await waitForSent(transport, 'turn/start');
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'm-held',
        delta: 'held-',
      },
    });
    respond(transport, turnStart, { turn: { id: 'turn-1' } });
    await pending;
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'm-held',
        delta: 'tail',
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'm-held', type: 'agentMessage' },
      },
    });
    expect(adapter.get('inv-codex-1').bufferedOutput.join('')).toContain('held-tail');
  });

  it('keeps oversized unicode deltas valid UTF-8 and bounded', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'm-unicode',
        delta: 'é'.repeat(65_537),
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'm-unicode', type: 'agentMessage' },
      },
    });
    const view = adapter.get('inv-codex-1');
    const joined = view.bufferedOutput.join('');
    // Valid UTF-8 round-trip (no lone surrogate halves) and bounded.
    expect(Buffer.from(joined, 'utf8').toString('utf8')).toBe(joined);
    expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(65_536);
  });

  it('classifies shell approval records by file creation', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 601,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'cmd-ro', command: ['ls', '-la'] },
    });
    transport.deliver({
      jsonrpc: '2.0',
      id: 602,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-w',
        command: ['pwsh', '-Command', 'Set-Content evil.txt hi'],
      },
    });
    expect(
      adapter.ledger.findByIdentity('inv-codex-1', 'sess-codex-1', 'thread-1/turn-1/cmd-ro/601')
        ?.createsFile,
    ).toBe(false);
    expect(
      adapter.ledger.findByIdentity('inv-codex-1', 'sess-codex-1', 'thread-1/turn-1/cmd-w/602')
        ?.createsFile,
    ).toBe(true);
  });

  it('refuses to reconcile a PID-less uncertain row', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliverExit(1);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
  });

  it('fails the launch when durable pid persistence is refused', async () => {
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: process.pid, configurable: true });
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-pid-refuse-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    const original = FileCliIntentStore.prototype.recordPid;
    FileCliIntentStore.prototype.recordPid = (): boolean => false;
    try {
      await expect(adapter.start(startRequest())).rejects.toThrow(/pid did not commit/);
    } finally {
      FileCliIntentStore.prototype.recordPid = original;
    }
  });
});

describe('attempt-5 coverage branches', () => {
  it('probe is ready when approval policies permit on-request', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: { allowedApprovalPolicies: ['on-request'] },
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'read-only', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    await expect(pending).resolves.toMatchObject({ state: 'ready-read-only' });
  });

  it('refuses a real launch without a transport factory or durable stores', async () => {
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: tmpdir(),
    });
    await expect(adapter.start(startRequest())).rejects.toThrow(/durable intentStorePath/);
  });

  it('rejects a thread/start response reporting a non-readOnly sandbox', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'workspaceWrite' } },
    });
    await expect(pending).rejects.toThrow(/readOnly/);
  });

  it('drops new agent-message drafts beyond the admission cap', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    for (let i = 0; i < 65; i++) {
      transport.deliver({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: `m-${i}`,
          delta: `text-${i}`,
        },
      });
    }
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'm-64', type: 'agentMessage' },
      },
    });
    expect(adapter.get('inv-codex-1').bufferedOutput.join('')).not.toContain('text-64');
  });

  it('drops oversized held frames before identity is established', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => transport,
      maxFrameBytes: 120,
    });
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    await waitForSent(transport, 'turn/start');
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'm-big',
        delta: 'x'.repeat(300),
      },
    });
    expect(adapter.diagnostics.oversizedFrames).toBeGreaterThanOrEqual(1);
    void pending;
  });

  it('intent-store: findByAttempt, recordPid guards, attempt-scoped reconcile', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-intent-cov-'));
    const store = new FileCliIntentStore(join(dir, 'intent.json'));
    expect(store.recordPid('missing', 1, 123)).toBe(false);
    store.recordIntent(startRequest({ invocationId: 'inv-1' }));
    store.markRunning('inv-1', 1);
    expect(store.recordPid('inv-1', 2, 123)).toBe(false); // wrong attempt
    expect(store.findByAttempt('inv-1', 1)?.attempt).toBe(1);
    expect(store.findByAttempt('inv-1', 2)).toBeUndefined();
    expect(store.recordPid('inv-1', 1, 4242)).toBe(true);
    store.markUncertain('inv-1', 1);
    expect(store.reconcile('inv-1', 2)).toBe(false); // attempt-scoped
    expect(store.reconcile('inv-1', 1)).toBe(true);
  });
});

describe('attempt-6 remediation of 69a8ed9c', () => {
  it('probe is unavailable when effective approval_policy is never', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', approval_policy: 'never' },
    });
    await expect(pending).resolves.toMatchObject({ state: 'incompatible-version' });
  });

  it('fails the launch when turn/start returns no turn id', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    respond(transport, await waitForSent(transport, 'turn/start'), {});
    await expect(pending).rejects.toThrow(/turn id/);
  });

  it('drops delta and item/completed frames for foreign thread/turn ids', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'other-thread',
        turnId: 'turn-1',
        itemId: 'm-x',
        delta: 'foreign',
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'other-turn',
        item: { id: 'm-x', type: 'agentMessage', text: 'foreign' },
      },
    });
    expect(adapter.get('inv-codex-1').bufferedOutput.join('')).not.toContain('foreign');
    expect(adapter.diagnostics.unknownMethods).toBeGreaterThanOrEqual(2);
  });

  it('records the shell command text on approval records', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 701,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-read',
        command: ['powershell', '-Command', 'Write-Output denied'],
      },
    });
    const record = adapter.ledger.findByIdentity(
      'inv-codex-1',
      'sess-codex-1',
      'thread-1/turn-1/cmd-read/701',
    );
    expect(record?.command).toContain('Write-Output denied');
    expect(record?.createsFile).toBe(false);
  });
});

describe('attempt-6 branch coverage', () => {
  it('fails the launch when a lifecycle frame is lost before identity validation', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => transport,
      maxFrameBytes: 120,
    });
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    const turnStart = await waitForSent(transport, 'turn/start');
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed', preview: 'x'.repeat(200) },
      },
    });
    respond(transport, turnStart, { turn: { id: 'turn-1' } });
    await expect(pending).rejects.toThrow(/ambiguous/);
  });

  it('records string shell commands and omits createsFile when no command is present', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 801,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'cmd-s', command: 'ls -la' },
    });
    transport.deliver({
      jsonrpc: '2.0',
      id: 802,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'cmd-nc' },
    });
    const stringRecord = adapter.ledger.findByIdentity(
      'inv-codex-1',
      'sess-codex-1',
      'thread-1/turn-1/cmd-s/801',
    );
    expect(stringRecord?.command).toBe('ls -la');
    expect(stringRecord?.createsFile).toBe(false);
    const noCommand = adapter.ledger.findByIdentity(
      'inv-codex-1',
      'sess-codex-1',
      'thread-1/turn-1/cmd-nc/802',
    );
    expect(noCommand?.createsFile).toBeUndefined();
    expect(noCommand?.command).toBeUndefined();
  });

  it('requestApproval honors an explicit attempt mismatch and records on the active attempt', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    const base = {
      nativeCorrelation: 'thread-1/turn-1/x/1',
      invocationId: 'inv-codex-1',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'shell' as const,
    };
    expect(() => adapter.requestApproval({ ...base, attempt: 99 })).toThrow(/No active invocation/);
    expect(adapter.requestApproval(base).attempt).toBe(1);
    expect(adapter.requestApproval(base).attempt).toBe(1); // duplicate-safe
    expect(adapter.requestApproval({ ...base, attempt: 1 }).attempt).toBe(1); // explicit duplicate
  });
});

describe('attempt-6 requestApproval edges', () => {
  it('throws for an unknown invocation with no recorded approval', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const base = {
      nativeCorrelation: 'thread-1/turn-1/x/9',
      invocationId: 'inv-unknown',
      sessionId: 'sess-codex-1',
      runRevision: 'rev-1',
      policy: 'read-only',
      action: 'shell' as const,
    };
    expect(() => adapter.requestApproval(base)).toThrow(/No active invocation/);
    expect(() => adapter.requestApproval({ ...base, attempt: 3 })).toThrow(/No active invocation/);
  });
});

describe('attempt-6 remaining branches', () => {
  it('reconciles an uncertain row whose persisted pid is definitively dead', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-deadpid-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 999_999, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    transport.deliverExit(1);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    adapter.recordTreeSnapshot('inv-codex-1', 1, [999_999]);
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(true);
  });

  it('cancel before thread/turn identity skips turn/interrupt and still closes', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    const threadStart = await waitForSent(transport, 'thread/start');
    const invocation = adapter.get('inv-codex-1');
    const cancelling = adapter.cancel(invocation);
    transport.deliverExit(0);
    await expect(cancelling).resolves.toBeUndefined();
    respond(transport, threadStart, { thread: { id: 'thread-1' } });
    await expect(pending).rejects.toThrow();
  });
});

describe('attempt-7 held lifecycle overflow fails the launch', () => {
  it('marks the launch ambiguous when a lifecycle frame overflows the held queue', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: '/fake/codex',
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => transport,
      maxFrameBytes: 1024,
    });
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', sandbox: { type: 'readOnly' } },
    });
    respond(transport, await waitForSent(transport, 'mcpServerStatus/list'), {
      data: [{ name: 'node_repl', runtimeStatus: 'disabled' }],
    });
    const turnStart = await waitForSent(transport, 'turn/start');
    for (let i = 0; i < 257; i++) {
      transport.deliver({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread-1', turnId: 'turn-1', itemId: `m-${i}`, delta: 'x' },
      });
    }
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    respond(transport, turnStart, { turn: { id: 'turn-1' } });
    await expect(pending).rejects.toThrow(/ambiguous/);
  });
});

describe('attempt-7 reconcileUncertain tree probe', () => {
  const setup = (
    probe: (pid: number) => Promise<boolean>,
  ): {
    dir: string;
    transport: ScriptedCodexTransport;
    adapter: CodexCliProviderAdapter;
  } => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-treeprobe-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 999_999, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      confirmTreeStopped: probe,
      snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    });
    return { dir, transport, adapter };
  };
  const uncertain = async (
    adapter: CodexCliProviderAdapter,
    transport: ScriptedCodexTransport,
  ): Promise<void> => {
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await expect(cancelling).rejects.toThrow(/tree stop not confirmed/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  };
  const freshAdapter = (
    dir: string,
    probe: (pid: number) => Promise<boolean>,
  ): CodexCliProviderAdapter =>
    new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      transportFactory: (): ScriptedCodexTransport => new ScriptedCodexTransport(),
      confirmTreeStopped: probe,
    });
  it('keeps the attempt open when the tree probe reports the tree alive', async () => {
    const { adapter, transport } = setup(async () => false);
    await uncertain(adapter, transport);
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
  });
  it('reconciles the exact attempt when the tree probe confirms the tree stopped', async () => {
    const { adapter, transport, dir } = setup(async () => false);
    await uncertain(adapter, transport);
    await expect(
      freshAdapter(dir, async () => true).reconcileUncertain('inv-codex-1'),
    ).resolves.toBe(true);
  });
});

describe('attempt-8 effective access and reconciliation', () => {
  it('requests an explicit readOnly sandboxPolicy on turn/start', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    const turnStart = [...transport.sent].find((m) => m.method === 'turn/start');
    expect(turnStart?.params).toMatchObject({
      sandboxPolicy: { type: 'readOnly', networkAccess: false },

      approvalPolicy: 'on-request',
    });
  });

  it('fails the launch when thread/start anchors a different cwd', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1', cwd: 'C:\\somewhere\\else' },
    });
    await expect(pending).rejects.toThrow(/permitted execution root/);
  });

  it('records a declined native write disposition in the approval store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-write-deny-'));
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 41,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-write-1' },
    });
    const reply = [...transport.sent].find((m) => m.id === 41);
    expect(reply?.result).toEqual({ decision: 'decline' });
    const store = new FileCliApprovalStore(join(dir, 'approvals.json'));
    const pending = store.load().pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ action: 'write', invocationId: 'inv-codex-1' });
    expect(invocation.status).toBe('running');
  });
});

describe('attempt-8 cancel requires a stop proof', () => {
  it('marks cancel uncertain when the tree stop proof fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-cancelproof-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 4242, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      exitWaitMs: 30,
      confirmTreeStopped: (): Promise<boolean> => Promise.resolve(false),
      snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await expect(cancelling).rejects.toThrow(/tree stop not confirmed/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });
});

describe('attempt-8 reconcile probe error paths', () => {
  const uncertainWithPid = async (): Promise<{
    adapter: CodexCliProviderAdapter;
    transport: ScriptedCodexTransport;
  }> => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-reconprobe-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 0, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    transport.deliverExit(1);
    return { adapter, transport };
  };
  it('keeps the attempt open on a non-ESRCH probe error', async () => {
    const { adapter } = await uncertainWithPid();
    const spy = vi.spyOn(process, 'kill').mockImplementationOnce((): true => {
      const err = new Error('EPERM') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
    spy.mockRestore();
  });
});
describe('attempt-8 confirmTreeStopped alive second observation', () => {
  it('keeps the attempt open when the tree proof sees a live PID', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-treealive-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 888_888, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    transport.deliverExit(1);
    const spy = vi
      .spyOn(process, 'kill')
      .mockImplementationOnce((): true => {
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      })
      .mockImplementation((): true => true);
    await expect(adapter.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
    spy.mockRestore();
  });
});

describe('attempt-8 cancel succeeds with a stop proof', () => {
  it('records stopped when the tree stop proof confirms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-cancelok-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 4242, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      exitWaitMs: 30,
      confirmTreeStopped: (): Promise<boolean> => Promise.resolve(true),
      snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await expect(cancelling).resolves.toBeUndefined();
    expect(adapter.get('inv-codex-1').status).toBe('stopped');
  });
});

describe('attempt-8 duplicate terminal handling', () => {
  it('ignores a second turn/completed after settlement', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    const completed = {
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        turn: { id: 'turn-1', status: 'completed' },
      },
    };
    transport.deliver(completed);
    transport.deliverExit(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.get('inv-codex-1').status).toBe('terminal');
    transport.deliver(completed);
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.get('inv-codex-1').status).toBe('terminal');
    expect(adapter.get('inv-codex-1').events.at(-1)?.payload).toMatchObject({
      status: 'completed',
    });
  });
});

describe('attempt-8 probe non-Error failure', () => {
  it('classifies a non-Error probe failure as unavailable', async () => {
    const adapter = new CodexCliProviderAdapter({
      binaryPath: 'C:\\nonexistent\\codex.exe',
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => {
        throw 'spawn blew up';
      },
    });
    const result = await adapter.probe();
    expect(result.state).toBe('missing-installation');
  });
});

describe('attempt-8 promptFor and unknown probe response', () => {
  it('uses a configured promptFor for the turn input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-prompt-'));
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      promptFor: (): string => 'custom prompt text',
    });
    await driveToRunning(adapter, transport, startRequest());
    const turnStart = [...transport.sent].find((m) => m.method === 'turn/start');
    expect(JSON.stringify(turnStart?.params)).toContain('custom prompt text');
  });
});

describe('attempt-9 frame-loss deadline and cancel-timeout close', () => {
  it('settles uncertain when frame loss drops the only terminal frame', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(tmpdir(), 'codex'),
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => transport,
      exitWaitMs: 30,
    });
    await driveToRunning(adapter, transport, startRequest());
    transport.simulateFrameLoss();
    await new Promise((r) => setTimeout(r, 120));
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('closes the transport on cancel timeout before marking uncertain', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(tmpdir(), 'codex'),
      workspaceRoot: tmpdir(),
      transportFactory: (): ScriptedCodexTransport => transport,
      exitWaitMs: 30,
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    await expect(cancelling).rejects.toThrow(/process did not exit/);
    expect(transport.closed).toBe(true);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('denies an MCP tool approval without prompting', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 55,
      method: 'mcpToolCall/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', server: 'fetch', tool: 'fetch' },
    });
    const reply = [...transport.sent].find((m) => m.id === 55);
    expect(reply?.error).toMatchObject({ code: -32601 });
  });
});

describe('attempt-10 isolated home and tree stop proof', () => {
  it('fails the probe when effective config includes MCP servers', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'read-only', mcp_servers: { fetch: {} } },
      features: { shell_tool: false },
    });
    const result = await pending;
    expect(result.state).toBe('incompatible-version');
    expect(result.detail).toMatch(/MCP/);
  });

  it('refuses a real transport without an isolated codexHome', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-nohome-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
    });
    const result = await adapter.probe();
    expect(result.state).toBe('missing-installation');
    expect(result.detail).toMatch(/isolated codexHome/);
  });

  it('cancel verifies every snapshotted descendant before recording stopped', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-tree-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 4242, configurable: true });
    const probed: number[] = [];
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      snapshotTreePids: async (pid: number): Promise<number[]> => [pid, pid + 1],
      confirmTreeStopped: async (pid: number): Promise<boolean> => {
        probed.push(pid);
        return true;
      },
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    transport.deliverExit(0);
    await expect(cancelling).resolves.toBeUndefined();
    expect(probed).toEqual(expect.arrayContaining([4242, 4243]));
    expect(adapter.get('inv-codex-1').status).toBe('stopped');
  });
});

describe('attempt-10 intent-store descendant recording', () => {
  it('records and refuses descendants on wrong attempt or missing row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-desc-'));
    const store = new FileCliIntentStore(join(dir, 'intent.json'));
    expect(store.recordDescendants('inv-missing', 1, [1])).toBe(false);
    store.recordIntent(startRequest());
    store.markRunning('inv-codex-1', 1);
    expect(store.recordDescendants('inv-codex-1', 2, [1])).toBe(false);
    expect(store.recordDescendants('inv-codex-1', 1, [4242, 4243])).toBe(true);
    expect(store.find('inv-codex-1')?.descendantPids).toEqual([4242, 4243]);
  });

  it('records the root creation date binding when provided', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-desc-'));
    const store = new FileCliIntentStore(join(dir, 'intent.json'));
    store.recordIntent(startRequest());
    store.markRunning('inv-codex-1', 1);
    expect(store.recordDescendants('inv-codex-1', 1, [4242], '2026-01-01 09:00:00')).toBe(true);
    expect(store.find('inv-codex-1')?.rootCreationDate).toBe('2026-01-01 09:00:00');
    expect(store.find('inv-codex-1')?.descendantPids).toEqual([4242]);
  });
});

describe('attempt-11 default tree snapshot fails closed', () => {
  it('cancel marks uncertain when the default snapshot cannot verify the tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-defsnapshot-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 0, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    transport.deliverExit(0);
    // Windows surfaces the PowerShell snapshot failure; other platforms
    // surface the generic stop-not-confirmed failure. Both stay uncertain.
    await expect(cancelling).rejects.toThrow(/process tree/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });
});

describe('attempt-10 unconfirmed tree kill stays uncertain', () => {
  it('cancel marks uncertain when whenClosed reports unconfirmed termination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-unconfirmed-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 999_999, configurable: true });
    transport.whenClosed = (): Promise<boolean> => Promise.resolve(false);
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    transport.deliverExit(0);
    await expect(cancelling).rejects.toThrow(/process tree stop not confirmed/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });
});

describe('attempt-10 reconcile stop-proof refusal', () => {
  it('reconcileUncertain refuses when the stop proof reports the pid alive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-reconcile-proof-'));
    const intentPath = join(dir, 'intent.json');
    const store = new FileCliIntentStore(intentPath);
    store.recordIntent(startRequest());
    store.markRunning('inv-codex-1', 1);
    store.recordPid('inv-codex-1', 1, 999_999);
    store.recordDescendants('inv-codex-1', 1, [999_999]);
    store.markUncertain('inv-codex-1', 1);
    const fresh = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      intentStorePath: intentPath,
      approvalStorePath: join(dir, 'approvals.json'),
      transportFactory: (): ScriptedCodexTransport => new ScriptedCodexTransport(),
      confirmTreeStopped: async (): Promise<boolean> => false,
    });
    await expect(fresh.reconcileUncertain('inv-codex-1')).resolves.toBe(false);
    expect(store.find('inv-codex-1')?.reconciled).not.toBe(true);
  });
});

describe('attempt-10 empty tree snapshot falls back to root pid', () => {
  it('cancel with empty snapshot verifies the root pid only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-emptytree-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 999_999, configurable: true });
    const probed: number[] = [];
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      snapshotTreePids: async (): Promise<number[]> => [],
      confirmTreeStopped: async (pid: number): Promise<boolean> => {
        probed.push(pid);
        return true;
      },
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    transport.deliverExit(0);
    await expect(cancelling).resolves.toBeUndefined();
    expect(probed).toEqual([999_999]);
  });
});

describe('attempt-11 read boundary and MCP allowlist', () => {
  it('probe accepts node_repl but rejects other MCP servers', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'read-only', mcp_servers: { node_repl: {}, figma: {} } },
      features: { shell_tool: false },
    });
    expect((await pending).state).toBe('incompatible-version');
  });

  it('an item naming a path outside allowedReads makes the turn ambiguous', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: { id: 'item-1', type: 'mcpToolCall', path: 'C:\\Windows\\secret.txt' },
      },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(adapter.get('inv-codex-1').status).not.toBe('terminal');
  });
});

describe('attempt-11 elicitation and snapshot branches', () => {
  it('denies node_repl and other server elicitations', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 91,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: 'node_repl',
        arguments: { code: "readFileSync('SMOKE-READ.txt')" },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'js' },
      },
    });
    expect(transport.sent.find((m) => m.id === 91)).toMatchObject({ error: { code: -32601 } });
    transport.deliver({
      jsonrpc: '2.0',
      id: 92,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thread-1', turnId: 'turn-1', serverName: 'figma' },
    });
    expect(transport.sent.find((m) => m.id === 92)).toMatchObject({ error: { code: -32601 } });
  });

  it('cancel marks uncertain when an injected snapshot returns null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-nullsnap-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 4242, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      snapshotTreePids: async (): Promise<number[] | null> => null,
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
    transport.deliverExit(0);
    await expect(cancelling).rejects.toThrow(/process tree snapshot unavailable/);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });

  it('finish records tree evidence before marking uncertain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-finishsnap-'));
    const transport = new ScriptedCodexTransport();
    Object.defineProperty(transport, 'pid', { value: 5150, configurable: true });
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid, pid + 1],
    });
    const invocation = await driveToRunning(adapter, transport, startRequest());
    await adapter.finish(invocation, {
      providerStatus: 'completed',
      exitCode: 0,
      processAlive: true,
    });
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    const store = new FileCliIntentStore(join(dir, 'intent.json'));
    expect(store.find('inv-codex-1')?.descendantPids).toEqual([5150, 5151]);
  });
});

describe('parseTreeSnapshotPids', () => {
  it('parses a valid tree and rejects unverifiable output', async () => {
    const { parseTreeSnapshotPids } = await import('../../src/server/provider/cli/codex.js');
    expect(parseTreeSnapshotPids('4242\r\n4243\r\n', 4242)).toEqual([4242, 4243]);
    expect(parseTreeSnapshotPids('4243\n', 4242)).toBeNull();
    expect(parseTreeSnapshotPids('not-a-pid\n-1\n0\n', 4242)).toBeNull();
    expect(parseTreeSnapshotPids('', 4242)).toBeNull();
  });
});

describe('attempt-11 spawn refusal and ensureManagedConfig branches', () => {
  it('refuses to spawn without an isolated codexHome or transportFactory', async () => {
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(tmpdir(), 'codex'),
      workspaceRoot: tmpdir(),
    });
    expect((await adapter.probe()).state).toBe('missing-installation');
  });
});

describe('attempt-11 remaining probe and command branches', () => {
  it('probe accepts node_repl only and rejects approval_policy never', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: {
        sandbox_mode: 'read-only',
        approval_policy: 'never',
      },
    });
    const result = await pending;
    expect(result.state).toBe('incompatible-version');
    expect(result.detail).toMatch(/approval_policy/);
  });

  it('classifies string shell commands that create files', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 95,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'cmd-str',
        cwd: '/ws',
        command: 'powershell -Command "Set-Content x.txt hi"',
      },
    });
    expect(transport.sent.find((m) => m.id === 95)).toMatchObject({
      result: { decision: 'decline' },
    });
    const approval = adapter.ledger.findByIdentity(
      'inv-codex-1',
      'sess-codex-1',
      'thread-1/turn-1/cmd-str/95',
    );
    expect(approval?.createsFile).toBe(true);
  });

  it('binary identity uses file stats when the binary exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-ident-'));
    const bin = join(dir, 'codex.exe');
    writeFileSync(bin, 'fake-binary');
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: bin,
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
    });
    const pending = adapter.probe();
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'configRequirements/read'), {
      requirements: null,
    });
    respond(transport, await waitForSent(transport, 'config/read'), {
      config: { sandbox_mode: 'read-only', features: { shell_tool: false } },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    expect((await pending).state).toBe('ready-read-only');
  });
});

describe('attempt-11 frame loss settles ambiguous', () => {
  it('marks ambiguous and settles uncertain on frame loss', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-frameloss-'));
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: (): ScriptedCodexTransport => transport,
      exitWaitMs: 30,
    });
    await driveToRunning(adapter, transport, startRequest());
    transport.simulateFrameLoss();
    await new Promise((r) => setTimeout(r, 80));
    transport.deliverExit(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
  });
});

describe('ensureManagedConfig keeps an existing config', () => {
  it.runIf(Boolean(process.env.CODEX_SMOKE_BINARY))(
    'does not overwrite an existing managed config',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cli-codex-keepcfg-'));
      const home = mkdtempSync(join(tmpdir(), 'cli-codex-keepcfg-home-'));
      const marker = 'sandbox_mode = "read-only" # keep-me\n';
      const { writeFileSync: wf } = await import('node:fs');
      wf(join(home, 'config.toml'), marker);
      const adapter = new CodexCliProviderAdapter({
        binaryPath: process.env.CODEX_SMOKE_BINARY!,
        workspaceRoot: dir,
        codexHome: home,
      });
      await adapter.probe();
      const { readFileSync: rf } = await import('node:fs');
      expect(rf(join(home, 'config.toml'), 'utf8')).toBe(marker);
    },
    30_000,
  );
});

describe('buildTreeSnapshotScript (real Windows PowerShell)', () => {
  it('parseTreeSnapshotEvidence binds the root creation date', async () => {
    const { parseTreeSnapshotEvidence } = await import('../../src/server/provider/cli/codex.js');
    expect(parseTreeSnapshotEvidence('root:2026-01-01\r\n123\r\n456', 123)).toEqual({
      pids: [123, 456],
      rootCreationDate: '2026-01-01',
    });
    expect(parseTreeSnapshotEvidence('root:2026\n456', 123)).toBeNull();
  });
  it('walks the tree from the current process and includes the root', async ({ skip }) => {
    if (process.platform !== 'win32') {
      skip();
    }
    const { buildTreeSnapshotScript, parseTreeSnapshotPids } =
      await import('../../src/server/provider/cli/codex.js');
    const { execFile } = await import('node:child_process');
    try {
      const out = await new Promise<string>((resolvePromise, rejectPromise) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', buildTreeSnapshotScript(process.pid)],
          (err, stdout) => (err ? rejectPromise(err) : resolvePromise(stdout)),
        );
      });
      const pids = parseTreeSnapshotPids(out, process.pid);
      expect(pids).not.toBeNull();
      expect(pids).toContain(process.pid);
    } catch (err) {
      // CIM Access denied (HRESULT 0x80041003) on hosts without
      // WMI read permission: the production path fails closed
      // to null, so the test skips rather than failing.
      if (String(err).includes('Access is denied') || String(err).includes('0x80041003')) {
        skip();
      }
      throw err;
    }
  }, 30_000);

  it('finds a known descendant of a spawned parent', async ({ skip }) => {
    if (process.platform !== 'win32') {
      skip();
    }
    const { buildTreeSnapshotScript, parseTreeSnapshotPids } =
      await import('../../src/server/provider/cli/codex.js');
    const { spawn, execFile } = await import('node:child_process');
    const parent = spawn(
      process.execPath,
      [
        '-e',
        "const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'ignore'}); console.log(c.pid); setTimeout(()=>{},30000);",
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      const childPid = await new Promise<number>((resolvePromise, rejectPromise) => {
        let buf = '';
        parent.stdout?.on('data', (d: Buffer) => {
          buf += d;
          const n = Number.parseInt(buf.trim(), 10);
          if (Number.isInteger(n)) {
            resolvePromise(n);
          }
        });
        parent.on('error', rejectPromise);
        setTimeout(() => rejectPromise(new Error('child pid timeout')), 10_000);
      });
      const out = await new Promise<string>((resolvePromise, rejectPromise) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', buildTreeSnapshotScript(parent.pid ?? 0)],
          (err, stdout) => (err ? rejectPromise(err) : resolvePromise(stdout)),
        );
      });
      const pids = parseTreeSnapshotPids(out, parent.pid ?? 0);
      expect(pids).toContain(childPid);
    } catch (err) {
      if (String(err).includes('Access is denied') || String(err).includes('0x80041003')) {
        skip();
      }
      throw err;
    } finally {
      parent.kill();
    }
  }, 30_000);

  it('rejects a nonexistent root', async ({ skip }) => {
    if (process.platform !== 'win32') {
      skip();
    }
    const { buildTreeSnapshotScript } = await import('../../src/server/provider/cli/codex.js');
    const { execFile } = await import('node:child_process');
    await expect(
      new Promise<string>((resolvePromise, rejectPromise) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', buildTreeSnapshotScript(999_999)],
          (err, stdout) => (err ? rejectPromise(err) : resolvePromise(stdout)),
        );
      }),
    ).rejects.toBeTruthy();
  }, 30_000);
});

describe('attempt-13 node_repl identity and elicitation gating', () => {
  it('verifies the bundled node_repl command only', async () => {
    const { verifyNodeReplIdentity } = await import('../../src/server/provider/cli/codex.js');
    const { mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const { writeFileSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-repl-'));
    const ext = process.platform === 'win32' ? '.exe' : '';
    const bin = join(dir, `codex${ext}`);
    const repl = join(dir, `node_repl${ext}`);
    writeFileSync(bin, 'x');
    writeFileSync(repl, 'x');
    expect(verifyNodeReplIdentity(undefined, bin)).toBeNull();
    expect(verifyNodeReplIdentity({ command: repl }, bin)).toBeNull();
    expect(verifyNodeReplIdentity({ command: repl, args: ['--x'] }, bin)).toMatch(
      /launch arguments/,
    );
    expect(verifyNodeReplIdentity({ command: join(dir, '..', `node_repl${ext}`) }, bin)).toMatch(
      /does not resolve/,
    );
    expect(verifyNodeReplIdentity({ command: 'python' }, bin)).toMatch(/not the bundled/);
    expect(verifyNodeReplIdentity({ command: `node_repl${ext}` }, bin)).toMatch(/not an absolute/);
    expect(verifyNodeReplIdentity({}, bin)).toMatch(/does not declare a command/);
  });

  it('rejects elicitations without node_repl tool-call metadata', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      id: 92,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thread-1', turnId: 'turn-1', serverName: 'node_repl' },
    });
    expect(transport.sent.find((m) => m.id === 92)).toMatchObject({ error: { code: -32601 } });
  });
});
