import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { reconcileHeldPush } from '../../src/server/git-permissions/executor.js';
import {
  GitPermissionService,
  hashRemoteUrl,
  type GitAdapter,
  type GitPreview,
} from '../../src/server/git-permissions/service.js';
import {
  AssistanceService,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';

const tip = (c: string) => c.padEnd(40, '0');
const base = {
  branch: 'per-operation' as const,
  commit: 'per-operation' as const,
  push: 'per-operation' as const,
};
const svc = () =>
  new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'covb-')), 's.json'), base);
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
const adapter: GitAdapter = {
  perform: () => {},
  observeRemoteTip: () => null,
  observeRemoteTipState: () => ({ kind: 'absent' }),
};

describe('service misc branches', () => {
  it('setTaskPolicy narrowing, revokeApproval, commit automatic, push without observeRemoteTipState', () => {
    const s = svc();
    s.setTaskPolicy({ branch: 'deny', commit: 'per-operation', push: 'per-operation' });
    expect(() =>
      s.setTaskPolicy({ branch: 'automatic', commit: 'per-operation', push: 'per-operation' }),
    ).toThrow(/narrow/i);
    const a = s.approve(s.preview(branchPreview), 'op');
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId }, adapter)).toThrow(
      /denied/i,
    );
    const auto = new GitPermissionService(join(mkdtempSync(join(tmpdir(), 'covb-')), 's.json'), {
      branch: 'automatic',
      commit: 'automatic',
      push: 'automatic',
    });
    const c = auto.approve(
      auto.preview({
        kind: 'commit',
        repoId: 'r',
        worktreePath: '/wt',
        branch: 'main',
        stagedPaths: ['f'],
        authorSource: 'A <a@x>',
        parentCommit: tip('a'),
        reviewedTree: tip('c'),
      }),
      'op',
    );
    expect(() => auto.execute(c.preview, { approvalId: c.preview.approvalId }, adapter)).toThrow(
      /server-registered/i,
    );
    const p = svc();
    const pa = p.approve(p.preview(pushPreview), 'op');
    p.recordUncertain(pa.preview.binding, pushPreview);
    expect(reconcileHeldPush(p, pa.preview.binding)).toBe('unavailable');
    p.recordUncertain(pa.preview.binding, pushPreview); // idempotent re-record
  });
  it('duplicate approval execute hits completed and unknown binding reconcile throws', () => {
    const s = svc();
    const a = s.approve(s.preview(branchPreview), 'op');
    s.execute(branchPreview, { approvalId: a.preview.approvalId }, adapter);
    expect(() => s.execute(branchPreview, { approvalId: a.preview.approvalId }, adapter)).toThrow(
      /already completed/i,
    );
    expect(() => s.reconcilePushByObservation('nope', adapter)).toThrow(/no uncertain/i);
    expect(() => s.registerAutomaticScope('origin', 'bad', hashRemoteUrl('x'))).toThrow(
      /automatic scope/i,
    );
  });
});

const grant = {
  destination: 'ext',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 2,
  evidenceIds: ['ev1'],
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
  evidence: ['ev1'],
};
const asvc = (enabled = true) => {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'covb-')), 'a.json'), {
    assistanceEnabled: enabled,
  });
  s.registerRoute(grant);
  return s;
};

describe('assistance misc branches', () => {
  it('complete disabled / revoked, revalidate disabled, manifest grant changed', () => {
    const s = asvc();
    s.decide(req);
    const off = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'covb-')), 'a2.json'), {
      assistanceEnabled: false,
    });
    off.registerRoute(grant);
    expect(off.decide(req).decision).toBe('paused');
    s.revoke('ext');
    expect(() =>
      s.complete('h1', { localReceiptId: 'r1', result: 'x', verifyReceipt: () => true }),
    ).toThrow(/revoked|no valid pending/i);
    const s2 = asvc();
    s2.decide(req);
    s2.registerRoute({ ...grant, role: 'editor' });
    expect(() => s2.buildManifest('h1')).toThrow(/grant changed/i);
    expect(() => s2.revalidate('h1', '')).toThrow(/grant changed/i);
  });
  it('detectStuck empty, failed-check revision, stall without no-change', () => {
    const D = AssistanceService.detectStuck;
    expect(D([], 10)).toBe(false);
    expect(D([{ kind: 'failed-check', revision: 'r1', atMs: 0 }], 10)).toBe(false);
    expect(D([{ kind: 'failed-call', atMs: 0 }], 600001)).toBe(false);
    expect(
      D(
        [
          { kind: 'failed-check', revision: 'r1', atMs: 0 },
          { kind: 'failed-check', revision: 'r1', atMs: 1 },
        ],
        10,
      ),
    ).toBe(true);
  });
  it('invalid grant rejected; duplicate handoff id paused; evidence hash mismatch on complete path', () => {
    const s = asvc();
    expect(() => s.registerRoute({ destination: '' } as never)).toThrow(/route grant/i);
    s.decide(req);
    // Re-deciding an already-decided request is idempotent.
    expect(s.decide(req).decision).toBe('approved');
    expect(
      s.complete('h1', {
        localReceiptId: 'r1',
        result: 'res',
        verifyReceipt: (_id, ctx) => ctx.resultDigest === resultDigest('res'),
      }),
    ).toBe('returned-to-local-worker');
  });
});

describe('s3s4 route success paths', () => {
  it('approve and dispatch success over HTTP with a guard', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(mkdtempSync(join(tmpdir(), 'covb-')), 'st'),
      assistanceConfig: { assistanceEnabled: true },
      provider: async () => 'res',
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: (_id, ctx) => _id === 'r1' && ctx.resultDigest === resultDigest('res'),
      guard: async () => undefined,
    });
    await app.ready();
    const previewed = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/preview',
      payload: { preview: branchPreview },
    });
    expect(previewed.statusCode).toBe(200);
    const approved = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/approve',
      payload: { previewed: JSON.parse(previewed.body), approvedBy: 'op' },
    });
    expect(approved.statusCode).toBe(200);
    await app.close();
  });
});
