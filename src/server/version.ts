/**
 * Single source of truth for the application version reported by the API.
 *
 * Must match the "version" field in package.json; tests/unit/version.test.ts
 * enforces that (drift guard). Release tooling updates package.json only.
 */
export const VERSION = '0.1.0';
