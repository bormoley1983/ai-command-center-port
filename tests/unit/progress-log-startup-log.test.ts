/**
 * F5-6 slice 3 round-1 P2 — production-boundary startup-sweep log test.
 *
 * The startup sweep's log payload must surface the project IDs and the STABLE
 * publication/exclusion status codes (no payloads, no host paths) and must warn
 * when a publication failed OR an exclusion was refused/errored — even when
 * publication succeeded (the counts alone would hide an exclusion refusal).
 * Bookkeeping failures stay nonfatal.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest';
import {
  buildStartupSyncLog,
  type SyncReport,
  type ProjectSyncResult,
} from '../../src/server/progress-log/lifecycle.js';

describe('buildStartupSyncLog — production-boundary log payload', () => {
  it('surfaces project IDs + stable codes; warns on a typed publication failure', () => {
    const results: ProjectSyncResult[] = [
      {
        projectId: 7,
        published: false,
        error: { code: 'root-not-found', message: 'project root is not accessible' },
      },
    ];
    const report: SyncReport = { results, succeeded: 0, failed: 1 };
    const log = buildStartupSyncLog(report);
    expect(log.shouldWarn).toBe(true);
    expect(log.failed).toBe(1);
    expect(log.projects).toEqual([
      { projectId: 7, published: false, publishError: 'root-not-found' },
    ]);
    // No host paths, no payloads: only the stable code is surfaced.
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain('logPath');
    expect(serialized).not.toContain('message');
    expect(serialized).not.toContain('not accessible');
  });

  it('WARNS when publication SUCCEEDED but the Git exclusion was refused', () => {
    const results: ProjectSyncResult[] = [
      {
        projectId: 3,
        published: true,
        logPath: '/host/secret/path/.ai-progress.log', // must NOT be surfaced
        entries: 2,
        exclusion: { status: 'refused', reason: 'linked-worktree' },
      },
    ];
    const report: SyncReport = { results, succeeded: 1, failed: 0 };
    const log = buildStartupSyncLog(report);
    // The counts alone (succeeded 1, failed 0) would hide it — shouldWarn fires.
    expect(log.shouldWarn).toBe(true);
    expect(log.succeeded).toBe(1);
    expect(log.failed).toBe(0);
    expect(log.projects).toEqual([
      {
        projectId: 3,
        published: true,
        exclusionStatus: 'refused',
        exclusionReason: 'linked-worktree',
      },
    ]);
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain('/host/secret/path'); // no host path
    expect(serialized).not.toContain('logPath');
  });

  it('does NOT warn when publications succeed and exclusions are benign', () => {
    const results: ProjectSyncResult[] = [
      { projectId: 1, published: true, exclusion: { status: 'written' } },
      { projectId: 2, published: true, exclusion: { status: 'already-present' } },
      { projectId: 3, published: true, exclusion: { status: 'non-git' } },
    ];
    const report: SyncReport = { results, succeeded: 3, failed: 0 };
    const log = buildStartupSyncLog(report);
    expect(log.shouldWarn).toBe(false);
    expect(log.projects.length).toBe(3);
  });

  it('warns on an exclusion ERROR (thrown, recorded) even when publication succeeded', () => {
    const results: ProjectSyncResult[] = [
      {
        projectId: 5,
        published: true,
        exclusion: { status: 'error', reason: 'unexpected' },
      },
    ];
    const report: SyncReport = { results, succeeded: 1, failed: 0 };
    expect(buildStartupSyncLog(report).shouldWarn).toBe(true);
  });
});
