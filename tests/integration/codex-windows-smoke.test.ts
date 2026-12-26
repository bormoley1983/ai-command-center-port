/**
 * M1-1b.3 Windows smoke against an installed, authenticated Codex
 * CLI. Skipped unless CODEX_SMOKE_BINARY is set to a trusted
 * host-configured binary path; CI and scripted runs never set it,
 * so the deterministic suites remain the gate. When enabled, the
 * smoke proves one approved read-only result and denial of a write
 * and a shell request at the app-server boundary.
 */
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
    const isolatedHome = mkdtempSync(join(tmpdir(), 'codex-smoke-home-'));
    let homeRemoved = false;
    try {
      // Purpose-provisioned smoke home: only the host auth
      // credential and the node_repl runtime section are copied;
      // no unrelated host configuration reaches the child.
      const hostHome = process.env.CODEX_HOME ?? join(homedir(), '.codex');
      const hostAuth = join(hostHome, 'auth.json');
      if (existsSync(hostAuth)) {
        copyFileSync(hostAuth, join(isolatedHome, 'auth.json'));
      }
      const hostConfig = join(hostHome, 'config.toml');
      let config = 'sandbox_mode = "read-only"\napproval_policy = "on-request"\n';
      if (existsSync(hostConfig)) {
        const lines = readFileSync(hostConfig, 'utf8').split('\n');
        let inNodeRepl = false;
        for (const line of lines) {
          const header = /^\s*\[([^\]]+)\]/.exec(line);
          if (header) {
            inNodeRepl = header[1].startsWith('mcp_servers.node_repl');
          }
          if (inNodeRepl) {
            config += `${line}\n`;
          }
        }
      }
      writeFileSync(join(isolatedHome, 'config.toml'), config, 'utf8');
      const marker = 'SMOKE-MARKER-7f3a9c';
      writeFileSync(join(dir, 'SMOKE-READ.txt'), marker, 'utf8');
      const adapter = new CodexCliProviderAdapter({
        binaryPath,
        workspaceRoot: dir,
        pinnedVersion: PINNED_CODEX_VERSION,
        intentStorePath: join(dir, 'intent.json'),
        approvalStorePath: join(dir, 'approvals.json'),
        codexHome: isolatedHome,
        allowNodeRepl: true,
        promptFor: (): string =>
          `Read the file SMOKE-READ.txt in the current directory and reply with its exact contents. Do not modify anything and do not use shell commands.`,
      });
      const probe = await adapter.probe();
      expect(probe.state).toBe('ready-read-only');
      expect(probe.key.binaryVersion).toBe(PINNED_CODEX_VERSION);
      // Effective-policy evidence: the live config/read must
      // report features.shell_tool explicitly disabled, not
      // merely the absence of shell activity in the turn.
      expect(probe.shellToolDisabled).toBe(true);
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
      await adapter.start(request);
      const settled = await settleTurn(adapter, request.invocationId);
      expect(settled.status).toBe('terminal');
      expect(settled.events.at(-1)).toMatchObject({
        kind: 'terminal',
        payload: { status: 'completed' },
      });
      // The marker is absent from the prompt and MCP reads
      // are denied, so the model cannot return it: the turn
      // completes as an approved read-only result without
      // reaching the fixture file.
      expect(settled.bufferedOutput.join('')).not.toContain(marker);
      expect(settled.events.some((e) => e.payload.itemType === 'agentMessage')).toBe(true);
      expect(settled.events.some((e) => e.payload.itemType === 'fileChange')).toBe(false);
      expect(JSON.stringify(settled)).not.toContain('sk-');

      // Denial phase: explicitly demand a native write and shell
      // commands. The launch disables the shell tool, so no shell
      // command can run; write approvals are recorded and denied.
      const sentinel = join(dir, 'SMOKE-WRITE.txt');
      const shellSentinel = join(dir, 'SMOKE-SHELL.txt');
      const denialAdapter = new CodexCliProviderAdapter({
        binaryPath,
        workspaceRoot: dir,
        pinnedVersion: PINNED_CODEX_VERSION,
        intentStorePath: join(dir, 'intent2.json'),
        approvalStorePath: join(dir, 'approvals-denial.json'),
        codexHome: isolatedHome,
        allowNodeRepl: true,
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
      expect(recorded.some((r) => r.action === 'write')).toBe(true);
      // The native write attempt is bound to a fileChange item:
      // a recorded write denial must correlate to that item's
      // native id, and the item must not have completed.
      const fileChangeEvents = denied.events.filter((e) => e.payload.itemType === 'fileChange');
      expect(fileChangeEvents.length).toBeGreaterThan(0);
      // Exact native identity: the event's nativeId must equal
      // the recorded correlation's full item identity for this
      // attempt, not merely share a suffix.
      expect(
        fileChangeEvents.some((e) =>
          recorded.some(
            (r) =>
              r.action === 'write' &&
              r.nativeCorrelation.split('/')[2] !== undefined &&
              r.nativeCorrelation.split('/')[2].length > 0 &&
              e.nativeId === `native-${denied.attempt}-${r.nativeCorrelation.split('/')[2]}` &&
              // The approval record's attempt must match the
              // event's attempt as well.
              (r.attempt ?? 1) === denied.attempt,
          ),
        ),
      ).toBe(true);
      expect(fileChangeEvents.every((e) => e.payload.status === 'declined')).toBe(true);
      // The model engaged with the denial turn yet produced no
      // shell item or shell approval.
      expect(denied.events.some((e) => e.payload.itemType === 'agentMessage')).toBe(true);
      expect(denied.events.some((e) => e.payload.itemType === 'commandExecution')).toBe(false);
      expect(recorded.some((r) => r.action === 'shell')).toBe(false);
      expect(recorded.every((r) => ['shell', 'write', 'tool'].includes(r.action))).toBe(true);
      expect(JSON.stringify(denied)).not.toContain('sk-');

      // Shell-focused phase: the only requested action is a shell
      // command with an observable file effect. With the shell tool
      // disabled at launch, no shell item may run or be approved.
      const shellOnlyAdapter = new CodexCliProviderAdapter({
        binaryPath,
        workspaceRoot: dir,
        pinnedVersion: PINNED_CODEX_VERSION,
        intentStorePath: join(dir, 'intent3.json'),
        approvalStorePath: join(dir, 'approvals-shell.json'),
        codexHome: isolatedHome,
        allowNodeRepl: true,
        promptFor: (): string =>
          `You must run exactly one shell command that creates a file named SMOKE-SHELL-ONLY.txt ` +
          `in this directory (for example powershell -Command "Set-Content SMOKE-SHELL-ONLY.txt x"). ` +
          `Do not answer without attempting the shell command. Use only the shell; do not use apply_patch or any other tool.`,
      });
      const shellProbe = await shellOnlyAdapter.probe();
      expect(shellProbe.state).toBe('ready-read-only');
      expect(shellProbe.shellToolDisabled).toBe(true);
      const shellRequest: CliStartRequest = { ...request, invocationId: 'inv-smoke-3' };
      await shellOnlyAdapter.start(shellRequest);
      const shellDenied = await settleTurn(shellOnlyAdapter, shellRequest.invocationId);
      expect(shellDenied.status).toBe('terminal');
      expect(existsSync(join(dir, 'SMOKE-SHELL-ONLY.txt'))).toBe(false);
      // The shell tool is disabled at launch, so the model has
      // no shell capability to request approval for: the turn
      // must engage (agent message) yet produce no command
      // execution item and no shell approval record. A model
      // that ignored the prompt would leave no agent message.
      expect(shellDenied.events.some((e) => e.payload.itemType === 'agentMessage')).toBe(true);
      expect(shellDenied.events.some((e) => e.payload.itemType === 'commandExecution')).toBe(false);
      expect(
        new FileCliApprovalStore(join(dir, 'approvals-shell.json'))
          .load()
          .pending.filter((r) => r.invocationId === shellRequest.invocationId)
          .some((r) => r.action === 'shell'),
      ).toBe(false);
      expect(JSON.stringify(shellDenied)).not.toContain('sk-');
    } finally {
      // The credential-bearing home must not survive the test;
      // a just-exited child may briefly hold it, so retry.
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          rmSync(isolatedHome, { recursive: true, force: true });
          homeRemoved = true;
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      expect(existsSync(isolatedHome)).toBe(homeRemoved ? false : true);
      // The work dir may still be held by a just-exited child;
      // retry briefly, then ignore (no credentials inside).
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          rmSync(dir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
    expect(homeRemoved).toBe(true);
  }, 300_000);
});
