import { writeFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { MetricsProjection } from '../../src/client/metrics-api.js';
import type { RunDetail } from '../../src/client/runs-api.js';

const timestamp = '2026-06-01T12:00:00.000Z';
const project = {
  id: 1,
  alias: 'Northstar-' + 'demo'.repeat(24),
  rootPath: '/workspace/northstar/' + 'long-directory/'.repeat(12),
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
const command: NonNullable<RunDetail['pendingCommand']> = {
  id: 1,
  runId: run.run.id,
  commandId: 'check-release',
  status: 'pending',
  requestedAt: timestamp,
  resolvedAt: null,
  display: {
    commandId: 'check-release',
    executable: '/workspace/northstar/tools/check',
    plannedExecutable: 'tools/check',
    arguments: ['--release', '--report=' + 'sample'.repeat(32)],
    workingDirectory: project.rootPath,
    plannedWorkingDirectory: '.',
    purpose: 'Validate the release build',
    containment: 'contained',
    accessEffects: ['Writes inside the run workspace'],
    containmentStatus: { mode: 'contained', available: true, reason: null, capabilities: [] },
  },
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
const populatedMetrics: MetricsProjection = {
  global: { ...metrics.global, runCount: 1, elapsedMs: 9000, activeMs: 5000, partialRunCount: 1 },
  projects: [
    {
      ...metrics.global,
      projectId: '1',
      runCount: 1,
      elapsedMs: 9000,
      activeMs: 5000,
      partialRunCount: 1,
    },
  ],
  tasks: [
    {
      runId: '21',
      projectId: '1',
      time: { elapsedMs: 9000, activeMs: 5000, partial: true },
      counts: metrics.global.counts,
      costs: {
        currencies: [
          { currency: 'EUR', total: 0.32, knownCount: 1, unknownCount: 0 },
          { currency: 'USD', total: null, knownCount: 0, unknownCount: 1 },
        ],
        knownCount: 1,
        unknownCount: 1,
      },
      tokens: metrics.global.tokens,
    },
  ],
};

const strictAccessibility = process.env.UI_STRICT_AXE === '1';
const compareScreenshots = process.env.UI_COMPARE_SCREENSHOTS === '1';

for (const width of [1440, 768, 390, 320]) {
  test(`current UI at ${width} CSS px`, async ({ page, baseURL }, info) => {
    test.setTimeout(90000);
    let session = 'no_account';
    let sessionUnavailable = false;
    let releaseSession = (): void => {};
    const sessionReady = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    let releaseRunDetail = (): void => {};
    const runDetailReady = new Promise<void>((resolve) => {
      releaseRunDetail = resolve;
    });
    let detail = run;
    let populated = false;
    let showMetricsRecords = false;
    const unexpected: string[] = [];
    const findings: Record<string, unknown> = {};
    await page.setViewportSize({ width, height: 900 });
    // Freeze the page wall clock (timers keep running) so client-rendered
    // timestamps such as AttentionPanel's `Last checked` are deterministic
    // across consecutive captures. See P07 Issue 4.
    await page.addInitScript((fixed: string): void => {
      const RealDate = Date;
      class FrozenDate extends RealDate {
        constructor();
        constructor(value: number | string | Date);
        constructor(value?: number | string | Date) {
          super(value ?? fixed);
        }
        static override now(): number {
          return new RealDate(fixed).getTime();
        }
      }
      (globalThis as { Date: unknown }).Date = FrozenDate;
    }, timestamp);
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
      if (url.pathname === '/api/v1/session') {
        await sessionReady;
        if (sessionUnavailable) {
          await route.fulfill({ status: 503, json: {} });
          return;
        }
      }
      if (url.pathname === '/api/v1/runs/21') {
        await runDetailReady;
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
        // P08 queued-input / conversation panel fetches history and
        // the follow-up draft on mount.
        '/api/v1/cards/11/history': { entries: [], hasMore: false, nextBeforeSeq: null },
        '/api/v1/cards/11/drafts/follow-up': { draft: null },
        // D6c Board hydrates its board draft on mount.
        '/api/v1/cards/11/drafts/d6c-board': { draft: null },
        // D6c SessionActionsPanel / SignedInShell poll active work.
        '/api/v1/host/active-work': {
          activeWork: {
            activeRuns: 0,
            activeLeases: 0,
            openReleases: 0,
            pendingCommandDecisions: 0,
            openQuestions: 0,
            activeSessions: 0,
            drafts: 0,
          },
          draining: false,
          lastSafeScreen: null,
          latestDrain: null,
        },
        '/api/v1/cards/11/messages': { messages: [] },
        '/api/v1/preferences/saved-replies': { savedReplies: [] },
        // P08 D3c: attachment list loads on mount for the visible card.
        '/api/v1/cards/11/attachments': { attachments: [] },
        '/api/v1/events': { events: [], nextCursor: 0 },
        '/api/v1/runs': { runs: [detail.run] },
        '/api/v1/runs/21': detail,
        '/api/v1/runs/21/review': {
          runId: 21,
          stateVersion: detail.run.stateVersion,
          latestProposal: null,
          proposals: [],
          reviewerAvailable: false,
          receipts: { decisions: [], checks: [] },
          eligibleActions: [],
          readLink: '/runs/21/review',
        },
        '/api/v1/runs/application-support': {
          available: false,
          backendId: null,
          reason: 'Fixture',
        },
        '/api/v1/runs/21/cycle-cap': {
          available: true,
          runId: 21,
          runStateVersion: 6,
          consumed: 4,
          effectiveBudget: 4,
          proposal: {
            id: 'fixture',
            status: 'changes_requested',
            proposalDigest: 'abcdef01'.repeat(8),
          },
          review: {
            id: 4,
            verified: true,
            outcome: 'changes_requested',
            findings: [{ severity: 'high', message: 'Check ' + 'longpathsegment'.repeat(12) }],
            limitations: 'Local checks only',
            suggestedCorrections: null,
          },
        },
        '/api/v1/projects/1/retention/preview': {
          preview: {
            projectId: 1,
            generatedAt: timestamp,
            token: 'fixture-preview',
            eligibleRuns: [19],
            protectedRuns: [20],
            inProgressRuns: [21],
            affected: { runs: 1, events: 3 },
            excluded: [
              { category: 'protected_runs', count: 1, reason: 'Required evidence' },
              { category: 'in_progress_runs', count: 1, reason: 'Still active' },
            ],
          },
        },
        '/api/v1/projects/1/retention': {
          retention: { projectId: 1, retentionMode: 'retain', revision: 1 },
        },
        '/api/v1/projects/1/retention/surfaces/preview': {
          preview: { projectId: 1, held: [], affected: {}, excluded: [] },
        },
        '/api/v1/retention/cleanup-intents': { intents: [] },
        '/api/v1/metrics/projection': showMetricsRecords ? populatedMetrics : metrics,
        '/api/v1/metrics/flow-issues': {
          issues: showMetricsRecords
            ? [
                {
                  runId: '21',
                  type: 'provider_outage',
                  issueId: '1',
                  openedAt: timestamp,
                  status: 'resolved',
                  resolvedAt: timestamp,
                  resolution: 'evidence'.repeat(24),
                  reason: null,
                },
              ]
            : [],
        },
        // P02 Start-mode panel fetches mode + settings summary on mount.
        '/api/v1/projects/1/launch-mode': {
          data: { projectId: 1, mode: 'manual', revision: 1 },
        },
        '/api/v1/projects/1/launch-settings-summary': {
          data: {
            rows: [
              {
                field: 'worker',
                inherited: 'default model',
                requested: 'default',
                effective: 'no provider configured',
                reason: 'provider settings not configured',
              },
            ],
            workerModel: null,
            reviewerModel: null,
            coordinatorModel: null,
            localOnly: false,
            localOnlyProminent: true,
            providerConfigured: false,
            gitDetected: true,
            settingsRevision: null,
            assignment: { coordinator: null, worker: null, reviewer: null },
            limits: { maxReviewCycles: 1, retryWindowSeconds: 60 },
          },
        },
        // P01 Board readiness banner fetches availability on mount.
        '/api/v1/provider/availability': {
          providers: {},
          litellm: { available: false },
        },
        // P07 Desk/Attention projections: empty results keep the desk section
        // omitted (Board.tsx gates on deskItems.length > 0), preserving baselines.
        '/api/v1/desk': {
          asOfSeq: 0,
          projectId: 1,
          scope: 'desk',
          viewedRev: 0,
          counts: { cards: 0, pending: 0, unread: 0 },
          items: [],
          next: null,
        },
        '/api/v1/attention': {
          asOfSeq: 0,
          scope: 'attention',
          viewedRev: 0,
          counts: { pending: 0, unread: 0, cards: 0 },
          items: [],
          next: null,
        },
        '/api/v1/agent-catalogue/templates': { templates: [] },
        '/api/v1/agent-catalogue/assignments': { assignments: [] },
        // D6a ArchivePanel loads settings when a project is populated.
        '/api/v1/projects/1/archive-settings': {
          settings: { projectId: 1, autoArchiveEnabled: false, autoAfterDays: 30, revision: 1 },
        },
        // F6-5 RecoveryPanel polls this when a project is populated.
        '/api/v1/recovery': {
          operations: [],
          heldReservations: 0,
          pendingApprovals: 0,
          generatedAt: '2026-12-19T00:00:00.000Z',
        },
      };
      // D6c last-safe-screen persistence: PUT, response ignored on error.
      if (request.method() === 'PUT' && url.pathname === '/api/v1/host/last-safe-screen') {
        await route.fulfill({ status: 200, json: {} });
        return;
      }
      // D6c viewer detach: POST, response ignored by the client.
      if (request.method() === 'POST' && url.pathname === '/api/v1/host/viewer-detach') {
        await route.fulfill({ status: 204 });
        return;
      }
      if (request.method() !== 'GET' || !(url.pathname in responses)) {
        unexpected.push(`${request.method()} ${url.pathname}`);
        await route.abort();
        return;
      }
      await route.fulfill({ json: responses[url.pathname] });
    });

    async function capture(name: string, hook: string): Promise<void> {
      await expect(page.getByTestId(hook)).toBeVisible();
      // Settle the P07 AttentionPanel before screenshotting: it fetches
      // /api/v1/attention asynchronously and renders `Last checked` only
      // after the first response. Capturing mid-flight makes consecutive
      // captures differ. Only wait when the panel is mounted (signed-in
      // Board captures); do not use networkidle — the panel polls every 3s.
      const attention = page.getByRole('region', { name: 'Attention' });
      await attention.waitFor({ state: 'visible', timeout: 1000 }).catch((): void => undefined);
      if (await attention.isVisible().catch((): boolean => false)) {
        await expect(attention).toContainText('(as of 0)');
      }
      await page.evaluate(async () => {
        await document.fonts.ready;
      });
      const clipped = await page
        .locator('button:visible, select:visible, input:visible, textarea:visible')
        .evaluateAll((controls) =>
          controls
            .filter((control) => {
              const { left, right } = control.getBoundingClientRect();
              return (
                left < 0 ||
                right > innerWidth ||
                (control.matches('button') && control.scrollWidth > control.clientWidth + 1)
              );
            })
            .map((control) => control.getAttribute('data-testid') ?? control.tagName),
        );
      expect.soft(clipped, name + ' clipped controls').toEqual([]);
      const screenshot = await page.screenshot({
        path: info.outputPath(`${name}.png`),
        animations: 'disabled',
        caret: 'hide',
        fullPage: true,
      });
      if (compareScreenshots) {
        // Native control edges differed by up to 36 pixels on the pinned runner.
        expect.soft(screenshot).toMatchSnapshot(`${name}.png`, {
          threshold: 0,
          maxDiffPixels: 40,
        });
      }
      const { violations } = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
        .analyze();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      findings[name] = {
        overflow,
        violations: violations.map(({ id, impact, nodes }) => ({
          id,
          impact,
          targets: nodes.map((node) => node.target),
        })),
      };
      expect.soft(overflow, `${name} document overflow at ${width}px`).toBeLessThanOrEqual(0);
      if (strictAccessibility) {
        expect.soft(findings[name], `${name} accessibility at ${width}px`).toMatchObject({
          violations: [],
        });
      }
      await info.attach(name, { body: screenshot, contentType: 'image/png' });
    }

    await page.goto('/');
    try {
      await expect(page.getByTestId('session-checking')).toHaveAttribute('aria-live', 'polite');
      await capture('session-loading', 'session-checking');
    } finally {
      releaseSession();
    }
    await capture('first-run', 'first-run-panel');
    sessionUnavailable = true;
    await page.reload();
    await capture('session-unavailable', 'session-error');
    await expect(page.getByRole('alert')).toContainText('Cannot reach');
    sessionUnavailable = false;
    session = 'anonymous';
    await page.getByTestId('retry-button').focus();
    await page.getByTestId('retry-button').press('Enter');
    await expect(page.getByTestId('login-form')).toBeVisible();
    await page.reload();
    await capture('login', 'login-form');
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Username')).toBeFocused();
    await expect(page.getByLabel('Username')).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Tab');
    await expect(page.getByLabel('Password')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeFocused();
    session = 'authenticated';
    await page.reload();
    await expect(page.getByTestId('api-status')).toContainText('API online');
    await expect(page.getByTestId('api-status')).toHaveAttribute('aria-live', 'polite');
    await capture('registration', 'registration-panel');

    populated = true;
    await page.reload();
    await expect(page.getByTestId('api-status')).toContainText('API online');
    await expect(page.getByTestId('retention-mode')).toBeVisible();
    await capture('board-with-retention', 'card-11');
    await page.getByTestId('retention-preview-button').press('Enter');
    const trigger = page.getByTestId('retention-delete-button');
    await expect(trigger).toBeVisible();
    await expect(page.getByTestId('retention-preview-button')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeFocused();
    await expect(cancel).toHaveAccessibleDescription(/permanently deletes/);
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('retention-confirm-yes')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(cancel).toBeFocused();
    await expect(page.getByTestId('confirm-scope')).toContainText('Protected runs: 1');
    await capture('retention-confirmation', 'retention-confirm');
    await page.keyboard.press('Enter');
    await expect(trigger).toBeFocused();
    await expect(page.getByTestId('retention-confirm')).toHaveCount(0);
    await page.getByTestId('card-11').press('Enter');
    try {
      await expect(page.getByTestId('back-to-board')).toBeFocused();
      await capture('card', 'run-21');
    } finally {
      releaseRunDetail();
    }
    await capture('run', 'run-detail');
    await expect(page.getByTestId('run-detail-state')).toHaveRole('status');
    await page.getByTestId('back-to-board').press('Enter');
    await expect(page.getByTestId('card-11')).toBeFocused();

    const destination = 'src/' + 'component'.repeat(20) + '.ts';
    detail = {
      ...run,
      run: { ...run.run, state: 'awaiting_plan_approval', stateVersion: 3 },
      planRevisions: [
        {
          id: 101,
          runId: run.run.id,
          revision: 2,
          schemaVersion: 1,
          goal: 'Verify the complete release plan before approval',
          steps: ['prepare', 'validate', 'report'].map((name) => ({
            kind: 'files',
            changes: [
              {
                operation: 'move',
                path: name + '/before.ts',
                destination: name + '/' + destination,
              },
            ],
            dependencies: [],
            checkResources: [],
            checkFiles: [],
            checks: '',
            reason: 'Keep the destination visible when checking this revision',
          })),
          roleAssignments: {
            coordinator: 'fixture',
            worker: 'fixture',
            reviewer: 'fixture-reviewer',
          },
          readScope: ['src/'],
          commands: [],
          createdAt: timestamp,
          frozen: false,
          frozenAt: null,
        },
      ],
    };
    await page.reload();
    await page.getByTestId('card-11').press('Enter');
    await capture('plan-approval', 'approve-plan');
    await expect(page.getByTestId('plan-step-2')).toContainText('report/' + destination);
    await page.getByTestId('approve-plan').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('reject-plan')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('reject-terminate-plan')).toBeFocused();

    // Load each authoritative snapshot independently. No grant or execution is submitted.
    detail = {
      ...run,
      run: { ...run.run, state: 'awaiting_command_approval', stateVersion: 4 },
      pendingCommand: command,
    };
    await page.reload();
    // Deep links restore the card view on reload (no board-grid click).
    await expect(page.getByTestId('run-detail-state')).toBeVisible({ timeout: 15_000 });
    await capture('command-approval', 'command-approvals');
    await expect(page.getByTestId('pending-execution')).toHaveCount(0);
    const approve = page.getByRole('button', { name: 'Approve', exact: true });
    const deny = page.getByRole('button', { name: 'Deny', exact: true });
    const normal = await approve.evaluate((el) => {
      const style = getComputedStyle(el);
      return { color: style.color, weight: style.fontWeight };
    });
    await expect(page.getByTestId('command-approvals')).toHaveAccessibleName(/Command approval/);
    await approve.focus();
    await page.keyboard.press('Tab');
    await expect(deny).toBeFocused();
    await expect(deny).toHaveCSS('outline-style', 'solid');
    await expect(deny).not.toHaveCSS('color', normal.color);
    await expect(deny).not.toHaveCSS('font-weight', normal.weight);

    detail = {
      ...run,
      run: { ...run.run, state: 'executing', stateVersion: 5 },
      pendingExecution: [{ ...command, status: 'granted', resolvedAt: timestamp }],
    };
    await page.reload();
    // Deep links restore the card view on reload (no board-grid click).
    await expect(page.getByTestId('run-detail-state')).toBeVisible({ timeout: 15_000 });
    await capture('pending-execution', 'pending-execution');
    await expect(page.getByTestId('pending-execution')).toHaveAccessibleName(/Granted/);
    await expect(page.getByTestId('execute-command-check-release')).toBeEnabled();
    await expect(page.getByTestId('command-approvals')).toHaveCount(0);
    await page.getByTestId('view-metrics').press('Enter');
    await expect(page.getByTestId('view-metrics')).toBeFocused();
    await expect(page.getByTestId('board-view')).toBeHidden();
    await capture('metrics', 'metrics-empty');
    await expect(page.getByTestId('metrics-empty')).toHaveRole('status');
    if (strictAccessibility) {
      await page.getByTestId('view-board').press('Enter');
      await expect(page.getByTestId('pending-execution')).toBeVisible();
      showMetricsRecords = true;
      await page.getByTestId('view-metrics').click();
      await capture('metrics-populated', 'metrics-task-row');
      await expect(page.getByTestId('metrics-issue-resolution')).toContainText(
        'evidence'.repeat(24),
      );
      await expect(
        page.getByTestId('metrics-tasks').getByRole('columnheader').first(),
      ).toBeAttached();
    }
    detail = {
      ...run,
      run: { ...run.run, state: 'paused', stateVersion: 6 },
      cycleCapPause: true,
    };
    await page.reload();
    // Deep links restore the metrics view; return to the board first.
    await page.getByTestId('view-board').press('Enter');
    await page.getByTestId('card-11').press('Enter');
    await capture('cycle-cap', 'cycle-cap-panel');
    const consent = page.getByRole('checkbox', { name: /explicitly consent/ });
    const accept = page.getByTestId('cycle-accept-unresolved-button');
    await expect(accept).toBeDisabled();
    await page.getByTestId('cycle-reject-button').focus();
    await page.keyboard.press('Tab');
    await expect(consent).toBeFocused();
    await page.keyboard.press('Space');
    await page.keyboard.press('Tab');
    await expect(accept).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Space');
    await expect(accept).toBeDisabled();
    await expect(page.getByTestId('cycle-cap-panel')).toHaveAccessibleName(
      'Review cycle cap options',
    );
    await expect(page.getByTestId('cycle-cap-findings')).toContainText(
      'longpathsegment'.repeat(12),
    );
    await writeFile(info.outputPath('accessibility.json'), JSON.stringify(findings, null, 2));
    await info.attach('accessibility-and-reflow', {
      body: JSON.stringify(findings, null, 2),
      contentType: 'application/json',
    });
    expect(unexpected).toEqual([]);
  });
}
