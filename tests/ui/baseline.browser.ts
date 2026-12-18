import { writeFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { MetricsProjection } from '../../src/client/metrics-api.js';
import type { RunDetail } from '../../src/client/runs-api.js';

const timestamp = '2026-06-01T12:00:00.000Z';
const project = {
  id: 1,
  alias: 'Northstar',
  rootPath: '/workspace/northstar',
  gitDetected: true,
  registeredAt: timestamp,
  revision: 1,
};
const card = {
  id: 11,
  projectId: 1,
  area: 'default',
  title: 'Validate release checks',
  details: 'Confirm the release checks before preparing the next build.',
  status: 'open',
  revision: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
  latestAttempt: null,
};
const run: RunDetail = {
  run: {
    id: 21,
    cardId: 11,
    projectId: 1,
    goal: 'Confirm the release checks',
    state: 'draft',
    stateVersion: 1,
    resumeState: null,
    resumeReason: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    cycleExtension: 0,
  },
  planRevisions: [],
  questions: [],
  decisions: [],
  failureReason: null,
  cycleCapPause: false,
};
const unknown = { total: null, knownCount: 0, unknownCount: 1 };
const metrics: MetricsProjection = {
  tasks: [],
  projects: [],
  global: {
    runCount: 0,
    elapsedMs: 0,
    activeMs: 0,
    partialRunCount: 0,
    counts: { reviewCycles: 0, workerHandoffs: 0, retries: 0 },
    costs: { currencies: [], knownCount: 0, unknownCount: 0 },
    tokens: { prompt: unknown, completion: unknown, total: unknown },
  },
};

for (const width of [1440, 768, 390, 320]) {
  test(`current UI at ${width} CSS px`, async ({ page, baseURL }, info) => {
    let session = 'no_account';
    let populated = false;
    const unexpected: string[] = [];
    const findings: Record<string, unknown> = {};
    await page.setViewportSize({ width, height: 900 });
    await page.route('**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== baseURL) {
        unexpected.push(url.origin);
        await route.abort();
        return;
      }
      if (!url.pathname.startsWith('/api/')) {
        await route.continue();
        return;
      }
      const responses: Record<string, unknown> = {
        '/api/v1/session': { status: session, username: 'operator' },
        '/api/v1/info': { version: '0.1.0' },
        '/api/v1/projects': { projects: populated ? [project] : [] },
        '/api/v1/projects/1': {
          project,
          exclusions: {
            static: [],
            privateData: { component: '/private', reason: 'Private data' },
          },
          capabilities: [],
        },
        '/api/v1/cards': { cards: [card] },
        '/api/v1/cards/11': { card, attempts: [] },
        '/api/v1/events': { events: [], nextCursor: 0 },
        '/api/v1/runs': { runs: [run.run] },
        '/api/v1/runs/21': run,
        '/api/v1/projects/1/retention': {
          retention: { projectId: 1, retentionMode: 'retain', revision: 1 },
        },
        '/api/v1/retention/cleanup-intents': { intents: [] },
        '/api/v1/metrics/projection': metrics,
        '/api/v1/metrics/flow-issues': { issues: [] },
      };
      if (request.method() !== 'GET' || !(url.pathname in responses)) {
        unexpected.push(`${request.method()} ${url.pathname}`);
        await route.abort();
        return;
      }
      await route.fulfill({ json: responses[url.pathname] });
    });

    async function capture(name: string, hook: string): Promise<void> {
      await expect(page.getByTestId(hook)).toBeVisible();
      const screenshot = await page.screenshot({
        path: info.outputPath(`${name}.png`),
        animations: 'disabled',
        caret: 'hide',
        fullPage: true,
      });
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      findings[name] = {
        overflow: await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        violations: violations.map(({ id, impact, nodes }) => ({
          id,
          impact,
          targets: nodes.map((node) => node.target),
        })),
      };
      await info.attach(name, { body: screenshot, contentType: 'image/png' });
    }

    await page.goto('/');
    await capture('first-run', 'first-run-panel');
    session = 'anonymous';
    await page.reload();
    await capture('login', 'login-form');
    session = 'authenticated';
    await page.reload();
    await capture('registration', 'registration-panel');

    populated = true;
    await page.reload();
    await expect(page.getByTestId('api-status')).toContainText('API online');
    await expect(page.getByTestId('retention-mode')).toBeVisible();
    await capture('board-with-retention', 'card-11');
    await page.getByTestId('card-11').click();
    await capture('card', 'run-21');
    await page.getByTestId('run-21').click();
    await capture('run', 'run-detail');
    await page.getByTestId('view-metrics').click();
    await capture('metrics', 'metrics-empty');
    await writeFile(info.outputPath('accessibility.json'), JSON.stringify(findings, null, 2));
    await info.attach('accessibility-and-reflow', {
      body: JSON.stringify(findings, null, 2),
      contentType: 'application/json',
    });
    expect(unexpected).toEqual([]);
  });
}
