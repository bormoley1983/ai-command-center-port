/**
 * F6-4 P2 harness: the POST-CRASH server process (run via tsx).
 *
 * Boots the production server entry point `createServer({ dbPath })` —
 * whose startup runs `reconcileStartupOperations` against the crashed
 * process's database — then closes it and writes a marker. This proves
 * the restart wiring, not just the classifier invoked directly.
 *
 * Usage: tsx tests/fixtures/f6-4-restart-recovery.ts <dbPath> <markerPath>
 */
import { writeFileSync } from 'node:fs';
import { createServer } from '../../src/server/index.js';

const [dbPath, markerPath] = process.argv.slice(2);
if (dbPath === undefined || markerPath === undefined) {
  throw new Error('usage: f6-4-restart-recovery <dbPath> <markerPath>');
}

const server = await createServer({ clientDir: null, dbPath });
await server.close();
writeFileSync(markerPath, JSON.stringify({ recovered: true }), 'utf8');
