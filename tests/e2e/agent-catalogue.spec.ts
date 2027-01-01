import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

let sandbox: Sandbox;
test.beforeEach(() => {
  sandbox = createSandbox('e2e-s15-');
});
test.afterEach(async () => {
  try {
    sandbox.cleanup();
  } catch {
    await new Promise((r) => setTimeout(r, 200));
    sandbox.cleanup();
  }
});

async function registerProject(page: Page, marker: string): Promise<void> {
  const seed = ([...marker].reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 7) % 900) + 100;
  const fixture = createNonGitProject(sandbox, seed);
  const alias = `e2e-s15-${marker}-${randomUUID().slice(0, 8)}`;
  const panel = page.getByTestId('registration-panel');
  if (!(await panel.isVisible())) {
    await page.getByTestId('add-project-button').click();
    await expect(panel).toBeVisible({ timeout: 15_000 });
  }
  await page.getByTestId('reg-path').fill(fixture.path);
  await page.getByTestId('reg-alias').fill(alias);
  await page.getByTestId('register-button').click();
  await expect(page.getByTestId('project-select')).toBeVisible({ timeout: 15_000 });
}

async function openCatalogue(page: Page) {
  await page.getByTestId('view-catalogue').click();
  await expect(page.getByTestId('agent-catalogue-panel')).toBeVisible();
}

test.describe('S15 agent catalogue', () => {
  test('create template persists across reload (server-authoritative)', async ({ page }) => {
    const name = `Catalogue ${randomUUID().slice(0, 8)}`;
    await signIn(page);
    await openCatalogue(page);
    await page.getByTestId('new-template-name').fill(name);
    await page.getByTestId('new-template-role').fill('review');
    await page.getByTestId('new-template-guidance').fill('Be strict');
    await page.getByTestId('add-agent').click();
    await expect(page.getByTestId('edit-name')).toHaveValue(name);
    await page.reload();
    await expect(page.getByTestId('shell-header')).toBeVisible();
    await openCatalogue(page);
    await expect(page.getByText(name)).toBeVisible();
  });

  test('keyboard access reaches catalogue controls and the unsaved-edit dialog', async ({
    page,
  }) => {
    await signIn(page);
    await openCatalogue(page);
    // Tab through the shell into the panel and reach the create-form name field.
    await page.keyboard.press('Tab');
    let focused = page.locator(':focus');
    await expect(focused).toBeVisible();
    for (let i = 0; i < 12; i += 1) {
      await page.keyboard.press('Tab');
      const testId = await page
        .locator(':focus')
        .evaluate((el) => el.getAttribute('data-testid') ?? el.tagName);
      if (testId === 'new-template-name') {
        break;
      }
    }
    await expect(page.getByTestId('new-template-name')).toBeFocused();
    const name = `Keyboard ${randomUUID().slice(0, 8)}`;
    await page.getByTestId('new-template-name').fill(name);
    await page.getByTestId('new-template-role').fill('review');
    await page.getByTestId('add-agent').click();
    await expect(page.getByTestId('edit-name')).toHaveValue(name);
    // Edit the draft, then switch templates: the unsaved dialog must be reachable and operable by keyboard.
    await page.getByTestId('edit-guidance').fill('Unsaved change');
    await page.locator('[data-testid^="template-"]').first().click();
    await expect(page.getByTestId('unsaved-dialog')).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.locator(':focus')).toBeVisible();
    await page.getByTestId('unsaved-stay').click();
    await expect(page.getByTestId('unsaved-dialog')).toBeHidden();
    await expect(page.getByTestId('edit-guidance')).toHaveValue('Unsaved change');
  });

  test('two-project assignment requires explicit confirmation for removal', async ({ page }) => {
    const name = `Assign ${randomUUID().slice(0, 8)}`;
    await signIn(page);
    await registerProject(page, 'assign');
    await openCatalogue(page);
    await page.getByTestId('new-template-name').fill(name);
    await page.getByTestId('new-template-role').fill('review');
    await page.getByTestId('add-agent').click();
    await expect(page.getByTestId('edit-name')).toHaveValue(name);
    const assignProject = page.getByTestId('assign-project');
    const optionCount = await assignProject.locator('option').count();
    expect(optionCount).toBeGreaterThan(1);
    const projects = await page.$$eval('[data-testid="assign-project"] option', (opts) =>
      (opts as HTMLOptionElement[])
        .filter((o) => o.value !== '')
        .map((o) => ({ value: o.value, label: o.textContent ?? '' })),
    );
    await assignProject.selectOption(projects[0]!.value);
    await page.getByTestId('assign-override').fill('Project-specific guidance');
    await page.getByTestId('assign-selected').click();
    const assignment = page.locator('[data-testid^="assignment-"]').first();
    await expect(assignment).toBeVisible();
    await assignment.getByTestId(/^remove-assignment-/).click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await page.getByTestId('cancel-action').click();
    await expect(assignment).toBeVisible();
    await assignment.getByTestId(/^remove-assignment-/).click();
    await expect(page.getByTestId('confirm-dialog')).toBeVisible();
    await page.getByTestId('confirm-action').click();
    await expect(assignment).toBeHidden();
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`catalogue axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page);
      await openCatalogue(page);
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[data-testid="agent-catalogue-panel"]')
        .analyze();
      expect(results.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
