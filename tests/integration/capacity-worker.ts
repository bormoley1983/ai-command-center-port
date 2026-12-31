/* Concurrent capacity admission worker (spawned via tsx). Usage: capacity-worker.ts <dbPath> <invocationId> <resultPath> */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { admitCapacity } from '../../src/server/operations/capacity.js';
const [dbPath, invocationId, resultPath] = process.argv.slice(2) as [string, string, string];
mkdirSync(dirname(dbPath), { recursive: true });
const db = openDatabase({ path: dbPath });
runMigrations(db, allMigrations);
db.statement(
  "INSERT OR IGNORE INTO capacity_policies (scope_type, scope_key, concurrency_limit, runtime_limit_ms, version, updated_at) VALUES ('project', 'project:conc', 2, NULL, 1, '2026-12-30T00:00:00.000Z')",
).run();
const result = admitCapacity(
  db,
  {
    projectKey: 'project:conc',
    schedulerId: 's',
    invocationId,
    idempotencyKey: `k-${invocationId}`,
  },
  { now: () => new Date(0) },
);
writeFileSync(resultPath, JSON.stringify(result));
db.close();
