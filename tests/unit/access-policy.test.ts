import { describe, expect, it } from 'vitest';
import {
  evaluateOperation,
  platformCapabilityRecord,
  resolveEffectiveAccess,
  type AccessPolicy,
  type OperatorCeiling,
} from '../../src/server/access/policy.js';

const defaults: AccessPolicy = {
  accessMode: 'workspace',
  approval: 'request-confirmation',
  containment: 'contained',
};
const ceiling: OperatorCeiling = {
  ...defaults,
  accessMode: 'full-access',
  maxAccessMode: 'full-access',
  containment: 'none',
};
const verified = platformCapabilityRecord('linux', {
  filesystemIsolation: 'supported',
  networkRestriction: 'supported',
  processOwnership: 'supported',
  descendantTermination: 'supported',
  linkHandling: 'supported',
  writeProof: 'supported',
  containmentAdapterVerified: true,
  evidenceRef: 'evidence/win-1',
});
const missing = platformCapabilityRecord('win32');
const grant = (target: string, kind: 'write' | 'command' | 'network') => ({ target, kind });

const resolve = (over: Partial<Parameters<typeof resolveEffectiveAccess>[0]> = {}) =>
  resolveEffectiveAccess({ projectDefaults: defaults, ceiling, capabilities: verified, ...over });

describe('resolveEffectiveAccess', () => {
  it('seeds from project defaults and shows three-line summary', () => {
    const e = resolve();
    expect(e.policy).toEqual(defaults);
    expect(e.summary.requested).toContain('workspace');
    expect(e.summary.verifiedOnThisMachine).toContain('verified');
  });
  it('clamps workspace under a planned-files ceiling (narrower, not superset)', () => {
    const e = resolve({
      ceiling: { ...ceiling, maxAccessMode: 'planned-files', accessMode: 'planned-files' },
    });
    expect(e.policy.accessMode).toBe('planned-files');
  });
  it('intersects containment independently and clamps full-access, never rewrites containment to none', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'read-only',
        approval: 'request-confirmation',
        containment: 'none',
      },
      taskOverride: { accessMode: 'full-access', containment: 'contained' },
      ceiling: {
        ...ceiling,
        containment: 'contained',
        accessMode: 'full-access',
        maxAccessMode: 'full-access',
      },
    });
    expect(e.policy.containment).toBe('contained');
    expect(e.policy.accessMode).toBe('workspace');
  });
  it('refuses unsupported inputs before coercion', () => {
    const e = resolve({ taskOverride: { containment: 'partial' as never } });
    expect(e.status).toBe('refused');
    expect(e.policy.containment).toBe('partial');
    expect(evaluateOperation(e, { kind: 'read', target: 'x' }).decision).toBe('deny');
  });
  it('flags expansions beyond project defaults for review', () => {
    const e = resolve({ taskOverride: { accessMode: 'full-access', containment: 'none' } });
    expect(e.requiresReview).toBe(true);
  });
  it('pauses when containment is requested but not verified', () => {
    expect(resolve({ capabilities: missing }).status).toBe('paused');
  });
  it('pauses workspace scope with containment none', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'workspace',
        approval: 'request-confirmation',
        containment: 'none',
      },
    });
    expect(e.status).toBe('paused');
  });
  it('reviewer is always read-only', () => {
    expect(resolve({ role: 'reviewer' }).policy.accessMode).toBe('read-only');
  });
});

describe('evaluateOperation', () => {
  const ready = resolve();
  it('denies writes under read-only', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'read-only',
        approval: 'request-confirmation',
        containment: 'contained',
      },
    });
    expect(
      evaluateOperation(e, {
        kind: 'write',
        target: 'a.ts',
        approved: true,
        grant: grant('a.ts', 'write'),
      }).decision,
    ).toBe('deny');
  });
  it('denies planned-files writes outside the plan', () => {
    const e = resolve({ taskOverride: { accessMode: 'planned-files' } });
    expect(
      evaluateOperation(e, {
        kind: 'write',
        target: 'other.ts',
        plannedTargets: ['a.ts'],
        approved: true,
        grant: grant('other.ts', 'write'),
      }).decision,
    ).toBe('deny');
  });
  it('pauses unapproved planned write under request-confirmation', () => {
    const e = resolve({ taskOverride: { accessMode: 'planned-files' } });
    expect(
      evaluateOperation(e, {
        kind: 'write',
        target: 'a.ts',
        plannedTargets: ['a.ts'],
        grant: grant('a.ts', 'write'),
      }).decision,
    ).toBe('pause');
  });
  it('denies automatic-review command without approval and evidence', () => {
    const e = resolve({ taskOverride: { approval: 'automatic-review' } });
    const v = evaluateOperation(e, {
      kind: 'command',
      target: 'node test',
      approved: false,
      grant: grant('node test', 'command'),
    });
    expect(v.decision).toBe('pause');
  });
  it('allows automatic-review command with approval, evidence, plan and exact grant', () => {
    const e = resolve({ taskOverride: { approval: 'automatic-review' } });
    const v = evaluateOperation(e, {
      kind: 'command',
      target: 'node test',
      plannedTargets: ['node test'],
      approved: true,
      reviewEvidence: true,
      grant: grant('node test', 'command'),
      expansionReviewed: true,
    });
    expect(v.decision).toBe('allow');
  });
  it('denies full-access network and write without explicit opt-in', () => {
    const e = resolve({ taskOverride: { accessMode: 'full-access', containment: 'none' } });
    expect(
      evaluateOperation(e, {
        kind: 'network',
        target: 'https://x',
        approved: true,
        grant: grant('https://x', 'network'),
        expansionReviewed: true,
      }).decision,
    ).toBe('deny');
    expect(
      evaluateOperation(e, {
        kind: 'write',
        target: 'a.ts',
        approved: true,
        grant: grant('a.ts', 'write'),
        expansionReviewed: true,
      }).decision,
    ).toBe('deny');
  });
  it('pauses on missing grant and denies on mismatched grant', () => {
    expect(
      evaluateOperation(ready, { kind: 'command', target: 'node test', approved: true }).decision,
    ).toBe('pause');
    expect(
      evaluateOperation(ready, {
        kind: 'command',
        target: 'node test',
        approved: true,
        grant: grant('other', 'command'),
      }).decision,
    ).toBe('deny');
  });
  it('refuses invalid accessMode and approval before coercion', () => {
    expect(resolve({ taskOverride: { accessMode: 'anywhere' as never } }).status).toBe('refused');
    expect(resolve({ taskOverride: { approval: 'trust-me' as never } }).status).toBe('refused');
  });
  it('raises containment to a stricter ceiling', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'read-only',
        approval: 'request-confirmation',
        containment: 'none',
      },
      ceiling: { ...ceiling, containment: 'contained' },
    });
    expect(e.policy.containment).toBe('contained');
  });
  it('pauses full-access without verified evidence', () => {
    const e = resolve({
      taskOverride: { accessMode: 'full-access', containment: 'none' },
      capabilities: { ...verified, evidenceRef: null },
    });
    expect(e.status).toBe('paused');
  });
  it('denies unapproved under never-ask', () => {
    const e = resolve({
      taskOverride: { approval: 'never-ask' },
      ceiling: { ...ceiling, approval: 'never-ask' },
    });
    expect(
      evaluateOperation(e, {
        kind: 'write',
        target: 'a.ts',
        grant: grant('a.ts', 'write'),
        expansionReviewed: true,
      }).decision,
    ).toBe('deny');
  });
  it('denies read outside planned set and automatic-review outside plan', () => {
    const planned = resolve({ taskOverride: { accessMode: 'planned-files' } });
    expect(
      evaluateOperation(planned, { kind: 'read', target: 'other.ts', plannedTargets: ['a.ts'] })
        .decision,
    ).toBe('deny');
    const auto = resolve({
      taskOverride: { approval: 'automatic-review' },
      ceiling: { ...ceiling, approval: 'automatic-review' },
    });
    expect(
      evaluateOperation(auto, {
        kind: 'command',
        target: 'node test',
        plannedTargets: ['other'],
        approved: true,
        reviewEvidence: true,
        grant: grant('node test', 'command'),
        expansionReviewed: true,
      }).decision,
    ).toBe('deny');
  });
  it('allows full-access network and write with opt-in and exact grant; denies network for non-full scope', () => {
    const full = resolve({ taskOverride: { accessMode: 'full-access', containment: 'none' } });
    expect(
      evaluateOperation(full, {
        kind: 'network',
        target: 'https://x',
        approved: true,
        explicitOptIn: true,
        grant: grant('https://x', 'network'),
        expansionReviewed: true,
      }).decision,
    ).toBe('allow');
    expect(
      evaluateOperation(full, {
        kind: 'write',
        target: 'a.ts',
        approved: true,
        explicitOptIn: true,
        grant: grant('a.ts', 'write'),
        expansionReviewed: true,
      }).decision,
    ).toBe('allow');
    expect(
      evaluateOperation(full, {
        kind: 'command',
        target: 'node test',
        approved: true,
        grant: grant('node test', 'command'),
        expansionReviewed: true,
      }).decision,
    ).toBe('deny');
    expect(
      evaluateOperation(ready, {
        kind: 'network',
        target: 'https://x',
        grant: grant('https://x', 'network'),
      }).decision,
    ).toBe('deny');
  });
  it('denies commands under read-only and allows approved granted commands', () => {
    const ro = resolve({
      projectDefaults: {
        accessMode: 'read-only',
        approval: 'request-confirmation',
        containment: 'contained',
      },
    });
    expect(
      evaluateOperation(ro, {
        kind: 'command',
        target: 'x',
        approved: true,
        grant: grant('x', 'command'),
      }).decision,
    ).toBe('deny');
    expect(
      evaluateOperation(ready, {
        kind: 'command',
        target: 'node test',
        approved: true,
        grant: grant('node test', 'command'),
      }).decision,
    ).toBe('allow');
    expect(
      evaluateOperation(ready, {
        kind: 'write',
        target: 'a.ts',
        approved: true,
        grant: grant('a.ts', 'write'),
      }).decision,
    ).toBe('allow');
    expect(evaluateOperation(ready, { kind: 'read', target: 'a.ts' }).decision).toBe('allow');
  });
  it('denies network under contained policy', () => {
    expect(
      evaluateOperation(ready, {
        kind: 'network',
        target: 'https://x',
        grant: grant('https://x', 'network'),
      }).decision,
    ).toBe('deny');
  });
});

describe('attempt-3 strictness', () => {
  it('intersects the approval ceiling (never-ask cannot slip past request-confirmation)', () => {
    const e = resolve({ taskOverride: { approval: 'never-ask' } });
    expect(e.policy.approval).toBe('request-confirmation');
  });
  it('refuses invalid maxAccessMode and role before coercion', () => {
    expect(resolve({ ceiling: { ...ceiling, maxAccessMode: 'everywhere' as never } }).status).toBe(
      'refused',
    );
    expect(resolve({ role: 'superuser' as never }).status).toBe('refused');
  });
  it('pauses expanded policies until a recorded review is bound to them', () => {
    const e = resolve({ taskOverride: { accessMode: 'full-access' } });
    expect(e.requiresReview).toBe(true);
    expect(evaluateOperation(e, { kind: 'read', target: 'a.ts', approved: true }).decision).toBe(
      'pause',
    );
    expect(
      evaluateOperation(e, {
        kind: 'read',
        target: 'a.ts',
        approved: true,
        expansionReviewed: true,
      }).decision,
    ).toBe('allow');
  });
  it('automatic-review requires positive plan membership', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'workspace',
        approval: 'automatic-review',
        containment: 'contained',
      },
      ceiling: {
        accessMode: 'full-access',
        approval: 'automatic-review',
        containment: 'none',
        maxAccessMode: 'full-access',
      },
    });
    const base = {
      kind: 'command' as const,
      target: 'node test',
      approved: true,
      reviewEvidence: true,
      grant: grant('node test', 'command'),
    };
    expect(evaluateOperation(e, base).decision).toBe('deny');
    expect(evaluateOperation(e, { ...base, plannedTargets: ['node test'] }).decision).toBe('allow');
  });
  it('planned-files reads deny when the plan set is absent', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'planned-files',
        approval: 'request-confirmation',
        containment: 'contained',
      },
    });
    expect(evaluateOperation(e, { kind: 'read', target: 'a.ts' }).decision).toBe('deny');
  });
  it('full-access network still requires approval under request-confirmation', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'full-access',
        approval: 'request-confirmation',
        containment: 'none',
      },
      ceiling: {
        accessMode: 'full-access',
        approval: 'request-confirmation',
        containment: 'none',
        maxAccessMode: 'full-access',
      },
    });
    const base = {
      kind: 'network' as const,
      target: 'https://x',
      explicitOptIn: true,
      grant: grant('https://x', 'network'),
    };
    expect(evaluateOperation(e, { ...base, approved: false }).decision).toBe('pause');
    expect(evaluateOperation(e, { ...base, approved: true }).decision).toBe('allow');
  });
});

describe('attempt-4 planned-files command boundary', () => {
  it('pauses planned-files commands even with approval, plan and exact grant', () => {
    const e = resolve({
      projectDefaults: {
        accessMode: 'planned-files',
        approval: 'request-confirmation',
        containment: 'contained',
      },
    });
    expect(
      evaluateOperation(e, {
        kind: 'command',
        target: 'node test',
        plannedTargets: ['node test'],
        approved: true,
        grant: grant('node test', 'command'),
      }).decision,
    ).toBe('pause');
  });
});
