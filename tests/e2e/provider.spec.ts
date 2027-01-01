import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { signIn } from './helpers.js';

const ENDPOINT = 'http://127.0.0.1:4999';
const MODEL = 's09-proof-model';
const ALT = 's09-alt';
const initial: Record<string, any> = {
  endpoint: ENDPOINT,
  defaultModel: MODEL,
  models: [
    { alias: MODEL, classification: 'local', operatorConfirmedLocal: true },
    { alias: ALT, classification: 'local', operatorConfirmedLocal: true },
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

interface CapturedPut {
  body: any;
  headers: Record<string, string>;
}
async function stubProvider(
  page: Page,
  opts: { failNextPut?: boolean; delayProbeMs?: number; holdProbe?: boolean } = {},
) {
  let saved = structuredClone(initial);
  const puts: CapturedPut[] = [];
  let releaseProbe!: () => void;
  let markProbeStarted!: () => void;
  const probeGate = new Promise<void>((resolve) => {
    releaseProbe = resolve;
  });
  const probeStarted = new Promise<void>((resolve) => {
    markProbeStarted = resolve;
  });
  await page.route('**/api/v1/provider/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/settings') && route.request().method() === 'GET') {
      return route.fulfill({ json: { settings: saved, hasApiKey: true } });
    }
    if (url.endsWith('/settings') && route.request().method() === 'PUT') {
      const body = JSON.parse(route.request().postData() ?? '{}');
      puts.push({ body, headers: route.request().headers() });
      if (opts.failNextPut && puts.length === 1) {
        return route.fulfill({
          status: 409,
          json: { code: 'revision_conflict', message: 'stale revision' },
        });
      }
      if (body.expectedRevision !== saved.revision) {
        return route.fulfill({
          status: 409,
          json: { code: 'revision_conflict', message: 'stale revision' },
        });
      }
      saved = { ...body, revision: saved.revision + 1, updatedAt: 't' };
      return route.fulfill({ json: { settings: saved, duplicate: false } });
    }
    if (url.endsWith('/availability')) {
      return route.fulfill({ json: availability });
    }
    if (url.endsWith('/probe')) {
      if (opts.delayProbeMs) {
        await page.waitForTimeout(opts.delayProbeMs);
      }
      if (opts.holdProbe) {
        markProbeStarted();
        await probeGate;
      }
      const bad = saved.roleOverrides?.worker === ALT;
      if (opts.holdProbe) {
        return route.fulfill({
          json: {
            endpoint: saved.endpoint,
            probedAt: 't',
            allRolesPermitted: true,
            extraAliasGates: [],
            checks: [],
            roles: [
              {
                role: 'worker',
                alias: MODEL,
                classification: 'local',
                aliasAvailable: true,
                localOnlyAllowed: true,
                permitted: true,
              },
            ],
          },
        });
      }
      return route.fulfill({
        json: {
          endpoint: saved.endpoint,
          probedAt: 't',
          allRolesPermitted: !bad,
          extraAliasGates: [],
          checks: bad
            ? [{ id: 'model-availability', status: 'unsupported', detail: 'alias not offered' }]
            : [],
          roles: bad
            ? [
                {
                  role: 'worker',
                  alias: ALT,
                  classification: 'local',
                  aliasAvailable: false,
                  localOnlyAllowed: true,
                  permitted: false,
                  denialReason: 'alias not offered',
                },
              ]
            : [],
        },
      });
    }
    return route.continue();
  });
  return { puts, getSaved: () => saved, releaseProbe, waitForProbeStart: () => probeStarted };
}
async function openProvider(page: Page) {
  await page.getByTestId('view-provider').click();
  await expect(page.getByTestId('provider-settings')).toBeVisible();
  await expect(page.getByTestId('provider-endpoint')).toHaveValue(ENDPOINT);
}
async function tabTo(page: Page, testid: string) {
  for (let i = 0; i < 30; i++) {
    const focused = await page.evaluate(
      () => (document.activeElement as HTMLElement)?.dataset?.testid,
    );
    if (focused === testid) {
      return;
    }
    await page.keyboard.press('Tab');
  }
  throw new Error(`keyboard never reached ${testid}`);
}

test.describe('S09 provider browser proof', () => {
  test('save persists role override; probe of saved selection shows adjacent error', async ({
    page,
  }) => {
    const { puts, getSaved } = await stubProvider(page);
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-role-worker').selectOption(ALT);
    await page.getByTestId('provider-save-button').click();
    await expect(page.getByTestId('provider-message')).toContainText('Settings saved');
    expect(puts).toHaveLength(1);
    expect(puts[0].body.roleOverrides).toEqual({ worker: ALT });
    expect(puts[0].body.expectedRevision).toBe(1);
    expect(puts[0].headers['x-csrf-token']).toBeTruthy();
    expect(puts[0].headers['idempotency-key']).toBeTruthy();
    expect(getSaved().revision).toBe(2);
    await page.reload();
    await openProvider(page);
    await expect(page.getByTestId('provider-role-worker')).toHaveValue(ALT);
    await page.getByTestId('provider-test-button').click();
    await expect(page.getByTestId('provider-role-error-worker')).toContainText('alias not offered');
    await expect(page.getByTestId('provider-role-row-worker')).toContainText('alias not offered');
  });
  test('409 on save preserves edits', async ({ page }) => {
    await stubProvider(page, { failNextPut: true });
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-endpoint').fill('http://127.0.0.1:4998');
    await page.getByTestId('provider-save-button').click();
    await expect(page.getByTestId('provider-message')).toContainText('draft is kept');
    await expect(page.getByTestId('provider-endpoint')).toHaveValue('http://127.0.0.1:4998');
  });
  test('saved-alias denial is not attached to a different draft alias', async ({ page }) => {
    await stubProvider(page);
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-role-worker').selectOption(ALT);
    await page.getByTestId('provider-save-button').click();
    await expect(page.getByTestId('provider-message')).toContainText('Settings saved');
    await page.reload();
    await openProvider(page);
    await expect(page.getByTestId('provider-role-worker')).toHaveValue(ALT);
    await page.getByTestId('provider-role-worker').selectOption('');
    await page.getByTestId('provider-test-button').click();
    await expect(page.getByTestId('provider-probe-failed')).toBeVisible();
    await expect(page.getByTestId('provider-role-error-worker')).toHaveCount(0);
    await expect(page.getByTestId('provider-role-worker')).toHaveValue('');
    await expect(page.getByTestId('provider-role-worker')).not.toHaveAttribute(
      'aria-describedby',
      /provider-role-error-worker/,
    );
  });
  test('delayed probe after a role change is discarded', async ({ page }) => {
    const { releaseProbe, waitForProbeStart } = await stubProvider(page, { holdProbe: true });
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-test-button').click();
    await waitForProbeStart();
    await page.getByTestId('provider-role-worker').selectOption(ALT);
    releaseProbe();
    await expect(page.getByTestId('provider-test-button')).toBeEnabled();
    await expect(page.getByTestId('provider-ready')).toHaveCount(0);
    await expect(page.getByTestId('provider-role-error-worker')).toHaveCount(0);
    await expect(page.getByTestId('provider-role-worker')).toHaveValue(ALT);
  });
  test('unsaved failure-retention: probe HTTP failure retains entered input', async ({ page }) => {
    await stubProvider(page);
    // Force probe failure by intercepting after stub registration with a later handler is not possible; use a fresh stub variant below.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    let saved = structuredClone(initial);
    await page.route('**/api/v1/provider/**', async (route) => {
      const url = route.request().url();
      if (url.endsWith('/settings')) {
        return route.fulfill({ json: { settings: saved, hasApiKey: true } });
      }
      if (url.endsWith('/availability')) {
        return route.fulfill({ json: availability });
      }
      if (url.endsWith('/probe')) {
        return route.fulfill({ status: 502, json: { code: 'x', message: 'probe boom' } });
      }
      return route.continue();
    });
    await signIn(page);
    await openProvider(page);
    await page.getByTestId('provider-default-model').fill('edited-model');
    await page.getByTestId('provider-test-button').click();
    await expect(page.getByTestId('provider-message')).toContainText('Test failed');
    await expect(page.getByTestId('provider-default-model')).toHaveValue('edited-model');
    await expect(page.getByTestId('provider-endpoint')).toHaveValue(ENDPOINT);
  });
  test('signed-out view detaches provider controls and values', async ({ page }) => {
    await stubProvider(page);
    await signIn(page);
    await openProvider(page);
    await expect(page.getByTestId('provider-settings')).toContainText(MODEL);
    await page.getByTestId('sign-out').click();
    await expect(page.getByTestId('login-form')).toBeVisible();
    await expect(page.getByTestId('provider-settings')).toHaveCount(0);
    await expect(page.getByTestId('provider-endpoint')).toHaveCount(0);
    await expect(page.getByTestId('provider-role-worker')).toHaveCount(0);
    const body = await page.locator('body').innerText();
    expect(body).not.toContain(ENDPOINT);
    expect(body).not.toContain(MODEL);
    expect(body).not.toContain(ALT);
  });
  for (const width of [1440, 768, 390, 320]) {
    test(`provider axe + keyboard with error at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await stubProvider(page);
      await signIn(page);
      await openProvider(page);
      await tabTo(page, 'provider-role-worker');
      await page.getByTestId('provider-role-worker').selectOption(ALT);
      await page.getByTestId('provider-save-button').click();
      await expect(page.getByTestId('provider-message')).toContainText('Settings saved');
      await tabTo(page, 'provider-test-button');
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('provider-role-error-worker')).toContainText(
        'alias not offered',
      );
      await expect(page.getByTestId('provider-role-worker')).toHaveAttribute(
        'aria-describedby',
        'provider-role-error-worker',
      );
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
