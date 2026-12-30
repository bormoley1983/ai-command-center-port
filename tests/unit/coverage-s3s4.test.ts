import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPolicy,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import { performGitOperation } from '../../src/server/git-permissions/executor.js';
import {
  AssistanceService,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
const branchPreview: GitPreview = {
  kind: 'branch',
  repoId: 'r',
  worktreePath: '/wt',
  sourceBranch: 'main',
  targetBranch: 'feat',
  expectedTip: tip('a'),
};
const pushPreview: GitPreview = {
  kind: 'push',
  repoId: 'r',
  worktreePath: '/wt',
  remoteId: 'origin',
  sourceCommit: tip('b'),
  destinationRef: 'refs/heads/feat',
  expectedRemoteTip: 'absent',
  pushUrlHash: hashRemoteUrl('https://x/r.git'),
};
const okAdapter: GitAdapter = {
  perform: () => {},
  observeRemoteTip: (p) => (p.kind === 'push' ? p.sourceCommit! : null),
  observeRemoteTipState: (p) =>
    p.kind === 'push' ? { kind: 'present', tip: p.sourceCommit! } : { kind: 'absent' },
};
const svc = (policy: GitPolicy = base) =>
  new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'cov-')), 's.json'), policy);

describe('service execution outcomes', () => {
  it('executes approved branch/commit and rejects missing approval / wrong adapter', () => {
    const s = svc();
    const a = s.approve(s.preview(branchPreview), 'op');
    expect(s.execute(branchPreview, { approvalId: a.preview.approvalId }, okAdapter)).toMatchObject(
      { status: 'completed' },
    );
    expect(() => s.execute(branchPreview, { approvalId: 'nope' }, okAdapter)).toThrow(
      /completed|approval/i,
    );
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId })).toThrow(
      /adapter/i,
    );
  });
  it('automatic push requires matching pushUrlHash scope; revoke removes it', () => {
    const s = svc({ branch: 'per-operation', commit: 'per-operation', push: 'automatic' });
    s.registerAutomaticScope('origin', 'refs/heads/feat', hashRemoteUrl('https://x/r.git'));
    const a = s.approve(s.preview(pushPreview), 'op');
    expect(s.execute(pushPreview, { approvalId: a.preview.approvalId }, okAdapter)).toMatchObject({
      status: 'completed',
    });
    const b = s.approve(
      s.preview({ ...pushPreview, pushUrlHash: hashRemoteUrl('https://other/r.git') }),
      'op',
    );
    expect(() =>
      s.execute(
        { ...pushPreview, pushUrlHash: hashRemoteUrl('https://other/r.git') },
        { approvalId: b.preview.approvalId },
        okAdapter,
      ),
    ).toThrow(/server-registered|automatic scope/i);
    s.revokeAutomaticScope('origin', 'refs/heads/feat');
    const other = { ...pushPreview, destinationRef: 'refs/heads/other' };
    const c = s.approve(s.preview(other), 'op');
    expect(() => s.execute(other, { approvalId: c.preview.approvalId }, okAdapter)).toThrow(
      /server-registered|automatic/i,
    );
  });
  it('performGitOperation rejects non-push without adapter path and recordUncertain guards', () => {
    const s = svc();
    const a = s.approve(s.preview(branchPreview), 'op');
    expect(() => performGitOperation(s, branchPreview, a.preview.approvalId)).toThrow(
      /worktree|git command/i,
    );
    expect(() => s.recordUncertain(a.preview.binding, branchPreview)).toThrow(/only push/i);
  });
});

const grant = {
  destination: 'ext',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 1,
};
const req: HandoffRequest = {
  id: 'h1',
  planSegment: 'seg',
  preset: 'local-with-assistance',
  trigger: 'stall',
  destination: 'ext',
  dataClasses: ['diagnosis'],
  budgetRemaining: 1,
  role: 'reviewer',
};
const asvc = () => {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'cov-')), 'a.json'), {
    assistanceEnabled: true,
  });
  s.registerRoute(grant);
  return s;
};

describe('assistance completion paths', () => {
  it('dispatches successfully with verified receipt and returns manifest evidence', async () => {
    const s = asvc();
    const seen: string[] = [];
    const out = await dispatchAssistance(
      {
        assistance: s,
        provider: async (m) => {
          seen.push(m.destination);
          return 'res';
        },
        deliverToLocalWorker: async () => 'r1',
        verifyReceipt: (id, ctx) => id === 'r1' && ctx.resultDigest === resultDigest('res'),
      },
      req,
    );
    expect(out).toEqual({ status: 'dispatched', receiptId: 'r1' });
    expect(seen).toEqual(['ext']);
  });
  it('round limit pauses the second handoff; revoke invalidates pending', () => {
    const s = asvc();
    expect(s.decide(req).decision).toBe('approved');
    expect(s.decide({ ...req, id: 'h2' }).decision).toBe('paused');
    s.revoke('ext');
    expect(() => s.buildManifest('h1')).toThrow(/no valid pending/i);
  });
  it('audit returns entries and complete rejects unverified receipts', () => {
    const s = asvc();
    s.decide(req);
    expect(s.audit().length).toBe(1);
    expect(() =>
      s.complete('h1', { localReceiptId: 'r1', result: 'res', verifyReceipt: () => false }),
    ).toThrow(/not verified/i);
  });
});

describe('s3s4 routes error paths', () => {
  it('approve/execute/decide/dispatch-503 behave', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, { stateDir: join(mkdtempSync(join(tmpdir(), 'cov-')), 'st') });
    await app.ready();
    const badApprove = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/approve',
      payload: { previewed: {}, approvedBy: 'op' },
    });
    expect(badApprove.statusCode).toBe(400);
    const badExec = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/execute',
      payload: { preview: branchPreview, approvalId: 'x' },
    });
    expect(badExec.statusCode).toBe(409);
    const badDecide = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/decide',
      payload: { request: { ...req, preset: 'unknown' } },
    });
    expect(badDecide.statusCode).toBe(400);
    const noProvider = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: req },
    });
    expect(noProvider.statusCode).toBe(503);
    await app.close();
  });
});
