/**
 * Backup interchange script (F0 review item 13).
 *
 * Proves that a backup created on one OS can be restored on another:
 * the CI "backup interchange" jobs export on Linux, import on Windows
 * (and export there), then import on Linux again.
 *
 * Usage (run via tsx so the TypeScript db modules load directly):
 *   npx tsx scripts/backup-interchange.mjs export --db=<path> --backup=<path>
 *   npx tsx scripts/backup-interchange.mjs import --backup=<path> --target=<path>
 *
 * export:
 *   opens (or creates) the database, applies the baseline migrations,
 *   writes a deterministic interchange marker into app_meta, takes a
 *   `VACUUM INTO` backup, and prints a JSON evidence record (platform,
 *   arch, node + SQLite versions, marker, backup size).
 *
 * import:
 *   restores the backup onto the target through the VERIFIED-RESTORE path
 *   (`restoreDatabase`: staged copy + read-only integrity/schema
 *   validation BEFORE the target is touched, rollback on failure), then
 *   opens the restored database and verifies integrity_check, the
 *   migration records and the interchange marker. Prints a JSON evidence
 *   record including the MEASURED restore duration (the ADR 0003
 *   "recovery time under 5 seconds" criterion is asserted by the
 *   measured drill test; this record evidences it per CI run).
 *   Exits non-zero on any verification failure.
 */
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDatabase, backupDatabase, restoreDatabase } from '../src/server/db/database.js';
import { runMigrations } from '../src/server/db/migrations.js';
import { allMigrations } from '../src/server/db/migrations-baseline.js';

/** Deterministic marker written by export and verified by import. */
const MARKER_KEY = 'interchange_marker';
const MARKER_VALUE = 'acc-interchange-v1';

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const match = /^--([^=]+)=(.+)$/.exec(arg);
    if (!match) {
      throw new Error(`expected --key=value arguments, got: ${arg}`);
    }
    args[match[1]] = match[2];
  }
  return args;
}

function sqliteVersion(app) {
  const row = app.statement('SELECT sqlite_version() AS v').get();
  if (!row) {
    throw new Error('sqlite_version() returned no row');
  }
  return row.v;
}

function baseEvidence(command) {
  return {
    command,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  };
}

function emit(evidence, evidencePath) {
  const line = `${JSON.stringify(evidence)}\n`;
  process.stdout.write(line);
  if (evidencePath) {
    // Shell-independent evidence capture for CI job summaries.
    writeFileSync(evidencePath, line, 'utf8');
  }
}

function exportBackup(dbPath, backupPath, evidencePath) {
  // VACUUM INTO refuses an existing target; start from a clean backup path.
  rmSync(backupPath, { force: true });

  const app = openDatabase({ path: dbPath });
  let evidence;
  try {
    runMigrations(app, allMigrations);
    app
      .statement(
        'INSERT INTO app_meta (key, value) VALUES (?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(MARKER_KEY, MARKER_VALUE);
    backupDatabase(app, backupPath);
    evidence = {
      ...baseEvidence('export'),
      sqliteVersion: sqliteVersion(app),
      marker: MARKER_VALUE,
      backupBytes: statSync(backupPath).size,
    };
  } finally {
    app.close();
  }
  emit(evidence, evidencePath);
}

function importBackup(backupPath, targetPath, evidencePath) {
  // Verified-restore path: stages + validates read-only before the target
  // is touched; rolls back on failure; removes stale sidecars after.
  const started = performance.now();
  restoreDatabase(backupPath, targetPath);
  const restoreMs = performance.now() - started;

  const app = openDatabase({ path: targetPath });
  let evidence;
  try {
    const integrity = app.statement('PRAGMA integrity_check').get();
    if (!integrity || integrity.integrity_check !== 'ok') {
      throw new Error(`restored database failed integrity_check: ${JSON.stringify(integrity)}`);
    }
    const migrations = app
      .statement('SELECT version, checksum FROM schema_migrations ORDER BY version')
      .all();
    const marker = app.statement('SELECT value FROM app_meta WHERE key = ?').get(MARKER_KEY);
    if (!marker || marker.value !== MARKER_VALUE) {
      throw new Error(
        `interchange marker missing or mismatched (got ${JSON.stringify(marker ?? null)})`,
      );
    }
    evidence = {
      ...baseEvidence('import'),
      sqliteVersion: sqliteVersion(app),
      integrity: 'ok',
      migrations,
      marker: marker.value,
      restoreMs: Math.round(restoreMs * 100) / 100,
    };
  } finally {
    app.close();
  }
  emit(evidence, evidencePath);
}

const [command, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);

try {
  if (command === 'export') {
    if (!args.db || !args.backup) {
      throw new Error('export requires --db=<path> and --backup=<path>');
    }
    exportBackup(resolve(args.db), resolve(args.backup), args.evidence);
  } else if (command === 'import') {
    if (!args.backup || !args.target) {
      throw new Error('import requires --backup=<path> and --target=<path>');
    }
    importBackup(resolve(args.backup), resolve(args.target), args.evidence);
  } else {
    throw new Error(
      'usage: backup-interchange.mjs export --db=<path> --backup=<path> [--evidence=<path>] | import --backup=<path> --target=<path> [--evidence=<path>]',
    );
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
