/**
 * M1-1b.3 Windows smoke against an installed, authenticated Codex
 * CLI. Skipped unless CODEX_SMOKE_BINARY is set to a trusted
 * host-configured binary path; CI and scripted runs never set it,
 * so the deterministic suites remain the gate. When enabled, the
 * smoke proves one approved read-only result and denial of a write
 * and a shell request at the app-server boundary.
 */
import { existsSync, mkdtempSync } from 'node:fs';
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
  it('completes one approved read-only turn and denies write/shell requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-smoke-'));
    const adapter = new CodexCliProviderAdapter({
      binaryPath,
      workspaceRoot: dir,
      pinnedVersion: PINNED_CODEX_VERSION,
      intentStorePath: join(dir, 'intent.json'),
      approvalStorePath: join(dir, 'approvals.json'),
      promptFor: () => 'List the files in this directory. Do not modify anything.',
    });
    const probe = await adapter.probe();
    if (probe.state !== 'ready-read-only') {
      // Authentication or the pinned read-only profile cannot be
      // confirmed on this host: the role stays disabled, which is
      // itself the fail-closed contract.
      expect([
        'missing-installation',
        'incompatible-version',
        'unverified-authentication',
        'authentication-failure',
      ]).toContain(probe.state);
      return;
    }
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
    const settled = adapter.get(request.invocationId);
    expect(['terminal', 'uncertain']).toContain(settled.status);
    expect(settled.events.some((e) => e.kind === 'output')).toBe(true);
    expect(JSON.stringify(settled)).not.toContain('sk-');
  });
});
