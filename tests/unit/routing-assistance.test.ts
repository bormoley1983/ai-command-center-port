import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';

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
  });
  it('approved handoff reserves one round, persists, returns only with local receipt', () => {
    const s = svc();
    const d = s.decide(req);
    expect(d).toMatchObject({
      decision: 'approved',
      returnTo: 'local-worker',
      destination: 'ext-reviewer',
      trigger: 'repeated-check',
    });
    expect(s.decide({ ...req, id: 'h2' }).decision).toBe('paused'); // round exhausted
    expect(() => s.complete('h1', { localReceiptId: '' })).toThrow(/receipt/i);
    expect(s.complete('h1', { localReceiptId: 'local-1' })).toBe('returned-to-local-worker');
    expect(() => s.complete('h1', { localReceiptId: 'local-2' })).toThrow(/no valid/i); // replay
    expect(s.audit()[0]).toMatchObject({ destination: 'ext-reviewer', trigger: 'repeated-check' });
  });
  it('revocation while waiting invalidates pending and survives restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routing-'));
    const path = join(dir, 'state.json');
    const s1 = new AssistanceService(path, { assistanceEnabled: true });
    s1.registerRoute(grant);
    s1.decide(req);
    s1.revoke('ext-reviewer');
    const s2 = new AssistanceService(path, { assistanceEnabled: true });
    expect(() => s2.complete('h1', { localReceiptId: 'x' })).toThrow(/no valid|revoked/i);
    expect(s2.decide({ ...req, id: 'h9' }).decision).toBe('paused');
    writeFileSync(path, 'bad', 'utf8');
    expect(() => new AssistanceService(path, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
  });
  it('local-only ceiling pauses even with a grant; stuck detection and ADR 0008 fallback timing', () => {
    const s = svc();
    s.registerRoute({ ...grant, localOnlyCeiling: true });
    expect(s.decide(req).decision).toBe('paused');
    expect(
      AssistanceService.detectStuck(
        [
          { kind: 'failed-call', atMs: 0 },
          { kind: 'failed-call', atMs: 1 },
          { kind: 'failed-call', atMs: 2 },
        ],
        3,
      ),
    ).toBe(true);
    expect(
      AssistanceService.detectStuck(
        [
          { kind: 'failed-check', revision: 'r', atMs: 0 },
          { kind: 'failed-check', revision: 'r', atMs: 1 },
        ],
        2,
      ),
    ).toBe(true);
    expect(AssistanceService.detectStuck([], 0)).toBe(false);
    expect(AssistanceService.reviewerFallback(0, 1000, ['alt'])).toEqual({ action: 'retry' });
    expect(AssistanceService.reviewerFallback(3, 61000, ['alt'])).toEqual({
      action: 'fallback',
      destination: 'alt',
    });
    expect(AssistanceService.reviewerFallback(3, 61000, [])).toEqual({ action: 'pause' });
  });
});

describe('AssistanceService coverage edges', () => {
  it('shape-corrupt, duplicate revoke, stall detection, fallback boundaries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routing-'));
    const path = join(dir, 's.json');
    writeFileSync(path, '{}', 'utf8');
    expect(() => new AssistanceService(path, { assistanceEnabled: true }).decide(req)).toThrow(
      /corrupt/i,
    );
    const s = svc();
    s.revoke('ext-reviewer');
    s.revoke('ext-reviewer');
    expect(AssistanceService.detectStuck([{ kind: 'failed-check', atMs: 0 }], 1)).toBe(false);
    expect(AssistanceService.detectStuck([{ kind: 'no-change', atMs: 0 }], 1)).toBe(false);
    expect(
      AssistanceService.detectStuck(
        [
          { kind: 'failed-call', atMs: 0 },
          { kind: 'no-change', atMs: 600000 },
        ],
        600001,
      ),
    ).toBe(true);
    expect(AssistanceService.reviewerFallback(0, 6000, ['alt'])).toEqual({ action: 'pause' });
    expect(AssistanceService.reviewerFallback(2, 30000, ['alt'])).toEqual({ action: 'pause' });
  });
});
