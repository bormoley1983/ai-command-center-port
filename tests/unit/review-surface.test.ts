import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { buildReviewSurface, staleReviewResponse } from '../../src/server/runs/review-surface.js';
import { ensureOpenFlowIssue } from '../../src/server/review/flow-issues.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';

const NOW = '2026-12-29T00:00:00.000Z';
function seed(state: string, version = 7, cycleCount = 0) {
  const app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  app
    .statement(
      "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('P','/tmp/p',0,?,1)",
    )
    .run(NOW);
  app
    .statement(
      "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (1,'default','T','','open',1,?,?)",
    )
    .run(NOW, NOW);
  app
    .statement(
      "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g',?,?,?,?)",
    )
    .run(state, version, NOW, NOW);
  app
    .statement(
      "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,1,1,'g1','[]','{}','[]','[]',?)",
    )
    .run(NOW);
  app
    .statement(
      "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,2,1,'g2','[]','{}','[]','[]',?)",
    )
    .run(NOW);
  app
    .statement(
      "INSERT INTO proposals (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest, analysis_result, cycle_count, created_at, updated_at) VALUES ('p1',1,1,2,'proposed','base','digest-1','analysis',?,?,?)",
    )
    .run(cycleCount, NOW, NOW);
  app
    .statement(
      "INSERT INTO proposal_checks (proposal_id, check_kind, observed_status, source, created_at) VALUES ('p1','typecheck','passed','recorded_execution',?)",
    )
    .run(NOW);
  app
    .statement(
      "INSERT INTO reviews (proposal_id, proposal_digest, reviewer_model, outcome, findings, observed_check_ids, limitations, created_at) VALUES ('p1','digest-1','reviewer','changes_requested',?, '[]', 'none', ?)",
    )
    .run(JSON.stringify([{ severity: 'major', message: 'fix it' }]), NOW);
  return app;
}

describe('P04 review surface', () => {
  it('computes eligible actions, superseded revisions, findings and receipts', () => {
    const app = seed('awaiting_acceptance');
    const s = buildReviewSurface(app, 1)!;
    expect(s.revisions).toEqual([
      { revision: 1, frozen: false, superseded: true, goal: 'g1' },
      { revision: 2, frozen: false, superseded: false, goal: 'g2' },
    ]);
    expect(s.eligibleActions).toContain('reject-proposal');
    // No verified approved review: final acceptance must not be offered.
    expect(s.eligibleActions).not.toContain('accept-analysis');
    expect(s.latestProposal?.checks[0]?.checkKind).toBe('typecheck');
    expect(s.receipts.checks).toHaveLength(1);
    app.close();
  });

  it('reports scheduled reviewer retry instead of available', () => {
    const app = seed('reviewing');
    app
      .statement(
        `INSERT INTO reviewer_retry_schedule
           (run_id, proposal_id, proposal_digest, plan_revision_id, role, attempt_number,
            phase, route_alias, route_model, route_classification, operator_confirmed_local,
            settings_revision, next_attempt_at, status, failure_code, created_at, updated_at)
         VALUES (1, 'p1', 'digest-1', 2, 'reviewer', 2, 'retry', 'a', 'm', 'cloud', 0,
                 1, 9000, 'scheduled', 'timeout', ?, ?)`,
      )
      .run(NOW, NOW);
    const s = buildReviewSurface(app, 1)!;
    expect(s.reviewerAvailable).toBe(false);
    expect(s.reviewerStatus).toMatchObject({
      state: 'scheduled_retry',
      attemptNumber: 2,
      nextAttemptAt: 9000,
      failureCode: 'timeout',
    });
    expect(s.eligibleActions).not.toContain('rerun-review');
  });

  it('scopes prior failures to failed invocations of the reviewed proposal', () => {
    const app = seed('reviewing');
    const cols =
      '(id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias, route_model, route_classification, operator_confirmed_local, settings_revision, probe_evidence, status, failure_code, failure_reason, result, dispatched_at, terminal_at, service_instance)';
    const vals =
      "VALUES (?, 1, ?, 'digest-1', 2, 'reviewer', 'a', 'm', 'cloud', 0, 1, NULL, 'failed', ?, NULL, NULL, ?, ?, 'svc')";
    app
      .statement(`INSERT INTO reviewer_invocations ${cols} ${vals}`)
      .run('inv-old', 'p0', 'auth', NOW, NOW);
    app
      .statement(`INSERT INTO reviewer_invocations ${cols} ${vals}`)
      .run('inv-1', 'p1', 'timeout', NOW, NOW);
    app
      .statement(`INSERT INTO reviewer_invocations ${cols} ${vals}`)
      .run('inv-2', 'p1', 'timeout', NOW, NOW);
    const s = buildReviewSurface(app, 1)!;
    expect(s.reviewerStatus.priorFailures).toEqual([
      { invocationId: 'inv-1', failureCode: 'timeout', terminalAt: NOW },
      { invocationId: 'inv-2', failureCode: 'timeout', terminalAt: NOW },
    ]);
  });

  it('offers rerun-review only while reviewer available and cycle not exhausted', () => {
    const ok = buildReviewSurface(seed('reviewing'), 1)!;
    expect(ok.eligibleActions).toContain('rerun-review');
    const exhausted = buildReviewSurface(seed('reviewing', 7, 4), 1)!;
    expect(exhausted.cycle.exhausted).toBe(true);
    expect(exhausted.eligibleActions).not.toContain('rerun-review');
  });

  it('stale response carries reason and fresh read link', () => {
    expect(staleReviewResponse(1, 3, 7)).toMatchObject({
      error: 'stale_version',
      readLink: '/api/v1/runs/1/review',
    });
    expect(staleReviewResponse(1, 3, 7).reason).toContain('expected state version 3');
  });

  it('covers state-specific eligible actions', () => {
    expect(buildReviewSurface(seed('awaiting_plan_approval'), 1)!.eligibleActions).toEqual([
      'approve-plan',
      'reject-plan',
      'reject-terminate-plan',
    ]);
    expect(buildReviewSurface(seed('awaiting_command_approval'), 1)!.eligibleActions).toEqual([
      'approve-command',
      'deny-command',
    ]);
    // Ordinary pause: cycle actions gated by getCycleCapOptions — not advertised.
    expect(buildReviewSurface(seed('paused'), 1)!.eligibleActions).toEqual([]);
    expect(buildReviewSurface(seed('draft'), 1)!.eligibleActions).toEqual([]);
    expect(buildReviewSurface(seed('awaiting_answer'), 1)!.eligibleActions).toEqual([]);
    expect(buildReviewSurface(seed('awaiting_acceptance'), 1)!.receipts.decisions).toEqual([]);
  });

  it('cycle-cap pause without a verified changes_requested invocation omits accept-unresolved', () => {
    const app = seed('paused', 7, 4);
    app.statement("UPDATE runs SET resume_state = 'awaiting_plan_approval' WHERE id = 1").run();
    app.statement("UPDATE proposals SET status = 'changes_requested' WHERE id = 'p1'").run();
    app
      .statement(
        "INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES ('cap-1', 'review.cycle.cap_reached', 1, ?, 'owner', ?, 1)",
      )
      .run(NOW, JSON.stringify({ proposalId: 'p1', reviewId: 1, pausedAtVersion: 7, consumed: 4 }));
    const s = buildReviewSurface(app, 1)!;
    // Unverified review row: the consent gate refuses accept-unresolved.
    expect(s.eligibleActions).toEqual(['cycle-continue', 'cycle-reject']);
    app.close();
  });

  it('awaiting_answer with an open question offers answer-question', () => {
    const app = seed('awaiting_answer');
    app
      .statement(
        "INSERT INTO run_questions (run_id, plan_revision_id, question, state, asked_at) VALUES (1, 1, 'Q?', 'open', ?)",
      )
      .run(NOW);
    expect(buildReviewSurface(app, 1)!.eligibleActions).toContain('answer-question');
    app.close();
  });

  it('authorizedAlternatives come from reviewer policy filtered by configured aliases', () => {
    const app = seed('reviewing');
    ensureOpenFlowIssue(
      app,
      { runId: 1, type: 'reviewer_outage', proposalId: 'p1', reason: 'down' },
      { actor: 'owner', now: () => new Date(NOW) },
    );
    saveProviderSettings(
      app,
      {
        endpoint: 'https://x.example',
        defaultModel: 'main',
        models: [
          { alias: 'main', classification: 'local', operatorConfirmedLocal: true },
          { alias: 'alt-1', classification: 'local', operatorConfirmedLocal: true },
        ],
        roleOverrides: {},
        reviewerAlternatives: ['alt-1'],
      },
      0,
      { now: () => new Date(NOW) },
    );
    // Settings drift: stored alternatives now name aliases no longer configured.
    app
      .statement(
        'UPDATE provider_settings SET reviewer_alternatives_json = \'["alt-1","removed-alias","disallowed"]\' WHERE id = 1',
      )
      .run();
    // 'disallowed' is not a configured model alias -> filtered; 'removed-alias' likewise.
    const s = buildReviewSurface(app, 1)!;
    expect(s.reviewerStatus.state).toBe('outage');
    expect(s.reviewerStatus.authorizedAlternatives).toEqual(['alt-1']);
    expect(s.reviewerAvailable).toBe(false);
    app.close();
    const empty = buildReviewSurface(seed('reviewing'), 1)!;
    expect(empty.reviewerStatus.authorizedAlternatives).toEqual([]);
  });

  it('unknown run returns null', () => {
    expect(buildReviewSurface(seed('draft'), 999)).toBeNull();
  });
});
