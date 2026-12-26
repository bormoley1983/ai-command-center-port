import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CliStartRequest } from '../../src/server/provider/cli/adapter.js';
import {
  CodexCliProviderAdapter,
  PINNED_CODEX_VERSION,
} from '../../src/server/provider/cli/codex.js';
import { ScriptedCodexTransport } from '../../src/server/provider/cli/codex-transport.js';
import {
  runCliProviderContractSuite,
  type ContractSuiteFactory,
} from '../support/cli-provider-contract-suite.js';

function startRequest(overrides: Partial<CliStartRequest> = {}): CliStartRequest {
  return {
    invocationId: 'inv-codex-contract-1',
    sessionId: 'sess-codex-contract-1',
    runId: 'run-codex-contract-1',
    runRevision: 'rev-1',
    role: 'worker',
    localOnly: false,
    profile: 'read-only',
    allowedReads: ['.', 'src/read.ts'], // workspace root bounds execution; file grant matches approvals
    ...overrides,
  };
}

function respond(
  transport: ScriptedCodexTransport,
  sent: Record<string, unknown>,
  result: unknown,
): void {
  transport.deliver({ jsonrpc: '2.0', id: sent.id, result });
}

/**
 * The shared contract suite drives a scripted app-server: the
 * factory hands each test a fresh transport whose responses are
 * supplied by a pump that completes the handshake and then lets
 * the test drive streamed events. Buffered-output and approval
 * behaviours are covered by the durable-store tests in
 * codex-adapter.test.ts; here the suite proves the adapter is a
 * drop-in for the common contract.
 */
function codexFactory(options: {
  probeState?: import('../../src/server/provider/cli/capability.js').CliProbeState;
  frames?: string[];
  durable?: boolean;
}): ContractSuiteFactory {
  const dir = mkdtempSync(join(tmpdir(), 'cli-codex-contract-'));
  const transport = new ScriptedCodexTransport();
  // Dead owned pid so durable reconciliation can prove the child is gone.
  Object.defineProperty(transport, 'pid', { value: 2147483646, configurable: true });
  const adapter = new CodexCliProviderAdapter({
    binaryPath: join(dir, 'codex'),
    workspaceRoot: dir,
    transportFactory: (): ScriptedCodexTransport => transport,
    snapshotTreePids: async (pid: number): Promise<number[] | null> => [pid],
    ...(options.durable
      ? {
          intentStorePath: join(dir, 'intent.json'),
          approvalStorePath: join(dir, 'approvals.json'),
        }
      : {}),
  });
  if (options.probeState) {
    // Fixture probe state for the suite's distinct-states check;
    // real probe behaviour is covered in codex-adapter.test.ts.
    const fixtureState = options.probeState;
    adapter.probe = async (): Promise<Awaited<ReturnType<CodexCliProviderAdapter['probe']>>> => ({
      state: fixtureState,
      key: {
        provider: 'codex',
        binaryIdentity: 'fixture',
        binaryVersion: PINNED_CODEX_VERSION,
        os: process.platform,
        effectiveProfile: 'read-only',
      },
      detail: `fixture ${fixtureState}`,
    });
  }
  // Pump: answer every pending request the adapter issues, in
  // order, then emit streamed frames and the terminal notification.
  void (async (): Promise<void> => {
    try {
      const seen = new Set<Record<string, unknown>>();
      let streamed = false;
      while (true) {
        const next = transport.sent.find((m) => !seen.has(m));
        if (!next) {
          await new Promise((r) => setTimeout(r, 5));
          continue;
        }
        seen.add(next);
        if (next.method === 'initialize') {
          respond(transport, next, { userAgent: `codex ${PINNED_CODEX_VERSION}` });
        } else if (next.method === 'configRequirements/read') {
          respond(transport, next, { requirements: null });
        } else if (next.method === 'config/read') {
          respond(transport, next, {
            config: { sandbox_mode: 'workspace-write', features: { shell_tool: false } },
          });
        } else if (next.method === 'account/read') {
          respond(transport, next, { account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
        } else if (next.method === 'mcpServerStatus/list') {
          respond(transport, next, { data: [{ name: 'node_repl', runtimeStatus: 'disabled' }] });
        } else if (next.method === 'thread/start') {
          respond(transport, next, {
            thread: {
              id: 'thread-1',
              sessionId: 'native-session-1',
              sandbox: { type: 'readOnly' },
            },
          });
        } else if (next.method === 'turn/start') {
          respond(transport, next, { turn: { id: 'turn-1' } });
        } else {
          respond(transport, next, {});
          if (next.method === 'turn/interrupt') {
            transport.deliverExit(0);
          }
        }
        if (next.method === 'turn/start' && !streamed) {
          streamed = true;
          if (options.frames) {
            for (const text of options.frames) {
              transport.deliver({
                jsonrpc: '2.0',
                method: 'item/completed',
                params: {
                  threadId: 'thread-1',
                  turnId: 'turn-1',
                  item: { id: 'msg-pump', type: 'agentMessage', text },
                },
              });
            }
          }
          transport.deliver({
            jsonrpc: '2.0',
            method: 'turn/completed',
            params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } },
          });
        }
      }
    } catch {
      // Test ended before the pump finished; harmless.
    }
  })();
  return { adapter, request: startRequest() };
}

runCliProviderContractSuite('codex app-server (scripted)', codexFactory);

describe('codex contract-suite factory', () => {
  it('rejects local-only starts through the shared suite factory too', async () => {
    const { adapter, request } = codexFactory({});
    await expect(adapter.start({ ...request, localOnly: true })).rejects.toThrow(/local-only/i);
  });
});
