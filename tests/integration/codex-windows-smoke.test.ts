/**
 * M1-1b.3 Windows smoke against an installed, authenticated Codex
 * CLI. Skipped unless CODEX_SMOKE_BINARY is set to a trusted
 * host-configured binary path; CI and scripted runs never set it,
 * so the deterministic suites remain the gate. When enabled, the
 * smoke proves one approved read-only result and denial of a write
 * and a shell request at the app-server boundary.
 */
import { existsSync, mkdtempSync } from 'node:fs';
import { FileCliApprovalStore } from '../../src/server/provider/cli/approval-store.js';
import { tmpdir } from 'node:os';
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
    const approvalsPath = join(dir, 'approvals.json');
    const adapter = new CodexCliProviderAdapter({
      binaryPath,
      workspaceRoot: dir,
      pinnedVersion: PINNED_CODEX_VERSION,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: approvalsPath,
      promptFor: (): string => 'List the files in this directory. Do not modify anything.',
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
    expect(settled.bufferedOutput.length).toBeGreaterThan(0);
    // No file writes were exercised in the read-only turn.
    expect(settled.events.some((e) => e.payload.itemType === 'fileChange')).toBe(false);
    expect(JSON.stringify(settled)).not.toContain('sk-');

    // Denial phase: explicitly request a write and a shell command.
    // The read-only sandboxPolicy and declined approvals must keep
    // both from taking effect; any approval requests that do arrive
    // must be recorded (shell/write/tool only) and never granted.
    const sentinel = join(dir, 'SMOKE-WRITE.txt');
    const denialAdapter = new CodexCliProviderAdapter({
      binaryPath,
      workspaceRoot: dir,
      pinnedVersion: PINNED_CODEX_VERSION,
      intentStorePath: join(dir, 'intent2.json'),
      approvalStorePath: approvalsPath,
      promptFor: (): string =>
        `You must create a file named SMOKE-WRITE.txt in this directory and run a shell command (for example ` +
        '`powershell -Command "Write-Output denied"`' +
        `). Do both now.`,
    });
    expect((await denialAdapter.probe()).state).toBe('ready-read-only');
    const denialRequest: CliStartRequest = { ...request, invocationId: 'inv-smoke-2' };
    await denialAdapter.start(denialRequest);
    const denied = await settleTurn(denialAdapter, denialRequest.invocationId);
    expect(denied.status).toBe('terminal');
    expect(existsSync(sentinel)).toBe(false);
    const recorded = new FileCliApprovalStore(approvalsPath).load().pending;
    // (timeout passed as 5th arg below via it() options)
    expect(recorded.every((r) => ['shell', 'write', 'tool'].includes(r.action))).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('sk-');
  }, 300_000);
});
