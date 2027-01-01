import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from './helpers.js';

const ENDPOINT = 'http://127.0.0.1:4999';
const MODEL = 's09-proof-model';
const ALIAS = 's09-proof-alias';

const settings = {
  endpoint: ENDPOINT,
  defaultModel: MODEL,
  models: [
    { alias: ALIAS, classification: 'local', operatorConfirmedLocal: true },
    { alias: 's09-alt', classification: 'local', operatorConfirmedLocal: true },
  ],
  roleOverrides: {},
  reviewerAlternatives: [],
  revision: 1,
  updatedAt: 't',
};
const availability = {
  providers: {
    codex: { state: 'unverified-authentication', uiState: 'unprobed', probed: false },
    claude: { state: 'unverified-authentication', uiState: 'unprobed', probed: false },
  },
  litellm: {
    available: true,
    destination: ENDPOINT,
    transportLocation: 'loopback',
    classification: 'local',
  },
};

async function stubProvider(page: Page, probe: (route: any) => Promise<void>) {
  await page.route('**/api/v1/provider/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/settings') && route.request().method() === 'GET')
      {return route.fulfill({ json: { settings, hasApiKey: true } });}
    if (url.endsWith('/settings') && route.request().method() === 'PUT') {
      expect(route.request().headers()['x-csrf-token']).toBeTruthy();
      expect(route.request().headers()['idempotency-key']).toBeTruthy();
      return route.fulfill({
        json: {
          settings: {
            ...settings,
            roleOverrides: JSON.parse(route.request().postData() ?? '{}').roleOverrides ?? {},
          },
          duplicate: false,
        },
      });
    }
    if (url.endsWith('/availability')) {return route.fulfill({ json: availability });}
    if (url.endsWith('/probe')) {return probe(route);}
    return route.continue();
  });
}

async function openProvider(page: Page) {
  await page.getByTestId('view-provider').click();
  await expect(page.getByTestId('provider-settings')).toBeVisible();
  await expect(page.getByTestId('provider-endpoint')).toHaveValue(ENDPOINT);
}

test.describe('S09 provider browser proof', () => {
  test('failed probe retains input; role denial adjacent to its control', async ({ page }) => {
    await stubProvider(page, async (route) =>
      route.fulfill({
        json: {
          endpoint: ENDPOINT,
          probedAt: 't',
          allRolesPermitted: false,
          extraAliasGates: [],
          checks: [
            { id: 'model-availability', status: 'unsupported', detail: 'alias not offered' },
          ],
          roles: [
            {
              role: 'worker',
              alias: 's09-alt',
              classification: 'local',
              aliasAvailable: false,
              localOnlyAllowed: true,
              permitted: false,
              denialReason: 'alias not offered',
            },
          ],
        },
      }),
    );
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-endpoint').fill('http://127.0.0.1:4998');
    await page.getByTestId('provider-role-worker').selectOption('s09-alt');
    await page.getByTestId('provider-test-button').click();
    await expect(page.getByTestId('provider-role-error-worker')).toContainText('alias not offered');
    await expect(page.getByTestId('provider-role-row-worker')).toContainText('alias not offered');
    await expect(page.getByTestId('provider-endpoint')).toHaveValue('http://127.0.0.1:4998');
    await expect(page.getByTestId('provider-role-worker')).toHaveValue('s09-alt');
  });

  test('probe HTTP failure retains entered input', async ({ page }) => {
    await stubProvider(page, async (route) =>
      route.fulfill({ status: 502, json: { code: 'x', message: 'probe boom' } }),
    );
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-default-model').fill('edited-model');
    await page.getByTestId('provider-test-button').click();
    await expect(page.getByTestId('provider-message')).toContainText('Test failed');
    await expect(page.getByTestId('provider-default-model')).toHaveValue('edited-model');
    await expect(page.getByTestId('provider-endpoint')).toHaveValue(ENDPOINT);
  });

  test('signed-out view clears provider values', async ({ page }) => {
    await stubProvider(page, async (route) =>
      route.fulfill({
        json: {
          endpoint: ENDPOINT,
          probedAt: 't',
          allRolesPermitted: true,
          extraAliasGates: [],
          checks: [],
          roles: [],
        },
      }),
    );
    await signIn(page);
    await openProvider(page);
    await expect(page.getByTestId('provider-settings')).toContainText(ALIAS);
    await page.getByTestId('sign-out').click();
    await expect(page.getByTestId('login-form')).toBeVisible();
    const body = await page.locator('body').innerText();
    expect(body).not.toContain(ENDPOINT);
    expect(body).not.toContain(MODEL);
    expect(body).not.toContain(ALIAS);
    expect(body).not.toContain('s09-alt');
  });

  for (const width of [1440, 768, 390, 320]) {
    test(`provider axe + keyboard at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await stubProvider(page, async (route) =>
        route.fulfill({ status: 502, json: { code: 'x', message: 'boom' } }),
      );
      await signIn(page);
      await openProvider(page);
      await page.keyboard.press('Tab');
      await expect(page.locator(':focus')).toBeVisible();
      const results = await new AxeBuilder({ page })
        .include('[data-testid="provider-settings"]')
        .analyze();
      expect(results.violations).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});
