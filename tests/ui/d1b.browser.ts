import { expect, test } from '@playwright/test';
// Browser D1b: dropped Create-and-plan response, retry with same key,
// reload recovery — exactly one persisted card/run/intent/history entry.
test('D1b dropped response retry and reload recovers one launch', async ({ page, baseURL }) => {
  const counts = { cards: 0, runs: 0, intents: 0, history: 0 };
  const seenKeys = new Set<string>();
  let dropped = false;
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== baseURL) {
      await route.abort();
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      await route.continue();
      return;
    }
    const receipt = {
      receiptId: 'r-1',
      projectId: 1,
      cardId: 11,
      runId: 21,
      mode: 'manual',
      modeRevision: 1,
      placementOnly: false,
      planningIntentId: 5,
      settingsSummary: {},
      frozenRequest: {},
      createdAt: '2026-12-26T10:00:00.000Z',
    };
    if (url.pathname === '/api/v1/projects/1/task-launches' && req.method() === 'POST') {
      const key = req.headers()['idempotency-key'] ?? '';
      if (!dropped) {
        dropped = true;
        await route.abort();
        return;
      }
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        counts.cards++;
        counts.runs++;
        counts.intents++;
        counts.history++;
      }
      await route.fulfill({
        status: 201,
        json: {
          ok: true,
          data: receipt,
          dispatch: { planningIntentId: 5, runId: 21, dispatched: true, outcome: 'plan-submitted' },
        },
      });
      return;
    }
    if (url.pathname === '/api/v1/projects/1/task-launches/recovery') {
      await route.fulfill({
        json: {
          ok: true,
          data: receipt,
          planningIntentState: 'dispatched',
          planningIntentUncertain: false,
        },
      });
      return;
    }
    const responses: Record<string, unknown> = {
      '/api/v1/session': { status: 'authenticated', username: 'operator' },
      '/api/v1/info': { version: '0.1.0' },
      '/api/v1/projects': {
        projects: [
          { id: 1, alias: 'Alpha', rootPath: '/tmp/alpha', gitDetected: true, revision: 1 },
        ],
      },
      '/api/v1/projects/1': {
        project: { id: 1, alias: 'Alpha', rootPath: '/tmp/alpha', gitDetected: true, revision: 1 },
        exclusions: { static: [], privateData: { component: '/private', reason: 'Private data' } },
        capabilities: [],
      },
      '/api/v1/cards': { cards: [] },
      '/api/v1/events': { events: [], nextCursor: 0 },
      '/api/v1/runs': { runs: [] },
      '/api/v1/projects/1/retention': {
        retention: { projectId: 1, retentionMode: 'retain', revision: 1 },
      },
      '/api/v1/retention/cleanup-intents': { intents: [] },
      '/api/v1/metrics/projection': {
        global: { tokens: {}, costs: { currencies: [] } },
        totals: {},
      },
      '/api/v1/metrics/flow-issues': { issues: [] },
      '/api/v1/projects/1/launch-mode': { data: { projectId: 1, mode: 'manual', revision: 1 } },
      '/api/v1/projects/1/launch-settings-summary': {
        data: {
          rows: [],
          workerModel: 'm',
          reviewerModel: 'm',
          coordinatorModel: 'm',
          localOnly: false,
          localOnlyProminent: true,
          providerConfigured: true,
          gitDetected: true,
          settingsRevision: 1,
          assignment: { coordinator: 'm', worker: 'm', reviewer: 'm' },
          limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
        },
      },
      '/api/v1/provider/availability': { providers: {}, litellm: { available: true } },
      '/api/v1/recovery': {
        operations: [],
        heldReservations: 0,
        pendingApprovals: 0,
        generatedAt: '2026-12-26T10:00:00.000Z',
      },
    };
    if (url.pathname in responses) {
      await route.fulfill({ json: responses[url.pathname] });
      return;
    }
    await route.fulfill({ json: {} });
  });
  await page.goto('/');
  await expect(page.getByTestId('launch-mode-panel')).toBeVisible();
  await page.getByTestId('launch-goal').fill('Plan the first task');
  await page.getByTestId('create-and-plan').click();
  await expect(page.getByTestId('continue-recorded-launch')).toBeVisible();
  await page.getByTestId('continue-recorded-launch').click();
  await expect(page.getByTestId('launch-receipt')).toContainText('Planning requested');
  await page.reload();
  await expect(page.getByTestId('launch-receipt')).toContainText('Planning requested');
  expect(seenKeys.size).toBe(1);
  expect(counts).toEqual({ cards: 1, runs: 1, intents: 1, history: 1 });
});
