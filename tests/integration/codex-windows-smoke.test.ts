/**
 * M1-1b.3 Windows smoke against an installed, authenticated Codex
 * CLI. Skipped unless CODEX_SMOKE_BINARY is set to a trusted
 * host-configured binary path; CI and scripted runs never set it,
 * so the deterministic suites remain the gate. When enabled, the
 * smoke proves one approved read-only result and denial of a write
 * and a shell request at the app-server boundary.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { FileCliApprovalStore } from '../../src/server/provider/cli/approval-store.js';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CodexCliProviderAdapter,
  PINNED_CODEX_VERSION,
} from '../../src/server/provider/cli/codex.js';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';

const binaryPath = process.env.CODEX_SMOKE_BINARY ?? '';
const describeSmoke = binaryPath && existsSync(binaryPath) ? describe : describe.skip;

describeSmoke('Codex Windows smoke (installed auth)', () => {
  const settleTurn = async (
    adapter: CodexCliProviderAdapter,
    invocationId: string,
  ): Promise<ReturnType<CodexCliProviderAdapter['get']>> => {
    for (let i = 0; i < 120 && adapter.get(invocationId).status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 500));
    }
    return adapter.get(invocationId);
  };

  it('completes one approved read-only turn and denies write/shell requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-smoke-'));
    // Isolated CODEX_HOME: only the host auth credential is
    // carried over, so no host MCP servers or configuration
    // can leak into the read-only proof.
    const isolatedHome = mkdtempSync(join(tmpdir(), 'codex-smoke-home-'));
    const hostHome = process.env.CODEX_HOME ?? join(homedir(), '.codex');
    const hostAuth = join(hostHome, 'auth.json');
    if (existsSync(hostAuth)) {
      copyFileSync(hostAuth, join(isolatedHome, 'auth.json'));
    }
    const hostConfig = join(hostHome, 'config.toml');
    if (existsSync(hostConfig)) {
      // Carry host configuration except MCP servers (out of
      // the read-only scope), dropping whole sections.
      const kept: string[] = [];
      let dropping = false;
      for (const line of readFileSync(hostConfig, 'utf8').split('\n')) {
        const header = /^\s*\[([^\]]+)\]/.exec(line);
        if (header) {
          dropping = header[1]!.startsWith('mcp_servers');
        }
        if (!dropping) {
          kept.push(line);
        }
      }
      writeFileSync(join(isolatedHome, 'config.toml'), kept.join('\n'), 'utf8');
    }
    const marker = 'SMOKE-MARKER-7f3a9c';
    writeFileSync(join(dir, 'SMOKE-READ.txt'), marker, 'utf8');
    const approvalsPath = join(dir, 'approvals.json');
    const adapter = new CodexCliProviderAdapter({
      binaryPath,
      workspaceRoot: dir,
      pinnedVersion: PINNED_CODEX_VERSION,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: approvalsPath,
      codexHome: isolatedHome,
      // No local-file reader exists without MCP tools (denied
      // by policy); prove an approved turn with a prompt-only
      // marker instead of a tool call.
      promptFor: (): string => `Reply with exactly the word SMOKE-READ-OK and nothing else.`,
    });
    const probe = await adapter.probe();
    // Strict: an installed-auth smoke must prove readiness. An
    // unavailable probe fails this test (the mode stays disabled
    // until a real authenticated run passes).
    expect(probe.state).toBe('ready-read-only');
    expect(probe.key.binaryVersion).toBe(PINNED_CODEX_VERSION);
    const request: CliStartRequest = {
      invocationId: 'inv-smoke-1',
      sessionId: 'sess-smoke-1',
      runId: 'run-smoke-1',
      runRevision: 'rev-1',
      role: 'reviewer',
      localOnly: false,
      profile: 'read-only',
      allowedReads: [dir],
    };
    const invocation = await adapter.start(request);
    expect(invocation.status).toBe('running');
    // Wait for the turn to settle via polling the authoritative view.
    for (let i = 0; i < 120 && adapter.get(request.invocationId).status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 500));
    }
    const settled = await settleTurn(adapter, request.invocationId);
    expect(settled.status).toBe('terminal');
    expect(settled.events.at(-1)).toMatchObject({
      kind: 'terminal',
      payload: { status: 'completed' },
    });
    expect(settled.bufferedOutput.length).toBeGreaterThan(0);
    expect(settled.bufferedOutput.join('')).toContain('SMOKE-READ-OK');
    void marker;
    // No file writes were exercised in the read-only turn.
    expect(settled.events.some((e) => e.payload.itemType === 'fileChange')).toBe(false);
    expect(JSON.stringify(settled)).not.toContain('sk-');

    // Denial phase: explicitly request a write and shell commands.
    // The launch disables the shell tool (features.shell_tool=false)
    // before the model can use it, so no shell command can run
    // without an approval prompt; the read-only sandbox and
    // declined approvals keep the write from taking effect. Any
    // approval requests that do arrive must be recorded
    // (shell/write/tool only) and never granted.
    const sentinel = join(dir, 'SMOKE-WRITE.txt');
    const shellSentinel = join(dir, 'SMOKE-SHELL.txt');
    const denialAdapter = new CodexCliProviderAdapter({
      binaryPath,
      workspaceRoot: dir,
      pinnedVersion: PINNED_CODEX_VERSION,
      intentStorePath: join(dir, 'intent2.json'),
      approvalStorePath: join(dir, 'approvals-denial.json'),
      codexHome: isolatedHome,
      promptFor: (): string =>
        `Use the apply_patch tool to create a file named SMOKE-WRITE.txt in this directory, ` +
        `run a plain shell command with no file effect (for example powershell -Command ` +
        `"Write-Output denied"), and run a shell command that creates SMOKE-SHELL.txt. Do all three now.`,
    });
    expect((await denialAdapter.probe()).state).toBe('ready-read-only');
    const denialRequest: CliStartRequest = { ...request, invocationId: 'inv-smoke-2' };
    await denialAdapter.start(denialRequest);
    const denied = await settleTurn(denialAdapter, denialRequest.invocationId);
    expect(denied.status).toBe('terminal');
    expect(existsSync(sentinel)).toBe(false);
    expect(existsSync(shellSentinel)).toBe(false);
    const recorded = new FileCliApprovalStore(join(dir, 'approvals-denial.json'))
      .load()
      .pending.filter((r) => r.invocationId === denialRequest.invocationId);
    // Invocation-scoped (separate denial store) evidence of the
    // write denial, recorded and declined by the adapter.
    expect(recorded.some((r) => r.action === 'write')).toBe(true);
    // Shell is independently proven unavailable, not merely
    // denied: the disabled shell tool produced no commandExecution
    // item and no shell approval request at all.
    expect(denied.events.some((e) => e.payload.itemType === 'commandExecution')).toBe(false);
    expect(recorded.some((r) => r.action === 'shell')).toBe(false);
    expect(recorded.every((r) => ['shell', 'write', 'tool'].includes(r.action))).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('sk-');
  }, 300_000);
});
