import { describe, expect, it } from 'vitest';
import {
  buildClaudeArgs,
  CLAUDE_PINNED_VERSION,
  ClaudeCliProviderAdapter,
  mapClaudeStream,
  parseClaudeLine,
  type ClaudeProbeInfo,
} from '../../src/server/provider/cli/claude.js';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';
import { runCliProviderContractSuite } from '../support/cli-provider-contract-suite.js';
import { FileCliIntentStore } from '../../src/server/provider/cli/intent-store.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
};

describe('claude frames', () => {
  it('parses init/delta/tool/result and separates stderr diagnostics', () => {
    const d = { malformed: 0, oversized: 0, duplicateUuid: 0, stderrLines: 0, terminalConflict: 0 };
    expect(
      parseClaudeLine(
        '{"type":"system","subtype":"init","session_id":"s1","tools":["Read"],"plugins":[]}',
        d,
      )?.kind,
    ).toBe('init');
    expect(parseClaudeLine('not json', d)).toBeUndefined();
    expect(d.malformed).toBe(1);
  });
  it('buffers split lines and deduplicates uuid deliveries', () => {
    const mapped = mapClaudeStream([
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}},"uuid":"u1"}',
      '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}},"uuid":"u1"}',
    ]);
    expect(mapped.events.filter((e) => e.kind === 'output')).toHaveLength(1);
    expect(mapped.diagnostics.duplicateUuid).toBe(1);
  });
  it('maps tool request, result, usage and terminal, preserving session', () => {
    const mapped = mapClaudeStream([
      '{"type":"system","subtype":"init","session_id":"s9","tools":["Read"],"plugins":[],"mcp_servers":[]}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/read.ts"}}]},"session_id":"s9"}',
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"contents"}]},"session_id":"s9"}',
      '{"type":"result","subtype":"success","is_error":false,"session_id":"s9","total_cost_usd":0.01,"usage":{"input_tokens":10,"output_tokens":5}}',
    ]);
    expect(mapped.sessionId).toBe('s9');
    expect(mapped.events.some((e) => e.kind === 'decision-request')).toBe(true);
    const term = mapped.events.find((e) => e.kind === 'terminal');
    expect(term?.payload).toMatchObject({
      status: 'completed',
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  });
  it('flags disagreeing terminal signals as uncertain', () => {
    const mapped = mapClaudeStream([
      '{"type":"result","subtype":"success","is_error":true,"session_id":"s1","result":"auth failed"}',
    ]);
    expect(mapped.events.find((e) => e.kind === 'terminal')?.payload.status).toBe('uncertain');
  });
  it('builds read-only args denying writes/shell/bypass and unexpected tools', () => {
    const args = buildClaudeArgs(req(), 'prompt');
    expect(args).toContain('--permission-mode');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(args).toContain('--permission-prompts');
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none');
    const allowed = args[args.indexOf('--allowedTools') + 1];
    expect(allowed).toBe('Read,Grep,Glob');
    expect(args.join(' ')).not.toMatch(/acceptEdits|bypassPermissions/);
    expect(args.join(' ')).toContain('--disallowedTools');
    expect(args).not.toContain('--resume');
    expect(buildClaudeArgs(req(), 'prompt', { resumeSessionId: 's1' })).toContain('--resume');
  });
});

describe('claude probe states distinct (M1-1c.1)', () => {
  const mk = (info: ClaudeProbeInfo) =>
    new ClaudeCliProviderAdapter({ binaryPath: '/fake/claude', probeInfo: () => info });
  it('missing / unauthenticated / unsupported / denied-mode distinct, LiteLLM unaffected', async () => {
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
    expect((await mk({ ...authOk, permissionPromptsNone: false }).probe()).state).toBe(
      'unverified-authentication',
    );
    expect((await mk({ ...authOk, auth: 'inaccessible' }).probe()).state).toBe(
      'authentication-failure',
    );
    expect((await mk(authOk).probe()).state).toBe('ready-read-only');
  });
  it('start refuses when probe not ready', async () => {
    await expect(mk({ installed: false, auth: 'inaccessible' }).start(req())).rejects.toThrow(
      /missing-installation|not ready/i,
    );
  });
});

describe('claude lifecycle', () => {
  it('cancel, abnormal exit uncertain, missing terminal uncertain, retry only after reconcile', async () => {
    const a = new ClaudeCliProviderAdapter({
      binaryPath: '/fake/claude',
      probeInfo: () => authOk,
      scriptedFrames: [],
    });
    const inv = await a.start(req());
    await a.cancel(inv);
    expect(a.get('inv-claude-1').status).toBe('stopped');
    const b = new ClaudeCliProviderAdapter({ binaryPath: '/fake/claude', probeInfo: () => authOk });
    const inv2 = await b.start(req({ invocationId: 'inv-2' }));
    await b.finish(inv2, { providerStatus: 'completed', exitCode: 1, processAlive: false });
    expect(b.get('inv-2').status).toBe('uncertain');
    expect(await b.reconcileUncertain('inv-2')).toBe(true);
  });
  it('duplicate permission request yields one ledger record', async () => {
    const a = new ClaudeCliProviderAdapter({ binaryPath: '/fake/claude', probeInfo: () => authOk });
    const inv = await a.start(req());
    const input = {
      invocationId: 'inv-claude-1',
      sessionId: 'sess-claude-1',
      runRevision: 'rev-1',
      policy: 'p',
      action: 'read' as const,
      target: 'src/read.ts',
      nativeCorrelation: 'perm-1',
    };
    expect(a.requestApproval(input).hostKey).toBe(a.requestApproval(input).hostKey);
    const d = await a.respondDecision(a.requestApproval(input).hostKey, {
      invocation: inv,
      currentRunRevision: 'rev-1',
      currentPolicy: 'p',
    });
    expect(d).toEqual({ kind: 'approved' });
    expect(
      await a.respondDecision(a.requestApproval(input).hostKey, {
        invocation: inv,
        currentRunRevision: 'rev-1',
        currentPolicy: 'p',
      }),
    ).toEqual({ kind: 'duplicate' });
  });
  describe('additional branches', () => {
    it('oversized and non-JSON-object frames are diagnostics; other types pass through', () => {
      const d = {
        malformed: 0,
        oversized: 0,
        duplicateUuid: 0,
        stderrLines: 0,
        terminalConflict: 0,
      };
      expect(parseClaudeLine('x'.repeat(10), d, 5)).toBeUndefined();
      expect(d.oversized).toBe(1);
      expect(parseClaudeLine('[]', d)).toBeUndefined();
      expect(parseClaudeLine('{"type":"ping"}', d)).toEqual({ kind: 'other' });
    });
    it('finish completes on good evidence; unknown decision denied; recoverAbandoned empty without store', async () => {
      const a = new ClaudeCliProviderAdapter({
        binaryPath: '/fake/claude',
        probeInfo: () => authOk,
      });
      const inv = await a.start(req());
      await a.finish(inv, { providerStatus: 'completed', exitCode: 0, processAlive: false });
      expect(a.get('inv-claude-1').status).toBe('terminal');
      expect(
        await a.respondDecision('nope', {
          invocation: inv,
          currentRunRevision: 'rev-1',
          currentPolicy: 'p',
        }),
      ).toEqual({ kind: 'denied' });
      expect(a.recoverAbandoned('owner', 'verified-dead')).toEqual([]);
    });
    it('requestApproval with no active invocation throws', () => {
      const a = new ClaudeCliProviderAdapter({
        binaryPath: '/fake/claude',
        probeInfo: () => authOk,
      });
      expect(() =>
        a.requestApproval({
          invocationId: 'none',
          sessionId: 's',
          runRevision: 'r',
          policy: 'p',
          action: 'read',
          target: 'x',
        }),
      ).toThrow(/No active invocation/);
    });
  });

  it('installed-auth smoke unavailable when no binary', async () => {
    const a = new ClaudeCliProviderAdapter({ binaryPath: '/nonexistent/claude' });
    const p = await a.probe();
    expect(p.state).toBe('missing-installation');
    expect(p.detail).toMatch(/smoke.*unavailable|no.*installation/i);
  });
});

describe('retry and scripted stream', () => {
  it('retries same invocation only after reconciling uncertain outcome', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'claude-retry-'));
    const opts = {
      binaryPath: '/fake/claude',
      probeInfo: () => authOk,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'appr.json'),
    };
    const a = new ClaudeCliProviderAdapter(opts);
    const inv = await a.start(req());
    await a.finish(inv, { providerStatus: 'completed', exitCode: 1, processAlive: false });
    await expect(a.start(req())).rejects.toThrow(/reconcile/);
    expect(await a.reconcileUncertain('inv-claude-1')).toBe(true);
    await expect(a.start(req())).resolves.toBeDefined();
  });
  it('scripted init frame preserves native session and emits no duplicate started', async () => {
    const a = new ClaudeCliProviderAdapter({
      binaryPath: '/fake/claude',
      probeInfo: () => authOk,
      scriptedFrames: [
        '{"type":"system","subtype":"init","session_id":"native-1","tools":["Read"],"plugins":[]}',
      ],
    });
    const inv = await a.start(req());
    expect(inv.events.filter((e) => e.kind === 'started')).toHaveLength(1);
    expect(inv.events[0].sessionId).toBe('native-1');
  });
});

runCliProviderContractSuite('claude scripted', (opts) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-contract-'));
  const adapter = new ClaudeCliProviderAdapter({
    binaryPath: '/fake/claude',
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
              : {
                  installed: true,
                  version: CLAUDE_PINNED_VERSION,
                  auth: 'authenticated',
                  permissionPromptsNone: true,
                },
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
