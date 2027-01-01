import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { E2E_DB_PATH } from './paths.js';
import { signIn } from './helpers.js';

interface Seed {
  projectId: number;
  alias: string;
  cardId: number;
  token: string;
}

function seedArchivedCard(label: string, hold: boolean): Seed {
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec('BEGIN');
    try {
      const suffix = randomUUID().slice(0, 8);
      const token = `s16zebra-${suffix}`;
      const alias = `e2e-archive-${label}-${suffix}`;
      const projectId = Number(
        db
          .prepare(
            'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
          )
          .run(alias, `D:/e2e-archive/${suffix}`, '2026-12-14T00:00:00.000Z').lastInsertRowid,
      );
      const cardId = Number(
        db
          .prepare(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', ?, ?, 'done', 1, ?, ?)",
          )
          .run(
            projectId,
            `Archived ${token}`,
            `contains ${token}`,
            '2026-12-14T00:00:00.000Z',
            '2026-12-14T00:00:00.000Z',
          ).lastInsertRowid,
      );
      db.prepare(
        'INSERT INTO archived_cards (card_id, project_id, archived_at, archive_revision, restored_at, rearchive_suppressed_until) VALUES (?, ?, ?, 1, NULL, ?)',
      ).run(cardId, projectId, '2026-12-14T01:00:00.000Z', '2027-01-14T00:00:00.000Z');
      if (hold) {
        db.prepare(
          'INSERT INTO retention_holds (project_id, surface, actor, created_at) VALUES (?, ?, ?, ?)',
        ).run(projectId, 'conversation_entries', 'e2e', '2026-12-14T02:00:00.000Z');
      }
      db.exec('COMMIT');
      return { projectId, alias, cardId, token };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally {
    db.close();
  }
}

async function openArchive(page: Page, alias: string, token: string): Promise<void> {
  const picker = page.getByTestId('project-select');
  await expect(picker).toBeVisible({ timeout: 15_000 });
  await picker.selectOption({ label: alias });
  await expect(page.getByTestId('archive-panel')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('archive-search-input').fill(token);
  await page.getByRole('button', { name: 'Search archive' }).click();
  await expect(page.getByText(token).first()).toBeVisible({ timeout: 15_000 });
}

function seedManyArchivedCards(count: number): {
  alias: string;
  token: string;
  lastCardId: number;
} {
  const db = new DatabaseSync(E2E_DB_PATH);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 10000');
    db.exec('BEGIN');
    try {
      const suffix = randomUUID().slice(0, 8);
      const token = `s16many-${suffix}`;
      const alias = `e2e-archive-many-${suffix}`;
      const projectId = Number(
        db
          .prepare(
            'INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, ?, 1)',
          )
          .run(alias, `D:/e2e-archive/${suffix}`, '2026-12-14T00:00:00.000Z').lastInsertRowid,
      );
      let lastCardId = 0;
      for (let i = 0; i < count; i += 1) {
        lastCardId = Number(
          db
            .prepare(
              "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', ?, ?, 'done', 1, ?, ?)",
            )
            .run(
              projectId,
              `Archived ${token} #${i}`,
              `contains ${token}`,
              '2026-12-14T00:00:00.000Z',
              '2026-12-14T00:00:00.000Z',
            ).lastInsertRowid,
        );
        db.prepare(
          'INSERT INTO archived_cards (card_id, project_id, archived_at, archive_revision, restored_at, rearchive_suppressed_until) VALUES (?, ?, ?, 1, NULL, ?)',
        ).run(
          lastCardId,
          projectId,
          `2026-12-14T01:${String(i).padStart(2, '0')}:00.000Z`,
          '2027-01-14T00:00:00.000Z',
        );
      }
      db.exec('COMMIT');
      return { alias, token, lastCardId };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  } finally {
    db.close();
  }
}

test.describe('S16 archive preview to restore', () => {
  test('restore returns to the same result page from sign-in', async ({ page }) => {
    const seed = seedArchivedCard('restore', false);
    await signIn(page);
    await openArchive(page, seed.alias, seed.token);
    await page.getByRole('button', { name: 'Open' }).click();
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByText(`Restored card ${seed.cardId}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('archive-results')).toBeVisible();
    await expect(page.getByTestId('archive-results')).toBeFocused();
    const db = new DatabaseSync(E2E_DB_PATH);
    try {
      const row = db
        .prepare('SELECT status, revision FROM cards WHERE id = ?')
        .get(seed.cardId) as { status: string; revision: number };
      expect(row.status).toBe('open');
      expect(row.revision).toBe(2);
    } finally {
      db.close();
    }
  });

  test('restore on a later result page returns to that page with distinct results', async ({
    page,
  }) => {
    const seed = seedManyArchivedCards(21);
    await signIn(page);
    await openArchive(page, seed.alias, seed.token);
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page.getByText(`Archived ${seed.token} #20`)).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Open' }).click();
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByText(`Restored card ${seed.lastCardId}`)).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('archive-results')).toBeFocused();
    await expect(page.getByText('No archived results on this page.')).toBeVisible();
    await page.getByRole('button', { name: 'Previous page' }).click();
    await expect(page.getByText('Archived ' + seed.token + ' #0')).toBeVisible({ timeout: 15_000 });
  });

  test('protected record explains the retention hold with a route to it', async ({ page }) => {
    const seed = seedArchivedCard('hold', true);
    await signIn(page);
    await openArchive(page, seed.alias, seed.token);
    await page.getByRole('button', { name: 'Open' }).click();
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByTestId('archive-hold-notice')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('archive-hold-notice')).toContainText('retention hold');
    await expect(page.getByTestId('archive-hold-notice')).toContainText('conversation_entries', {
      timeout: 15_000,
    });
    const link = page.getByTestId('archive-hold-link');
    await expect(link).toHaveAttribute('href', '#retention-panel');
    await link.click();
    await expect(page.getByTestId('retention-panel')).toBeVisible();
    await page.getByTestId('retention-panel').scrollIntoViewIfNeeded();
    await expect(page.getByTestId('retention-held-surfaces')).toContainText(
      'conversation_entries',
      { timeout: 15_000 },
    );
    const box = await page.getByTestId('retention-panel').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeLessThan(page.viewportSize()!.height);
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`archive panel axe + keyboard at ${width}px`, async ({ page }) => {
      const seed = seedArchivedCard(`vp${width}`, false);
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await openArchive(page, seed.alias, seed.token);
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[data-testid="archive-panel"]')
        .analyze();
      expect(results.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
