import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  createDrainRequest,
  getDrainRequest,
  refreshDrainProof,
} from '../../src/server/lifecycle/store.js';
import { AssistanceService } from '../../src/server/routing/assistance.js';

describe('D6c attempt-6 remediation', () => {
  it('second drain supersedes an uncertain drain (resolved_at set)', () => {
    const db = openDatabase({ path: ':memory:' });
    runMigrations(db, allMigrations);
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const first = createDrainRequest(db, { requestedBy: 'owner', reason: 'r1', now: t0 });
    expect(refreshDrainProof(db, first.id, new Date(t0.getTime() + 31_000))?.status).toBe(
      'uncertain',
    );
    const t1 = new Date(t0.getTime() + 32_000);
    createDrainRequest(db, { requestedBy: 'owner', reason: 'r2', now: t1 });
    const superseded = getDrainRequest(db, first.id);
    expect(superseded?.status).toBe('uncertain');
    expect(superseded?.resolvedAt).toBe(t1.toISOString());
    db.close();
  });

  it('releaseAmbiguousDispatch clears host_assistance_calls so drain reconcile can proceed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'd6c-a6-'));
    const db = openDatabase({ path: join(dir, 'app.sqlite') });
    runMigrations(db, allMigrations);
    const svc = new AssistanceService(
      join(dir, 'assistance.json'),
      { assistanceEnabled: false },
      undefined,
      db,
    );
    const claim = svc.claimDispatchAttempt('h1', 'local', Date.now());
    expect(claim).toMatchObject({ status: 'leased' });
    const leaseId = (claim as { leaseId: string }).leaseId;
    svc.markDispatchSending('h1', leaseId);
    const count = () =>
      (db.prepare('SELECT COUNT(*) AS n FROM host_assistance_calls').get() as { n: number }).n;
    expect(count()).toBe(1);
    expect(svc.releaseAmbiguousDispatch('h1')).toBe(true);
    expect(count()).toBe(0);
    // A reclaim of the same id re-accounts the call; a stale second
    // releaseAmbiguousDispatch (no ambiguous lease) must not clear it.
    expect(svc.claimDispatchAttempt('h1', 'local', Date.now())).toMatchObject({ status: 'leased' });
    expect(count()).toBe(1);
    expect(svc.releaseAmbiguousDispatch('h1')).toBe(false);
    expect(count()).toBe(1);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
