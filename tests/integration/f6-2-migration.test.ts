/**
 * F6-2 slice S2 — migration-35 journal extension schema tests (TDD red).
 *
 * Spec: docs/first-deliverable-pack/f6-development-plan.md §F6-2
 * ("persist each target's expected preimage/postimage and operation
 * order"); ADR 0014 §2; task record docs/dev/f6-2-guarded-application-
 * rollback.md §S2.
 *
 * Migration 35 extends `operation_paths` with:
 *   - the apply plan: operation_type, order_index, expected_postimage_
 *     digest, expected_mode, source_rel_path (moves);
 *   - the checkpoint columns: preimage_digest, preimage_content_ref
 *     (staged pre-image, C10 owner record), applied_digest, applied_mode,
 *     applied_at.
 * The `operations.status` column has NO CHECK (migrations-workspace.ts),
 * so `recovery_required` (ADR 0015 §3) persists without a table rebuild;
 * the migration-34 `operation_paths.state` CHECK already carries the full
 * vocabulary (pending, applied, completed, restoring, restored, unchanged,
 * uncertain, recovery_required, skipped) — pinned here so the engine can
 * rely on it.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';

const F6_2_COLUMNS = [
  'operation_type',
  'order_index',
  'expected_postimage_digest',
  'expected_mode',
  'preimage_digest',
  'preimage_content_ref',
  'applied_digest',
  'applied_mode',
  'applied_at',
  'source_rel_path',
  'applied_identity',
  'preimage_mode',
] as const;

/** The migration-34 CHECK vocabulary the F6-2 engine writes. */
const PATH_STATES = [
  'pending',
  'applied',
  'completed',
  'restoring',
  'restored',
  'unchanged',
  'uncertain',
  'recovery_required',
  'skipped',
] as const;

function columnNames(app: AppDatabase, table: string): string[] {
  const rows = app.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return rows.map((row) => row.name);
}

function schemaVersion(app: AppDatabase): string | undefined {
  const rows = app.prepare(`SELECT value FROM app_meta WHERE key = 'schema_version'`).all() as {
    value: string;
  }[];
  return rows[0]?.value;
}

describe('F6-2 migrations 35–36 — guarded-apply journal extension', () => {
  it('openDatabase applies all migrations and records the latest schema_version', () => {
    const app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    expect(schemaVersion(app)).toBe(String(Math.max(...allMigrations.map((m) => m.version))));
  });

  it('operation_paths carries the F6-2 plan and checkpoint columns', () => {
    const app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    const names = columnNames(app, 'operation_paths');
    for (const column of F6_2_COLUMNS) {
      expect(names, `operation_paths must have column ${column}`).toContain(column);
    }
  });

  it('the F6-2 columns are nullable so legacy intent rows stay valid', () => {
    const app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    // FK off: a schema-level row without the full operation graph.
    app.exec('PRAGMA foreign_keys = OFF');
    app
      .prepare(
        `INSERT INTO operation_paths (id, operation_id, rel_path, before_identity, after_identity, state)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(1, 'op-legacy', 'legacy.txt', null, null, 'pending');
    const rows = app
      .prepare(
        `SELECT operation_type, order_index, expected_postimage_digest, expected_mode,
                preimage_digest, preimage_content_ref, applied_digest, applied_mode,
                applied_at, source_rel_path, applied_identity, preimage_mode
         FROM operation_paths WHERE id = 1`,
      )
      .all() as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    for (const column of F6_2_COLUMNS) {
      expect(rows[0]?.[column], `${column} must default to NULL for legacy rows`).toBeNull();
    }
  });

  it('operation_paths.state accepts the full engine vocabulary incl. recovery_required', () => {
    const app = openDatabase({ path: ':memory:' });
    runMigrations(app, allMigrations);
    app.exec('PRAGMA foreign_keys = OFF');
    PATH_STATES.forEach((state, index) => {
      expect(() =>
        app
          .prepare(
            `INSERT INTO operation_paths (id, operation_id, rel_path, state) VALUES (?, ?, ?, ?)`,
          )
          .run(100 + index, `op-vocab-${String(index)}`, `file-${String(index)}.txt`, state),
      ).not.toThrow();
    });
    // An out-of-vocabulary state must still be refused (CHECK intact).
    expect(() =>
      app
        .prepare(
          `INSERT INTO operation_paths (id, operation_id, rel_path, state) VALUES (?, ?, ?, ?)`,
        )
        .run(999, 'op-bad', 'bad.txt', 'done'),
    ).toThrow();
  });

  it('the plan columns persist across a restart (durable journal)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'f6-2-mig-'));
    const dbPath = join(dir, 'app.db');
    try {
      const first = openDatabase({ path: dbPath });
      runMigrations(first, allMigrations);
      try {
        first.exec('PRAGMA foreign_keys = OFF');
        first
          .prepare(
            `INSERT INTO operation_paths
               (id, operation_id, rel_path, state, operation_type, order_index,
                expected_postimage_digest, expected_mode, source_rel_path)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(7, 'op-plan', 'docs/a.txt', 'applied', 'edit', 2, 'a'.repeat(64), 0o100644, null);
      } finally {
        first.close();
      }

      const second = openDatabase({ path: dbPath });
      runMigrations(second, allMigrations);
      try {
        expect(schemaVersion(second)).toBe(
          String(Math.max(...allMigrations.map((m) => m.version))),
        );
        const rows = second
          .prepare(
            `SELECT state, operation_type, order_index, expected_postimage_digest, expected_mode
             FROM operation_paths WHERE id = 7`,
          )
          .all() as {
          state: string;
          operation_type: string;
          order_index: number;
          expected_postimage_digest: string;
          expected_mode: number;
        }[];
        expect(rows).toHaveLength(1);
        expect(rows[0]?.state).toBe('applied');
        expect(rows[0]?.operation_type).toBe('edit');
        expect(rows[0]?.order_index).toBe(2);
        expect(rows[0]?.expected_postimage_digest).toBe('a'.repeat(64));
        expect(rows[0]?.expected_mode).toBe(0o100644);
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
