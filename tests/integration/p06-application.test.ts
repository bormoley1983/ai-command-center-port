import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  storeProposedContent,
  type ContentStoreOptions,
} from '../../src/server/workspace/content-store.js';
import {
  checkpointOperationPath,
  getOperation,
  recordApplyPlan,
} from '../../src/server/workspace/operations.js';
import { acquireReservation, releaseReservation } from '../../src/server/workspace/reservations.js';
import { SafeApplyBackend } from '../../src/server/workspace/safe-apply-backend.js';
import { applyOperation, type ApplyBackend } from '../../src/server/workspace/apply.js';
import {
  assessApplicationSupport,
  getOperationJournal,
  journalSummary,
  applicationOutcome,
  executeApplication,
  presentOutcome,
  recoverApplication,
  requestApplicationIntent,
  verifyExecutionAuthorization,
} from '../../src/server/runs/application.js';

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

let app: AppDatabase;
let sandboxRoot: string;
let workspaceRoot: string;
let privateDataDir: string;
let projectId: number;

function seedOperation(status = 'intent'): string {
  const id = randomUUID();
  app
    .prepare(
      `INSERT INTO operations (id, kind, run_id, project_id, status, intent_at) VALUES (?, 'file_apply', 1, ?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, projectId, status);
  return id;
}
/** Operation bound to a real run + proposal digest + held reservation. */
function seedAuthorizedOperation(digest = 'c'.repeat(64)): string {
  const cardId = Number(
    app
      .prepare(
        `INSERT INTO cards (project_id, title, status, created_at, updated_at) VALUES (?, 'fixture', 'in_progress', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(projectId).lastInsertRowid,
  );
  const runId = Number(
    app
      .prepare(
        `INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (?, ?, 'fixture', 'awaiting_acceptance', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run(cardId, projectId).lastInsertRowid,
  );
  const revId = Number(
    app
      .prepare(
        `INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (?, 1, 1, 'fixture', '[]', '{}', '[]', '[]', '2026-01-01T00:00:00.000Z')`,
      )
      .run(runId).lastInsertRowid,
  );
  const proposalId = randomUUID();
  app
    .prepare(
      `INSERT INTO proposals (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest, created_at, updated_at) VALUES (?, ?, ?, ?, 'accepted', ?, ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    )
    .run(proposalId, runId, projectId, revId, 'd'.repeat(64), digest);
  app
    .prepare(
      `INSERT INTO proposal_operations (proposal_id, ordinal, operation_id, rel_path, base_identity, proposed_identity) VALUES (?, 0, ?, 'a.txt', NULL, NULL)`,
    )
    .run(proposalId, randomUUID());
  const reservation = acquireReservation(app, { projectId, runId });
  const id = randomUUID();
  const identity = JSON.stringify({
    flow: 'F6',
    kind: 'file_apply',
    runId,
    projectId,
    proposalId,
    proposalDigest: digest,
    verifiedReviewId: 'review-1',
    decisionId: 'decision-1',
    planRevisionId: revId,
    reservationId: reservation.id,
    policy: 'f6-1-acceptance',
    policyDigest: 'policy-fixture',
  });
  app
    .prepare(
      `INSERT INTO operations (id, kind, run_id, project_id, reservation_id, plan_revision_id, status, decision_id, proposal_digest, authorized_input_identity, intent_at) VALUES (?, 'file_apply', ?, ?, ?, ?, 'intent', 'decision-1', ?, ?, '2026-01-01T00:00:00.000Z')`,
    )
    .run(id, runId, projectId, reservation.id, revId, digest, identity);
  return id;
}

function seedPath(operationId: string, relPath: string): void {
  const abs = join(workspaceRoot, relPath);
  let identity: string;
  try {
    const st = lstatSync(abs);
    identity = JSON.stringify({
      kind: 'file',
      size: st.size,
      mode: st.mode,
      nlink: st.nlink,
      executable: (st.mode & 0o111) !== 0,
      digest: sha256(readFileSync(abs)),
    });
  } catch {
    identity = JSON.stringify({ kind: 'absent' });
  }
  app
    .prepare(
      `INSERT INTO operation_paths (operation_id, rel_path, before_identity, after_identity, state) VALUES (?, ?, ?, NULL, 'pending')`,
    )
    .run(operationId, relPath, identity);
}
const contentOptions = (): ContentStoreOptions => ({ privateDataDir });

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app.exec('PRAGMA foreign_keys = OFF');
  sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'p06-')));
  workspaceRoot = join(sandboxRoot, 'workspace');
  privateDataDir = join(sandboxRoot, 'private');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(privateDataDir, { recursive: true });
  projectId = Number(
    app
      .prepare(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)`,
      )
      .run(workspaceRoot).lastInsertRowid,
  );
});
afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('P06 application support gate', () => {
  it('is unavailable in production and a stale positive probe never authorizes', () => {
    expect(assessApplicationSupport()).toMatchObject({ available: false, backendId: null });
    // probeSupported is accepted only to prove it is ignored.
    expect(assessApplicationSupport({ probeSupported: true } as never)).toMatchObject({
      available: false,
    });
  });
  it('reports an injected fixture backend as available', () => {
    expect(assessApplicationSupport({ backend: new SafeApplyBackend() })).toMatchObject({
      available: true,
      backendId: 'safe-apply-backend',
    });
  });
  it('refuses execution without a backend before touching the database', () => {
    expect(() => executeApplication({} as AppDatabase, 'nope')).toThrow(/backend unavailable/i);
    expect(() => recoverApplication({} as AppDatabase, 'nope')).toThrow(/backend unavailable/i);
  });
});

describe('P06 outcomes', () => {
  it('maps evidence to the five outcomes and keeps Git state separate', () => {
    expect(
      applicationOutcome({ supportAvailable: false, operationStatus: null, journalStates: [] }),
    ).toBe('No write support');
    expect(
      applicationOutcome({
        supportAvailable: true,
        operationStatus: 'completed',
        journalStates: ['completed', 'unchanged'],
      }),
    ).toBe('Changes verified');
    expect(
      applicationOutcome({
        supportAvailable: true,
        operationStatus: 'recovery_required',
        journalStates: ['uncertain'],
      }),
    ).toBe('Recovery needed');
    expect(
      applicationOutcome({
        supportAvailable: true,
        operationStatus: 'intent',
        journalStates: [],
        rejected: true,
      }),
    ).toBe('Rejected');
    expect(
      applicationOutcome({
        supportAvailable: true,
        operationStatus: 'intent',
        journalStates: [],
        analysisAccepted: true,
      }),
    ).toBe('Analysis accepted');
    expect(
      applicationOutcome({
        supportAvailable: true,
        operationStatus: 'completed',
        journalStates: [],
      }),
    ).toBe('Recovery needed');
    expect(
      applicationOutcome({
        supportAvailable: false,
        operationStatus: 'recovery_required',
        journalStates: ['uncertain'],
      }),
    ).toBe('Recovery needed');
    expect(
      applicationOutcome({
        supportAvailable: true,
        operationStatus: 'completed',
        journalStates: ['completed'],
        expectedPathCount: 2,
      }),
    ).toBe('Recovery needed');
    expect(presentOutcome('Changes verified', 'dirty: 1 unrelated file')).toEqual({
      outcome: 'Changes verified',
      gitState: 'dirty: 1 unrelated file',
    });
  });
});

describe('P06 verified execution', () => {
  it('applies two files through the service and preserves an unrelated edit', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-original\n');
    writeFileSync(join(workspaceRoot, 'b.txt'), 'b-original\n');
    writeFileSync(join(workspaceRoot, 'unrelated.txt'), 'keep me\n');
    const op = seedAuthorizedOperation();
    const aNew = Buffer.from('a-new\n');
    const bNew = Buffer.from('b-new\n');
    storeProposedContent(app, aNew, contentOptions());
    storeProposedContent(app, bNew, contentOptions());
    seedPath(op, 'a.txt');
    seedPath(op, 'b.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(aNew),
        expectedMode: 0o100644,
      },
      {
        relPath: 'b.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(bNew),
        expectedMode: 0o100644,
      },
    ]);
    const result = executeApplication(app, op, {
      backend: new SafeApplyBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.status).toBe('completed');
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('a-new\n');
    expect(readFileSync(join(workspaceRoot, 'b.txt'), 'utf8')).toBe('b-new\n');
    expect(readFileSync(join(workspaceRoot, 'unrelated.txt'), 'utf8')).toBe('keep me\n');
  });

  it('rolls back the first file when the second fails', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-original\n');
    writeFileSync(join(workspaceRoot, 'b.txt'), 'b-original\n');
    const op = seedAuthorizedOperation();
    const aNew = Buffer.from('a-new\n');
    const bNew = Buffer.from('b-new\n');
    storeProposedContent(app, aNew, contentOptions());
    storeProposedContent(app, bNew, contentOptions());
    seedPath(op, 'a.txt');
    seedPath(op, 'b.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(aNew),
        expectedMode: 0o100644,
      },
      {
        relPath: 'b.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(bNew),
        expectedMode: 0o100644,
      },
    ]);
    const safe = new SafeApplyBackend();
    let writes = 0;
    const flaky: ApplyBackend = {
      id: 'flaky',
      writeFile: (input) => {
        writes += 1;
        if (writes === 2) {
          throw new Error('injected second-file failure');
        }
        return safe.writeFile(input);
      },
      removeFile: (i) => safe.removeFile(i),
      moveFile: (i) => safe.moveFile(i),
    };
    expect(() =>
      executeApplication(app, op, { backend: flaky, contentOptions: contentOptions() }),
    ).toThrow(/injected second-file failure/);
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('a-original\n');
    expect(readFileSync(join(workspaceRoot, 'b.txt'), 'utf8')).toBe('b-original\n');
  });

  it('refuses execution with zero writes when the reservation is released', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-original\n');
    const op = seedAuthorizedOperation();
    storeProposedContent(app, Buffer.from('a-new\n'), contentOptions());
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    const reservationId = (
      app.prepare('SELECT id FROM reservations WHERE state = ?').get('held') as { id: number }
    ).id;
    releaseReservation(app, reservationId, 'test revoke');
    expect(() =>
      executeApplication(app, op, {
        backend: new SafeApplyBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrow(/reservation is not held/i);
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('a-original\n');
  });

  it('refuses execution when the reviewed proposal digest no longer matches', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-original\n');
    const op = seedAuthorizedOperation();
    storeProposedContent(app, Buffer.from('a-new\n'), contentOptions());
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    app.prepare(`UPDATE proposals SET proposal_digest = ?`).run('e'.repeat(64));
    expect(() =>
      executeApplication(app, op, {
        backend: new SafeApplyBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrow(/no longer matches/i);
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('a-original\n');
  });

  it('verifies final postimages and holds recovery when file A is tampered during write B', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-original\n');
    writeFileSync(join(workspaceRoot, 'b.txt'), 'b-original\n');
    const op = seedAuthorizedOperation();
    storeProposedContent(app, Buffer.from('a-new\n'), contentOptions());
    storeProposedContent(app, Buffer.from('b-new\n'), contentOptions());
    seedPath(op, 'a.txt');
    seedPath(op, 'b.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
      {
        relPath: 'b.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(Buffer.from('b-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    const safe = new SafeApplyBackend();
    let writes = 0;
    const tamper: ApplyBackend = {
      id: 'tamper',
      writeFile: (i) => {
        writes += 1;
        const r = safe.writeFile(i);
        if (writes === 2) {
          writeFileSync(join(workspaceRoot, 'a.txt'), 'tampered\n');
        }
        return r;
      },
      removeFile: (i) => safe.removeFile(i),
      moveFile: (i) => safe.moveFile(i),
    };
    expect(() =>
      executeApplication(app, op, { backend: tamper, contentOptions: contentOptions() }),
    ).toThrow(/postimage does not verify/i);
  });
});

describe('P06 journal and recovery guards', () => {
  it('summarizes journal states and refuses recovery of an intent-only operation', () => {
    const op = seedOperation();
    seedPath(op, 'x.txt');
    expect(journalSummary(app, op)).toEqual([{ relPath: 'x.txt', state: 'pending' }]);
    expect(() => recoverApplication(app, op, { backend: new SafeApplyBackend() })).toThrow(
      /intent-only|started or recovery_required/,
    );
    expect(
      applicationOutcome({ supportAvailable: true, operationStatus: 'intent', journalStates: [] }),
    ).toBe('Recovery needed');
  });
});

describe('P06 intent gate and recovery success', () => {
  it('refuses intent creation without a backend and recovers a started operation', () => {
    expect(() =>
      requestApplicationIntent(
        app,
        { runId: 1, proposalDigest: 'a'.repeat(64), expectedRunVersion: 1 },
        { actor: 'u' },
      ),
    ).toThrow(/backend unavailable/i);
    writeFileSync(join(workspaceRoot, 'only.txt'), 'original\n');
    const op = seedOperation();
    const nw = Buffer.from('applied\n');
    storeProposedContent(app, nw, contentOptions());
    seedPath(op, 'only.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'only.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(nw),
        expectedMode: 0o100644,
      },
    ]);
    applyOperation(app, op, { backend: new SafeApplyBackend(), contentOptions: contentOptions() });
    expect(readFileSync(join(workspaceRoot, 'only.txt'), 'utf8')).toBe('applied\n');
    app.prepare(`UPDATE operations SET status = 'started' WHERE id = ?`).run(op);
    const result = recoverApplication(app, op, {
      backend: new SafeApplyBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.paths).toEqual([{ relPath: 'only.txt', rollbackState: 'restored' }]);
    expect(readFileSync(join(workspaceRoot, 'only.txt'), 'utf8')).toBe('original\n');
  });
});

describe('P06 remediation guards', () => {
  it('refuses execution without decision/digest, plan, or run binding', () => {
    const bare = seedOperation();
    expect(() => verifyExecutionAuthorization(app, bare)).toThrow(/consent decision/i);
    const authorized = seedAuthorizedOperation();
    expect(() => verifyExecutionAuthorization(app, authorized)).toThrow(/no recorded apply plan/i);
    const unbound = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, decision_id, proposal_digest, intent_at) VALUES (?, 'file_apply', 999, ?, 'intent', 'd1', ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(unbound, projectId, 'f'.repeat(64));
    expect(() => verifyExecutionAuthorization(app, unbound)).toThrow(/existing run\/project/i);
  });
  it('holds recovery_required when a pending path already contains the postimage', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-new\n');
    const op = seedAuthorizedOperation();
    app.prepare(`UPDATE operations SET status = 'started' WHERE id = ?`).run(op);
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    expect(() =>
      executeApplication(app, op, {
        backend: new SafeApplyBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrow(/recovery required/i);
    expect(app.prepare('SELECT status FROM operations WHERE id = ?').get(op)).toEqual({
      status: 'recovery_required',
    });
    expect(journalSummary(app, op)).toEqual([{ relPath: 'a.txt', state: 'uncertain' }]);
  });
  it('holds a pending postimage without preimage evidence during recovery', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-new\n');
    const op = seedOperation('started');
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    recoverApplication(app, op, {
      backend: new SafeApplyBackend(),
      contentOptions: contentOptions(),
    });
    expect(journalSummary(app, op)).toEqual([{ relPath: 'a.txt', state: 'uncertain' }]);
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('a-new\n');
  });
  it('returns durable journal evidence through getOperationJournal', () => {
    const op = seedOperation();
    seedPath(op, 'x.txt');
    const other = randomUUID();
    app
      .prepare(
        `INSERT INTO operations (id, kind, run_id, project_id, status, decision_id, proposal_digest, intent_at) VALUES (?, 'read', 1, ?, 'intent', 'd1', ?, '2026-01-01T00:00:00.000Z')`,
      )
      .run(other, projectId, 'f'.repeat(64));
    expect(() => verifyExecutionAuthorization(app, other)).toThrow(/not file_apply/i);
    const journal = getOperationJournal(app, op);
    expect(journal).toMatchObject({
      operationId: op,
      status: 'intent',
      paths: [{ relPath: 'x.txt', state: 'pending' }],
      gitState: null,
    });
  });
  it('final-verifies required absences for delete plans', () => {
    writeFileSync(join(workspaceRoot, 'gone.txt'), 'gone\n');
    const op = seedAuthorizedOperation();
    seedPath(op, 'gone.txt');
    recordApplyPlan(app, op, [{ relPath: 'gone.txt', operationType: 'delete', orderIndex: 0 }]);
    const safe = new SafeApplyBackend();
    const recreate: ApplyBackend = {
      id: 'recreate',
      writeFile: (i) => safe.writeFile(i),
      removeFile: (i) => {
        const r = safe.removeFile(i);
        writeFileSync(join(workspaceRoot, 'gone.txt'), 'back\n');
        return r;
      },
      moveFile: (i) => safe.moveFile(i),
    };
    expect(() =>
      executeApplication(app, op, { backend: recreate, contentOptions: contentOptions() }),
    ).toThrow(/absence verification failed|postimage does not verify/i);
  });
  it('refuses an intent whose file already contains the postimage without marking recovery', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-new\n');
    const op = seedAuthorizedOperation();
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    expect(() =>
      executeApplication(app, op, {
        backend: new SafeApplyBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrow(/recovery required/i);
    expect(app.prepare('SELECT status FROM operations WHERE id = ?').get(op)).toEqual({
      status: 'intent',
    });
  });
  it('refuses a nested writer for the same operation', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'a-original\n');
    const op = seedAuthorizedOperation();
    storeProposedContent(app, Buffer.from('a-new\n'), contentOptions());
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('a-new\n')),
        expectedMode: 0o100644,
      },
    ]);
    const safe = new SafeApplyBackend();
    const reenter: ApplyBackend = {
      id: 'reenter',
      writeFile: (i) => {
        const r = safe.writeFile(i);
        expect(() =>
          executeApplication(app, op, {
            backend: safe,
            contentOptions: contentOptions(),
          }),
        ).toThrow(/already has an active writer/i);
        return r;
      },
      removeFile: (i) => safe.removeFile(i),
      moveFile: (i) => safe.moveFile(i),
    };
    executeApplication(app, op, { backend: reenter, contentOptions: contentOptions() });
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('a-new\n');
  });
  it('reports an empty journal with no expected path count when no plan is recorded', () => {
    const journal = getOperationJournal(app, seedOperation());
    expect(journal).toMatchObject({ paths: [], gitState: null });
  });
  it('treats directory and missing live paths as no digest during reconcile', () => {
    mkdirSync(join(workspaceRoot, 'subdir'), { recursive: true });
    const op = seedAuthorizedOperation();
    seedPath(op, 'subdir');
    seedPath(op, 'missing.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'subdir',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('x\n')),
        expectedMode: 0o100644,
      },
      {
        relPath: 'missing.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(Buffer.from('y\n')),
        expectedMode: 0o100644,
      },
    ]);
    expect(() =>
      executeApplication(app, op, {
        backend: new SafeApplyBackend(),
        contentOptions: contentOptions(),
      }),
    ).toThrow();
  });
  it('holds a pending postimage with journaled preimage instead of restoring over it', () => {
    const staged = storeProposedContent(app, 'original\n', contentOptions());
    writeFileSync(join(workspaceRoot, 'a.txt'), 'applied\n');
    const op = seedOperation('started');
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('applied\n')),
        expectedMode: 0o100644,
      },
    ]);
    checkpointOperationPath(app, op, 'a.txt', {
      preimageContentRef: staged.digest,
      preimageDigest: staged.digest,
      preimageMode: 0o100644,
    });
    recoverApplication(app, op, {
      backend: new SafeApplyBackend(),
      contentOptions: contentOptions(),
    });
    // Unwitnessed write: bytes untouched, durable uncertain hold.
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('applied\n');
    expect(getOperationJournal(app, op).paths).toEqual([{ relPath: 'a.txt', state: 'uncertain' }]);
  });

  it('holds a pending delete whose target is absent instead of restoring it', () => {
    const op = seedOperation('started');
    seedPath(op, 'gone.txt');
    recordApplyPlan(app, op, [{ relPath: 'gone.txt', operationType: 'delete', orderIndex: 0 }]);
    recoverApplication(app, op, {
      backend: new SafeApplyBackend(),
      contentOptions: contentOptions(),
    });
    expect(existsSync(join(workspaceRoot, 'gone.txt'))).toBe(false);
    expect(getOperationJournal(app, op).paths).toEqual([
      { relPath: 'gone.txt', state: 'uncertain' },
    ]);
  });
});

describe('P06 authorization binding and final verification', () => {
  it('refuses execution when the recorded reservation is released and replaced', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'orig\n');
    const op = seedAuthorizedOperation();
    seedPath(op, 'a.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('new\n')),
        expectedMode: 0o100644,
      },
    ]);
    const held = app
      .prepare('SELECT reservation_id AS id FROM operations WHERE id = ?')
      .get(op) as { id: number };
    releaseReservation(app, held.id, 'revoked');
    expect(() => verifyExecutionAuthorization(app, op)).toThrow(/recorded reservation/);
    expect(readFileSync(join(workspaceRoot, 'a.txt'), 'utf8')).toBe('orig\n');
  });

  it('holds a completed operation for recovery when final verification finds a mismatch', () => {
    writeFileSync(join(workspaceRoot, 'a.txt'), 'orig\n');
    writeFileSync(join(workspaceRoot, 'b.txt'), 'orig\n');
    const op = seedAuthorizedOperation();
    storeProposedContent(app, Buffer.from('new-a\n'), contentOptions());
    storeProposedContent(app, Buffer.from('new-b\n'), contentOptions());
    seedPath(op, 'a.txt');
    seedPath(op, 'b.txt');
    recordApplyPlan(app, op, [
      {
        relPath: 'a.txt',
        operationType: 'edit',
        orderIndex: 0,
        expectedPostimageDigest: sha256(Buffer.from('new-a\n')),
        expectedMode: 0o100644,
      },
      {
        relPath: 'b.txt',
        operationType: 'edit',
        orderIndex: 1,
        expectedPostimageDigest: sha256(Buffer.from('new-b\n')),
        expectedMode: 0o100644,
      },
    ]);
    const inner = new SafeApplyBackend();
    let calls = 0;
    const corrupting: ApplyBackend = {
      id: inner.id,
      writeFile: (input) => {
        inner.writeFile(input);
        calls += 1;
        if (calls === 2) {
          writeFileSync(join(input.rootDir, 'a.txt'), 'tampered\n');
        }
      },
      removeFile: (input) => inner.removeFile(input),
      moveFile: (input) => inner.moveFile(input),
    };
    let caught: unknown;
    try {
      executeApplication(app, op, { backend: corrupting, contentOptions: contentOptions() });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(getOperation(app, op).status).toBe('recovery_required');
    expect(getOperationJournal(app, op).paths).toContainEqual({
      relPath: 'a.txt',
      state: 'uncertain',
    });
  });
});

describe('P06 journal Git state and binding edge cases', () => {
  it('reports clean and dirty Git state from the live workspace', () => {
    execSync('git init -q', { cwd: workspaceRoot });
    execSync('git config user.email t@example.com && git config user.name t', {
      cwd: workspaceRoot,
    });
    writeFileSync(join(workspaceRoot, 'tracked.txt'), 'v1\n');
    execSync('git add . && git commit -qm init', { cwd: workspaceRoot });
    expect(getOperationJournal(app, seedOperation()).gitState).toBe('clean');
    writeFileSync(join(workspaceRoot, 'tracked.txt'), 'v2\n');
    expect(getOperationJournal(app, seedOperation()).gitState).toBe('dirty');
  });

  it('verifies required absence after a delete executes', () => {
    writeFileSync(join(workspaceRoot, 'gone.txt'), 'bye\n');
    const op = seedAuthorizedOperation();
    seedPath(op, 'gone.txt');
    recordApplyPlan(app, op, [{ relPath: 'gone.txt', operationType: 'delete', orderIndex: 0 }]);
    const result = executeApplication(app, op, {
      backend: new SafeApplyBackend(),
      contentOptions: contentOptions(),
    });
    expect(result.status).toBe('completed');
    expect(existsSync(join(workspaceRoot, 'gone.txt'))).toBe(false);
  });

  it('refuses execution on malformed authorized-input identity or missing reservation', () => {
    const planFor = (op: string) => {
      seedPath(op, 'a.txt');
      recordApplyPlan(app, op, [
        {
          relPath: 'a.txt',
          operationType: 'edit',
          orderIndex: 0,
          expectedPostimageDigest: sha256(Buffer.from('new\n')),
          expectedMode: 0o100644,
        },
      ]);
    };
    const malformed = seedAuthorizedOperation();
    planFor(malformed);
    app
      .prepare('UPDATE operations SET authorized_input_identity = ? WHERE id = ?')
      .run('{bad', malformed);
    expect(() => verifyExecutionAuthorization(app, malformed)).toThrow(/authorized-input identity/);
    const firstId = app
      .prepare('SELECT reservation_id AS id FROM operations WHERE id = ?')
      .get(malformed) as { id: number };
    releaseReservation(app, firstId.id, 'fixture');
    const orphan = seedAuthorizedOperation();
    planFor(orphan);
    app.prepare('UPDATE operations SET reservation_id = 99999 WHERE id = ?').run(orphan);
    expect(() => verifyExecutionAuthorization(app, orphan)).toThrow(/reservation|authorized-input/);
  });
});
