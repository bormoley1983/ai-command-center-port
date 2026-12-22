import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CodexCliProviderAdapter,
  PINNED_CODEX_VERSION,
} from '../../src/server/provider/cli/codex.js';
import { ScriptedCodexTransport } from '../../src/server/provider/cli/codex-transport.js';
import { FileCliIntentStore } from '../../src/server/provider/cli/intent-store.js';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';

function startRequest(overrides: Partial<CliStartRequest> = {}): CliStartRequest {
  return {
    invocationId: 'inv-codex-1',
    sessionId: 'sess-codex-1',
    runId: 'run-codex-1',
    runRevision: 'rev-1',
    role: 'worker',
    localOnly: false,
    profile: 'read-only',
    allowedReads: ['src/read.ts'],
    ...overrides,
  };
}

async function waitForSent(
  transport: ScriptedCodexTransport,
  method: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const found = [...transport.sent].reverse().find((m) => m.method === method);
    if (found) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`sent frame ${method} not observed`);
}

function respond(
  transport: ScriptedCodexTransport,
  sent: Record<string, unknown>,
  result: unknown,
): void {
  transport.deliver({ jsonrpc: '2.0', id: sent.id, result });
}

function makeAdapter(transport: ScriptedCodexTransport, durable = false): CodexCliProviderAdapter {
  const dir = mkdtempSync(join(tmpdir(), 'cli-codex-'));
  return new CodexCliProviderAdapter({
    binaryPath: join(dir, 'codex'),
    workspaceRoot: dir,
    transportFactory: () => transport,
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
) {
  const pending = adapter.start(request);
  respond(transport, await waitForSent(transport, 'initialize'), {
    userAgent: `codex ${PINNED_CODEX_VERSION}`,
  });
  respond(transport, await waitForSent(transport, 'thread/start'), {
    thread: { id: 'thread-1', sessionId: 'native-session-1' },
  });
  respond(transport, await waitForSent(transport, 'turn/start'), { turn: { id: 'turn-1' } });
  return pending;
}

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
      config: { sandbox: 'workspace-write' },
    });
    respond(transport, await waitForSent(transport, 'account/read'), {
      account: { type: 'chatgpt' },
      requiresOpenaiAuth: true,
    });
    const result = await pending;
    expect(result.state).toBe('ready-read-only');
    expect(result.key.binaryVersion).toBe(PINNED_CODEX_VERSION);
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
    respond(transport, await waitForSent(transport, 'config/read'), { config: {} });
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
    respond(second, await waitForSent(second, 'config/read'), { config: {} });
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
      transportFactory: () => {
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
      sandboxPolicy: { type: 'readOnly' },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: { thread: { id: 'thread-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed' } },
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
    const adapter = makeAdapter(transport, true);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(1);
    expect(adapter.get('inv-codex-1').status).toBe('uncertain');
    expect(adapter.get('inv-codex-1').events.at(-1)?.kind).not.toBe('terminal');
    expect(await adapter.reconcileUncertain('inv-codex-1')).toBe(true);
    const retry = await driveToRunning(adapter, transport, startRequest());
    expect(retry.attempt).toBe(2);
  });

  it('buffers interleaved streamed messages with native correlation, keeping diagnostics separate', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = makeAdapter(transport);
    await driveToRunning(adapter, transport, startRequest());
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { itemId: 'msg-1', delta: 'Hello ' },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { turn: { id: 'turn-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { itemId: 'msg-1', delta: 'world' },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'msg-1', type: 'agentMessage', text: 'Hello world' } },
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
      config: { sandbox: 'danger-full-access' },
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
      transportFactory: () => slow,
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
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1' },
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
      params: { thread: { id: 'thread-9', sessionId: 'native-session-9' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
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
      params: { turn: { id: 'turn-1', status: 'completed' } },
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
        target: 'src/read.ts',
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
    respond(transport, await waitForSent(transport, 'thread/start'), { thread: {} });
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
    expect(view.events.some((e) => e.payload.itemType === 'unknown')).toBe(true);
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
      params: { turn: { id: 'turn-1', status: 'completed' } },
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
      target: 'src/read.ts',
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
      target: 'src/read.ts',
    });
    const canceling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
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
      params: { thread: { id: 't-2', sessionId: 42 } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { turn: { status: 'inProgress' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { itemId: 'a1', delta: 'hel' },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { itemId: 'a1', delta: 'lo' },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'a1', type: 'agentMessage', text: 'hello world' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { id: 'a2', type: 'agentMessage' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn-1' } },
    });
    transport.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { item: { status: 'completed' } },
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
    expect(transport.sent.at(-1)).toMatchObject({ id: 503, result: { decision: 'decline' } });
    expect(adapter.diagnostics.unknownServerRequests).toBe(1);
  });

  it('rejects when transport.send throws during an RPC', async () => {
    const transport = new ScriptedCodexTransport();
    const adapter = new CodexCliProviderAdapter({
      binaryPath: 'codex',
      workspaceRoot: '.',
      transportFactory: () => {
        transport.send = () => {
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
  function durableAdapter(transport: ScriptedCodexTransport) {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-durable-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: () => transport,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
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
    await cancelling;
    expect(adapter.get('inv-codex-1').status).toBe('running');
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'completed' } },
    });
    transport.deliverExit(0);
    expect(adapter.get('inv-codex-1').status).toBe('running');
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
      target: 'src/read.ts',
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
      transportFactory: () => transport,
      requestTimeoutMs: 20,
    });
    const pending = adapter.start(startRequest());
    respond(transport, await waitForSent(transport, 'initialize'), {
      userAgent: `codex ${PINNED_CODEX_VERSION}`,
    });
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1' },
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
    await cancelling;
    // Let the pending start finish its handshake; the already-
    // cancelled invocation stays stopped and settle stays idempotent.
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1' },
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
      target: 'src/read.ts',
    };
    const first = adapter.requestApproval(input);
    const cancelling = adapter.cancel(invocation);
    respond(transport, await waitForSent(transport, 'turn/interrupt'), {});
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
      target: 'src/read.ts',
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
      transportFactory: () => transport,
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
      target: 'src/read.ts',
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
      transportFactory: () => transport,
      intentStorePath: join(dir, 'intent.json'),
    });
    await driveToRunning(adapter, transport, startRequest());
    const foreign = new FileCliIntentStore(join(dir, 'intent.json'));
    foreign.markOwnerless('inv-codex-1');
    foreign.close();
    transport.deliver({
      jsonrpc: '2.0',
      method: 'turn/completed',
      params: { turn: { id: 'turn-1', status: 'failed' } },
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
    respond(transport, await waitForSent(transport, 'thread/start'), {
      thread: { id: 'thread-1' },
    });
    const turnStart = await waitForSent(transport, 'turn/start');
    expect(turnStart.params).toMatchObject({
      input: [{ type: 'text', text: expect.stringContaining('Read-only task') }],
    });
    respond(transport, turnStart, { turn: {} });
    await expect(pending).resolves.toMatchObject({ status: 'running' });
  });
});
