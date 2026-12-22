/**
 * Reusable CLI provider contract suite (M1-1a handoff). Any future
 * adapter (Codex, Claude, or another process/provider surface)
 * proves the shared contract by calling
 * `runCliProviderContractSuite` with a factory that builds a fresh
 * adapter and a fresh start request. The suite exercises only the
 * CliProviderAdapter boundary — no provider-specific internals.
 *
 * A factory receives adapter options so the same suite runs against
 * the in-memory fake and the durable-store fake (intent persisted
 * before launch, approvals persisted before reply).
 */

import { describe, expect, it } from 'vitest';
import type {
  CliFinishEvidence,
  CliProviderAdapter,
  CliStartRequest,
} from '../../src/server/provider/cli/adapter.js';
import type { CliProbeState } from '../../src/server/provider/cli/capability.js';

export interface ContractSuiteFactoryOptions {
  probeState?: CliProbeState;
  frames?: string[];
  durable?: boolean;
}

export interface ContractSuiteFactory {
  adapter: CliProviderAdapter;
  request: CliStartRequest;
  /** Durable factories only: read the persisted intents after reopen. */
  inspectIntents?: () => import('../../src/server/provider/cli/intent-store.js').OperationIntent[];
}

export function runCliProviderContractSuite(
  name: string,
  make: (options: ContractSuiteFactoryOptions) => ContractSuiteFactory,
): void {
  describe(`CLI provider contract: ${name}`, () => {
    it('reports a distinct probe state', async () => {
      const { adapter } = make({});
      const result = await adapter.probe();
      expect(result.state).toBe('ready-read-only');
      expect(result.key.provider).toBe(adapter.provider);
    });

    it('fails closed on local-only tasks before any launch', async () => {
      const { adapter, request } = make({});
      await expect(adapter.start({ ...request, localOnly: true })).rejects.toThrow(/local-only/i);
      // No invocation was created: a follow-up start of the same
      // request still succeeds exactly once.
      await expect(adapter.start(request)).resolves.toBeDefined();
    });

    it('starts running with a started event and monotonic host sequence', async () => {
      const { adapter, request } = make({ frames: ['hello', 'world'] });
      const invocation = await adapter.start(request);
      expect(invocation.status).toBe('running');
      expect(invocation.events[0]).toMatchObject({ kind: 'started', attempt: 1 });
      const seqs = invocation.events.map((e) => e.hostSeq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(seqs.length);
    });

    it('finishes completed only with terminal status and consistent process evidence', async () => {
      const { adapter, request } = make({});
      const invocation = await adapter.start(request);
      const evidence: CliFinishEvidence = {
        providerStatus: 'completed',
        exitCode: 0,
        processAlive: false,
      };
      await expect(adapter.finish(invocation, evidence)).resolves.toBeUndefined();
      // Authoritative state is observably terminal through the
      // boundary (a no-op finish cannot satisfy this), and the
      // outcome was not recorded uncertain.
      expect(adapter.get(request.invocationId).status).toBe('terminal');
      // A terminal event records the completed outcome, not a
      // generic or uncertain result.
      expect(adapter.get(request.invocationId).events.at(-1)).toMatchObject({
        kind: 'terminal',
        payload: { status: 'completed' },
      });
      expect(await adapter.reconcileUncertain(request.invocationId)).toBe(false);
      // The caller-held snapshot is immutable; authoritative state
      // moves on, but the snapshot the caller holds stays as issued.
      expect(invocation.status).toBe('running');
    });

    it('leaves a live child uncertain rather than completed', async () => {
      const { adapter, request } = make({ durable: true });
      const invocation = await adapter.start(request);
      await adapter.finish(invocation, {
        providerStatus: 'completed',
        exitCode: 0,
        processAlive: true,
      });
      // Durable adapter records the uncertain outcome until reconciled:
      // reconcile reports true only when an uncertain row existed.
      expect(await adapter.reconcileUncertain(request.invocationId)).toBe(true);
    });

    it('cancels to stopped and is idempotent', async () => {
      const { adapter, request } = make({});
      const invocation = await adapter.start(request);
      await adapter.cancel(invocation);
      // Authoritative state is observably stopped (a no-op cancel
      // cannot satisfy this).
      expect(adapter.get(request.invocationId).status).toBe('stopped');
      expect(adapter.get(request.invocationId).events.at(-1)).toMatchObject({
        kind: 'interrupted',
        payload: { reason: 'cancelled' },
      });
      await adapter.cancel(invocation);
      expect(adapter.get(request.invocationId).status).toBe('stopped');
      await expect(adapter.start(request)).rejects.toThrow(/already used/);
    });

    it('persists terminal and stopped states across a store reopen (durable factories)', async () => {
      const { adapter, request, inspectIntents } = make({ durable: true });
      if (!inspectIntents) {
        return; // in-memory factory: persistence is not part of its contract
      }
      const invocation = await adapter.start(request);
      await adapter.finish(invocation, {
        providerStatus: 'completed',
        exitCode: 0,
        processAlive: false,
      });
      expect(inspectIntents().find((i) => i.invocationId === request.invocationId)?.state).toBe(
        'terminal',
      );
      const second = await adapter.start({ ...request, invocationId: 'inv-contract-2' });
      await adapter.cancel(second);
      expect(inspectIntents().find((i) => i.invocationId === 'inv-contract-2')?.state).toBe(
        'stopped',
      );
    });

    it('requires reconciliation before retrying an uncertain invocation', async () => {
      const { adapter, request } = make({ durable: true });
      const first = await adapter.start(request);
      await adapter.finish(first, {
        providerStatus: 'completed',
        exitCode: 0,
        processAlive: true,
      });
      await expect(adapter.start(request)).rejects.toThrow(/reconcile/);
      expect(await adapter.reconcileUncertain(request.invocationId)).toBe(true);
      const retry = await adapter.start(request);
      expect(retry.attempt).toBe(2);
      expect(retry.status).toBe('running');
    });

    it('records one decision for duplicate approvals and denies out-of-scope actions', async () => {
      const { adapter, request } = make({});
      const invocation = await adapter.start(request);
      const input = {
        nativeCorrelation: 'n-1',
        invocationId: request.invocationId,
        sessionId: request.sessionId,
        runRevision: request.runRevision,
        policy: 'read-only',
        action: 'read' as const,
        target: 'src/read.ts',
      };
      const first = adapter.requestApproval(input);
      const duplicate = adapter.requestApproval(input);
      expect(duplicate.hostKey).toBe(first.hostKey);
      const decision = await adapter.respondDecision(first.hostKey, {
        invocation,
        currentRunRevision: request.runRevision,
        currentPolicy: 'read-only',
      });
      expect(decision.kind).toBe('approved');
      const again = await adapter.respondDecision(first.hostKey, {
        invocation,
        currentRunRevision: request.runRevision,
        currentPolicy: 'read-only',
      });
      expect(again.kind).toBe('duplicate');

      const write = adapter.requestApproval({
        ...input,
        nativeCorrelation: 'n-2',
        action: 'write',
      });
      const writeDecision = await adapter.respondDecision(write.hostKey, {
        invocation,
        currentRunRevision: request.runRevision,
        currentPolicy: 'read-only',
      });
      expect(['denied', 'denied-out-of-scope']).toContain(writeDecision.kind);
    });

    it('never leaks raw provider output or secrets into buffered output or events', async () => {
      const secret = 'sk-live-abcdef1234567890';
      const { adapter, request } = make({ frames: [`Bearer ${secret}`, 'safe output'] });
      const invocation = await adapter.start(request);
      const serialized = JSON.stringify(invocation);
      expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain('Bearer ');
      expect(invocation.bufferedOutput.join('')).toContain('[REDACTED]');
      for (const event of invocation.events) {
        expect(event.payload).not.toHaveProperty('rawOutput');
      }
    });

    it('reports missing and incompatible probe states distinctly', async () => {
      for (const state of ['missing-installation', 'incompatible-version'] as const) {
        const { adapter } = make({ probeState: state });
        await expect((await adapter.probe()).state).toBe(state);
      }
    });
  });
}
