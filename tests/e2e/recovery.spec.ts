/**
 * F6-5 / M0-11 browser gap (partial): RecoveryPanel in a real browser —
 * keyboard-only activation of the refresh control and narrow-viewport
 * layout, against the compiled server. This exercises the panel's
 * empty/ready state; per-path recovery evidence in a browser still
 * requires a seeded in-flight operation and remains an open M0-11 item.
 * jsdom focus/activation tests (tests/unit/recovery-panel.test.tsx)
 * are interim evidence for the rest.
 */
import { test, expect } from '@playwright/test';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });

let sandbox: Sandbox;

test.beforeEach(() => {
  sandbox = createSandbox('e2e-recovery-');
});

test.afterEach(() => {
  sandbox.cleanup();
});

async function ensureProjectSelected(page: import('@playwright/test').Page): Promise<void> {
  const project = createNonGitProject(sandbox, 1);
  await ensureProjectWithPrefix(page, 'e2e-recovery-', project.path);
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
}

test('recovery panel renders and its refresh control is keyboard-operable', async ({
  page,
  browserName,
}) => {
  await signIn(page);
  await ensureProjectSelected(page);

  const panel = page.getByTestId('recovery-panel');
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('recovery-summary')).toBeVisible({ timeout: 15_000 });

  const refresh = panel.getByRole('button', { name: 'Refresh recovery status' });
  if (browserName === 'webkit') {
    // macOS WebKit ships with full keyboard access off (text-controls-
    // only tabbing): Tab cycles SELECT/INPUT/TEXTAREA and never reaches
    // buttons — exactly the visited sequence in run 50616753994.
    // Windows WebKit has full keyboard access on. Enable it via
    // Safari's own Ctrl+F7 keyboard-access toggle, then Tab normally.
    // Keyboard-only; no programmatic focus.
    await page.keyboard.press('Control+F7');
    await page.waitForTimeout(100);
  }
  // Keyboard-only navigation: Tab from the current starting focus until
  // the refresh control is focused — no programmatic focus(). Each
  // non-body node gets a stable identity id (expando assigned once per
  // node, so a React re-render replacing a node is a new identity, not
  // a false cycle). Body focus is a transition only: it gets no
  // identity, is never recorded in the cycle history, and polling
  // continues through it. After each Tab press the focus is polled
  // until a non-body identity different from the previous one settles
  // or the target is reached, tolerating async re-renders; a press
  // that leaves focus on the same node is retried (up to 3 times)
  // before being declared stuck. A repeated identity means a genuine
  // full tab-order cycle. Failures report every visited target.
  interface FocusDescriptor {
    id: number | null;
    label: string;
  }
  const describeFocus = (): Promise<FocusDescriptor> =>
    page.evaluate((): FocusDescriptor => {
      const el = document.activeElement;
      if (el === null || el === document.body) {
        return { id: null, label: 'BODY' };
      }
      const marked = el as unknown as Record<string, unknown>;
      const win = window as unknown as Record<string, unknown>;
      if (typeof marked.__f6TabId !== 'number') {
        const next = ((win.__f6TabCounter as number | undefined) ?? 0) + 1;
        win.__f6TabCounter = next;
        marked.__f6TabId = next;
      }
      return {
        id: marked.__f6TabId as number,
        label: `${el.tagName}#${el.id} [${el.getAttribute('data-testid') ?? ''}] "${(el.textContent ?? '').trim().slice(0, 40)}"`,
      };
    });
  const visited: FocusDescriptor[] = [];
  let reachedRefresh = false;
  let stuckPresses = 0;
  let hitCap = false;
  for (let attempt = 0; attempt < 100 && !reachedRefresh; attempt += 1) {
    const before = await describeFocus();
    await page.keyboard.press('Tab');
    let current = before;
    for (let poll = 0; poll < 25; poll += 1) {
      await page.waitForTimeout(20);
      current = await describeFocus();
      // Keep polling through body transitions; settle only on a
      // non-body identity different from the previous one.
      if (current.id !== null && current.id !== before.id) {
        break;
      }
    }
    if (current.id === null || current.id === before.id) {
      stuckPresses += 1;
      if (stuckPresses > 3) {
        break;
      }
      attempt -= 1; // retry this press
      continue;
    }
    stuckPresses = 0;
    visited.push(current);
    if (
      current.label.startsWith('BUTTON#') &&
      current.label.includes('"Refresh recovery status"')
    ) {
      reachedRefresh = true;
      break;
    }
    if (visited.slice(0, -1).some((seen) => seen.id === current.id)) {
      break;
    }
    if (attempt === 99) {
      hitCap = true;
    }
  }
  if (!reachedRefresh) {
    const reason = hitCap
      ? '100-stop safety cap hit without a cycle'
      : stuckPresses > 3
        ? 'focus stuck on the same node across repeated Tab presses'
        : 'tab-order cycle detected without reaching it';
    throw new Error(
      `Refresh recovery status not reached via Tab navigation (${reason}). Visited: ${visited.map((v) => v.label).join(' -> ') || '(none)'}`,
    );
  }
  await expect(refresh).toBeFocused();
  // Enter must issue a fresh project-scoped recovery GET; a disconnected
  // refresh handler fails this wait instead of passing on stale UI.
  const refreshResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/recovery?projectId=') &&
      response.request().method() === 'GET',
    { timeout: 15_000 },
  );
  await page.keyboard.press('Enter');
  expect((await refreshResponse).status()).toBe(200);
  await expect(page.getByTestId('recovery-summary')).toBeVisible({ timeout: 15_000 });
});

test('recovery panel has no horizontal overflow at a 360px viewport', async ({ page }) => {
  await signIn(page);
  await ensureProjectSelected(page);
  await expect(page.getByTestId('recovery-panel')).toBeVisible({ timeout: 15_000 });

  await page.setViewportSize({ width: 360, height: 720 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByTestId('recovery-panel')).toBeVisible();
  await expect(
    page.getByTestId('recovery-panel').getByRole('button', { name: 'Refresh recovery status' }),
  ).toBeVisible();
});
