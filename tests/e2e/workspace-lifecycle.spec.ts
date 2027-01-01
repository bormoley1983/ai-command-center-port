/**
 * S12 Workspace lifecycle: archive then restore returns to the same
 * result page (card view), via the missing-card archive lookup.
 * Server-authoritative search + revision-bound, CSRF/idempotent restore.
 */
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import AxeBuilder from '@axe-core/playwright';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '../../src/server/auth/csrf.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });
let sandbox: Sandbox;
test.beforeEach(() => {
  sandbox = createSandbox('e2e-s12-');
});
test.afterEach(() => {
  sandbox.cleanup();
});

async function csrf(page: Page): Promise<string> {
  return (await page.context().cookies()).find((c) => c.name === CSRF_COOKIE_NAME)?.value ?? '';
}

test('archive then restore returns to the same card page via archive lookup', async ({ page }) => {
  await signIn(page);
  const project = createNonGitProject(sandbox);
  await ensureProjectWithPrefix(page, 'e2e-s12-', project.path);
  const title = `S12 lifecycle ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('new-details').fill('S12 lifecycle details');
  await page.getByTestId('create-card-button').click();
  const card = page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  const cardId = Number((await card.getAttribute('data-testid'))!.replace('card-', ''));
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });

  // Complete then archive through the guarded API (archive accepts only
  // done work; transitions open -> in_progress -> done advance rev 1->3).
  for (const [status, expectedRevision] of [
    ['in_progress', 1],
    ['done', 2],
  ] as const) {
    const step = await page.request.patch(`/api/v1/cards/${cardId}`, {
      data: { status, expectedRevision },
      headers: { [CSRF_HEADER_NAME]: await csrf(page), 'idempotency-key': randomUUID() },
    });
    expect(step.ok(), await step.text()).toBeTruthy();
  }
  const archived = await page.request.post(`/api/v1/cards/${cardId}/archive`, {
    data: { expectedRevision: 3 },
    headers: { [CSRF_HEADER_NAME]: await csrf(page), 'idempotency-key': randomUUID() },
  });
  expect(archived.ok(), await archived.text()).toBeTruthy();

  // The open view now 404s: missing-card archive lookup appears.
  const lookup = page.getByTestId('missing-card-lookup');
  await expect(lookup).toBeVisible({ timeout: 15_000 });
  await lookup.getByLabel('Archive search').fill(title);
  await lookup.getByRole('button', { name: 'Search archive' }).click();
  await expect(lookup).toContainText(title);
  await lookup.getByRole('button', { name: 'Restore' }).click();

  // Restored: same card/result page returns.
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('card-detail-title')).toHaveText(title);
});

/** Create, complete and archive a card while its detail is open, so
 *  the view surfaces the missing-card lookup. */
async function openMissingCardLookup(page: Page, prefix: string): Promise<string> {
  const project = createNonGitProject(sandbox);
  await ensureProjectWithPrefix(page, prefix, project.path);
  const title = `S12 ${prefix} ${randomUUID().slice(0, 8)}`;
  await page.getByTestId('new-title').fill(title);
  await page.getByTestId('new-details').fill('S12 lifecycle details');
  await page.getByTestId('create-card-button').click();
  const card = page.getByTestId('default-area').getByRole('button', { name: new RegExp(title) });
  await expect(card).toBeVisible({ timeout: 15_000 });
  const cardId = Number((await card.getAttribute('data-testid'))!.replace('card-', ''));
  await card.click();
  await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
  for (const [status, expectedRevision] of [
    ['in_progress', 1],
    ['done', 2],
  ] as const) {
    const step = await page.request.patch(`/api/v1/cards/${cardId}`, {
      data: { status, expectedRevision },
      headers: { [CSRF_HEADER_NAME]: await csrf(page), 'idempotency-key': randomUUID() },
    });
    expect(step.ok(), await step.text()).toBeTruthy();
  }
  const archived = await page.request.post(`/api/v1/cards/${cardId}/archive`, {
    data: { expectedRevision: 3 },
    headers: { [CSRF_HEADER_NAME]: await csrf(page), 'idempotency-key': randomUUID() },
  });
  expect(archived.ok(), await archived.text()).toBeTruthy();
  const lookup = page.getByTestId('missing-card-lookup');
  await expect(lookup).toBeVisible({ timeout: 15_000 });
  return title;
}

for (const width of [1440, 768, 390, 320]) {
  test(`missing-card lookup axe + keyboard restore at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signIn(page);
    const title = await openMissingCardLookup(page, `e2e-s12-${width}-`);
    const lookup = page.getByTestId('missing-card-lookup');
    // axe with the lookup itself visible (not just the empty board).
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    // Keyboard-only: focus the search field, type, activate Search and
    // Restore by Enter, then confirm the same card page returns.
    await lookup.getByLabel('Archive search').focus();
    await expect(lookup.getByLabel('Archive search')).toBeFocused();
    await page.keyboard.type(title);
    await page.keyboard.press('Tab');
    await expect(lookup.getByRole('button', { name: 'Search archive' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(lookup).toContainText(title);
    // Real Tab traversal: Search -> Dismiss -> Restore (no direct focus()).
    await page.keyboard.press('Tab');
    await expect(lookup.getByRole('button', { name: 'Dismiss' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(lookup.getByRole('button', { name: 'Restore' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('card-detail')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('card-detail-title')).toHaveText(title);
    // Focus lands on a meaningful same-card target after reload.
    await expect(page.getByTestId('back-to-board')).toBeFocused();
    // Restore is revision-bound server-side (hit revision + archive
    // revision); success proves the current revision was used.
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
}
