/**
 * Provider settings retry-timing migration (version 33, F5 remediation
 * slice 3 — review finding 3, P2).
 *
 * ADR 0008 (reviewer-outage section): "the retry window and each delay are
 * CONFIGURABLE; the values above are the shipped defaults". The task record
 * (docs/dev/f5-3-outages-retries-fallback.md, decision D1) settled the
 * storage location inside F5-3: SERVICE-WIDE, on the single revisioned
 * provider settings document — the fallback destinations
 * (`reviewerAlternatives`, `roleOverrides`, `models`, `endpoint`) already
 * live there, and a per-project override would create a second source of
 * truth for eligibility with no spec requirement.
 *
 * The column stores the VALIDATED retry timing document
 * (`{retryDelaysSeconds, fallbackDelaySeconds}` — the ADR 0008 shape) as
 * JSON, or NULL when the operator has not configured it. NULL is the
 * "keep the shipped defaults" state: the consumers
 * (`scheduleNextOutageAttempt`) resolve an absent stored config to the
 * ADR 0008 defaults ([5, 15, 30] s retries + 60 s fallback) — the defaults
 * are never materialized into the row, so an absent config stays absent
 * across revisions and a settings document that never mentions retry timing
 * behaves exactly as before this migration.
 *
 * Every WRITE path validates the shape before it reaches this column
 * (`parseProviderSettingsInput` at the route, `saveProviderSettings` for
 * direct callers), so the column only ever holds a valid document; a
 * malformed stored value (external tampering) fails CLOSED at the chain
 * entry (an actionable pause — never a silent fallback to defaults).
 *
 * Immutable once applied, like every migration: a change here means a
 * NEW version, never an edit (the runner enforces this by checksum).
 */
import type { Migration } from './migrations.js';

export const providerRetryConfigMigration: Migration = {
  version: 33,
  name: 'provider-retry-config',
  sql: [
    `
    ALTER TABLE provider_settings
      ADD COLUMN retry_config_json TEXT
    `,
    `
    UPDATE app_meta SET value = '33' WHERE key = 'schema_version'
    `,
  ],
};
