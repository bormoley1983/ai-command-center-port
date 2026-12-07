/**
 * Provider settings migration (version 5, F3).
 *
 * Technical specification (run and provider contracts): "Use a separately
 * administered LiteLLM OpenAI-compatible endpoint. Store endpoint and
 * model aliases in app settings ... Support one default model, optional
 * per-role overrides and an ordered list of permitted reviewer
 * alternatives at that endpoint."
 *
 * The settings are a singleton (id = 1): one endpoint configuration for
 * the whole service, versioned with an integer revision so mutations can
 * carry an expected revision (stale writes get a typed 409, same
 * contract as cards). The model routes (alias -> claimed local/cloud
 * classification + operator confirmation) and the ordered reviewer
 * alternatives are stored as JSON documents — they are read and written
 * as a whole and never queried relationally.
 *
 * The optional endpoint credential is NOT stored here: it is sourced
 * from the environment (ACC_LITELLM_API_KEY) and never persisted,
 * logged or echoed (see provider/settings.ts).
 */
import type { Migration } from './migrations.js';

export const providerSettingsMigration: Migration = {
  version: 5,
  name: 'provider-settings',
  sql: [
    `
    CREATE TABLE provider_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      endpoint TEXT NOT NULL,
      default_model TEXT NOT NULL,
      models_json TEXT NOT NULL,
      role_overrides_json TEXT NOT NULL,
      reviewer_alternatives_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )
    `,
    `
    UPDATE app_meta SET value = '5' WHERE key = 'schema_version'
    `,
  ],
};
