/**
 * F5-5 slice 1 — pins the schema facts the retention contract
 * (docs/decisions/0010-f5-5-retention-contract.md) depends on.
 *
 * These are CONTRACT PINS, not behavior tests: if a future slice adds or
 * removes an inventoried table, bumps the migration marker, changes the
 * events attribution columns or adds conversation/attachment storage, the
 * relevant pin FAILS and ADR 0010 must be extended deliberately before
 * deletion behavior may touch the category (the queue's rule: a missing
 * recovery ownership contract blocks deletion of that category).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppDatabase } from '../../src/server/db/database.js';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';

/**
 * ADR 0010 §2 — the verified 34-table inventory at head 50c2505, plus the
 * worker_handoffs + worker_handoff_usage tables added by migrations v31/v32
 * (F5 remediation slice 2 — the worker correction handoff record + its
 * usage record; retention categories added by ADR 0012 — terminal handoff
 * rows are deletable with the project history, dispatched rows are
 * preserved).
 */
const EXPECTED_TABLES = [
  'accounts',
  'agent_assignments',
  'agents_teams_handoffs',
  'agents_teams_idempotency',
  'agent_templates',
  'catalogue_idempotency',
  'app_meta',
  'capacity_elapsed_clock',
  'capacity_extensions',
  'capacity_intervals',
  'capacity_pauses',
  'capacity_platform_evidence',
  'capacity_policies',
  'capacity_segments',
  'capacity_unverified_gap_claims',
  'capacity_waits',
  'attempts',
  'cards',
  'command_approvals',
  'command_grant_claims',
  'conversation_drafts',
  'conversation_entries',
  'conversation_queued_messages',
  'credentials',
  'events',
  'f6_resolutions',
  'flow_issues',
  'idempotency_keys',
  'invocation_usage',
  'operation_paths',
  'operations',
  'plan_revisions',
  'projects',
  'proposal_checks',
  'proposal_operations',
  'proposals',
  'provider_settings',
  'reservations',
  'retention_cleanup_intents',
  'retention_content_claims',
  'retention_holds',
  'retention_tombstones',
  'review_completion_snapshots',
  'reviewer_dispatch_bridge',
  'reviewer_invocations',
  'reviewer_outage_chain_records',
  'reviewer_retry_schedule',
  'reviews',
  'run_decisions',
  'run_questions',
  'runs',
  'schema_migrations',
  'sessions',
  'verification_resources',
  'worker_handoffs',
  'worker_step_reservations',
  'worker_handoff_usage',
  'team_attempts',
  'team_children',
  'team_path_claims',
  'team_project_holds',
  'integration_candidates',
  'integration_processed',
  'integration_checkpoints',
  'integration_conflicts',
  'integration_resolutions',
  'integration_aggregates',
  'integration_checks',
  'integration_reviews',
  'integration_apply_journal',
  'integration_apply_operations',
  'integration_overrides',
  'integration_session_heads',
  'integration_intents',
  'integration_team_context',
  'integration_plan_approvals',
  'integration_evidence_intents',
  'integration_evidence_epoch',
  'integration_evidence_intent_epoch',
  'integration_verification_epochs',
  'integration_review_epochs',
  'integration_recovery_state',
  'integration_ownership_leases',
  'integration_evidence_receipts',
  'integration_dispatch_receipts',
  'integration_dispatch_issue',
  'integration_apply_holds',
  'integration_dispatch_lifecycle',
  'execution_releases',
  'planning_intents',
  'task_launches',
  'scheduler_budget_accounts',
  'scheduler_budget_ledger',
  'access_policies',
  'access_expansion_reviews',
  'access_expansion_events',
  'attachments',
  'attachment_links',
  'saved_replies',
  'profile_preferences',
  'project_appearance',
  'archived_cards',
  'archive_settings',
  'host_drain_requests',
  'host_assistance_calls',
  'host_viewer_detaches',
  'host_last_safe_screen',
];

let app: AppDatabase;

beforeAll(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});

afterAll(() => {
  app.close();
});

function tableNames(): string[] {
  const rows = app
    .statement(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

describe('retention contract — pinned schema inventory (ADR 0010 §2)', () => {
  it('creates exactly the 100 inventoried tables — no more, no less', () => {
    expect(tableNames()).toEqual([...EXPECTED_TABLES].sort());
  });

  it('tracks the schema marker at version 108 (the verified head)', () => {
    const meta = app.statement("SELECT value FROM app_meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    expect(meta.value).toBe('108');
  });

  it('enforces foreign keys per connection (the reference-counted deletion boundary)', () => {
    const fk = app.statement('PRAGMA foreign_keys').get() as { foreign_keys: number };
    expect(fk.foreign_keys).toBe(1);
  });
});

describe('retention contract — pinned category facts (ADR 0010 §3)', () => {
  it('has P08 D3a/D3b conversation storage and D3c attachment storage', () => {
    const names = tableNames().map((name) => name.toLowerCase());
    expect(names.filter((name) => name.includes('conversation'))).toEqual([
      'conversation_drafts',
      'conversation_entries',
      'conversation_queued_messages',
    ]);
    expect(names.filter((name) => name.includes('attachment'))).toEqual([
      'attachment_links',
      'attachments',
    ]);
  });

  it('binds usage evidence to its invocation (invocation_usage FK -> reviewer_invocations)', () => {
    const fks = app.statement("PRAGMA foreign_key_list('invocation_usage')").all() as Array<{
      table: string;
      from: string;
      to: string;
    }>;
    expect(fks).toContainEqual(
      expect.objectContaining({ table: 'reviewer_invocations', from: 'invocation_id', to: 'id' }),
    );
  });

  it('keeps the events attribution + dedup identity the read models rely on', () => {
    const cols = app.statement('PRAGMA table_info(events)').all() as Array<{ name: string }>;
    const names = cols.map((col) => col.name);
    for (const required of [
      'event_id',
      'seq',
      'type',
      'occurred_at',
      'run_id',
      'payload',
      'causation_id',
    ]) {
      expect(names).toContain(required);
    }
  });

  it('has the unresolved-operation and recovery tables the protection checks need (ADR 0010 §4)', () => {
    const names = tableNames();
    for (const required of [
      'reviewer_invocations',
      'reviewer_retry_schedule',
      'reviewer_outage_chain_records',
      'reviewer_dispatch_bridge',
      'reservations',
      'operations',
      'idempotency_keys',
      'review_completion_snapshots',
      'flow_issues',
    ]) {
      expect(names).toContain(required);
    }
  });
});
