import { describe, expect, it } from 'vitest';
import { writeFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeArgs,
  buildScopedToolRules,
  CLAUDE_PINNED_VERSION,
  ClaudeCliProviderAdapter,
  emptyClaudeDiagnostics,
  defaultLaunchProcess,
  defaultProbeRunner,
  feedClaudeChunks,
  mapClaudeStream,
  parseClaudeLine,
  validateLaunchScope,
  type ClaudeLaunchHandle,
  type ClaudeProbeInfo,
} from '../../src/server/provider/cli/claude.js';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';
import { runCliProviderContractSuite } from '../support/cli-provider-contract-suite.js';
import { FileCliIntentStore } from '../../src/server/provider/cli/intent-store.js';
import { FileCliApprovalStore } from '../../src/server/provider/cli/approval-store.js';
import { providerStatusView, selectProvider } from '../../src/server/provider/cli/selection.js';

const req = (over: Partial<CliStartRequest> = {}): CliStartRequest => ({
  invocationId: 'inv-claude-1',
  sessionId: 'sess-claude-1',
  runId: 'run-1',
  runRevision: 'rev-1',
  role: 'worker',
  localOnly: false,
  profile: 'read-only',
  allowedReads: ['src/read.ts'],
  ...over,
});
const authOk: ClaudeProbeInfo = {
  installed: true,
  version: CLAUDE_PINNED_VERSION,
  auth: 'authenticated',
  permissionPromptsNone: true,
  effectiveIsolation: true,
};
const sha256File = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const realBinary = (): string => {
  const p = join(mkdtempSync(join(tmpdir(), 'claude-bin-')), 'claude');
  writeFileSync(p, '#!/bin/sh\n');
  return p;
};
const mk = (info: ClaudeProbeInfo, extra: Record<string, unknown> = {}) => {
  const binaryPath = realBinary();
  const launchCwd = (extra.launchCwd as string | undefined) ?? '/isolated';
  return new ClaudeCliProviderAdapter({
    binaryPath,
    probeInfo: () => info,
    launchCwd,
    isolationEvidence: { binaryPath, launchCwd, sourceRoot: process.cwd(), binarySha256: sha256File(binaryPath), scope: ['src/read.ts'], positiveRead: true, negativeOutOfScopeReadDenied: true, negativeWriteDenied: true, negativeShellDenied: true, verifiedAt: '2026-12-23T00:00:00Z' },
    ...extra,
  } as ConstructorParameters<typeof ClaudeCliProviderAdapter>[0]);
};
const INIT =
  '{"type":"system","subtype":"init","session_id":"s9","tools":["Read","Grep","Glob"],"plugins":[]}';
const RESULT_OK =
  '{"type":"result","subtype":"success","is_error":false,"session_id":"s9","total_cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":5}}';
type MkHandleOpts = Partial<{
  pid: number;
  stdoutChunks: string[];
  stderrChunks: string[];
  exitCode: number | null;
  truncated: boolean;
  kill: () => void;
}>;
const mkHandle = (over: MkHandleOpts = {}): ClaudeLaunchHandle => ({
  pid: over.pid ?? 42,
  whenDone: Promise.resolve({
    stdoutChunks: over.stdoutChunks ?? [INIT + '\n', RESULT_OK + '\n'],
    stderrChunks: over.stderrChunks ?? [],
    exitCode: over.exitCode ?? 0,
    truncated: over.truncated ?? false,
  }),
  kill: over.kill ?? (() => {}),
});

describe('claude frames', () => {
  it('parses init/delta/tool/result and malformed input', () => {
    const d = emptyClaudeDiagnostics();
    expect(parseClaudeLine(INIT, d)?.kind).toBe('init');
    expect(parseClaudeLine('not json', d)).toBeUndefined();
    expect(d.malformed).toBe(1);
    expect(parseClaudeLine('x'.repeat(10), d, 5)).toBeUndefined();
    expect(d.oversized).toBe(1);
    expect(parseClaudeLine('[]', d)).toBeUndefined();
    expect(parseClaudeLine('{"type":"ping"}', d)).toEqual({ kind: 'other' });
    expect(parseClaudeLine('{"type":"stream_event","event":{"type":"other"}}', d)).toEqual({
      kind: 'other',
    });
  });
  it('maps every tool_use/tool_result block and dedups repeated ids', () => {
    const mapped = mapClaudeStream([
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{}},{"type":"text","text":"x"},{"type":"tool_use","id":"t2","name":"Grep","input":{}},{"type":"tool_use","id":"t1","name":"Read","input":{}}]}}',
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"a"},{"type":"tool_result","tool_use_id":"t2","content":"b"}]}}',
    ]);
    expect(mapped.events.filter((e) => e.kind === 'decision-request')).toHaveLength(2);
    expect(mapped.diagnostics.duplicateToolUse).toBe(1);
    expect(mapped.events.filter((e) => e.payload.toolResult === true)).toHaveLength(2);
  });
  it('maps permission_denied frames as decision requests', () => {
    const mapped = mapClaudeStream([
      '{"type":"system","subtype":"permission_denied","tool_use_id":"t9","tool_name":"Bash"}',
      '{"type":"system","subtype":"permission_denied","id":"d1"}',
    ]);
    expect(mapped.events.map((e) => e.nativeId)).toEqual(['t9', 'd1']);
    expect(mapped.events.every((e) => e.kind === 'decision-request')).toBe(true);
  });
  it('defers terminal: no terminal event, pendingTerminal carries usage', () => {
    const mapped = mapClaudeStream([INIT, RESULT_OK]);
    expect(mapped.events.some((e) => e.kind === 'terminal')).toBe(false);
    expect(mapped.pendingTerminal).toMatchObject({
      subtype: 'success',
      isError: false,
      costUsd: 0.01,
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    expect(mapped.sessionId).toBe('s9');
    expect(mapped.initSessionId).toBe('s9');
  });
  it('flags disagreeing and duplicate terminal frames as conflicts', () => {
    const mapped = mapClaudeStream([
      '{"type":"result","subtype":"success","is_error":true,"session_id":"s1"}',
      '{"type":"result","subtype":"success","is_error":false,"session_id":"s1"}',
    ]);
    expect(mapped.pendingTerminal?.terminalConflict).toBe(true);
    expect(mapped.diagnostics.terminalConflict).toBe(2);
  });
  it('treats missing is_error as unknown, not false', () => {
    const mapped = mapClaudeStream(['{"type":"result","subtype":"success","session_id":"s1"}']);
    expect(mapped.pendingTerminal?.isError).toBeNull();
  });
  it('flags unexpected init tools', () => {
    const mapped = mapClaudeStream([
      '{"type":"system","subtype":"init","session_id":"s1","tools":["Read","Bash"],"plugins":[]}',
    ]);
    expect(mapped.diagnostics.unexpectedTools).toBe(1);
  });
  it('deduplicates uuid deliveries', () => {
    const mapped = mapClaudeStream([
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}},"uuid":"u1"}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}},"uuid":"u1"}',
    ]);
    expect(mapped.events.filter((e) => e.kind === 'output')).toHaveLength(1);
    expect(mapped.diagnostics.duplicateUuid).toBe(1);
  });
});

describe('chunk buffering (M1-1c.2)', () => {
  it('reassembles split JSON lines and counts stderr diagnostics', () => {
    const d = emptyClaudeDiagnostics();
    const lines = feedClaudeChunks(
      ['{"type":"system","subty', 'pe":"init","session_id":"s1"}\n{"type":"pin', 'g"}\n'],
      ['warn one\n', 'warn two\n\n'],
      d,
    );
    expect(lines).toEqual([
      '{"type":"system","subtype":"init","session_id":"s1"}',
      '{"type":"ping"}',
    ]);
    expect(d.stderrLines).toBe(2);
  });
  it('keeps a trailing partial line and drops blank lines', () => {
    expect(feedClaudeChunks(['\n{"type":"ping"}'])).toEqual(['{"type":"ping"}']);
  });
});

describe('scoped launch args (M1-1c.1)', () => {
  it('scopes allowedTools to approved reads and denies writes/shell', () => {
    const args = buildClaudeArgs(req(), 'prompt');
    const allowed = args[args.indexOf('--allowedTools') + 1];
    expect(allowed).toBe('Read(src/read.ts),Grep(src/read.ts),Glob(src/read.ts)');
    expect(buildScopedToolRules(['a', 'b'])).toHaveLength(6);
    expect(args.join(' ')).not.toMatch(/acceptEdits|bypassPermissions/);
    expect(validateLaunchScope(args, ['src/read.ts'])).toBe(true);
    expect(validateLaunchScope(args, ['other.ts'])).toBe(false);
    expect(validateLaunchScope([], ['src/read.ts'])).toBe(false);
    expect(buildClaudeArgs(req(), 'p', { resumeSessionId: 's1' })).toContain('--resume');
  });
});

describe('probe states distinct (M1-1c.1)', () => {
  it('missing / unauthenticated / unsupported / denied-mode / auth-failure distinct', async () => {
    expect((await mk({ installed: false, auth: 'inaccessible' }).probe()).state).toBe(
      'missing-installation',
    );
    expect(
      (
        await mk({
          installed: true,
          version: CLAUDE_PINNED_VERSION,
          auth: 'unauthenticated',
          permissionPromptsNone: true,
        }).probe()
      ).state,
    ).toBe('unverified-authentication');
    expect(
      (
        await mk({
          installed: true,
          version: '2.0.0',
          auth: 'authenticated',
          permissionPromptsNone: true,
        }).probe()
      ).state,
    ).toBe('incompatible-version');
    expect((await mk({ ...authOk, deniedMode: true }).probe()).state).toBe(
      'permission-mode-denied',
    );
    expect((await mk({ ...authOk, permissionPromptsNone: false }).probe()).state).toBe(
      'permission-mode-denied',
    );
    expect((await mk({ ...authOk, auth: 'inaccessible' }).probe()).state).toBe(
      'authentication-failure',
    );
    expect(
      (await mk({ installed: true, auth: 'authenticated', permissionPromptsNone: true }).probe())
        .state,
    ).toBe('incompatible-version');
    expect((await mk(authOk).probe()).state).toBe('ready-read-only');
    expect(providerStatusView('permission-mode-denied').available).toBe(false);
  });
  it('unverifiable binary identity fails closed even when fixture says installed', async () => {
    const a = new ClaudeCliProviderAdapter({
      binaryPath: '/no/such/claude',
      probeInfo: () => authOk,
    });
    expect((await a.probe()).state).toBe('missing-installation');
  });
  it('probeRunner path parses version and fails closed on auth', async () => {
    const a = new ClaudeCliProviderAdapter({
      binaryPath: realBinary(),
      probeRunner: async () => ({ stdout: '2.1.302 (Claude Code)', exitCode: 0 }),
    });
    expect((await a.probe()).state).toBe('authentication-failure');
    const b = new ClaudeCliProviderAdapter({
      binaryPath: realBinary(),
      probeRunner: async () => {
        throw new Error('ENOENT');
      },
    });
    expect((await b.probe()).state).toBe('missing-installation');
    const c = new ClaudeCliProviderAdapter({
      binaryPath: realBinary(),
      probeRunner: async () => ({ stdout: 'no version', exitCode: 0 }),
    });
    expect((await c.probe()).state).toBe('missing-installation');
  });
  it('denied mode does not change LiteLLM selection', async () => {
    const sel = selectProvider({
      role: 'worker',
      preset: 'local-worker',
      explicitProvider: 'litellm',
      probeStates: { claude: 'permission-mode-denied' },
    });
    expect(sel.provider).toBe('litellm');
    await expect(mk({ installed: false, auth: 'inaccessible' }).start(req())).rejects.toThrow(
      /not ready/i,
    );
  });
});

describe('lifecycle and transport', () => {
  it('real launch transport maps split chunks and finish binds native terminal to exit evidence', async () => {
    const a = mk(authOk, {
      launchProcess: () =>
        mkHandle({
          stdoutChunks: [
            '{"type":"system","subty',
            'pe":"init","session_id":"s9","tools":["Read","Grep","Glob"],"plugins":[]}\n' +
              RESULT_OK,
          ],
          stderrChunks: ['native warning\n'],
          exitCode: 0,
        }),
    });
    const inv = await a.start(req());
    expect(inv.events[0].kind).toBe('started');
    expect(inv.events).toHaveLength(1); // stream not consumed until finish()
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.diagnostics.stderrLines).toBe(1);
    expect(a.get('inv-claude-1').status).toBe('terminal');
    expect(a.get('inv-claude-1').events.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'completed', totalCostUsd: 0.01 },
    });
  });
  it('caller providerStatus cannot override native failure or missing terminal', async () => {
    const conflict = mk(authOk, {
      scriptedFrames: ['{"type":"result","subtype":"success","is_error":true,"session_id":"s1"}'],
    });
    const invC = await conflict.start(req());
    await conflict.finish(invC, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(conflict.get('inv-claude-1').status).toBe('uncertain');
    const bad = mk(authOk, {
      scriptedFrames: ['{"type":"result","subtype":"error","is_error":true,"session_id":"s1"}'],
    });
    const inv1 = await bad.start(req()); // native failure wins over caller status
    await bad.finish(inv1, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(bad.get('inv-claude-1').status).toBe('terminal');
    expect(bad.get('inv-claude-1').events.at(-1)?.payload.status).toBe('failed');
    const noTerm = mk(authOk, { scriptedFrames: ['hello'] });
    const inv2 = await noTerm.start(req({ invocationId: 'inv-2' }));
    await noTerm.finish(inv2, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(noTerm.get('inv-2').status).toBe('uncertain');
  });
  it('session mismatch between init and result forces uncertain', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"system","subtype":"init","session_id":"s-init","tools":["Read"],"plugins":[]}',
        '{"type":"result","subtype":"success","is_error":false,"session_id":"s-other"}',
      ],
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('uncertain');
  });
  it('cancel kills the launched handle; empty allowedReads fails closed', async () => {
    let killed = false;
    const a = mk(authOk, {
      launchProcess: () =>
        mkHandle({
          kill: () => {
            killed = true;
          },
        }),
    });
    const inv = await a.start(req());
    await a.cancel(inv);
    expect(killed).toBe(true);
    expect(a.get('inv-claude-1').status).toBe('stopped');
    await expect(a.start(req({ invocationId: 'inv-2', allowedReads: [] }))).rejects.toThrow(
      /allowedReads/,
    );
  });
  it('duplicate permission_denied deliveries yield one ledger decision', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"system","subtype":"permission_denied","tool_use_id":"t1","tool_name":"Bash"}',
        '{"type":"system","subtype":"permission_denied","tool_use_id":"t1","tool_name":"Bash"}',
      ],
    });
    const inv = await a.start(req());
    const first = a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 't1',
    });
    const second = a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 't1',
    });
    expect(first.hostKey).toBe(second.hostKey);
    expect(
      await a.respondDecision(first.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'approved' });
  });
  it('retry only after reconcile; recoverAbandoned empty without store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-retry-'));
    const a = mk(authOk, {
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'appr.json'),
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 1, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('uncertain');
    await expect(a.start(req())).rejects.toThrow(/reconcile/);
    expect(await a.reconcileUncertain('inv-claude-1')).toBe(true);
    await expect(a.start(req())).resolves.toBeDefined();
    expect(mk(authOk).recoverAbandoned('owner', 'verified-dead')).toEqual([]);
  });
  it('unknown decision denied; no-active requestApproval throws', async () => {
    const a = mk(authOk);
    const inv = await a.start(req());
    expect(
      await a.respondDecision('nope', {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'denied' });
    expect(() =>
      a.requestApproval({
        invocationId: 'none',
        sessionId: 's',
        runRevision: 'r',
        policy: 'p',
        action: 'read',
        target: 'x',
        nativeCorrelation: 'c-none',
      }),
    ).toThrow(/No active invocation/);
  });
});

describe('coverage branches', () => {
  it('default probe runner and launch process use real child_process seams', async () => {
    const out = await defaultProbeRunner(process.execPath, ['--version']);
    expect(out.stdout).toMatch(/v\d+\.\d+\.\d+/);
    const handle = await defaultLaunchProcess(process.execPath, [
      '-e',
      "process.stdout.write(JSON.stringify({type:'ping'})+'\\n');process.stderr.write('err\\n');",
    ]);
    const done = await (await handle).whenDone;
    expect(done.stdoutChunks.join('')).toContain('"type":"ping"');
    expect(done.stderrChunks.join('')).toContain('err');
    expect(done.exitCode).toBe(0);
    handle.kill();
  });
  it('parse branches: non-array content, missing event, non-delta', () => {
    const d = emptyClaudeDiagnostics();
    expect(parseClaudeLine('{"type":"assistant","message":{"content":"x"}}', d)).toEqual({
      kind: 'other',
    });
    expect(parseClaudeLine('{"type":"user","message":{"content":42}}', d)).toEqual({
      kind: 'other',
    });
    expect(parseClaudeLine('{"type":"stream_event"}', d)).toEqual({ kind: 'other' });
    expect(parseClaudeLine('{"type":"system","subtype":"other"}', d)).toEqual({ kind: 'other' });
    expect(parseClaudeLine('{"type":"result","subtype":"failure","is_error":false}', d)?.kind).toBe(
      'result',
    );
  });
  it('map branches: delta without uuid, init without session, unknown subtype', () => {
    const mapped = mapClaudeStream([
      '{"type":"system","subtype":"init","tools":["Read"],"plugins":[]}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}}',
      '{"type":"result","subtype":"weird","is_error":false}',
    ]);
    expect(mapped.events.filter((e) => e.kind === 'output')).toHaveLength(1);
    expect(mapped.pendingTerminal?.subtype).toBe('weird');
    expect(mapped.sessionId).toBeUndefined();
  });
  it('finish: unknown subtype and live process and null is_error are uncertain; failure subtype fails', async () => {
    const weird = mk(authOk, {
      scriptedFrames: ['{"type":"result","subtype":"weird","is_error":false}'],
    });
    const inv = await weird.start(req());
    await weird.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(weird.get('inv-claude-1').status).toBe('uncertain');
    const alive = mk(authOk, { scriptedFrames: [RESULT_OK] });
    const inv2 = await alive.start(req({ invocationId: 'inv-2' }));
    await alive.finish(inv2, { providerStatus: 'completed', exitCode: 0, processAlive: true });
    expect(alive.get('inv-2').status).toBe('uncertain');
    const noErr = mk(authOk, { scriptedFrames: ['{"type":"result","subtype":"success"}'] });
    const inv3 = await noErr.start(req({ invocationId: 'inv-3' }));
    await noErr.finish(inv3, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(noErr.get('inv-3').status).toBe('uncertain');
    const fail = mk(authOk, {
      scriptedFrames: ['{"type":"result","subtype":"failure","is_error":false}'],
    });
    const inv4 = await fail.start(req({ invocationId: 'inv-4' }));
    await fail.finish(inv4, { providerStatus: 'completed', exitCode: 1, processAlive: false });
    expect(fail.get('inv-4').events.at(-1)?.payload.status).toBe('failed');
  });
  it('duplicate start without intent store, unknown get, non-running no-ops', async () => {
    const a = mk(authOk);
    const inv = await a.start(req());
    await expect(a.start(req())).rejects.toThrow(/already used/);
    expect(() => a.get('nope')).toThrow(/Unknown invocation/);
    await a.cancel(inv);
    await a.cancel(inv);
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('stopped');
    expect(await a.reconcileUncertain('inv-claude-1')).toBe(false);
  });
  it('respondDecision with mismatched session is denied; attempt-mismatch approval reuses existing', async () => {
    const a = mk(authOk);
    const inv = await a.start(req());
    const forged = { ...inv, request: { ...inv.request, sessionId: 'other' } };
    expect(
      await a.respondDecision('x', {
        invocation: forged,
        currentRunRevision: 'rev-1',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'denied' });
    a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 'c1',
      attempt: 1,
    });
    expect(() =>
      a.requestApproval({
        invocationId: 'inv-claude-1',
        sessionId: 'sess-claude-1',
        runRevision: 'rev-1',
        policy: 'p',
        action: 'read',
        target: 'src/read.ts',
        nativeCorrelation: 'c1',
        attempt: 99,
      }),
    ).toThrow(/No active invocation/);
  });
  it('probeInfo with deniedMode false and permissionPromptsNone true is ready', async () => {
    expect((await mk({ ...authOk, deniedMode: false }).probe()).state).toBe('ready-read-only');
  });
});

describe('remaining defensive branches', () => {
  it('stale handle finish/cancel throw; existing approval survives cancel', async () => {
    const a = mk(authOk);
    const inv = await a.start(req());
    const stale = { ...inv, request: { ...inv.request, sessionId: 'other' } };
    await expect(
      a.finish(stale, { providerStatus: 'completed', exitCode: 0, processAlive: false }),
    ).rejects.toThrow(/Stale/);
    await expect(a.cancel(stale)).rejects.toThrow(/Stale/);
    const appr = a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 'keep-1',
    });
    await a.cancel(inv);
    const again = a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 'keep-1',
    });
    expect(again.hostKey).toBe(appr.hostKey);
  });
  it('parse/map branches: tool_use without id, init tools non-array, CRLF chunks', () => {
    const d = emptyClaudeDiagnostics();
    expect(
      parseClaudeLine(
        '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read"}]}}',
        d,
      ),
    ).toEqual({ kind: 'other' });
    expect(feedClaudeChunks(['{"type":"ping"}\r\n'])).toEqual(['{"type":"ping"}']);
    const mapped = mapClaudeStream([
      '{"type":"system","subtype":"init","session_id":"s1","tools":"Read","plugins":{}}',
    ]);
    expect(mapped.events[0].payload).toEqual({ tools: [], plugins: [] });
  });
  it('validateLaunchScope rejects missing disallowed flag', () => {
    expect(validateLaunchScope(['--allowedTools', 'Read(src/read.ts)'], ['src/read.ts'])).toBe(
      false,
    );
  });
  it('start preserves request session when stream has no init', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}},"uuid":"u1"}',
      ],
    });
    const inv = await a.start(req());
    expect(inv.events.every((e) => e.sessionId === 'sess-claude-1')).toBe(true);
  });
});

describe('final branch coverage', () => {
  it('respondDecision without invocation denied; reconcile unknown false; recoverAbandoned with store', async () => {
    const a = mk(authOk);
    expect(
      await a.respondDecision('x', {
        invocation: undefined as never,
        currentRunRevision: 'r',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'denied' });
    const dir = mkdtempSync(join(tmpdir(), 'claude-rec-'));
    const b = mk(authOk, { intentStorePath: join(dir, 'intent.json'), ownerAlive: () => false });
    expect(await b.reconcileUncertain('unknown')).toBe(false);
    expect(b.recoverAbandoned('nobody', 'verified-dead')).toEqual([]);
  });
  it('default runner/launch error paths', async () => {
    expect((await defaultProbeRunner('/no/such/binary-xyz', ['--version'])).exitCode).toBeNull();
    expect((await (await defaultLaunchProcess('/no/such/binary-xyz', [])).whenDone).exitCode).toBeNull();
  });
  it('parse branches: non-string delta text, non-string tool_name', () => {
    const d = emptyClaudeDiagnostics();
    expect(
      parseClaudeLine(
        '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":42}}}',
        d,
      ),
    ).toEqual({ kind: 'other' });
    const denied = parseClaudeLine(
      '{"type":"system","subtype":"permission_denied","id":"d2","tool_name":7}',
      d,
    );
    expect(denied).toEqual({ kind: 'permission-denied', id: 'd2' });
  });
});

describe('parse fallbacks', () => {
  it('permission_denied without any id, messages without message, non-string session ids', () => {
    const d = emptyClaudeDiagnostics();
    expect(parseClaudeLine('{"type":"system","subtype":"permission_denied"}', d)).toEqual({
      kind: 'permission-denied',
      id: 'permission-denied',
    });
    expect(parseClaudeLine('{"type":"assistant"}', d)).toEqual({ kind: 'other' });
    expect(parseClaudeLine('{"type":"user"}', d)).toEqual({ kind: 'other' });
    const init = parseClaudeLine('{"type":"system","subtype":"init","session_id":7}', d);
    expect(init).toMatchObject({ kind: 'init', sessionId: undefined });
    const res = parseClaudeLine(
      '{"type":"result","subtype":"success","is_error":false,"session_id":9}',
      d,
    );
    expect(res).toMatchObject({ kind: 'result', pending: { sessionId: undefined } });
  });
});

describe('attempt-3 remediation', () => {
  it('default probe verifies auth via `auth status`, not --version alone', async () => {
    const calls: string[][] = [];
    const runner = async (_b: string, args: string[]) => {
      calls.push(args);
      if (args[0] === '--version') {return { stdout: '2.1.302 (Claude Code)', exitCode: 0 };}
      return { stdout: JSON.stringify({ loggedIn: true }), exitCode: 0 };
    };
    const a = new ClaudeCliProviderAdapter({ binaryPath: process.execPath, probeRunner: runner });
    // Auth verified via auth status, but no effective-isolation
    // evidence on the default path: fail closed, not ready.
    expect((await a.probe()).state).toBe('permission-mode-denied');
    expect(calls).toEqual([['--version'], ['auth', 'status']]);
    const unauth = new ClaudeCliProviderAdapter({
      binaryPath: '/fake/claude',
      probeRunner: async (_b, args) =>
        args[0] === '--version'
          ? { stdout: '2.1.302', exitCode: 0 }
          : { stdout: JSON.stringify({ loggedIn: false }), exitCode: 1 },
    });
    expect((await unauth.probe()).state).toBe('unverified-authentication');
    const missing = new ClaudeCliProviderAdapter({
      binaryPath: '/fake/claude',
      probeRunner: async () => ({ stdout: '', exitCode: null }),
    });
    expect((await missing.probe()).state).toBe('missing-installation');
  });
  it('cancel kills a still-running child before whenDone resolves', async () => {
    let killed = false;
    let settle!: (r: { stdoutChunks: string[]; stderrChunks: string[]; exitCode: number; truncated: boolean }) => void;
    const a = mk(authOk, {
      launchProcess: () => ({
        pid: 7,
        whenDone: new Promise((res) => { settle = res; }),
        kill: () => {
          killed = true;
          settle({ stdoutChunks: [], stderrChunks: [], exitCode: 143, truncated: false });
        },
      }),
    });
    const inv = await a.start(req());
    await a.cancel(inv);
    expect(killed).toBe(true);
    expect(a.get('inv-claude-1').status).toBe('stopped');
  });
  it('finish uses recorded exit code, not caller evidence, for handle launches', async () => {
    const a = mk(authOk, {
      launchProcess: () =>
        mkHandle({
          stdoutChunks: [
            INIT + '\n',
            '{"type":"result","subtype":"success","is_error":false,"session_id":"s1"}\n',
          ],
          exitCode: 1,
        }),
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('uncertain');
  });
  it('second conflicting result flags the first pending terminal', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"result","subtype":"success","is_error":false,"session_id":"s1"}',
        '{"type":"result","subtype":"success","is_error":false,"session_id":"s1"}',
      ],
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('uncertain');
  });
  it('tool_use input target drives ledger: Bash denied, out-of-scope Read denied', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"bash-1","name":"Bash","input":{"command":"ls"}}]}}',
      ],
    });
    const inv = await a.start(req());
    const appr = a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'bash-1', 1);
    expect(appr).toMatchObject({ action: 'shell' });
    expect(
      await a.respondDecision(appr!.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'denied-out-of-scope' });
  });
  it('launch args isolate settings and MCP; launchCwd is passed to the launcher', async () => {
    let seenArgs: string[] = [];
    let seenCwd: string | undefined;
    const a = mk(authOk, {
      launchCwd: '/isolated',
      launchProcess: (_b: string, args: string[], cwd?: string) => {
        seenArgs = args;
        seenCwd = cwd;
        return mkHandle();
      },
    });
    await a.start(req());
    expect(seenCwd).toBe('/isolated');
    expect(seenArgs).toContain('--setting-sources');
    expect(seenArgs).toContain('none');
    expect(seenArgs).toContain('--strict-mcp-config');
  });
});

describe('attempt-3 branch coverage', () => {
  const mkRunner =
    (authOut: { stdout: string; exitCode: number | null } | Error) =>
    async (_b: string, args: string[]) => {
      if (args[0] === '--version') {return { stdout: '2.1.302', exitCode: 0 };}
      if (authOut instanceof Error) {throw authOut;}
      return authOut;
    };
  it('auth text heuristics and runner throw', async () => {
    const text = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeRunner: mkRunner({ stdout: 'Logged in', exitCode: 0 }),
    });
    expect((await text.probe()).state).toBe('permission-mode-denied'); // isolation unproven on default path
    const notLogged = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeRunner: mkRunner({ stdout: 'Not logged in', exitCode: 0 }),
    });
    expect((await notLogged.probe()).state).toBe('unverified-authentication');
    const garbage = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeRunner: mkRunner({ stdout: '???', exitCode: 0 }),
    });
    expect((await garbage.probe()).state).toBe('authentication-failure');
    const throws = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeRunner: mkRunner(new Error('boom')),
    });
    expect((await throws.probe()).state).toBe('authentication-failure');
    const versionNull = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeRunner: async () => ({ stdout: '2.1.302', exitCode: null }),
    });
    expect((await versionNull.probe()).state).toBe('missing-installation');
  });
  it('handle finish: session mismatch, scope violation, truncated stream', async () => {
    const mismatch = mk(authOk, {
      launchProcess: () =>
        mkHandle({
          stdoutChunks: [
            '{"type":"system","subtype":"init","session_id":"a","tools":["Read"],"plugins":[]}\n',
            '{"type":"result","subtype":"success","is_error":false,"session_id":"b"}\n',
          ],
        }),
    });
    const inv1 = await mismatch.start(req());
    await mismatch.finish(inv1, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(mismatch.get('inv-claude-1').status).toBe('uncertain');
    const viol = mk(authOk, {
      launchProcess: () =>
        mkHandle({
          stdoutChunks: [
            '{"type":"system","subtype":"init","session_id":"s1","tools":["Bash"],"plugins":[]}\n',
            '{"type":"result","subtype":"success","is_error":false,"session_id":"s1"}\n',
          ],
        }),
    });
    const inv2 = await viol.start(req());
    await viol.finish(inv2, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(viol.get('inv-claude-1').status).toBe('uncertain');
    const trunc = mk(authOk, {
      launchProcess: () =>
        mkHandle({ stdoutChunks: [INIT + '\n', RESULT_OK + '\n'], truncated: true }),
    });
    const inv3 = await trunc.start(req());
    await trunc.finish(inv3, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(trunc.diagnostics.oversized).toBe(1);
    expect(trunc.get('inv-claude-1').status).toBe('uncertain'); // truncated evidence cannot prove completion
  });
});

describe('approval derivation fallbacks', () => {
  it('path, pattern, write and unknown-tool targets/actions', async () => {
    const frames = [
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"g1","name":"Grep","input":{"pattern":"src/**"}},{"type":"tool_use","id":"e1","name":"Edit","input":{"file_path":"src/x.ts"}},{"type":"tool_use","id":"u1","name":"WebSearch","input":{}},{"type":"tool_use","id":"r1","name":"Read","input":{"path":"src/read.ts"}}]}}',
    ];
    const a = mk(authOk, { scriptedFrames: frames });
    const inv = await a.start(req());
    expect(a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'g1', 1)).toMatchObject({
      action: 'read',
      target: undefined,
    });
    expect(a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'e1', 1)).toMatchObject({
      action: 'write',
      extraTools: ['Edit'],
    });
    expect(a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'u1', 1)).toMatchObject({
      action: 'tool',
      target: undefined,
    });
    expect(a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'r1', 1)).toMatchObject({
      action: 'read',
      target: 'src/read.ts',
    });
    expect(
      await a.respondDecision(
        a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'e1', 1)!.hostKey,
        { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'p' },
      ),
    ).toEqual({ kind: 'denied-out-of-scope' });
    const d = emptyClaudeDiagnostics();
    expect(
      parseClaudeLine('{"type":"system","subtype":"permission_denied","id":"only-id"}', d),
    ).toEqual({ kind: 'permission-denied', id: 'only-id' });
    expect(
      parseClaudeLine(
        '{"type":"system","subtype":"permission_denied","tool_use_id":42,"id":"fallback"}',
        d,
      ),
    ).toEqual({ kind: 'permission-denied', id: 'fallback' });
  });
});

describe('default launch branches', () => {
  it('truncates streams over MAX_STREAM_BYTES and resolves on close', async () => {
    const handle = defaultLaunchProcess(process.execPath, [
      '-e',
      "process.stdout.write('x'.repeat(1100000));process.stderr.write('y'.repeat(100));",
    ]);
    const done = await (await handle).whenDone;
    expect(done.truncated).toBe(true);
    expect(done.exitCode).toBe(0);
    expect(done.stderrChunks.join('')).toBe('y'.repeat(100));
  });
  it("launchProcess: 'default' seam is selected", async () => {
    const stageRoot = mkdtempSync(join(tmpdir(), 'claude-stage-'));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(join(stageRoot, 'src'), { recursive: true });
    writeFileSync(join(stageRoot, 'src', 'read.ts'), 'export {}');
    const a = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeInfo: () => ({ ...authOk, binaryPath: process.execPath }),
      launchProcess: 'default',
      stagingSourceRoot: stageRoot,
      launchCwd: '/isolated',
      isolationEvidence: { binaryPath: process.execPath, launchCwd: '/isolated', sourceRoot: stageRoot, binarySha256: sha256File(process.execPath), scope: ['src/read.ts'], positiveRead: true, negativeOutOfScopeReadDenied: true, negativeWriteDenied: true, negativeShellDenied: true, verifiedAt: '2026-12-23T00:00:00Z' },
    });
    const inv = await a.start(req());
    expect(inv.status).toBe('running');
    await a.cancel(inv);
    expect(a.get('inv-claude-1').status).toBe('stopped');
  });
  it('staging rejects a nested symlink in a granted directory', async () => {
    const stageRoot = mkdtempSync(join(tmpdir(), 'claude-link-'));
    const { mkdirSync, symlinkSync } = await import('node:fs');
    mkdirSync(join(stageRoot, 'src'), { recursive: true });
    writeFileSync(join(stageRoot, 'src', 'read.ts'), 'export {}');
    const outside = mkdtempSync(join(tmpdir(), 'claude-outside-'));
    writeFileSync(join(outside, 'secret.ts'), 'secret');
    symlinkSync(outside, join(stageRoot, 'src', 'escape'), 'junction');
    const a = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeInfo: () => ({ ...authOk, binaryPath: process.execPath }),
      launchProcess: 'default',
      stagingSourceRoot: stageRoot,
      launchCwd: '/isolated',
      isolationEvidence: { binaryPath: process.execPath, launchCwd: '/isolated', sourceRoot: stageRoot, binarySha256: sha256File(process.execPath), scope: ['src'], positiveRead: true, negativeOutOfScopeReadDenied: true, negativeWriteDenied: true, negativeShellDenied: true, verifiedAt: '2026-12-23T00:00:00Z' },
    });
    await expect(a.start(req({ allowedReads: ['src'] }))).rejects.toThrow(/staging confinement/);
  });
  it('staging fails closed when a granted read is missing', async () => {
    const stageRootEmpty = mkdtempSync(join(tmpdir(), 'claude-empty-'));
    const a = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeInfo: () => ({ ...authOk, binaryPath: process.execPath }),
      launchProcess: 'default',
      stagingSourceRoot: stageRootEmpty,
      launchCwd: '/isolated',
      isolationEvidence: { binaryPath: process.execPath, launchCwd: '/isolated', sourceRoot: stageRootEmpty, binarySha256: sha256File(process.execPath), scope: ['src/read.ts'], positiveRead: true, negativeOutOfScopeReadDenied: true, negativeWriteDenied: true, negativeShellDenied: true, verifiedAt: '2026-12-23T00:00:00Z' },
    });
    await expect(a.start(req())).rejects.toThrow(/staging confinement/);
  });
});

describe('no-store reconciliation', () => {
  it('reconcileUncertain without intent store reflects authoritative status', async () => {
    const a = mk(authOk, { scriptedFrames: ['hello'] });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(await a.reconcileUncertain('inv-claude-1')).toBe(true);
    expect(a.recoverAbandoned('nobody', 'verified-dead')).toEqual([]);
    expect(await a.reconcileUncertain('never-seen')).toBe(false);
  });
});

describe('last branch points', () => {
  it('requestApproval with explicit attempt after cancel returns existing record', async () => {
    const a = mk(authOk, { scriptedFrames: [] });
    const inv = await a.start(req());
    const appr = a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 'z1',
      attempt: 1,
    });
    await a.cancel(inv);
    const again = a.requestApproval({
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read',
      target: 'src/read.ts',
      nativeCorrelation: 'z1',
      attempt: 1,
    });
    expect(again.hostKey).toBe(appr.hostKey);
  });
});

runCliProviderContractSuite('claude scripted', (opts) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-contract-'));
  const adapter = new ClaudeCliProviderAdapter({
    binaryPath: realBinary(),
    probeInfo: () =>
      opts.probeState === 'missing-installation'
        ? { installed: false, auth: 'inaccessible' }
        : opts.probeState === 'incompatible-version'
          ? {
              installed: true,
              version: '0.0.0',
              auth: 'authenticated',
              permissionPromptsNone: true,
            }
          : opts.probeState === 'unverified-authentication'
            ? {
                installed: true,
                version: CLAUDE_PINNED_VERSION,
                auth: 'unauthenticated',
                permissionPromptsNone: true,
              }
            : opts.probeState === 'authentication-failure'
              ? {
                  installed: true,
                  version: CLAUDE_PINNED_VERSION,
                  auth: 'inaccessible',
                  permissionPromptsNone: true,
                }
              : authOk,
    scriptedFrames: opts.frames,
    intentStorePath: join(dir, 'intent.json'),
    approvalStorePath: join(dir, 'approvals.json'),
  });
  return {
    adapter,
    request: req(),
    inspectIntents: () => {
      const s = new FileCliIntentStore(join(dir, 'intent.json'));
      try {
        return s.load();
      } finally {
        s.close();
      }
    },
  };
});

describe('attempt-4 remediation', () => {
  it('auth status exit 1 means logged out even with positive stdout; version exit 1 is missing', async () => {
    const a = new ClaudeCliProviderAdapter({
      binaryPath: '/fake/claude',
      probeRunner: async (_b, args) =>
        args[0] === '--version'
          ? { stdout: '2.1.302', exitCode: 0 }
          : { stdout: JSON.stringify({ loggedIn: true }), exitCode: 1 },
    });
    expect((await a.probe()).state).toBe('unverified-authentication');
    const badVer = new ClaudeCliProviderAdapter({
      binaryPath: '/fake/claude',
      probeRunner: async () => ({ stdout: '2.1.302', exitCode: 1 }),
    });
    expect((await badVer.probe()).state).toBe('missing-installation');
  });
  it('null recorded exit code is uncertain; concurrent finishes emit one terminal', async () => {
    const a = mk(authOk, {
      launchProcess: () => ({
        pid: 99,
        whenDone: Promise.resolve({ stdoutChunks: [INIT + '\n', RESULT_OK + '\n'], stderrChunks: [], exitCode: null, truncated: false }),
        kill: () => {},
      }),
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('uncertain');
    const b = mk(authOk, { launchProcess: () => mkHandle({}) });
    const inv2 = await b.start(req());
    await Promise.all([
      b.finish(inv2, { providerStatus: 'completed', exitCode: 0, processAlive: false }),
      b.finish(inv2, { providerStatus: 'completed', exitCode: 0, processAlive: false }),
    ]);
    expect(b.get('inv-claude-1').events.filter((e) => e.kind === 'terminal')).toHaveLength(1);
  });
  it('native Read denial is ledger-denied, not an eligible read', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"system","subtype":"permission_denied","tool_use_id":"d9","tool_name":"Read"}',
      ],
    });
    const inv = await a.start(req());
    const appr = a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'd9', 1)!;
    expect(appr.extraTools).toEqual(['Read']);
    expect(
      await a.respondDecision(appr.hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'denied-out-of-scope' });
  });
  it('live finish records decision-requests in the ledger', async () => {
    const a = mk(authOk, {
      launchProcess: () =>
        mkHandle({
          stdoutChunks: [
            INIT + '\n',
            '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"lt1","name":"Bash","input":{"command":"ls"}}]}}\n',
            RESULT_OK + '\n',
          ],
        }),
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    const appr = a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 'lt1', 1)!;
    expect(appr.action).toBe('shell');
  });
  it('liveLaunch opts into the default transport and requires launchCwd', async () => {
    const noCwd = new ClaudeCliProviderAdapter({ binaryPath: process.execPath, probeInfo: () => authOk, liveLaunch: true });
    await expect(noCwd.start(req())).rejects.toThrow(/launchCwd/);
    const stageRoot = mkdtempSync(join(tmpdir(), 'claude-live-'));
    const { mkdirSync: mkDirSync } = await import('node:fs');
    mkDirSync(join(stageRoot, 'src'), { recursive: true });
    writeFileSync(join(stageRoot, 'src', 'read.ts'), 'export {}');
    const a = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeInfo: () => authOk,
      liveLaunch: true,
      stagingSourceRoot: stageRoot,
      launchCwd: '/isolated',
      isolationEvidence: { binaryPath: process.execPath, launchCwd: '/isolated', sourceRoot: stageRoot, binarySha256: sha256File(process.execPath), scope: ['src/read.ts'], positiveRead: true, negativeOutOfScopeReadDenied: true, negativeWriteDenied: true, negativeShellDenied: true, verifiedAt: '2026-12-23T00:00:00Z' },
    });
    const inv = await a.start(req());
    await a.cancel(inv);
    expect(a.get('inv-claude-1').status).toBe('stopped');
  });
});

describe('attempt-4 lifecycle races', () => {
  it('concurrent finish and cancel settle exactly once', async () => {
    const a = mk(authOk, { launchProcess: () => mkHandle({}) });
    const inv = await a.start(req());
    await Promise.all([
      a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false }),
      a.cancel(inv),
    ]);
    expect(['terminal', 'stopped']).toContain(a.get('inv-claude-1').status);
  });
  it('rejected launch settles the intent and allows a fresh start', async () => {
    let calls = 0;
    const a = mk(authOk, {
      launchProcess: () => {
        calls += 1;
        if (calls === 1) {throw new Error('spawn failed');}
        return mkHandle({});
      },
    });
    await expect(a.start(req())).rejects.toThrow(/spawn failed/);
    const inv = await a.start(req());
    expect(inv.status).toBe('running');
  });
});

describe('attempt-4 branch coverage', () => {
  it('parse fallbacks, plugin scope violation, and windows launchCwd', async () => {
    const d = emptyClaudeDiagnostics();
    expect(parseClaudeLine('{"type":"assistant","message":{"content":[{"type":"tool_use","id":"x","name":42,"input":{}}]}}', d)?.kind).toBe('tool-uses');
    const mapped = mapClaudeStream([
      '{"type":"system","subtype":"init","session_id":"s1","tools":["Read"],"plugins":["p1"]}',
    ]);
    expect(mapped.diagnostics.unexpectedTools).toBe(1);
    const a = mk(authOk, {
      launchCwd: 'C:\\isolated',
      launchProcess: () => mkHandle({}),
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('terminal');
  });
});

describe('attempt-4 launch error', () => {
  it('defaultLaunchProcess resolves with null exit on spawn error', async () => {
    const handle = await defaultLaunchProcess('/no/such/binary-xyz', []);
    const done = await handle.whenDone;
    expect(done.exitCode).toBeNull();
    expect(done.truncated).toBe(false);
  });
});

describe('attempt-4 parse fallbacks', () => {
  it('result without subtype and tool_use with non-record input', () => {
    const d = emptyClaudeDiagnostics();
    const r = parseClaudeLine('{"type":"result","is_error":false}', d);
    expect(r?.kind).toBe('result');
    if (r?.kind === 'result') {expect(r.pending.subtype).toBe('');}
    const mapped = mapClaudeStream([
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"z1","name":"Read","input":"raw"}]}}',
    ]);
    expect(mapped.events[0].payload.inputKeys).toEqual([]);
  });
});

describe('attempt-5 remediation', () => {
  it('cancel signals a child while finish is awaiting whenDone', async () => {
    let settle!: (r: { stdoutChunks: string[]; stderrChunks: string[]; exitCode: number; truncated: boolean }) => void;
    let killed = false;
    const a = mk(authOk, {
      launchProcess: () => ({
        pid: 7,
        whenDone: new Promise((res) => { settle = res; }),
        kill: () => { killed = true; settle({ stdoutChunks: [INIT + '\n', RESULT_OK + '\n'], stderrChunks: [], exitCode: 143, truncated: false }); },
      }),
    });
    const inv = await a.start(req());
    const finishing = a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    await a.cancel(inv);
    await finishing;
    expect(killed).toBe(true);
    expect(a.get('inv-claude-1').status).toBe('stopped');
  });
  it('native denial after a tool use invalidates the eligible entry', async () => {
    const a = mk(authOk, {
      scriptedFrames: [
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/read.ts"}}]}}\n{"type":"system","subtype":"permission_denied","tool_use_id":"t1","tool_name":"Read"}',
      ],
    });
    const inv = await a.start(req());
    const appr = a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 't1', 1)!;
    expect(appr.extraTools).toEqual(['Read']);
    expect(
      await a.respondDecision(appr.hostKey, { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'p' }),
    ).toEqual({ kind: 'denied-out-of-scope' });
  });
  it('resumed run with a different native session is uncertain', async () => {
    const a = mk(authOk, {
      resumeSessionId: 'sess-claude-1',
      launchProcess: () => mkHandle({}),
    });
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    expect(a.get('inv-claude-1').status).toBe('uncertain');
  });
  it('rejected launch with durable store reconciles and retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-a5-'));
    let calls = 0;
    const a = mk(authOk, {
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      launchProcess: () => {
        calls += 1;
        if (calls === 1) {throw new Error('spawn failed');}
        return mkHandle({});
      },
    });
    await expect(a.start(req())).rejects.toThrow(/spawn failed/);
    expect(await a.reconcileUncertain('inv-claude-1')).toBe(true);
    const inv = await a.start(req());
    expect(inv.status).toBe('running');
    expect(inv.attempt).toBe(2);
  });
  it('live preflight with durable store leaves no running intent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-a6-pre-'));
    const intentPath = join(dir, 'intent.json');
    const bad = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath, probeInfo: () => authOk, liveLaunch: true, intentStorePath: intentPath,
    });
    await expect(bad.start(req())).rejects.toThrow(/launchCwd/);
    expect(new FileCliIntentStore(intentPath).load().some((r) => r.state === 'running')).toBe(false);
    expect(await bad.reconcileUncertain('inv-claude-1')).toBe(false);
    const good = mk(authOk, { intentStorePath: intentPath, launchProcess: () => mkHandle({}) });
    const inv = await good.start(req());
    expect(inv.attempt).toBe(1);
  });
  it('isolation evidence without denied write/shell proof fails closed', async () => {
    const a = new ClaudeCliProviderAdapter({
      binaryPath: process.execPath,
      probeInfo: () => authOk,
      launchCwd: '/isolated',
      launchProcess: () => mkHandle({}),
      isolationEvidence: { binaryPath: process.execPath, launchCwd: '/isolated', sourceRoot: process.cwd(), binarySha256: sha256File(process.execPath), scope: ['src/read.ts'], positiveRead: true, negativeOutOfScopeReadDenied: false, negativeWriteDenied: false, negativeShellDenied: false, verifiedAt: '2026-12-23T00:00:00Z' },
    });
    await expect(a.start(req())).rejects.toThrow(/isolation evidence/);
  });
  it('cancel after finish has claimed still signals the child and stops', async () => {
    let settle!: (r: { stdoutChunks: string[]; stderrChunks: string[]; exitCode: number; truncated: boolean }) => void;
    let killed = false;
    const a = mk(authOk, {
      launchProcess: () => ({
        pid: 8,
        whenDone: new Promise((res) => { settle = res; }),
        kill: () => { killed = true; settle({ stdoutChunks: [INIT + '\n', RESULT_OK + '\n'], stderrChunks: [], exitCode: 143, truncated: false }); },
      }),
    });
    const inv = await a.start(req());
    const finishing = a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
    await Promise.resolve(); // let finish claim and enter whenDone wait
    await a.cancel(inv);
    await finishing;
    expect(killed).toBe(true);
    expect(a.get('inv-claude-1').status).toBe('stopped');
  });
  it('durable native denial atomically replaces the eligible entry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-a6-deny-'));
    const a = mk(authOk, {
      approvalStorePath: join(dir, 'approvals.json'),
      scriptedFrames: [
        '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/read.ts"}}]}}\n{"type":"system","subtype":"permission_denied","tool_use_id":"t1","tool_name":"Read"}',
      ],
    });
    const inv = await a.start(req());
    const snap = new FileCliApprovalStore(join(dir, 'approvals.json')).load();
    expect(snap.pending).toHaveLength(1);
    expect(snap.pending[0]).toMatchObject({ nativeCorrelation: 't1', extraTools: ['Read'] });
    const appr = a.ledger.findByIdentity('inv-claude-1', 'sess-claude-1', 't1', 1)!;
    expect(
      await a.respondDecision(appr.hostKey, { invocation: inv, currentRunRevision: 'rev-1', currentPolicy: 'p' }),
    ).toEqual({ kind: 'denied-out-of-scope' });
  });
  it('grant with traversal or absolute path fails closed before intent', async () => {
    const a = mk(authOk, { intentStorePath: join(mkdtempSync(join(tmpdir(), 'claude-a5b-')), 'intent.json') });
    await expect(a.start(req({ allowedReads: ['../escape.ts'] } as never))).rejects.toThrow(/relative/);
  });
});
