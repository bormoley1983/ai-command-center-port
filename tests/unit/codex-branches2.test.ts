import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CodexCliProviderAdapter,
  PINNED_CODEX_VERSION,
  buildTreeSnapshotScript,
  parseTreeSnapshotEvidence,
  parseTreeSnapshotPids,
  verifyNodeReplIdentity,
} from '../../src/server/provider/cli/codex.js';
import { ScriptedCodexTransport } from '../../src/server/provider/cli/codex-transport.js';

const answered = new WeakMap<ScriptedCodexTransport, Set<unknown>>();
async function waitForSent(t: ScriptedCodexTransport, method: string) {
  for (let i = 0; i < 40; i++) {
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
function makeAdapter(t: ScriptedCodexTransport, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-codex-b2-'));
  return new CodexCliProviderAdapter({
    binaryPath: join(dir, 'codex'),
    workspaceRoot: dir,
    transportFactory: () => t,
    ...extra,
  } as never);
}
async function probeWith(
  t: ScriptedCodexTransport,
  adapter: CodexCliProviderAdapter,
  reqs: unknown,
  config: unknown,
  account: unknown = { account: { type: 'chatgpt' } },
) {
  const pending = adapter.probe();
  try {
    respond(t, await waitForSent(t, 'initialize'), { userAgent: `codex ${PINNED_CODEX_VERSION}` });
    respond(t, await waitForSent(t, 'configRequirements/read'), reqs);
    respond(t, await waitForSent(t, 'config/read'), config);
    respond(t, await waitForSent(t, 'account/read'), account);
  } catch {
    /* probe returned early on an access problem */
  }
  return pending;
}
const GOOD = { config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } } };

describe('codex probe effective-access branches', () => {
  it('rejects requirements disallowing read-only / on-request', async () => {
    const t1 = new ScriptedCodexTransport();
    expect(
      (
        await probeWith(
          t1,
          makeAdapter(t1),
          { requirements: { allowedSandboxModes: ['workspace-write'] } },
          GOOD,
        )
      ).detail,
    ).toMatch(/read-only sandbox/);
    const t2 = new ScriptedCodexTransport();
    expect(
      (
        await probeWith(
          t2,
          makeAdapter(t2),
          { requirements: { allowedApprovalPolicies: ['never'] } },
          GOOD,
        )
      ).detail,
    ).toMatch(/on-request/);
    const t3 = new ScriptedCodexTransport();
    expect((await probeWith(t3, makeAdapter(t3), { requirements: null }, GOOD)).state).toBe(
      'ready-read-only',
    );
  });
  it('rejects disallowed MCP servers and node_repl without opt-in', async () => {
    const t1 = new ScriptedCodexTransport();
    expect(
      (
        await probeWith(
          t1,
          makeAdapter(t1),
          { requirements: null },
          { config: { ...GOOD.config, mcp_servers: { evil: {} } } },
        )
      ).detail,
    ).toMatch(/disallowed MCP/);
    const t2 = new ScriptedCodexTransport();
    expect(
      (
        await probeWith(
          t2,
          makeAdapter(t2),
          { requirements: null },
          { config: { ...GOOD.config, mcp_servers: { node_repl: { command: '/x/node_repl' } } } },
        )
      ).detail,
    ).toMatch(/allowNodeRepl/);
  });
  it('rejects approval_policy never, missing/empty/unknown sandbox, shell_tool enabled/null', async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ config: { ...GOOD.config, approval_policy: 'never' } }, /approval_policy 'never'/],
      [{ config: { features: { shell_tool: false } } }, /effective sandbox mode/],
      [{ config: { sandbox_mode: '', features: { shell_tool: false } } }, /effective sandbox mode/],
      [
        { config: { sandbox_mode: 'danger-full-access', features: { shell_tool: false } } },
        /sandbox mode 'danger-full-access'/,
      ],
      [
        { config: { sandbox_mode: 'read-only', features: { shell_tool: true } } },
        /does not explicitly disable/,
      ],
      [
        { config: { sandbox_mode: 'read-only', features: { shell_tool: null } } },
        /does not explicitly disable/,
      ],
      [{}, /effective sandbox mode/],
    ];
    for (const [config, re] of cases) {
      const t = new ScriptedCodexTransport();
      expect((await probeWith(t, makeAdapter(t), { requirements: null }, config)).detail).toMatch(
        re,
      );
    }
  }, 15000);
  it('accepts sandbox fallback when sandbox_mode is absent', async () => {
    const t = new ScriptedCodexTransport();
    expect(
      (
        await probeWith(
          t,
          makeAdapter(t),
          { requirements: null },
          { config: { sandbox: 'read-only', features: { shell_tool: false } } },
        )
      ).state,
    ).toBe('ready-read-only');
  });
  it('handles non-string userAgent, missing version, account without auth flag, and RPC error', async () => {
    const t1 = new ScriptedCodexTransport();
    const p1 = makeAdapter(t1).probe();
    respond(t1, await waitForSent(t1, 'initialize'), { userAgent: 42 });
    expect((await p1).state).toBe('unverified-authentication');
    const t2 = new ScriptedCodexTransport();
    expect(
      (await probeWith(t2, makeAdapter(t2), { requirements: null }, GOOD, { account: null })).state,
    ).toBe('authentication-failure');
    const t3 = new ScriptedCodexTransport();
    const p3 = makeAdapter(t3).probe();
    const sent = await waitForSent(t3, 'initialize');
    t3.deliver({ jsonrpc: '2.0', id: sent.id, error: { code: -1, message: 'spawn ENOENT boom' } });
    expect((await p3).state).toBe('missing-installation');
  });
  it('probe fails closed when makeSession throws (no transportFactory, no codexHome)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-codex-nohome-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath: join(dir, 'codex'),
      workspaceRoot: dir,
    });
    expect((await adapter.probe()).state).toBe('missing-installation');
  });
});

describe('codex exported helpers and store-less adapter branches', () => {
  it('parseTreeSnapshotEvidence handles root line, missing root, and filters non-pids', () => {
    expect(parseTreeSnapshotEvidence('root:2026-01-01T00:00:00\n42\nabc\n-1\n43\n', 42)).toEqual({
      pids: [42, 43],
      rootCreationDate: '2026-01-01T00:00:00',
    });
    expect(parseTreeSnapshotEvidence('42\n43\n', 99)).toBeNull();
    expect(parseTreeSnapshotEvidence('42\n43\n', 42)).toEqual({ pids: [42, 43] });
    expect(parseTreeSnapshotPids('42\n', 42)).toEqual([42]);
    expect(parseTreeSnapshotPids('42\n', 7)).toBeNull();
    expect(buildTreeSnapshotScript(42)).toContain('ProcessId=42');
  });
  it('verifyNodeReplIdentity: null entry, empty args, non-string command, store-package path', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex-id2-')));
    const bin = join(root, 'codex');
    writeFileSync(bin, '');
    expect(verifyNodeReplIdentity(null, bin)).toBeNull();
    const exe = process.platform === 'win32' ? 'node_repl.exe' : 'node_repl';
    expect(verifyNodeReplIdentity({ command: 42 }, bin)).toMatch(/does not declare a command/);
    expect(verifyNodeReplIdentity({ command: join(root, exe), args: [] }, bin)).toMatch(
      /does not resolve/,
    );
    const pkg = join(root, 'WindowsApps', 'OpenAI.Codex_1.0.0', 'app', 'resources');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, exe), '');
    expect(verifyNodeReplIdentity({ command: join(pkg, exe), args: [] }, bin)).toBeNull();
  });
  it('store-less adapter guards', async () => {
    const t = new ScriptedCodexTransport();
    const adapter = makeAdapter(t);
    expect(() => adapter.get('nope')).toThrow(/Unknown invocation/);
    expect(adapter.recordTreeSnapshot('x', 1, [1])).toBe(false);
    expect(adapter.recoverAbandoned('dead', 'verified-dead')).toEqual([]);
    await expect(adapter.reconcileUncertain('x')).resolves.toBe(false);
    expect(() =>
      adapter.requestApproval({
        invocationId: 'x',
        sessionId: 's',
        nativeCorrelation: 'c',
        runRevision: 'r',
        policy: 'read-only',
        action: 'shell',
      } as never),
    ).toThrow(/No active invocation/);
    await expect(
      adapter.respondDecision('k', {
        invocation: undefined,
        currentRunRevision: 'r',
        currentPolicy: 'read-only',
      } as never),
    ).resolves.toEqual({ kind: 'denied' });
    expect(adapter.nativeSessionIdFor('nope')).toBeUndefined();
  });
});
