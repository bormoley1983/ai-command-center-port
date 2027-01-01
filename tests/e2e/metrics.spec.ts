/**
 * F5-4 slice 8 — the metrics dashboard e2e flow (extends the F5-7
 * harness: the same webServer/DB provisioning, the same signIn helper;
 * F5-4 owns these dashboard assertions).
 *
 * The spec seeds a minimal durable fixture directly through the e2e
 * database — the same live-service write pattern global-setup.ts uses
 * for the account (a second connection serialized by the SQLite writer
 * lock): one OPEN run (executing) with a completed invocation WITHOUT
 * usage evidence (costs/tokens must render UNKNOWN, never zero-as-fact)
 * plus one RESOLVED and one OPEN flow-issue event. It then signs in
 * through the real UI, switches to the Metrics view and asserts the
 * M0-10 rendering contract.
 *
 * Parallel-worker safe: every assertion is scoped to this run's ids /
 * unique fixture strings (the dashboard shows ALL runs in the shared
 * e2e database).
 */
import { expect, test } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { E2E_DB_PATH } from './paths.js';
import { signIn } from './helpers.js';

let runId = 0;
const resolutionMarker = `provider recovered ${randomUUID()}-${'evidence'.repeat(12)}`;

function seed(): void {
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    // Parallel workers seed while the server holds the database — wait
    // for the writer lock instead of failing with SQLITE_BUSY.
    db.exec('PRAGMA busy_timeout = 10000');
    // Round-5 P3: the WHOLE fixture commits atomically — a lock timeout
    // on any statement rolls everything back, so a retried seed can
    // never leave partial rows (orphan projects/runs/events) in the
    // shared database.
    db.exec('BEGIN');
    try {
      const suffix = randomUUID().slice(0, 8);
      const projectId = Number(
        db
          .prepare(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, '2026-12-14T00:00:00.000Z', 1)",
          )
          .run(`e2e-metrics-${suffix}`, `D:/e2e-metrics/${suffix}`).lastInsertRowid,
      );
      const cardId = Number(
        db
          .prepare(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'metrics e2e', '', 'open', 1, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z')",
          )
          .run(projectId).lastInsertRowid,
      );
      runId = Number(
        db
          .prepare(
            "INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, 'metrics e2e run', 'executing', '2026-12-14T05:00:00.000Z', '2026-12-14T05:00:00.000Z')",
          )
          .run(cardId, projectId).lastInsertRowid,
      );
      const revisionId = Number(
        db
          .prepare(
            "INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at, frozen) VALUES (?, 1, 1, 'metrics e2e run', '[]', '{}', '[]', '[]', '2026-12-14T05:00:00.000Z', 1)",
          )
          .run(runId).lastInsertRowid,
      );
      const proposalId = `e2e-metrics-proposal-${suffix}`;
      db.prepare(
        "INSERT INTO proposals (id, run_id, project_id, plan_revision_id, status, base_digest, proposal_digest, snapshot_operation_id, analysis_result, cycle_count, created_at, updated_at) VALUES (?, ?, ?, ?, 'approved', 'e2e-base', 'e2e-digest', NULL, NULL, 0, '2026-12-14T05:00:00.000Z', '2026-12-14T05:00:00.000Z')",
      ).run(proposalId, runId, projectId, revisionId);
      // The invocation has NO invocation_usage row -> costs/tokens UNKNOWN.
      db.prepare(
        "INSERT INTO reviewer_invocations (id, run_id, proposal_id, proposal_digest, plan_revision_id, role, route_alias, route_model, route_classification, operator_confirmed_local, settings_revision, probe_evidence, status, failure_code, failure_reason, result, dispatched_at, terminal_at, service_instance) VALUES (?, ?, ?, 'e2e-digest', ?, 'reviewer', 'fake-local', 'model-x', 'local', 1, 1, NULL, 'completed', NULL, NULL, NULL, '2026-12-14T06:00:00.000Z', '2026-12-14T06:30:00.000Z', 'e2e')",
      ).run(`e2e-metrics-inv-${suffix}`, runId, proposalId, revisionId);
      // Flow-issue events: one RESOLVED outage (with resolution evidence)
      // and one OPEN extended cycle — both attributed to this run.
      const insertEvent = (type: string, at: string, payload: Record<string, unknown>): void => {
        db.prepare(
          "INSERT INTO events (event_id, type, version, occurred_at, actor, causation_id, run_id, payload) VALUES (?, ?, 1, ?, 'e2e', NULL, ?, ?)",
        ).run(randomUUID(), type, at, runId, JSON.stringify(payload));
      };
      insertEvent('flow_issue.opened', '2026-12-14T07:00:00.000Z', {
        runId,
        flowIssueId: 901,
        type: 'reviewer_outage',
        status: 'open',
        reason: 'provider 503',
      });
      insertEvent('flow_issue.resolved', '2026-12-14T08:00:00.000Z', {
        runId,
        flowIssueId: 901,
        type: 'reviewer_outage',
        status: 'resolved',
        resolution: resolutionMarker,
      });
      insertEvent('flow_issue.opened', '2026-12-14T09:00:00.000Z', {
        runId,
        flowIssueId: 902,
        type: 'extended_review_cycle',
        status: 'open',
        reason: 'third correction',
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
}

test.beforeAll(() => {
  // Retry through transient writer-lock contention (parallel workers).
  for (let attempt = 1; ; attempt += 1) {
    try {
      seed();
      return;
    } catch (err) {
      if (attempt >= 5 || !/locked|busy/i.test(String(err))) {
        throw err;
      }
      // Synchronous backoff (beforeAll is sync; node:sqlite is sync).
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500 * attempt);
    }
  }
});

test('the metrics dashboard identifies PARTIAL and UNKNOWN values (never zero-as-fact)', async ({
  page,
}) => {
  await signIn(page);
  await page.getByTestId('view-metrics').click();
  await expect(page.getByTestId('metrics-dashboard')).toBeVisible();

  // The seeded OPEN run appears as a task row carrying the PARTIAL badge.
  // Exact attribute match — hasText would substring-match run ids ('1'
  // in '15') under parallel workers sharing the e2e database.
  const taskRow = page.locator(`[data-testid="metrics-task-row"][data-runid="${runId}"]`);
  await expect(taskRow).toBeVisible();
  await expect(taskRow.getByTestId('metrics-partial').first()).toBeVisible();

  // The invocation has no usage evidence -> costs and tokens render
  // UNKNOWN (never a numeric zero standing in for absent evidence).
  await expect(taskRow.getByTestId('metrics-costs')).toContainText('UNKNOWN');
  await expect(taskRow.getByTestId('metrics-tokens')).toContainText('UNKNOWN');

  // The global view identifies its partial runs.
  await expect(page.getByTestId('metrics-global')).toContainText('PARTIAL');

  // Flow issues scoped to this run: the resolved outage shows its
  // resolution evidence; the open cycle shows OPEN.
  const myIssues = page.locator(`[data-testid="metrics-flow-issue"][data-runid="${runId}"]`);
  await expect(myIssues).toHaveCount(2);
  await expect(myIssues.filter({ hasText: resolutionMarker })).toHaveCount(1);
  await expect(myIssues.filter({ hasText: 'extended_review_cycle' })).toContainText('OPEN');

  // M0-10 filters (round-1 P2): apply the project filter — the run's
  // project (read from the task row's project cell) — and this run
  // stays visible; a filter matching nothing shows the filtered-empty
  // state; clearing restores the full view.
  const projectCell = await taskRow.locator('td').nth(1).textContent();
  expect(projectCell).toBeTruthy();
  await page.getByTestId('metrics-filter-project').fill(projectCell!.trim());
  await page.getByTestId('metrics-filters-apply').click();
  await expect(
    page.locator(`[data-testid="metrics-task-row"][data-runid="${runId}"]`),
  ).toBeVisible();
  // A filter matching nothing: the filtered-empty state (NOT the empty workspace).
  await page.getByTestId('metrics-filter-project').fill('999999');
  await page.getByTestId('metrics-filters-apply').click();
  await expect(page.getByTestId('metrics-filtered-empty')).toBeVisible();
  // Clear: the full view recovers.
  await page.getByTestId('metrics-filters-clear').click();
  await expect(
    page.locator(`[data-testid="metrics-task-row"][data-runid="${runId}"]`),
  ).toBeVisible();
  await expect(page.getByTestId('metrics-filtered-empty')).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 900 });
  const taskTable = page.getByTestId('metrics-tasks');
  await expect(taskTable.getByRole('columnheader', { name: 'tokens', exact: true })).toHaveCount(1);
  await expect(taskRow.getByRole('cell')).toHaveCount(6);
  await expect(taskRow.locator('.metrics-cell-label').last()).toBeVisible();
  const firstCell = await taskRow.getByRole('cell').first().boundingBox();
  const lastCell = await taskRow.getByRole('cell').last().boundingBox();
  expect(lastCell!.y).toBeGreaterThanOrEqual(firstCell!.y + firstCell!.height);
  const resolved = myIssues.filter({ hasText: resolutionMarker });
  await expect(resolved.getByTestId('metrics-issue-resolution')).toContainText(resolutionMarker);
  const overflow = await page.evaluate(() => {
    const regions = document.querySelectorAll('.metrics-dashboard .table-scroll');
    return [
      document.documentElement.scrollWidth - innerWidth,
      ...Array.from(regions, (region) => region.scrollWidth - region.clientWidth),
    ].filter((pixels) => pixels > 0);
  });
  expect(overflow).toEqual([]);
});

test('a rejected filter keeps the form available (round-2 P2 regression)', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('view-metrics').click();
  await expect(page.getByTestId('metrics-dashboard')).toBeVisible();
  // An invalid from bound: the server refuses it (typed 400) — the
  // dashboard shows the alert BUT KEEPS the filter form so the user can
  // correct or clear the query without leaving and reopening the view.
  await page.getByTestId('metrics-filter-project').focus();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('metrics-filter-from')).toBeFocused();
  await page.keyboard.type('not-a-date');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('metrics-error')).toBeVisible();
  await expect(page.getByTestId('metrics-filters')).toBeVisible();
  await expect(page.getByTestId('metrics-filters-clear')).toBeVisible();
  await expect(page.getByTestId('metrics-filter-from')).toBeFocused();
  await expect(page.getByTestId('metrics-error')).toHaveRole('alert');
  // Clearing recovers the full view — including the seeded run's row
  // (the reviewer's run-recovery verification for this scenario).
  await page.getByTestId('metrics-filters-apply').focus();
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('metrics-filters-clear')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('metrics-error')).toHaveCount(0);
  await expect(
    page.locator(`[data-testid="metrics-task-row"][data-runid="${runId}"]`),
  ).toBeVisible();
});
