import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AssistanceService,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';
import {
  GitPermissionService,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';

const grant = {
  destination: 'ext-reviewer',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['repeated-check', 'stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 2,
  evidenceIds: ['ev1', 'ev2'],
};
const req: HandoffRequest = {
  id: 'h1',
  planSegment: 'seg1',
  preset: 'local-with-assistance',
  trigger: 'repeated-check',
  destination: 'ext-reviewer',
  dataClasses: ['diagnosis'],
  budgetRemaining: 1,
  role: 'reviewer',
  evidence: ['ev1'],
};
function svc(budgetReader?: (planSegment: string) => number | undefined) {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'rt7-')), 's.json'), {
    assistanceEnabled: true,
    ...(budgetReader ? { budgetReader } : {}),
  });
  s.registerRoute(grant);
  return s;
}
const verify = (id: string, ctx: { handoffId: string; resultDigest: string }) =>
  id === 'r1' && ctx.handoffId === 'h1' && ctx.resultDigest === resultDigest('result');

describe('persisted dispatch lease', () => {
  it('claim is exclusive across instances and releases only by token', () => {
    const p = join(mkdtempSync(join(tmpdir(), 'rt7-')), 's.json');
    const a = new AssistanceService(p, { assistanceEnabled: true });
    const b = new AssistanceService(p, { assistanceEnabled: true });
    const lease = a.claimDispatch('h1');
    expect(lease).toBeTruthy();
    expect(b.claimDispatch('h1')).toBeNull();
    b.releaseDispatch('h1', 'wrong-token');
    expect(a.claimDispatch('h1')).toBeNull();
    a.releaseDispatch('h1', lease!);
    expect(b.claimDispatch('h1')).toBeTruthy();
  });

  it('concurrent dispatch pauses the second caller instead of re-sending', async () => {
    const s = svc();
    let providerCalls = 0;
    const deps = {
      assistance: s,
      provider: async () => {
        providerCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return 'result';
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: verify,
    };
    const [first, second] = await Promise.all([
      dispatchAssistance(deps, req),
      dispatchAssistance(deps, req),
    ]);
    expect(providerCalls).toBe(1);
    expect([first.status, second.status].sort()).toEqual(['dispatched', 'paused']);
  });

  it('pauses when another dispatch holds the persisted lease', async () => {
    const s = svc();
    const held = s.claimDispatch('h1');
    expect(held).toBeTruthy();
    const result = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => 'result',
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      },
      req,
    );
    expect(result).toMatchObject({ status: 'paused', reason: /already in progress/ });
    s.releaseDispatch('h1', held!);
  });

  it('skipDecide still leases and revalidates before delivery', async () => {
    const s = svc();
    s.decide(req);
    const result = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => 'result',
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      },
      req,
      { skipDecide: true },
    );
    expect(result).toEqual({ status: 'dispatched', receiptId: 'r1' });
  });

  it('revalidates budget fresh before provider disclosure', async () => {
    let budget = 10;
    const s = svc(() => budget);
    let providerCalled = false;
    // Budget drops between decide and dispatch: simulate by flipping
    // the reader after the decide call inside dispatchAssistance.
    const origDecide = s.decide.bind(s);
    s.decide = (r: HandoffRequest) => {
      const d = origDecide(r);
      budget = 0;
      return d;
    };
    const result = await dispatchAssistance(
      {
        assistance: s,
        budgetReader: () => budget,
        provider: async () => {
          providerCalled = true;
          return 'result';
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: verify,
      },
      req,
    );
    expect(result).toMatchObject({ status: 'paused' });
    expect(providerCalled).toBe(false);
  });
});

describe('persisted push in-flight state', () => {
  it('a second instance sees the in-flight push under the lock', async () => {
    const p = join(mkdtempSync(join(tmpdir(), 'gp7-')), 's.json');
    const policy = {
      branch: 'per-operation' as const,
      commit: 'per-operation' as const,
      push: 'per-operation' as const,
    };
    const a = new GitPermissionService(p, policy);
    const b = new GitPermissionService(p, policy);
    const tip = (c: string) => c.padEnd(40, '0');
    const preview: GitPreview = {
      kind: 'push',
      repoId: '1',
      worktreePath: '/wt',
      remoteId: 'origin',
      sourceCommit: tip('a'),
      destinationRef: 'refs/heads/feature',
      pushUrlHash: 'h1',
      expectedRemoteTip: tip('b'),
    };
    const approved = a.approve(a.preview(preview), 'actor');
    let innerError: Error | undefined;
    const blocking: GitAdapter = {
      perform: () => {
        // Second instance tries to dispatch the same binding mid-flight.
        try {
          b.execute(preview, { approvalId: approved.preview.approvalId }, blocking);
        } catch (e) {
          innerError = e as Error;
        }
        throw new Error('network down');
      },
      observeRemoteTip: () => null,
    };
    expect(() => a.execute(preview, { approvalId: approved.preview.approvalId }, blocking)).toThrow(
      /uncertain/,
    );
    expect(innerError?.message).toMatch(/already in progress/);
  });
});
