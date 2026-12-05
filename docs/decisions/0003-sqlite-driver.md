# ADR 0003: SQLite Driver Selection

## Status
Proposed - requires validation in F0 bootstrap

## Context
The first deliverable requires a local SQLite database for persistence. Node.js 26 LTS introduces the experimental `node:sqlite` API. We need to decide between:
1. Built-in `node:sqlite` (experimental, zero dependencies)
2. Better-sqlite3 (mature, synchronous, native bindings)
3. Other alternatives (sql.js, etc.)

## Decision
Use `node:sqlite` as the primary candidate, with Better-sqlite3 as fallback if validation fails.

## Validation Requirements (F0 Exit Criteria)
Before pinning the driver, we must validate:

### 1. Migration Support
- Schema creation and versioning
- Transaction rollback on failure
- Forward and backward migrations
- Concurrent migration safety

### 2. Backup and Restore
- Online backup without stopping writes
- Point-in-time recovery
- Backup integrity verification
- Cross-platform backup compatibility

### 3. Crash Recovery
- WAL mode behavior after unclean shutdown
- Journal rollback correctness
- No data corruption on process kill
- Recovery time under 5 seconds

### 4. Event Loop Latency
- Synchronous API does not block event loop > 1ms for typical queries
- Prepared statement performance
- Batch insert performance (1000 rows < 100ms)

### 5. Platform Coverage
- Windows 10/11 (x64, ARM64)
- Linux (glibc, musl)
- macOS (Intel, Apple Silicon)

### 6. Feature Support
- Foreign keys enforcement
- CHECK constraints
- Generated columns
- JSON1 extension (if needed)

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
1. Implement validation test suite in F0
2. Run on all three platforms
3. Document results and performance metrics
4. Make final decision based on evidence
5. Update this ADR with final choice

## References
- [Node.js SQLite API](https://nodejs.org/api/sqlite.html)
- [Better-sqlite3 Documentation](https://github.com/WiseLibs/better-sqlite3)
- [SQLite WAL Mode](https://www.sqlite.org/wal.html)