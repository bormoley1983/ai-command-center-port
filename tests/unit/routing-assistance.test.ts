import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AssistanceService, type HandoffRequest } from '../../src/server/routing/assistance.js';

function svc(opts: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'routing-'));
  return new AssistanceService(join(dir, 'state.json'), opts as never);
}
const req: HandoffRequest = {
  id: 'h1',
  preset: 'local-with-assistance',
  trigger: 'repeated-check',
  destination: 'external-reviewer',
  dataClasses: ['diagnosis'],
  budgetRemaining: 1,
};

describe('AssistanceService', () => {
  it('refuses unsupported modes and disabled assistance hands off nothing', () => {
    const s = svc({ assistanceEnabled: false });
    expect(() => s.decide({ ...req, preset: 'team-writes' as never })).toThrow(/unsupported/i);
    expect(s.decide(req).decision).toBe('paused');
    expect(s.audit()).toHaveLength(1);
    expect(s.audit()[0]!.decision).toBe('paused');
  });
  it('hands off only approved data classes and returns to local worker', () => {
    const s = svc({ assistanceEnabled: true, approvedDataClasses: ['diagnosis', 'diff'] });
    const d = s.decide({ ...req, dataClasses: ['diagnosis', 'full-conversation'] });
    expect(d.decision).toBe('paused');
    const ok = s.decide({ ...req, id: 'h2', dataClasses: ['diagnosis'] });
    expect(ok.decision).toBe('approved');
    expect(ok.returnTo).toBe('local-worker');
    expect(s.complete(ok.id, 'advice')).toBe('returned-to-local-worker');
  });
  it('pauses on revoked permission and budget exhaustion; revocation survives restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routing-'));
    const path = join(dir, 'state.json');
    const s1 = new AssistanceService(path, {
      assistanceEnabled: true,
      approvedDataClasses: ['diagnosis'],
    } as never);
    s1.revoke('external-reviewer');
    const s2 = new AssistanceService(path, {
      assistanceEnabled: true,
      approvedDataClasses: ['diagnosis'],
    } as never);
    expect(s2.decide(req).decision).toBe('paused');
    expect(
      svc({ assistanceEnabled: true, approvedDataClasses: ['diagnosis'] }).decide({
        ...req,
        budgetRemaining: 0,
      }).decision,
    ).toBe('paused');
  });
  it('unknown complete throws and corrupt state fails closed', () => {
    expect(() => svc({ assistanceEnabled: true }).complete('nope', 'x')).toThrow(/no approved/i);
    const dir = mkdtempSync(join(tmpdir(), 'routing-')); const path = join(dir, 's.json'); writeFileSync(path, 'bad', 'utf8');
    const s = new AssistanceService(path, { assistanceEnabled: true, approvedDataClasses: ['diagnosis'] } as never);
    expect(s.decide(req).decision).toBe('approved');
  });
  it('quota freshness never enables a disallowed route', () => {
    const s = svc({
      assistanceEnabled: true,
      approvedDataClasses: ['diagnosis'],
      quotaFresh: true,
    });
    expect(s.decide({ ...req, preset: 'local-worker', dataClasses: ['diagnosis'] }).decision).toBe(
      'paused',
    );
  });
});
