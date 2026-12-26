/**
 * Operator restore (non-destructive): restore a database from a backup
 * taken with `backupDatabase` and verify it afterwards.
 *
 *   npx tsx scripts/restore-operator.ts --backup <backup.sqlite> --target <app.sqlite>
 *
 * Preconditions: stop all writers first (no live server may hold the
 * target). Keep an independent copy of the backup outside the target
 * directory: `restoreDatabase` clears stale `.pre-restore` /
 * `.restore-staged` leftovers at the start of each restore, so a
 * failed restore's saved original can be lost on the next attempt.
 * The restore itself stages beside the target, validates integrity +
 * schema/migration metadata read-only, refuses a live write lock, and
 * moves the original aside (never deletes) until the replacement
 * rename succeeds. After restore this script re-opens the target,
 * re-runs `runMigrations` and verifies the schema marker.
 */
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openDatabase } from '../src/server/db/database.js';
import { restoreDatabase } from '../src/server/db/database.js';
import { runMigrations } from '../src/server/db/migrations.js';
import { allMigrations } from '../src/server/db/migrations-baseline.js';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    backup: { type: 'string' },
    target: { type: 'string' },
  },
});
if (!values.backup || !values.target) {
  console.error('usage: npx tsx scripts/restore-operator.ts --backup <path> --target <path>');
  process.exit(2);
}
// Prove migration and schema compatibility on a private staged copy
// FIRST: if this fails, the target (and any .pre-restore artifact)
// is untouched. Only then replace the target.
const stagedCopy = join(mkdtempSync(join(tmpdir(), 'restore-operator-')), 'staged.sqlite');
copyFileSync(values.backup, stagedCopy);
const probe = openDatabase({ path: stagedCopy });
runMigrations(probe, allMigrations);
const probeMarker = probe
  .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
  .get();
probe.close();
if (!probeMarker?.value) {
  console.error('restore-operator: staged copy has no schema_version marker; refusing restore');
  process.exit(1);
}
restoreDatabase(values.backup, values.target);
const app = openDatabase({ path: values.target });
runMigrations(app, allMigrations);
const marker = app
  .statement<{ value: string }>("SELECT value FROM app_meta WHERE key = 'schema_version'")
  .get();
app.close();
if (!marker?.value) {
  console.error('restore-operator: schema_version marker missing after restore');
  process.exit(1);
}
console.log(
  `restore-operator: restored ${values.backup} -> ${values.target} (schema_version ${marker.value})`,
);
