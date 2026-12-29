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

describe('resolveEffectiveAccess', () => {
  it('seeds from project defaults and shows three-line summary', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: defaults,
      ceiling,
      capabilities: verified,
    });
    expect(e.policy).toEqual(defaults);
    expect(e.source).toBe('project-default');
    expect(e.summary.requested).toContain('workspace');
    expect(e.summary.verifiedOnThisMachine).toContain('verified');
  });
  it('applies task override within ceiling', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: defaults,
      taskOverride: { accessMode: 'read-only' },
      ceiling,
      capabilities: verified,
    });
    expect(e.policy.accessMode).toBe('read-only');
    expect(e.source).toBe('task-override');
  });
  it('clamps expansion above ceiling', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: defaults,
      taskOverride: { accessMode: 'full-access' },
      ceiling: { ...ceiling, maxAccessMode: 'workspace', accessMode: 'workspace' },
      capabilities: verified,
    });
    expect(e.policy.accessMode).toBe('workspace');
    expect(e.reasons.join(' ')).toContain('ceiling');
  });
  it('forces reviewer read-only', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: defaults,
      ceiling,
      capabilities: verified,
      role: 'reviewer',
    });
    expect(e.policy.accessMode).toBe('read-only');
  });
  it('pauses (no downgrade) when OS boundary missing', () => {
    const e = resolveEffectiveAccess({ projectDefaults: defaults, ceiling, capabilities: missing });
    expect(e.status).toBe('paused');
    expect(e.policy.containment).toBe('contained');
    expect(evaluateOperation(e, { kind: 'read', target: 'a.ts' }).decision).toBe('pause');
  });
  it('full-access without evidence pauses, with evidence is ready and discloses no containment', () => {
    expect(
      resolveEffectiveAccess({
        projectDefaults: {
          accessMode: 'full-access',
          approval: 'request-confirmation',
          containment: 'none',
        },
        ceiling,
        capabilities: missing,
      }).status,
    ).toBe('paused');
    const e = resolveEffectiveAccess({
      projectDefaults: {
        accessMode: 'full-access',
        approval: 'request-confirmation',
        containment: 'none',
      },
      ceiling,
      capabilities: verified,
    });
    expect(e.status).toBe('ready');
    expect(e.policy.containment).toBe('none');
  });
  it('workspace with containment none coerces to contained', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: defaults,
      taskOverride: { containment: 'none' },
      ceiling,
      capabilities: verified,
    });
    expect(e.policy.containment).toBe('contained');
  });
});

describe('evaluateOperation', () => {
  const ready = () =>
    resolveEffectiveAccess({ projectDefaults: defaults, ceiling, capabilities: verified });
  it('read-only denies write and command', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: { accessMode: 'read-only', approval: 'never-ask', containment: 'contained' },
      ceiling,
      capabilities: verified,
    });
    expect(evaluateOperation(e, { kind: 'write', target: 'a.ts' }).decision).toBe('deny');
    expect(
      evaluateOperation(e, { kind: 'command', target: 'npm test', approved: true }).decision,
    ).toBe('deny');
  });
  it('planned-files restricts writes to planned set', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: {
        accessMode: 'planned-files',
        approval: 'request-confirmation',
        containment: 'contained',
      },
      ceiling,
      capabilities: verified,
    });
    expect(
      evaluateOperation(e, { kind: 'write', target: 'a.ts', plannedTargets: ['a.ts'] }).decision,
    ).toBe('allow');
    expect(
      evaluateOperation(e, { kind: 'write', target: 'b.ts', plannedTargets: ['a.ts'] }).decision,
    ).toBe('deny');
    expect(
      evaluateOperation(e, { kind: 'read', target: 'b.ts', plannedTargets: ['a.ts'] }).decision,
    ).toBe('deny');
  });
  it('request-confirmation pauses unapproved command, allows approved', () => {
    expect(evaluateOperation(ready(), { kind: 'command', target: 'x' }).decision).toBe('pause');
    expect(
      evaluateOperation(ready(), { kind: 'command', target: 'x', approved: true }).decision,
    ).toBe('allow');
  });
  it('never-ask denies unapproved, automatic-review allows approved', () => {
    const e = resolveEffectiveAccess({
      projectDefaults: { ...defaults, approval: 'never-ask' },
      ceiling,
      capabilities: verified,
    });
    expect(evaluateOperation(e, { kind: 'command', target: 'x' }).decision).toBe('deny');
    const auto = resolveEffectiveAccess({
      projectDefaults: { ...defaults, approval: 'automatic-review' },
      ceiling,
      capabilities: verified,
    });
    expect(evaluateOperation(auto, { kind: 'command', target: 'x', approved: true }).decision).toBe(
      'allow',
    );
  });
  it('contained denies network; full-access requires opt-in and exact grant', () => {
    expect(evaluateOperation(ready(), { kind: 'network', target: 'https://x' }).decision).toBe(
      'deny',
    );
    const full = resolveEffectiveAccess({
      projectDefaults: {
        accessMode: 'full-access',
        approval: 'request-confirmation',
        containment: 'none',
      },
      ceiling,
      capabilities: verified,
    });
    expect(evaluateOperation(full, { kind: 'command', target: 'x', approved: true }).decision).toBe(
      'deny',
    );
    expect(
      evaluateOperation(full, {
        kind: 'command',
        target: 'x',
        approved: true,
        explicitOptIn: true,
        grant: { target: 'y', kind: 'command' },
      }).decision,
    ).toBe('deny');
    expect(
      evaluateOperation(full, {
        kind: 'command',
        target: 'x',
        approved: true,
        explicitOptIn: true,
        grant: { target: 'x', kind: 'command' },
      }).decision,
    ).toBe('allow');
    expect(evaluateOperation(full, { kind: 'network', target: 'https://x' }).decision).toBe(
      'allow',
    );
  });
  it('default capability record fails closed', () => {
    const r = platformCapabilityRecord('darwin');
    expect(r.containmentAdapterVerified).toBe(false);
    expect(r.filesystemIsolation).toBe('unavailable');
    expect(r.evidenceRef).toBeNull();
  });
});
