import { describe, expect, it } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { getCeiling, getProjectDefaults, setAccessPolicy } from '../../src/server/access/store.js';
import {
  reviewExpansion,
  revokeExpansionReviewService,
  setProjectDefaults,
  setTaskOverride,
} from '../../src/server/access/service.js';
import type { AccessPolicy } from '../../src/server/access/policy.js';

const now = new Date('2026-12-07T12:00:00.000Z');
const policy: AccessPolicy = {
  accessMode: 'workspace',
  approval: 'request-confirmation',
  containment: 'contained',
};
let app: AppDatabase;
function fresh(): AppDatabase {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  return app;
}

describe('access service', () => {
  it('writes project defaults and task overrides durably', () => {
    fresh();
    expect(setProjectDefaults(app, 1, policy, 'owner', now).summary).toContain('workspace');
    expect(getProjectDefaults(app, 1)).toEqual(policy);
    expect(setTaskOverride(app, 9, { accessMode: 'read-only' }, 'owner', now).requiresReview).toBe(
      true,
    );
    expect(setTaskOverride(app, 9, { approval: 'never-ask' }, 'owner', now).policy).toEqual({
      accessMode: 'read-only',
      approval: 'never-ask',
    });
  });
  it('refuses anonymous actors and invalid policy shapes', () => {
    fresh();
    expect(() => setProjectDefaults(app, 1, policy, '', now)).toThrowError(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(() =>
      setTaskOverride(app, 9, { accessMode: 'anywhere' as never }, 'owner', now),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));
    expect(() =>
      setProjectDefaults(app, 1, { ...policy, containment: 'nowhere' } as never, 'owner', now),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));
    expect(() => reviewExpansion(app, 9, policy, '', now)).toThrowError(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(() =>
      reviewExpansion(app, 9, { ...policy, accessMode: 'anywhere' } as never, 'reviewer-1', now),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));
    expect(() =>
      revokeExpansionReviewService(
        app,
        9,
        { ...policy, approval: 'trust-me' } as never,
        'owner',
        now,
      ),
    ).toThrowError(expect.objectContaining({ statusCode: 400 }));
    expect(() => revokeExpansionReviewService(app, 9, policy, '', now)).toThrowError(
      expect.objectContaining({ statusCode: 403 }),
    );
    expect(() => setAccessPolicy(app, 'ceiling', 1, policy as never, now)).toThrow(/maxAccessMode/);
    expect(getCeiling(app, 1).maxAccessMode).toBe('full-access');
  });
  it('records and revokes expansion reviews', () => {
    fresh();
    expect(reviewExpansion(app, 9, policy, 'reviewer-1', now).reviewed).toBe(true);
    expect(revokeExpansionReviewService(app, 9, policy, 'owner', now).revoked).toBe(true);
  });
});

describe('access service — non-store failures propagate', () => {
  it('rethrows unexpected store failures instead of masking them as 400', () => {
    const broken = {
      db: {
        prepare: () => {
          throw new Error('boom');
        },
      },
    } as never;
    expect(() => setProjectDefaults(broken, 1, policy, 'owner', now)).toThrowError('boom');
    expect(() =>
      setTaskOverride(broken, 9, { accessMode: 'read-only' }, 'owner', now),
    ).toThrowError('boom');
    expect(() => reviewExpansion(broken, 9, policy, 'reviewer-1', now)).toThrowError('boom');
    expect(() => revokeExpansionReviewService(broken, 9, policy, 'owner', now)).toThrowError(
      'boom',
    );
  });
});
