import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';
import { dispatchAssistance } from '../../src/server/routing/gated-dispatch.js';

const grant = {
  destination: 'ext-reviewer',
  role: 'reviewer',
  dataClasses: ['diagnosis', 'diff'],
  triggers: ['repeated-check', 'stall'],
  localOnlyCeiling: false,
  maxRoundsPerSegment: 1,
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
  evidence: ['log-1'],
};
function svc(enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), 'routing-'));
  const s = new AssistanceService(join(dir, 'state.json'), { assistanceEnabled: enabled });
  s.registerRoute(grant);
  return s;
}

describe('AssistanceService remediation', () => {
  it('refuses unsupported modes, disabled assistance, unknown destination and unapproved data', () => {
    expect(() => svc().decide({ ...req, preset: 'team-writes' })).toThrow(/unsupported/i);
    expect(svc(false).decide(req).decision).toBe('paused');
    expect(svc().decide({ ...req, destination: 'unknown-host' }).decision).toBe('paused');
    expect(svc().decide({ ...req, dataClasses: ['full-conversation'] }).decision).toBe('paused');
    expect(svc().decide({ ...req, trigger: 'repair' }).decision).toBe('paused');
    expect(svc().decide({ ...req, budgetRemaining: 0 }).decision).toBe('paused');
    expect(svc().decide({ ...req, role: 'worker' }).decision).toBe('paused');
  });
  it('approved handoff reserves one round atomically and returns only with a verified local receipt', () => {
    const s = svc();
    expect(s.decide(req).decision).toBe('approved');
    expect(s.decide({ ...req, id: 'h2' }).decision).toBe('paused'); // round exhausted
    expect(() => s.complete('h1', { localReceiptId: '' })).toThrow(/receipt/i);
    expect(() => s.complete('h1', { localReceiptId: 'r1', verifyReceipt: () => false })).toThrow(
      /not verified/i,
    );
    expect(s.complete('h1', { localReceiptId: 'r1', verifyReceipt: () => true })).toBe(
      'returned-to-local-worker',
    );
    expect(() => s.complete('h1', { localReceiptId: 'r2' })).toThrow(/no valid pending/i);
  });
  it('grant revision change (narrowed consent) blocks completion', () => {
    const s = svc();
    s.decide(req);
    s.registerRoute({ ...grant, localOnlyCeiling: true });
    expect(() => s.complete('h1', { localReceiptId: 'r1' })).toThrow(/grant changed/i);
  });
  it('revocation blocks completion and duplicate ids are refused', () => {
    const s = svc();
    s.decide(req);
    expect(s.decide({ ...req, id: 'h2' }).decision).toBe('paused'); // round exhausted
    s.revoke('ext-reviewer');
    expect(() => s.complete('h1', { localReceiptId: 'r1' })).toThrow(/revoked/i);
    const s2 = svc();
    s2.registerRoute({ ...grant, maxRoundsPerSegment: 5 });
    s2.decide(req);
    expect(s2.decide(req).decision).toBe('paused'); // duplicate id
  });
  it('corrupt state blocks decisions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routing-'));
    const path = join(dir, 's.json');
    writeFileSync(path, 'nope', 'utf8');
    expect(() => new AssistanceService(path, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
    writeFileSync(path, '{"grants":{}}', 'utf8');
    expect(() => new AssistanceService(path, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
  });
  it('detectStuck uses a sliding last-five window and distinct revisions', () => {
    const fc = (atMs: number, callId?: string) => ({ kind: 'failed-call' as const, atMs, callId });
    expect(AssistanceService.detectStuck([fc(0), fc(1), fc(2), fc(3, 'x'), fc(4)], 5)).toBe(true);
    // six events: first three failures fall out of the last five
    expect(
      AssistanceService.detectStuck(
        [
          fc(0),
          fc(1),
          fc(2),
          { kind: 'no-change' as const, atMs: 3 },
          { kind: 'no-change' as const, atMs: 4 },
          { kind: 'no-change' as const, atMs: 5 },
        ],
        6,
      ),
    ).toBe(false);
    expect(
      AssistanceService.detectStuck(
        [
          { kind: 'failed-check' as const, revision: 'r1', atMs: 0 },
          { kind: 'failed-check' as const, revision: 'r1', atMs: 1 },
        ],
        2,
      ),
    ).toBe(true);
    expect(
      AssistanceService.detectStuck(
        [
          { kind: 'failed-call' as const, atMs: 0 },
          { kind: 'no-change' as const, atMs: 600001 },
        ],
        600001,
      ),
    ).toBe(true);
  });
  it('reviewerFallback waits before delays, retries at/after, falls back at 60s', () => {
    expect(AssistanceService.reviewerFallback(0, 4999, ['alt'])).toEqual({ action: 'pause' });
    expect(AssistanceService.reviewerFallback(0, 5000, ['alt'])).toEqual({ action: 'retry' });
    expect(AssistanceService.reviewerFallback(1, 14999, ['alt'])).toEqual({ action: 'pause' });
    expect(AssistanceService.reviewerFallback(1, 15000, ['alt'])).toEqual({ action: 'retry' });
    expect(AssistanceService.reviewerFallback(2, 30000, ['alt'])).toEqual({ action: 'retry' });
    expect(AssistanceService.reviewerFallback(3, 59999, ['alt'])).toEqual({ action: 'pause' });
    expect(AssistanceService.reviewerFallback(3, 60000, ['alt'])).toEqual({
      action: 'fallback',
      destination: 'alt',
    });
    expect(AssistanceService.reviewerFallback(3, 60000, [])).toEqual({ action: 'pause' });
  });
  it('gated dispatch makes zero provider calls when paused and completes only via verified receipt', async () => {
    const s = svc(false);
    let calls = 0;
    const out = await dispatchAssistance(
      {
        assistance: s,
        provider: async () => {
          calls++;
          return 'review';
        },
        deliverToLocalWorker: async () => 'receipt-1',
        verifyReceipt: () => true,
      },
      req,
    );
    expect(out).toEqual({ status: 'paused', reason: expect.stringContaining('disabled') });
    expect(calls).toBe(0);

    const s2 = svc();
    const out2 = await dispatchAssistance(
      {
        assistance: s2,
        provider: async () => {
          calls++;
          return 'review';
        },
        deliverToLocalWorker: async () => 'receipt-1',
        verifyReceipt: (id) => id === 'receipt-1',
      },
      req,
    );
    expect(out2).toEqual({ status: 'dispatched', receiptId: 'receipt-1' });
    expect(calls).toBe(1);
  });
});
