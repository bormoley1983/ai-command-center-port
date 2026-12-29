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
import { createHash } from 'node:crypto';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  storeProposedContent,
  type ContentStoreOptions,
} from '../../src/server/workspace/content-store.js';
import { recordApplyPlan } from '../../src/server/workspace/operations.js';
import { SafeApplyBackend } from '../../src/server/workspace/safe-apply-backend.js';
import { applyOperation, type ApplyBackend } from '../../src/server/workspace/apply.js';
import {
  assessApplicationSupport,
  journalSummary,
  applicationOutcome,
  executeApplication,
  presentOutcome,
  recoverApplication,
  requestApplicationIntent,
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
    const op = seedOperation();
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
    const op = seedOperation();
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
