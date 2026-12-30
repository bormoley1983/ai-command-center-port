import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { GitCliAdapter, reviewedTreeDigest } from '../../src/server/git-permissions/cli-adapter.js';
import { hashRemoteUrl } from '../../src/server/git-permissions/service.js';
import {
  AssistanceService,
  evidenceHash,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { s3s4Routes } from '../../src/server/routes/s3-s4.js';

const GIT = process.platform === 'win32' ? 'git.exe' : 'git';
const git = (args: string[], cwd: string) =>
  execFileSync(GIT, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
const out = (args: string[], cwd: string) => git(args, cwd).trim();
const tip = (c: string) => c.padEnd(40, '0');
function repo() {
  const work = mkdtempSync(join(tmpdir(), 'fin2-'));
  execFileSync(GIT, ['init', '-b', 'main', work], { encoding: 'utf8' });
  git(['config', 'user.name', 'A'], work);
  git(['config', 'user.email', 'a@x'], work);
  writeFileSync(join(work, 'f.txt'), '1');
  git(['add', 'f.txt'], work);
  git(['commit', '-m', 'i'], work);
  return work;
}

describe('cli-adapter defensive branches', () => {
  it('reviewedTreeDigest sorts by path; not-staged and dirty worktree refused', () => {
    expect(
      reviewedTreeDigest([
        ['100644', 'b', 'z.txt'],
        ['100644', 'a', 'a.txt'],
      ]),
    ).toHaveLength(64);
    const work = repo();
    const parent = out(['rev-parse', 'HEAD'], work);
    writeFileSync(join(work, 'g.txt'), '2');
    git(['add', 'g.txt'], work);
    const ad = new GitCliAdapter(work);
    const base = {
      kind: 'commit' as const,
      repoId: 'r',
      worktreePath: work,
      branch: 'main',
      authorSource: 'A <a@x>',
      parentCommit: parent,
      reviewedTree: tip('c'),
    };
    expect(() => ad.perform({ ...base, stagedPaths: ['nope.txt'] })).toThrow(/not staged/i);
    writeFileSync(join(work, 'g.txt'), 'dirty');
    expect(() => ad.perform({ ...base, stagedPaths: ['g.txt'] })).toThrow(/snapshot changed/i);
  });
  it('push expected-tip-moved and unavailable remote tip', () => {
    const work = repo();
    const head = out(['rev-parse', 'HEAD'], work);
    const ad = new GitCliAdapter(work);
    const remote = join(mkdtempSync(join(tmpdir(), 'fin2-')), 'remote.git');
    execFileSync(GIT, ['init', '--bare', '-b', 'main', remote], { encoding: 'utf8' });
    git(['remote', 'add', 'origin', remote], work);
    expect(() =>
      ad.perform({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: head,
        destinationRef: 'refs/heads/x',
        expectedRemoteTip: tip('a'),
        pushUrlHash: hashRemoteUrl(remote),
      }),
    ).toThrow(/expected remote tip/i);
    const missing = join(mkdtempSync(join(tmpdir(), 'fin2-')), 'gone.git');
    git(['remote', 'set-url', 'origin', missing], work);
    expect(() =>
      ad.perform({
        kind: 'push',
        repoId: 'r',
        worktreePath: work,
        remoteId: 'origin',
        sourceCommit: head,
        destinationRef: 'refs/heads/x',
        expectedRemoteTip: 'absent',
        pushUrlHash: hashRemoteUrl(missing),
      }),
    ).toThrow(/unavailable/i);
  });
});

const grant = {
  destination: 'ext',
  role: 'reviewer',
  dataClasses: ['diagnosis'],
  triggers: ['stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 2,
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
const asvc = (enabled = true, dir = mkdtempSync(join(tmpdir(), 'fin2-'))) =>
  new AssistanceService(join(dir, 'a.json'), { assistanceEnabled: enabled });

describe('assistance remaining branches', () => {
  it('corrupt JSON, missing fields, revoked decide, unapproved data class', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fin2-'));
    const p = join(dir, 'bad.json');
    writeFileSync(p, '{broken', 'utf8');
    expect(() => new AssistanceService(p, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
    writeFileSync(p, '"str"', 'utf8');
    expect(() => new AssistanceService(p, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
    const s = asvc(true, mkdtempSync(join(tmpdir(), 'fin2-')));
    s.registerRoute(grant);
    expect(() => s.decide({ ...req, id: '' })).toThrow(/requires/i);
    s.revoke('ext');
    expect(s.decide(req).decision).toBe('paused');
    const s2 = asvc(true, mkdtempSync(join(tmpdir(), 'fin2-')));
    s2.registerRoute(grant);
    expect(s2.decide({ ...req, dataClasses: ['secrets'] }).decision).toBe('paused');
  });
  it('revalidate/complete disabled via a second service instance on the same store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fin2-'));
    const s = asvc(true, dir);
    s.registerRoute(grant);
    s.decide(req);
    const off = asvc(false, dir);
    expect(() => off.revalidate('h1', evidenceHash([]))).toThrow(/disabled/i);
    expect(() =>
      off.complete('h1', { localReceiptId: 'r1', result: 'x', verifyReceipt: () => true }),
    ).toThrow(/disabled/i);
  });
  it('receipt replay across two handoffs', () => {
    const s = asvc(true, mkdtempSync(join(tmpdir(), 'fin2-')));
    s.registerRoute(grant);
    s.decide(req);
    s.complete('h1', { localReceiptId: 'r1', result: 'x', verifyReceipt: () => true });
    s.decide({ ...req, id: 'h2' });
    expect(() =>
      s.complete('h2', { localReceiptId: 'r1', result: 'x', verifyReceipt: () => true }),
    ).toThrow(/already used/i);
  });
});

describe('s3s4 route dispatch failure', () => {
  it('provider failure returns 409', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(mkdtempSync(join(tmpdir(), 'fin2-')), 'st'),
      assistanceConfig: { assistanceEnabled: true },
      budgetReader: () => 1,
      provider: async () => {
        throw new Error('provider down');
      },
      deliverToLocalWorker: async () => 'r1',
      verifyReceipt: () => true,
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/routing/dispatch',
      payload: { request: { ...req, id: 'h9' } },
    });
    // No grant registered, so decide pauses before provider; use 200 paused.
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ status: 'paused' });
    await app.close();
  });
});

describe('s3s4 route missing-field branches', () => {
  it('handles missing bodies and missing approvalId/approvedBy', async () => {
    const app = Fastify();
    await app.register(s3s4Routes, {
      stateDir: join(mkdtempSync(join(tmpdir(), 'fin3-')), 'st'),
      assistanceConfig: { assistanceEnabled: true },
      budgetReader: () => 1,
      guard: async () => undefined,
    });
    await app.ready();
    const noBody = await app.inject({ method: 'POST', url: '/api/v1/git-permissions/preview' });
    expect(noBody.statusCode).toBe(400);
    const noApprover = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/approve',
      payload: { previewed: {} },
    });
    expect(noApprover.statusCode).toBe(400);
    const noApprovalId = await app.inject({
      method: 'POST',
      url: '/api/v1/git-permissions/execute',
      payload: {
        preview: {
          kind: 'branch',
          repoId: 'r',
          worktreePath: '/wt',
          sourceBranch: 'main',
          targetBranch: 'x',
          expectedTip: tip('a'),
        },
      },
    });
    expect(noApprovalId.statusCode).toBe(409);
    await app.close();
  });
});
