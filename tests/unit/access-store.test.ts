import { describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  canonicalJson,
  getCeiling,
  getProjectDefaults,
  getTaskOverride,
  hasExpansionReview,
  loadAccessPolicyInput,
  policyRevisionDigest,
  recordExpansionReview,
  revokeExpansionReview,
  setAccessPolicy,
} from '../../src/server/access/store.js';

const now = new Date('2026-12-07T12:00:00.000Z');
let app: AppDatabase;
function fresh(): AppDatabase {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  return app;
}

describe('access store (migration v79)', () => {
  it('returns built-in defaults when nothing is stored', () => {
    fresh();
    expect(getProjectDefaults(app, 1).accessMode).toBe('workspace');
    expect(getCeiling(app, 1).maxAccessMode).toBe('full-access');
    expect(getTaskOverride(app, 9)).toBeUndefined();
    expect(loadAccessPolicyInput(app, 1, 9).role).toBe('worker');
  });
  it('round-trips project defaults, task override, and ceiling', () => {
    fresh();
    setAccessPolicy(
      app,
      'project-default',
      2,
      { accessMode: 'planned-files', approval: 'request-confirmation', containment: 'contained' },
      now,
    );
    setAccessPolicy(app, 'task-override', 5, { accessMode: 'read-only' }, now);
    setAccessPolicy(
      app,
      'ceiling',
      2,
      {
        accessMode: 'workspace',
        approval: 'never-ask',
        containment: 'contained',
        maxAccessMode: 'workspace',
      },
      now,
    );
    expect(getProjectDefaults(app, 2).accessMode).toBe('planned-files');
    expect(getTaskOverride(app, 5)).toEqual({ accessMode: 'read-only' });
    expect(getCeiling(app, 2).approval).toBe('never-ask');
    expect(loadAccessPolicyInput(app, 2, 5).taskOverride).toEqual({ accessMode: 'read-only' });
  });
  it('records expansion reviews bound to the exact policy JSON', () => {
    fresh();
    const policy = {
      accessMode: 'full-access' as const,
      approval: 'request-confirmation' as const,
      containment: 'none' as const,
    };
    expect(hasExpansionReview(app, 3, policy)).toBe(false);
    recordExpansionReview(app, 3, policy, 'reviewer-1', now);
    expect(hasExpansionReview(app, 3, policy)).toBe(true);
    expect(hasExpansionReview(app, 4, policy)).toBe(false);
  });
});

describe('attempt-4 store validation', () => {
  it('refuses malformed JSON instead of falling back to defaults', () => {
    fresh();
    app.db
      .prepare(
        'INSERT INTO access_policies (scope, scope_id, policy_json, updated_at) VALUES (?, ?, ?, ?)',
      )
      .run('task-override', 1, '{not json', now.toISOString());
    expect(() => getTaskOverride(app, 1)).toThrow(/invalid/);
  });
  it('refuses a partial ceiling missing maxAccessMode', () => {
    fresh();
    app.db
      .prepare(
        'INSERT INTO access_policies (scope, scope_id, policy_json, updated_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        'ceiling',
        1,
        JSON.stringify({
          accessMode: 'read-only',
          approval: 'request-confirmation',
          containment: 'none',
        }),
        now.toISOString(),
      );
    expect(() => getCeiling(app, 1)).toThrow(/maxAccessMode/);
  });
  it('refuses stored records with invalid enums or missing fields', () => {
    fresh();
    app.db
      .prepare(
        'INSERT INTO access_policies (scope, scope_id, policy_json, updated_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        'project-default',
        1,
        JSON.stringify({
          accessMode: 'anywhere',
          approval: 'request-confirmation',
          containment: 'contained',
        }),
        now.toISOString(),
      );
    expect(() => getProjectDefaults(app, 1)).toThrow(/invalid accessMode/);
    app.db
      .prepare(
        'INSERT INTO access_policies (scope, scope_id, policy_json, updated_at) VALUES (?, ?, ?, ?)',
      )
      .run('project-default', 2, JSON.stringify({ accessMode: 'workspace' }), now.toISOString());
    expect(() => getProjectDefaults(app, 2)).toThrow(/missing approval/);
    expect(() =>
      setAccessPolicy(app, 'task-override', 1, { containment: 'nowhere' as never }, now),
    ).toThrow(/invalid containment/);
  });
  it('revocation invalidates a review; re-review restores it', () => {
    fresh();
    const policy = {
      accessMode: 'full-access' as const,
      approval: 'request-confirmation' as const,
      containment: 'none' as const,
    };
    recordExpansionReview(app, 7, policy, 'reviewer-1', now);
    expect(hasExpansionReview(app, 7, policy)).toBe(true);
    revokeExpansionReview(app, 7, policy, 'owner', now);
    expect(hasExpansionReview(app, 7, policy)).toBe(false);
    recordExpansionReview(app, 7, policy, 'reviewer-1', now);
    expect(hasExpansionReview(app, 7, policy)).toBe(true);
  });
});

describe('attempt-5 review identity', () => {
  const loose = {
    accessMode: 'full-access' as const,
    approval: 'request-confirmation' as const,
    containment: 'none' as const,
  };
  const tight = {
    accessMode: 'read-only' as const,
    approval: 'request-confirmation' as const,
    containment: 'contained' as const,
  };
  it('canonical JSON ignores key order, so a reordered revoke invalidates', () => {
    fresh();
    const reordered = {
      containment: 'none' as const,
      accessMode: 'full-access' as const,
      approval: 'request-confirmation' as const,
    };
    expect(canonicalJson(loose)).toBe(canonicalJson(reordered));
    recordExpansionReview(app, 5, loose, 'reviewer-1', now);
    expect(hasExpansionReview(app, 5, reordered)).toBe(true);
    revokeExpansionReview(app, 5, reordered, 'owner', now);
    expect(hasExpansionReview(app, 5, loose)).toBe(false);
  });
  it('tighten-then-restore of identical values invalidates a stale review', () => {
    fresh();
    setAccessPolicy(app, 'project-default', 1, tight, now);
    setAccessPolicy(app, 'task-override', 5, loose, now);
    const digestBefore = policyRevisionDigest(app, 1, 5);
    recordExpansionReview(app, 5, loose, 'reviewer-1', now, digestBefore);
    expect(hasExpansionReview(app, 5, loose, digestBefore)).toBe(true);
    setAccessPolicy(app, 'task-override', 5, tight, now);
    setAccessPolicy(app, 'task-override', 5, loose, now);
    const digestAfter = policyRevisionDigest(app, 1, 5);
    expect(digestAfter).not.toBe(digestBefore);
    expect(hasExpansionReview(app, 5, loose, digestAfter)).toBe(false);
    recordExpansionReview(app, 5, loose, 'reviewer-2', now, digestAfter);
    expect(hasExpansionReview(app, 5, loose, digestAfter)).toBe(true);
  });
  it('unbound events never satisfy a revision-checked gate', () => {
    fresh();
    setAccessPolicy(app, 'project-default', 1, tight, now);
    const digest = policyRevisionDigest(app, 1, 5);
    recordExpansionReview(app, 5, loose, 'reviewer-1', now); // no digest bound
    expect(hasExpansionReview(app, 5, loose, digest)).toBe(false);
    expect(hasExpansionReview(app, 5, loose)).toBe(true); // legacy unchecked caller
  });
  it('loadAccessPolicyInput threads the current revision digest', () => {
    fresh();
    setAccessPolicy(app, 'project-default', 1, tight, now);
    const input = loadAccessPolicyInput(app, 1, 5);
    expect(input.revisionDigest).toBe(policyRevisionDigest(app, 1, 5));
    expect(input.revisionDigest).not.toBeUndefined();
  });
});
