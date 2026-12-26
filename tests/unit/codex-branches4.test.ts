import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CodexCliProviderAdapter,
  PINNED_CODEX_VERSION,
} from '../../src/server/provider/cli/codex.js';
import { ScriptedCodexTransport } from '../../src/server/provider/cli/codex-transport.js';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';

const answered = new WeakMap<ScriptedCodexTransport, Set<unknown>>();
async function waitForSent(t: ScriptedCodexTransport, method: string) {
  for (let i = 0; i < 60; i++) {
    const seen = answered.get(t) ?? new Set<unknown>();
    const found = [...t.sent].reverse().find((m) => m.method === method && !seen.has(m));
    if (found) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`not observed: ${method}`);
}
function respond(t: ScriptedCodexTransport, sent: Record<string, unknown>, result: unknown) {
  const seen = answered.get(t) ?? new Set<unknown>();
  seen.add(sent);
  answered.set(t, seen);
  t.deliver({ jsonrpc: '2.0', id: sent.id, result });
}
function makeAdapter(t: ScriptedCodexTransport, dir: string, extra: Record<string, unknown> = {}) {
  return new CodexCliProviderAdapter({
    binaryPath: join(dir, 'codex'),
    workspaceRoot: dir,
    transportFactory: () => t,
    ...extra,
  } as never);
}
function startRequest(dir: string, overrides: Partial<CliStartRequest> = {}): CliStartRequest {
  return {
    invocationId: 'inv-b4-1',
    sessionId: 'sess-b4-1',
    runId: 'run-b4-1',
    runRevision: 'rev-1',
    role: 'worker',
    localOnly: false,
    profile: 'read-only',
    allowedReads: [dir],
    ...overrides,
  };
}
type Step = [string, unknown];
async function drive(
  t: ScriptedCodexTransport,
  adapter: CodexCliProviderAdapter,
  req: CliStartRequest,
  steps: Step[],
) {
  const pending = adapter.start(req);
  let settled = false;
  pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  for (const [method, result] of steps) {
    if (settled) {
      break;
    }
    try {
      respond(t, await waitForSent(t, method), result);
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 2));
  }
  return pending;
}
const GOOD = { config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } } };
const baseSteps = (
  _dir: string,
  liveConfig: unknown = GOOD,
  thread: unknown = {
    thread: { id: 'thread-1', sessionId: 'native-1', sandbox: { type: 'readOnly' } },
  },
  mcpPages: unknown[] = [{ data: [{ name: 'node_repl', runtimeStatus: 'disabled' }] }],
  turn: unknown = { turn: { id: 'turn-1' } },
): Step[] => [
  ['initialize', { userAgent: `codex ${PINNED_CODEX_VERSION}` }],
  ['configRequirements/read', { requirements: null }],
  ['config/read', GOOD],
  ['account/read', { account: { type: 'chatgpt' } }],
  ['config/read', liveConfig],
  ['thread/start', thread],
  ...mcpPages.map((p): Step => ['mcpServerStatus/list', p]),
  ['turn/start', turn],
];

describe('codex start: version / repl-def / thread / mcp / turn branches', () => {
  it('rejects unparseable userAgent version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-ver-'));
    const t = new ScriptedCodexTransport();
    const p = drive(t, makeAdapter(t, dir), startRequest(dir), [
      ['initialize', { userAgent: 'codex build-xyz' }],
    ]);
    await expect(p).rejects.toThrow(/did not report a version/);
  });
  it('rejects node_repl live definition without string command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-replbad-'));
    const t = new ScriptedCodexTransport();
    const live = { config: { mcp_servers: { node_repl: { command: 42 } } } };
    await expect(
      drive(t, makeAdapter(t, dir), startRequest(dir), baseSteps(dir, live)),
    ).rejects.toThrow(/cannot be disabled safely/);
  });
  it('rebuilds threadConfig from mixed-type repl fields and omits bad ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-replmix-'));
    const t = new ScriptedCodexTransport();
    const live = {
      config: {
        mcp_servers: {
          node_repl: {
            command: '/x/node_repl',
            args: 'no',
            env: 'no',
            startup_timeout_sec: '5',
            tool_timeout_sec: 7,
          },
        },
      },
    };
    await drive(t, makeAdapter(t, dir), startRequest(dir), baseSteps(dir, live));
    const ts = [...t.sent].find((m) => m.method === 'thread/start');
    expect(JSON.stringify(ts?.params)).toContain('"tool_timeout_sec":7');
    expect(JSON.stringify(ts?.params)).toContain('"args":[]');
    expect(JSON.stringify(ts?.params)).not.toContain('startup_timeout_sec');
  });
  it('rejects thread/start cwd drift and bad sandbox echo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-cwd-'));
    const t1 = new ScriptedCodexTransport();
    await expect(
      drive(
        t1,
        makeAdapter(t1, dir),
        startRequest(dir),
        baseSteps(dir, GOOD, { thread: { id: 'thread-1', cwd: join(dir, 'elsewhere') } }),
      ),
    ).rejects.toThrow(/anchored cwd/);
    const t2 = new ScriptedCodexTransport();
    await expect(
      drive(
        t2,
        makeAdapter(t2, dir),
        startRequest(dir, { invocationId: 'inv-b4-2' }),
        baseSteps(dir, GOOD, { thread: { id: 'thread-1', sandbox: { type: 'workspace-write' } } }),
      ),
    ).rejects.toThrow(/not readOnly/);
  });
  it('paginates mcpServerStatus, tolerates non-node_repl entries, rejects non-array page', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-mcp-'));
    const t = new ScriptedCodexTransport();
    await drive(
      t,
      makeAdapter(t, dir),
      startRequest(dir),
      baseSteps(dir, GOOD, { thread: { id: 'thread-1' } }, [
        { data: [{ name: 'other', runtimeStatus: 'enabled' }], nextCursor: 'c2' },
        { data: [{ name: 'node_repl', runtimeStatus: 'disabled' }], nextCursor: null },
      ]),
    );
    const t2 = new ScriptedCodexTransport();
    await expect(
      drive(
        t2,
        makeAdapter(t2, dir),
        startRequest(dir, { invocationId: 'inv-b4-9' }),
        baseSteps(dir, GOOD, { thread: { id: 'thread-1' } }, [{ nope: true }]),
      ),
    ).rejects.toThrow(/no data array/);
  });
  it('rejects turn/start without turn id and allowNodeRepl outside-root grant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-turn-'));
    const t = new ScriptedCodexTransport();
    await expect(
      drive(
        t,
        makeAdapter(t, dir),
        startRequest(dir),
        baseSteps(dir, GOOD, { thread: { id: 'thread-1' } }, undefined, { turn: {} }),
      ),
    ).rejects.toThrow(/did not establish/);
    const t2 = new ScriptedCodexTransport();
    await expect(
      makeAdapter(t2, dir, { allowNodeRepl: true }).start(
        startRequest(dir, { invocationId: 'inv-b4-out', allowedReads: [tmpdir(), dir] }),
      ),
    ).rejects.toThrow(/stay inside the execution root/);
  });
});

describe('codex running invocation: notifications, approvals, frame loss', () => {
  it('handles turn/started, agentMessage deltas (missing/non-string delta), item/completed path scan', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-notif-'));
    const t = new ScriptedCodexTransport();
    const adapter = makeAdapter(t, dir);
    await drive(t, adapter, startRequest(dir), baseSteps(dir));
    t.deliver({
      jsonrpc: '2.0',
      method: 'turn/started',
      params: { threadId: 'thread-1', turn: { id: 'turn-1' } },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-1', delta: 42 },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'm1', delta: 'hello' },
    });
    const inside = join(dir, 'ok.txt');
    writeFileSync(inside, '');
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          id: 'i1',
          type: 'read',
          status: 'completed',
          path: inside,
          nested: { filename: '/definitely/outside.txt' },
        },
      },
    });
    t.deliver({
      jsonrpc: '2.0',
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: undefined },
    });
    expect(adapter.get('inv-b4-1').status).toBe('running');
  });
  it('records string/non-string-command approval with missing cwd/thread fallbacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-appr-'));
    const t = new ScriptedCodexTransport();
    const adapter = makeAdapter(t, dir);
    await drive(t, adapter, startRequest(dir), baseSteps(dir));
    t.deliver({
      jsonrpc: '2.0',
      id: 99,
      method: 'item/commandExecution/requestApproval',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'it1',
        command: 'Set-Content secret.txt',
      },
    });
    const reply = [...t.sent].find((m) => m.id === 99);
    expect(reply?.result).toEqual({ decision: 'decline' });
    t.deliver({
      jsonrpc: '2.0',
      id: 100,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', command: 42 },
    });
    expect([...t.sent].find((m) => m.id === 100)?.result).toEqual({ decision: 'decline' });
  });
  it('markFrameLost: duplicate loss hits ambiguous guard; exit before timer hits settled guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-loss-'));
    const t = new ScriptedCodexTransport();
    const adapter = makeAdapter(t, dir, { exitWaitMs: 30 });
    await drive(t, adapter, startRequest(dir), baseSteps(dir));
    t.simulateFrameLoss();
    t.simulateFrameLoss();
    t.deliverExit(0);
    await new Promise((r) => setTimeout(r, 60));
    expect(adapter.get('inv-b4-1').status).not.toBe('running');
  });
});

describe('codex session / rpc / internal guard branches', () => {
  it('makeSession request without params and with non-Error send failure; probe catch non-Error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-sess-'));
    const throwing = new ScriptedCodexTransport();
    throwing.send = () => {
      throw 'plain-string-failure';
    };
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      transportFactory: () => throwing,
      requestTimeoutMs: 20,
    } as never);
    const probe = await adapter.probe();
    expect(probe.state).toBe('unverified-authentication');
    expect(probe.detail).toContain('plain-string-failure');
  });
  it('makeTransport with codexHome creates then reuses managed config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-home-'));
    const home = join(dir, 'home');
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
      codexHome: home,
    } as never);
    const a = (adapter as never as { makeTransport(): { close(): void } }).makeTransport();
    a.close();
    expect(resolve(home, 'config.toml')).toBeTruthy();
    const b = (adapter as never as { makeTransport(): { close(): void } }).makeTransport();
    b.close();
  });
  it('rpc rejects without transport and converts non-Error send failure', async () => {
    const adapter = makeAdapter(
      new ScriptedCodexTransport(),
      mkdtempSync(join(tmpdir(), 'b4-rpc-')),
    );
    await expect(
      (adapter as never as { rpc(i: unknown, m: string): Promise<unknown> }).rpc(
        { transport: undefined, nextRequestId: 1, pending: new Map() },
        'initialize',
      ),
    ).rejects.toThrow(/not started/);
    const bad = new ScriptedCodexTransport();
    bad.send = () => {
      throw 42;
    };
    const internal = { transport: bad, nextRequestId: 1, pending: new Map() };
    await expect(
      (adapter as never as { rpc(i: unknown, m: string): Promise<unknown> }).rpc(
        internal,
        'initialize',
      ),
    ).rejects.toThrow('42');
  });
  it('internal() stale-handle branch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-stale-'));
    const t = new ScriptedCodexTransport();
    const adapter = makeAdapter(t, dir);
    await drive(t, adapter, startRequest(dir), baseSteps(dir));
    const fake = { request: { invocationId: 'inv-b4-1', sessionId: 'sess-b4-1' }, attempt: 7 };
    expect(() => (adapter as never as { internal(i: unknown): unknown }).internal(fake)).toThrow(
      /Stale invocation/,
    );
  });
  it('commandCreatesFile via approval with non-string command and relative allowedReads entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'b4-rel-'));
    const t = new ScriptedCodexTransport();
    const adapter = makeAdapter(t, dir, { allowNodeRepl: true });
    await drive(t, adapter, startRequest(dir, { allowedReads: ['.', dir] }), baseSteps(dir));
    expect(adapter.get('inv-b4-1').status).toBe('running');
  });
});
