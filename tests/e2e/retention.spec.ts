/**
 * F5-5 slice 6 — the retention controls e2e flow (extends the F5-7/F5-4
 * harness: the same webServer/DB provisioning, the same signIn helper).
 *
 * Browser coverage for the dispatch's slice-6 requirements:
 * - the NORMAL scoped workflow (preview -> confirmation shows the
 *   previewed scope -> confirm -> success summary; the deletable run is
 *   gone, the protected + in-progress history survives),
 * - CANCELLATION (the confirmation's Cancel issues no request — the
 *   history stays),
 * - STALE confirmation (concurrent activity after the preview -> the
 *   409 outcome is visible, nothing deleted),
 * - PROTECTED active/unresolved history (the preview shows the protected
 *   + in-progress exclusions with reasons; deletion never touches them),
 * - DENIED (403) + PARTIAL cleanup outcomes visible (the failed cleanup
 *   intent is surfaced in the status panel).
 *
 * The spec seeds minimal durable fixtures directly through the e2e
 * database (the same live-service write pattern global-setup.ts uses:
 * a second connection serialized by the SQLite writer lock, atomic
 * transactions, unique per-test aliases) and is parallel-worker safe.
 */
import { expect, test, type Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { E2E_DB_PATH } from './paths.js';
import { signIn } from './helpers.js';

interface SeedResult {
  projectId: number;
  alias: string;
  deletableRunId: number;
  protectedRunId: number;
  inProgressRunId: number;
}

function seedProject(label: string): SeedResult {
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec('BEGIN');
    try {
      const suffix = randomUUID().slice(0, 8);
      const alias = `e2e-retention-${label}-${suffix}`;
      const projectId = Number(
        db
          .prepare(
            'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
          )
          .run(alias, `D:/e2e-retention/${suffix}`, '2026-12-14T00:00:00.000Z').lastInsertRowid,
      );
      const cardId = Number(
        db
          .prepare(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'retention e2e', '', 'open', 1, ?, ?)",
          )
          .run(projectId, '2026-12-14T00:00:00.000Z', '2026-12-14T00:00:00.000Z').lastInsertRowid,
      );
      const insertRun = (state: string): number =>
        Number(
          db
            .prepare(
              'INSERT INTO runs (card_id, project_id, goal, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run(
              cardId,
              projectId,
              `retention ${label} run`,
              state,
              '2026-12-14T05:00:00.000Z',
              '2026-12-14T05:00:00.000Z',
            ).lastInsertRowid,
        );
      const insertEvent = (runId: number, tag: string): void => {
        db.prepare(
          'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
        ).run(
          `evt-${label}-${tag}-${suffix}`,
          'run.transitioned',
          '2026-12-14T05:30:00.000Z',
          'e2e',
          '{}',
          runId,
        );
      };
      // The deletable terminal run (history + events in scope).
      const deletableRunId = insertRun('accepted');
      insertEvent(deletableRunId, 'a1');
      insertEvent(deletableRunId, 'a2');
      // The PROTECTED terminal run: a preserved command-safety operation
      // references it (FK) — the run row survives; its deletable records
      // would still go, but the protected row stays.
      const protectedRunId = insertRun('cancelled');
      db.prepare(
        "INSERT INTO operations (id, kind, run_id, project_id, intent_at) VALUES (?, 'command', ?, ?, ?)",
      ).run(`op-${label}-${suffix}`, protectedRunId, projectId, '2026-12-14T05:10:00.000Z');
      // The protected run's DELETABLE children (events) — the deletion
      // removes them even though the protected run ROW survives (round-1
      // P1: the confirmation + success text must say so accurately).
      insertEvent(protectedRunId, 'b1');
      insertEvent(protectedRunId, 'b2');
      // The in-progress run — never in scope.
      const inProgressRunId = insertRun('executing');
      insertEvent(inProgressRunId, 'c1');
      db.exec('COMMIT');
      return { projectId, alias, deletableRunId, protectedRunId, inProgressRunId };
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  } finally {
    db.close();
  }
}

function runExists(runId: number): boolean {
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const row = db.prepare('SELECT COUNT(*) AS c FROM runs WHERE id = ?').get(runId) as {
      c: number;
    };
    return Number(row.c) === 1;
  } finally {
    db.close();
  }
}

async function openRetentionPanel(page: Page, alias: string): Promise<void> {
  const picker = page.getByTestId('project-select');
  await expect(picker).toBeVisible({ timeout: 15_000 });
  await picker.selectOption({ label: alias });
  await expect(page.getByTestId('retention-panel')).toBeVisible({ timeout: 15_000 });
  // The settings load gates the preview button.
  await expect(page.getByTestId('retention-mode')).toContainText('retain', { timeout: 15_000 });
}

async function confirmWithKeyboard(page: Page): Promise<void> {
  await expect(page.getByTestId('retention-confirm-no')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('retention-confirm-yes')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('retention-outcome')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('retention-preview-button')).toBeFocused();
}

test('the normal scoped workflow: preview -> confirmation shows the scope -> confirm -> success; protected + in-progress history survives', async ({
  page,
}) => {
  const seed = seedProject('normal');
  await signIn(page);
  await openRetentionPanel(page, seed.alias);

  await page.getByTestId('retention-preview-button').click();
  await expect(page.getByTestId('preview-scope')).toContainText('Deletable runs: 1', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('preview-scope')).toContainText('Protected runs: 1');
  await expect(page.getByTestId('preview-scope')).toContainText('In progress: 1');

  await page.getByTestId('retention-delete-button').click();
  // The confirmation shows the PREVIEWED scope.
  await expect(page.getByTestId('confirm-scope')).toContainText('Deletable runs: 1');
  await expect(page.getByTestId('confirm-scope')).toContainText('never touched');
  await confirmWithKeyboard(page);

  // The actual effects: the deletable run row + its 2 events + the
  // protected run's 2 event children (5 records, 2 categories) — never
  // zero-as-fact.
  await expect(page.getByTestId('retention-outcome')).toContainText(
    'Deleted 5 records across 2 categories',
    { timeout: 15_000 },
  );
  // The cleanup intent is surfaced (partial cleanup visibility).
  await expect(page.getByTestId('cleanup-intent')).toContainText('pending', { timeout: 15_000 });

  // The deletable run is gone; the protected + in-progress runs survive.
  expect(runExists(seed.deletableRunId)).toBe(false);
  expect(runExists(seed.protectedRunId)).toBe(true);
  expect(runExists(seed.inProgressRunId)).toBe(true);

  // Re-preview: the scope now shows only the protected + in-progress history.
  await page.getByTestId('retention-preview-button').click();
  await expect(page.getByTestId('preview-scope')).toContainText('Deletable runs: 0', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('preview-scope')).toContainText('Protected runs: 1');
  await expect(page.getByTestId('preview-scope')).toContainText('In progress: 1');
});

test('cancellation: the confirmation Cancel issues no request — the history stays', async ({
  page,
}) => {
  const seed = seedProject('cancel');
  await signIn(page);
  await openRetentionPanel(page, seed.alias);

  await page.getByTestId('retention-preview-button').click();
  await expect(page.getByTestId('preview-scope')).toContainText('Deletable runs: 1', {
    timeout: 15_000,
  });
  await page.getByTestId('retention-delete-button').click();
  await expect(page.getByTestId('confirm-scope')).toContainText('Deletable runs: 1');
  await page.getByTestId('retention-confirm-no').click();

  // No outcome, no deletion — the preview stays for re-confirmation.
  await expect(page.getByTestId('retention-outcome')).toHaveCount(0);
  await expect(page.getByTestId('retention-preview')).toBeVisible();
  await expect(page.getByTestId('preview-scope')).toContainText('Deletable runs: 1');
  expect(runExists(seed.deletableRunId)).toBe(true);
});

test('stale confirmation: concurrent activity after the preview makes the 409 outcome visible; nothing is deleted', async ({
  page,
}) => {
  const seed = seedProject('stale');
  await signIn(page);
  await openRetentionPanel(page, seed.alias);

  await page.getByTestId('retention-preview-button').click();
  await expect(page.getByTestId('preview-scope')).toContainText('Deletable runs: 1', {
    timeout: 15_000,
  });

  // Concurrent activity after the preview (new event on the scoped run).
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare(
      'INSERT INTO events (event_id, type, version, occurred_at, actor, payload, run_id) VALUES (?, ?, 1, ?, ?, ?, ?)',
    ).run(
      `evt-stale-${randomUUID().slice(0, 8)}`,
      'run.transitioned',
      '2026-12-14T06:00:00.000Z',
      'e2e',
      '{}',
      seed.deletableRunId,
    );
  } finally {
    db.close();
  }

  await page.getByTestId('retention-delete-button').click();
  await confirmWithKeyboard(page);
  await expect(page.getByTestId('retention-outcome')).toContainText('Confirmation is stale', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('retention-outcome')).toContainText('Nothing was deleted');
  // The preview was discarded (re-preview required) and the history stays.
  await expect(page.getByTestId('retention-preview')).toHaveCount(0);
  expect(runExists(seed.deletableRunId)).toBe(true);
});

test('protected active/unresolved history: the preview shows the exclusions with reasons; deletion never touches them', async ({
  page,
}) => {
  const seed = seedProject('protected');
  await signIn(page);
  await openRetentionPanel(page, seed.alias);

  await page.getByTestId('retention-preview-button').click();
  await expect(page.getByTestId('preview-excluded')).toContainText('protected_runs', {
    timeout: 15_000,
  });
  await expect(page.getByTestId('preview-excluded')).toContainText('in_progress_runs');
  await expect(page.getByTestId('preview-excluded')).toContainText('never in deletion scope');

  await page.getByTestId('retention-delete-button').click();
  // The confirmation states the nuance accurately (round-1 P1): protected
  // run ROWS + required evidence survive, but their eligible CHILD records
  // (events etc.) are removed.
  await expect(page.getByTestId('confirm-scope')).toContainText('SURVIVE');
  await expect(page.getByTestId('confirm-scope')).toContainText('ARE REMOVED');
  await confirmWithKeyboard(page);
  // The actual effects: the deletable run (1 row + 2 events) AND the
  // protected run's 2 event children = 5 records across 2 categories.
  await expect(page.getByTestId('retention-outcome')).toContainText(
    'Deleted 5 records across 2 categories',
    { timeout: 15_000 },
  );

  // The protected + in-progress RUNS survive; the deletable run is gone.
  expect(runExists(seed.protectedRunId)).toBe(true);
  expect(runExists(seed.inProgressRunId)).toBe(true);
  expect(runExists(seed.deletableRunId)).toBe(false);
  // The protected run's deletable children WERE removed (its row survives).
  const dbEvents = new DatabaseSync(E2E_DB_PATH);
  try {
    dbEvents.exec('PRAGMA busy_timeout = 10000');
    const protectedEvents = dbEvents
      .prepare('SELECT COUNT(*) AS c FROM events WHERE run_id = ?')
      .get(seed.protectedRunId) as { c: number };
    expect(Number(protectedEvents.c)).toBe(0);
    const inProgressEvents = dbEvents
      .prepare('SELECT COUNT(*) AS c FROM events WHERE run_id = ?')
      .get(seed.inProgressRunId) as { c: number };
    expect(Number(inProgressEvents.c)).toBe(1); // in-progress history untouched
  } finally {
    dbEvents.close();
  }
  // The preserved operation (the protection source) survives too.
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const row = db
      .prepare('SELECT COUNT(*) AS c FROM operations WHERE run_id = ?')
      .get(seed.protectedRunId) as { c: number };
    expect(Number(row.c)).toBe(1);
  } finally {
    db.close();
  }
});

test('denied (403) and partial-cleanup outcomes are visible', async ({ page }) => {
  const seed = seedProject('denied');
  // A FAILED cleanup intent from an earlier deletion — incomplete cleanup
  // must stay surfaced (partial-cleanup visibility).
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare(
      `INSERT INTO retention_cleanup_intents (project_id, token, scope_json, deleted_json, status, attempts, last_error, created_at, updated_at) VALUES (?, 'failed-token', '{}', '{}', 'failed', 5, ?, ?, ?)`,
    ).run(
      seed.projectId,
      'artifact cleanup failed: simulated interruption',
      '2026-12-14T07:00:00.000Z',
      '2026-12-14T07:05:00.000Z',
    );
  } finally {
    db.close();
  }
  await signIn(page);
  await openRetentionPanel(page, seed.alias);

  // The failed intent is surfaced in the status panel.
  await expect(page.getByTestId('cleanup-intent')).toContainText('failed', { timeout: 15_000 });
  await expect(page.getByTestId('cleanup-intent')).toContainText('attempts: 5');
  await expect(page.getByTestId('cleanup-intent')).toContainText('simulated interruption');

  // A denied deletion (403) renders the denied outcome.
  await page.getByTestId('retention-preview-button').click();
  await expect(page.getByTestId('preview-scope')).toContainText('Deletable runs: 1', {
    timeout: 15_000,
  });
  await page.route('**/api/v1/projects/*/retention/delete', (route) =>
    route.fulfill({
      status: 403,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'forbidden', message: 'CSRF validation failed' }),
    }),
  );
  await page.getByTestId('retention-delete-button').click();
  await confirmWithKeyboard(page);
  await expect(page.getByTestId('retention-outcome')).toContainText('Deletion denied', {
    timeout: 15_000,
  });
  expect(runExists(seed.deletableRunId)).toBe(true); // nothing deleted
});
