# ADR 0003: SQLite Driver Selection

## Status

Accepted — `node:sqlite` validated on Windows (Node 26.12.1, SQLite 3.54.0) on 2026-12-05. The same validation suite runs on Linux and macOS in CI on every push (all three platforms green). The review-fix pass added CHECK-constraint, generated-column, JSON1 and migration-concurrency tests; the per-criterion status below is current as of that pass. The second review pass aligned the "Validation Requirements" section with the actual F0 support contract (forward-only migrations, snapshot-based recovery, developer-machine latency bounds as the acceptance criteria) and added the measured recovery drill + cross-OS backup interchange CI.

## Context

The first deliverable requires a local SQLite database for persistence. Node.js 26 LTS introduces the experimental `node:sqlite` API. We need to decide between:

1. Built-in `node:sqlite` (experimental, zero dependencies)
2. Better-sqlite3 (mature, synchronous, native bindings)
3. Other alternatives (sql.js, etc.)

## Decision

Use the built-in `node:sqlite` API (`DatabaseSync`) with WAL mode, enforced foreign keys, `busy_timeout`, and prepared-statement caching. Backup uses `VACUUM INTO`. Better-sqlite3 remains the documented fallback if any platform fails the validation suite in CI.

## Validation Results (2026-12-05, Windows, Node 26.12.1 / SQLite 3.54.0)

Suite: `tests/integration/sqlite-driver.test.ts` (24 tests) and
`tests/integration/crash-recovery.test.ts` (5 tests, real process SIGKILL).
All pass. Key findings:

| Requirement                         | Result | Evidence                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WAL journal mode                    | Pass   | `PRAGMA journal_mode` returns `wal` on file DBs                                                                                                                                                                                                                                                                 |
| Foreign keys                        | Pass   | FK violation rejected per connection (`PRAGMA foreign_keys = ON`)                                                                                                                                                                                                                                               |
| Prepared statements                 | Pass   | Cached per SQL string via `AppDatabase.statement()`                                                                                                                                                                                                                                                             |
| Transaction rollback                | Pass   | Explicit ROLLBACK and `ON CONFLICT ROLLBACK` conflict algorithm both verified                                                                                                                                                                                                                                   |
| Migration apply/order               | Pass   | `schema_migrations` table, version-ordered, transactional                                                                                                                                                                                                                                                       |
| Migration idempotency               | Pass   | Re-run skips applied versions                                                                                                                                                                                                                                                                                   |
| Migration failure rollback          | Pass   | Failed migration leaves DB unchanged, error names the migration                                                                                                                                                                                                                                                 |
| Checksum drift detection            | Pass   | Editing an applied migration throws                                                                                                                                                                                                                                                                             |
| Backup (VACUUM INTO)                | Pass   | Consistent single-file copy; reflects committed snapshot only                                                                                                                                                                                                                                                   |
| Restore                             | Pass   | Verified restore (review item 4): backup staged + validated read-only (integrity_check + schema/migration metadata) BEFORE the target is touched; original + WAL/SHM sidecars moved aside (`.pre-restore`) until the replacement rename succeeds; rollback on failure; measured drill in `backup-drill.test.ts` |
| Crash recovery (SIGKILL)            | Pass   | Committed rows survive; uncommitted rolled back; `integrity_check = ok`; 3 consecutive crash cycles clean                                                                                                                                                                                                       |
| Simultaneous start (multi-process)  | Pass   | Two processes open same DB; writers serialize via `busy_timeout`; both commits land                                                                                                                                                                                                                             |
| Simultaneous start (single-process) | Pass   | Second writer gets `SQLITE_BUSY` after timeout, no corruption                                                                                                                                                                                                                                                   |
| Event-loop latency                  | Pass   | Median single-statement round-trip < 1ms; 1000-row batch insert < 100ms; 5000-row batch < 250ms                                                                                                                                                                                                                 |
| In-memory databases                 | Pass   | `:memory:` works without filesystem side effects                                                                                                                                                                                                                                                                |
| CHECK constraints                   | Pass   | Violating inserts rejected (review-fix pass)                                                                                                                                                                                                                                                                    |
| Generated columns                   | Pass   | STORED generated column computed on insert (review-fix pass)                                                                                                                                                                                                                                                    |
| JSON1 extension                     | Pass   | `json_extract` round-trip (review-fix pass)                                                                                                                                                                                                                                                                     |
| Concurrent migration safety         | Pass   | In-transaction re-check; stale-read unit test + cross-process holder/runner race — each version applied exactly once (review-fix pass)                                                                                                                                                                          |

### Constraints discovered (binding for F1+)

1. **`VACUUM INTO` cannot run inside an open transaction** on the same connection (`cannot VACUUM from within a transaction`). Backup must be scheduled outside writer transactions. Covered by a regression test.
2. **`serialize()`/`deserialize()` is unreliable** in Node 26 (`deserialize` fails with "unable to open database file" on a WAL database). Not used; `VACUUM INTO` is the backup mechanism.
3. **`node:sqlite` has no `backup()` method** in Node 26's `DatabaseSync`.
4. **Vite/vitest cannot resolve `node:sqlite` statically** (bundled resolver predates the builtin). Production and test code loads it via `createRequire(import.meta.url)` — keep this pattern; do not add static `import ... from 'node:sqlite'` in modules processed by Vite.
5. Synchronous API: writer transactions must stay short; batch inserts belong in one transaction (validated bounds above).
6. **`PRAGMA busy_timeout` must be set before `PRAGMA journal_mode = WAL`**: the WAL pragma acquires an exclusive lock, and with the default timeout of 0 it fails immediately with "database is locked" when another connection is mid-transaction or mid-schema-change. This surfaced as a simultaneous-start flake in F0 CI (Windows job). `openDatabase()` sets `busy_timeout` first; the cross-process regression test is `crash-recovery.test.ts` → "openDatabase does not fail while another process holds the write lock".
7. **CI latency bounds are regression guards, not criteria**: under `vitest --coverage` on shared runners the same operations run several times slower, so `sqlite-driver.test.ts` uses 10x-looser bounds when `process.env.CI` is set (median < 10ms, 1000-row batch < 500ms, 5000-row batch < 1000ms). The F0 criteria (< 1ms / < 100ms / < 250ms) are enforced on developer machines and evidenced by the table above.
8. **No shebang in modules imported by tests**: Vite's esbuild transform fails to strip `#!` when the working copy has CRLF line endings (Windows CI checked out CRLF despite LF-committed content). `.gitattributes` now pins `* text=auto eol=lf`; `scripts/check-coverage.mjs` also carries a note forbidding the shebang.

## Validation Requirements (F0 support contract — aligned after the second review)

Status key: covered by tests · partially covered · not implemented (deliberate, tracked).

### 1. Migration Support

- Schema creation and versioning — covered (`schema_migrations`, checksums)
- Transaction rollback on failure — covered (failed migration rolls back; error names it)
- Concurrent migration safety — covered (`applyMigration` re-checks inside the write transaction; stale-read unit test + cross-process holder/runner race test)
- Forward migrations — covered. Backward/downgrade migrations are **out of the F0 support contract (deliberate)**: migrations are immutable and forward-only; every change is a new version. Downgrade support is tracked in the backlog (docs/backlog.md) and will be revisited only if F1+ needs it.

### 2. Backup and Restore

- Online backup without stopping writes — covered (`VACUUM INTO` snapshot while a concurrent writer transaction is open; committed-data snapshot asserted)
- Point-in-time recovery is **out of the F0 support contract**: the contract is snapshot-based recovery (`VACUUM INTO` backups); WAL-archived PITR is not implemented and not planned without a new decision.
- Backup integrity verification — covered (pre-restore read-only validation: `integrity_check` + schema/migration metadata BEFORE the target is touched; restored content identical; **measured** recovery drill in `tests/integration/backup-drill.test.ts` — backup → loss → verified restore asserted under 5s; crash drills end with `PRAGMA integrity_check = ok`)
- Cross-platform backup compatibility — covered: the CI artifact interchange (`backup-export-linux` → `backup-import-windows` → `backup-import-linux`) restores a Linux-created backup on Windows and a Windows-created backup on Linux on every push; each run records platform/arch/node/SQLite versions and the measured restore duration as job-summary evidence (`scripts/backup-interchange.mjs`).

### 3. Crash Recovery

- WAL mode behavior after unclean shutdown — covered (real SIGKILL cycles)
- Journal rollback correctness — covered (uncommitted inserts rolled back)
- No data corruption on process kill — covered (committed rows survive; `integrity_check = ok`; 3 consecutive crash cycles clean)
- Recovery time under 5 seconds — covered (**measured**: `backup-drill.test.ts` asserts the verified-restore cycle completes under 5s; recovery on next open is immediate; open-while-locked regression covered cross-process)

### 4. Event Loop Latency

- Synchronous API does not block event loop for typical queries — covered (lag + latency tests)
- **Acceptance criteria are the developer-machine bounds**: median single-statement round-trip < 1ms; 1000-row batch insert < 100ms; 5000-row batch < 250ms. The CI bounds (10x looser — constraint 7) are regression guards, not acceptance criteria; under `vitest --coverage` on shared runners the same operations run several times slower.
- Prepared statement performance — covered
- Batch insert performance (1000 rows < 100ms) — covered (local bounds; CI guard < 500ms)

### 5. Platform Coverage

Evidence per architecture/libc target (F0 review item 13 — recorded so
unproven targets are never implied):

| Target               | Evidence                                                           |
| -------------------- | ------------------------------------------------------------------ |
| Windows x64          | covered (local validation + CI on every push)                      |
| Windows ARM64        | **not covered** (no runner in the CI matrix)                       |
| Linux x64 (glibc)    | covered (CI on every push; the Ubuntu runner's libc)               |
| Linux (musl/Alpine)  | **not covered** (no runner in the CI matrix; no evidence)          |
| macOS arm64          | covered (CI on every push)                                         |
| macOS Intel (x64)    | **not covered** (no Intel runner in the CI matrix)                 |
| Cross-OS interchange | covered (CI `backup-*` jobs restore each OS's backup on the other) |

`node:sqlite` bundles one SQLite version per Node release: SQLite 3.54.0
with Node 26.12.1 (the `.nvmrc` pin; validated on Windows), 3.54.1 with
Node 26.13.1 (local evidence). The interchange CI jobs record each
platform's runtime SQLite version as evidence.

### 6. Feature Support

- Foreign keys enforcement — covered
- CHECK constraints — covered (added in the review-fix pass)
- Generated columns — covered (added in the review-fix pass)
- JSON1 extension — covered (`json_extract` round-trip, added in the review-fix pass)

## Test Plan

Create `tests/integration/sqlite-driver.test.ts` with:

```typescript
describe('SQLite Driver Validation', () => {
  describe('Migration', () => {
    it('creates schema and tracks version');
    it('rolls back failed migration');
    it('handles concurrent migration attempts');
  });

  describe('Backup', () => {
    it('backs up without stopping writes');
    it('restores to exact state');
    it('verifies backup integrity');
  });

  describe('Crash Recovery', () => {
    it('recovers from unclean shutdown');
    it('rolls back incomplete transactions');
    it('preserves committed data');
  });

  describe('Performance', () => {
    it('prepared statements execute < 1ms');
    it('1000 row batch insert < 100ms');
    it('event loop not blocked > 1ms');
  });
});
```

## Fallback Criteria

Switch to Better-sqlite3 if:

- `node:sqlite` fails any validation test
- Platform-specific bugs on Windows or macOS
- Event loop blocking > 5ms on typical queries
- Missing critical features (foreign keys, WAL)

## Consequences

### Positive (node:sqlite)

- Zero external dependencies
- Built-in, no native compilation
- Consistent with Node.js release cycle
- Smaller install footprint

### Negative (node:sqlite)

- Experimental API, may change
- Synchronous API (event loop blocking risk)
- Limited production experience
- Fewer community resources

### Positive (Better-sqlite3)

- Mature, widely used
- Asynchronous API
- Better performance with native bindings
- Extensive documentation

### Negative (Better-sqlite3)

- Native compilation required
- Platform-specific binaries
- Larger dependency footprint
- Potential ABI compatibility issues

## Next Steps

1. ~~Implement validation test suite in F0~~ Done: `tests/integration/sqlite-driver.test.ts`, `tests/integration/crash-recovery.test.ts`
2. ~~Run on all three platforms~~ Windows done locally; CI matrix runs all three on every push (see `.github/workflows/ci.yml`)
3. ~~Document results and performance metrics~~ Done above
4. ~~Make final decision based on evidence~~ Done: `node:sqlite` accepted
5. Re-evaluate only if a CI platform fails the validation suite (fallback: Better-sqlite3)

## References

- [Node.js SQLite API](https://nodejs.org/api/sqlite.html)
- [Better-sqlite3 Documentation](https://github.com/WiseLibs/better-sqlite3)
- [SQLite WAL Mode](https://www.sqlite.org/wal.html)
- [SQLite Online Backup](https://www.sqlite.org/backup.html) / `VACUUM INTO`
