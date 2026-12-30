import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AssistanceService,
  evidenceHash,
  resultDigest,
  type HandoffRequest,
} from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';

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
function svc(enabled = true) {
  const s = new AssistanceService(join(mkdtempSync(join(tmpdir(), 'rt-')), 's.json'), {
    assistanceEnabled: enabled,
  });
  s.registerRoute(grant);
  return s;
}
const verify = (id: string, ctx: { handoffId: string; resultDigest: string }) =>
  id === 'r1' && ctx.handoffId === 'h1' && ctx.resultDigest === resultDigest('result');

describe('assistance decisions', () => {
  it('pauses on unknown destination, forbidden trigger, evidence ids, role, budget, disabled', () => {
    const s = svc();
    expect(s.decide({ ...req, destination: 'unknown' }).decision).toBe('paused');
    expect(s.decide({ ...req, trigger: 'repair' }).decision).toBe('paused');
    expect(s.decide({ ...req, evidence: ['evX'] }).decision).toBe('paused');
    expect(s.decide({ ...req, role: 'editor' }).decision).toBe('paused');
    expect(s.decide({ ...req, budgetRemaining: 0 }).decision).toBe('paused');
    expect(svc(false).decide(req).decision).toBe('paused');
    expect(s.decide({ ...req, preset: 'local-worker' }).decision).toBe('paused');
    expect(s.decide(req).decision).toBe('approved');
  });
  it('complete requires a verified, bound, single-use receipt', () => {
    const s = svc();
    s.decide(req);
    expect(() =>
      s.complete('h1', { localReceiptId: 'r1', result: 'result', verifyReceipt: () => false }),
    ).toThrow(/not verified/i);
    expect(
      s.complete('h1', { localReceiptId: 'r1', result: 'result', verifyReceipt: verify }),
    ).toBe('returned-to-local-worker');
    expect(() =>
      s.complete('h1', { localReceiptId: 'r1', result: 'result', verifyReceipt: verify }),
    ).toThrow(/no valid pending/i);
  });
  it('revocation during provider wait delivers nothing', async () => {
    const s = svc();
    const out: string[] = [];
    const result = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          s.revoke('ext-reviewer');
          return 'res';
        },
        deliverToLocalWorker: async () => {
          out.push('delivered');
          return 'r1';
        },
        verifyReceipt: verify,
      },
      req,
    );
    expect(result.status).toBe('paused');
    expect(out).toEqual([]);
  });
  it('buildManifest is scoped and revalidate rejects changed evidence', () => {
    const s = svc();
    s.decide(req);
    const m = s.buildManifest('h1');
    expect(Object.keys(m).sort()).toEqual([
      'dataClasses',
      'destination',
      'evidence',
      'evidenceHash',
      'id',
      'planSegment',
      'preset',
      'role',
      'trigger',
    ]);
    expect(m.evidence).toEqual(['ev1']);
    expect(m.evidenceHash).toBe(evidenceHash(['ev1']));
    expect(() => s.revalidate('h1', evidenceHash(['other']))).toThrow(/evidence changed/i);
  });
  it('corrupt state blocks; strict grant validation rejects missing maxRoundsPerSegment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rt-'));
    const p = join(dir, 's.json');
    writeFileSync(p, JSON.stringify({ grants: [{ destination: 'd', role: 'r' }] }), 'utf8');
    expect(() => new AssistanceService(p, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
  });
});

describe('detectStuck / reviewerFallback', () => {
  it('groups failed calls by callId; unrelated failures do not stick', () => {
    const D = AssistanceService.detectStuck;
    expect(
      D(
        [
          { kind: 'failed-call', callId: 'a', atMs: 0 },
          { kind: 'failed-call', callId: 'b', atMs: 1 },
          { kind: 'failed-call', callId: 'c', atMs: 2 },
        ],
        10,
      ),
    ).toBe(false);
    expect(
      D(
        [
          { kind: 'failed-call', callId: 'a', atMs: 0 },
          { kind: 'failed-call', callId: 'a', atMs: 1 },
          { kind: 'failed-call', callId: 'a', atMs: 2 },
        ],
        10,
      ),
    ).toBe(true);
    expect(
      D(
        [
          { kind: 'failed-call', atMs: 0 },
          { kind: 'failed-call', atMs: 1 },
          { kind: 'failed-call', atMs: 2 },
        ],
        10,
      ),
    ).toBe(true);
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
  it('stall excludes wait intervals', () => {
    const D = AssistanceService.detectStuck;
    const ev = [
      { kind: 'failed-call' as const, callId: 'a', atMs: 0 },
      { kind: 'no-change' as const, atMs: 100 },
    ];
    expect(D(ev, 600001, [{ startMs: 0, endMs: 600000 }])).toBe(false);
    expect(D(ev, 600001, [])).toBe(true);
  });
  it('retry boundaries and a non-default schedule', () => {
    const F = AssistanceService.reviewerFallback;
    expect(F(0, 4999, ['d'])).toEqual({ action: 'pause' });
    expect(F(0, 5000, ['d'])).toEqual({ action: 'retry' });
    expect(F(2, 30000, ['d'])).toEqual({ action: 'retry' });
    expect(F(3, 59999, ['d'])).toEqual({ action: 'pause' });
    expect(F(3, 60000, ['d'])).toEqual({ action: 'fallback', destination: 'd' });
    expect(F(0, 999, ['d'], { delaysMs: [1000], fallbackAtMs: 2000 })).toEqual({ action: 'pause' });
    expect(F(0, 1000, ['d'], { delaysMs: [1000], fallbackAtMs: 2000 })).toEqual({
      action: 'retry',
    });
    expect(F(1, 2000, ['d'], { delaysMs: [1000], fallbackAtMs: 2000 })).toEqual({
      action: 'fallback',
      destination: 'd',
    });
  });
});
