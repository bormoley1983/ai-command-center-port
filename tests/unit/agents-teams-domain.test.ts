import { describe, expect, it } from 'vitest';
import {
  previewGuidance,
  promoteReply,
  undoProposal,
  MAX_EXPORT_BYTES,
  validateExport,
  validateHandoff,
  transitionHandoff,
  eligibleRecipients,
  previewTeam,
  rejectUnsupportedTeam,
  decideQuotaExhaustion,
  checkTransfer,
  resolveConflict,
  aggregateAccounting,
  isStaleAcceptance,
} from '../../src/server/agents-teams/domain.js';

const agents = [
  { id: 'a1', projectId: 'p1', archived: false, liveTasks: 0, access: ['read'] },
  { id: 'a2', projectId: 'p1', archived: true, liveTasks: 0, access: ['read'] },
  { id: 'a3', projectId: 'p2', archived: false, liveTasks: 2, access: ['read'] },
];

describe('guidance', () => {
  it('previews exact effective request with placeholders/defaults', () => {
    const p = previewGuidance({
      template: 'Review {{card.title}} in {{project}}',
      defaults: { project: 'P1' },
      overrides: {},
      card: { title: 'Fix bug' },
    });
    expect(p.text).toContain('Review Fix bug in P1');
    expect(p.unsaved).toBe(false);
  });
  it('shows unsaved edits and reset clears them', () => {
    const p = previewGuidance({
      template: 'T',
      defaults: {},
      overrides: { template: 'Edited' },
      card: {},
    });
    expect(p.unsaved).toBe(true);
    expect(previewGuidance({ template: 'T', defaults: {}, overrides: {}, card: {} }).text).toBe(
      'T',
    );
  });
  it('promotes, edits, confirms and undoes; suggestion grants no authority', () => {
    const prop = promoteReply('reply text', { grantsAuthority: false });
    expect(prop.status).toBe('proposed');
    expect(prop.grantsAuthority).toBe(false);
    const confirmed = { ...prop, text: 'edited', status: 'confirmed' as const };
    expect(undoProposal(confirmed).status).toBe('undone');
  });
});

describe('handoff', () => {
  it('blocks archived/other-project recipients and stale targets', () => {
    expect(
      validateHandoff({ recipientId: 'a2', agents, targetRevision: 1, currentRevision: 2 }).ok,
    ).toBe(false);
    expect(
      validateHandoff({
        recipientId: 'a3',
        agents,
        targetRevision: 1,
        currentRevision: 1,
        projectId: 'p1',
      }).ok,
    ).toBe(false);
    expect(
      validateHandoff({ recipientId: 'a1', agents, targetRevision: 1, currentRevision: 1 }).ok,
    ).toBe(true);
  });
  it('clarification/decline leaves source intact; duplicate rejected', () => {
    expect(transitionHandoff('draft', 'clarification_requested').sourceIntact).toBe(true);
    expect(transitionHandoff('draft', 'declined').sourceIntact).toBe(true);
    expect(transitionHandoff('started', 'started').ok).toBe(false);
  });
  it('no eligible recipient when all archived/other project', () => {
    expect(eligibleRecipients(agents, 'p1')).toHaveLength(1);
    expect(eligibleRecipients(agents, 'p9')).toHaveLength(0);
  });
});

describe('interchange', () => {
  it('rejects malformed, oversized, legacy and credential-bearing exports', () => {
    expect(validateExport('not json').ok).toBe(false);
    expect(validateExport('x'.repeat(MAX_EXPORT_BYTES + 1)).ok).toBe(false);
    expect(validateExport(JSON.stringify({ format: 'agent', version: 1 })).ok).toBe(false);
    expect(
      validateExport(JSON.stringify({ format: 'agent', version: 2, apiKey: 'secret' })).ok,
    ).toBe(false);
    const good = validateExport(
      JSON.stringify({
        format: 'agent',
        version: 2,
        name: 'R',
        model: 'm',
        prompt: 'p',
        access: ['read'],
      }),
    );
    expect(good.ok).toBe(true);
    expect(good.preview?.unsupportedFields).toEqual([]);
  });
});

describe('team & limits', () => {
  it('previews modes with worker/reviewer/access/stop condition', () => {
    const p = previewTeam('parallel-analysis', {
      worker: 'a1',
      reviewer: 'a2',
      requestedAccess: ['write'],
      effectiveAccess: ['read'],
    });
    expect(p.stopCondition).toBeTruthy();
    expect(p.requestedAccess).toEqual(['write']);
  });
  it('rejects unsupported combinations and distinguishes correction cycle', () => {
    expect(rejectUnsupportedTeam('independent-review', { reviewer: null }).ok).toBe(false);
    expect(previewTeam('bounded-alternating', {}).kind).toBe('correction-cycle');
    expect(previewTeam('parallel-analysis', {}).kind).toBe('discussion');
  });
  it('quota exhaustion pauses when assistance disabled, proposes destination when permitted', () => {
    expect(decideQuotaExhaustion({ assistanceEnabled: false, localOnly: false }).action).toBe(
      'pause',
    );
    const d = decideQuotaExhaustion({
      assistanceEnabled: true,
      localOnly: false,
      destination: 'cloud-1',
      budget: 10,
    });
    expect(d.action).toBe('propose-transfer');
    expect(d.destination).toBe('cloud-1');
    expect(decideQuotaExhaustion({ assistanceEnabled: true, localOnly: true }).action).toBe(
      'refuse-local-only',
    );
    expect(checkTransfer({ backupAvailable: false }).action).toBe('unavailable-backup');
  });
});

describe('integration', () => {
  it('rejects stale acceptance and aggregates child accounting', () => {
    expect(isStaleAcceptance(1, 2)).toBe(true);
    expect(
      resolveConflict({ resolution: 'accept', verified: true, reviewed: true, stale: false }).ok,
    ).toBe(true);
    expect(
      resolveConflict({ resolution: 'accept', verified: false, reviewed: true, stale: false }).ok,
    ).toBe(false);
    expect(
      aggregateAccounting([
        { cost: 1, time: 5 },
        { cost: 2, time: 7 },
      ]),
    ).toEqual({ cost: 3, time: 12, children: 2 });
  });
});
