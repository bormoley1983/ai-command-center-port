/**
 * P03 browser evidence (attempt-2 finding 6): Manual launch → fake
 * provider plans → UI Approve holds (no worker completion) → UI
 * Proceed releases exactly once → run reaches `executing`.
 *
 * Runs only under playwright.p03.config.ts with ACC_E2E_P03=1 (it
 * writes provider settings on the shared per-run DB, like the
 * provider-lifecycle spec), so the main `npm run test:e2e` ignores it.
 */
import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { ensureProjectWithPrefix, signIn } from './helpers.js';
import { createNonGitProject, createSandbox, type Sandbox } from '../fixtures/harness.js';
import { startLitellmFake, type LitellmFake } from '../../src/server/provider/fake.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '../../src/server/auth/csrf.js';

test.describe.configure({ mode: 'serial' });

test.skip(
  process.env.ACC_E2E_P03 !== '1',
  'set ACC_E2E_P03=1 and run via playwright.p03.config.ts',
);

let sandbox: Sandbox;
let fake: LitellmFake;

function planJson(goal: string): string {
  return JSON.stringify({
    goal,
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/x.ts' }],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'x',
      },
    ],
    roleAssignments: { coordinator: 'fake-local', worker: 'fake-local', reviewer: 'fake-local' },
    // A real inspected file: directory identity alone is not
    // content evidence for a write plan.
    readScope: ['src/main.txt'],
    commands: [],
  });
}

async function csrfHeader(page: Page): Promise<string> {
  const cookies = await page.context().cookies();
  return cookies.find((c) => c.name === CSRF_COOKIE_NAME)?.value ?? '';
}

async function configureProvider(page: Page): Promise<void> {
  const current = await page.request.get('/api/v1/provider/settings', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const currentBody = (await current.json()) as { settings: { revision: number } | null };
  const response = await page.request.put('/api/v1/provider/settings', {
    data: {
      endpoint: fake.url,
      defaultModel: 'fake-local',
      models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
      roleOverrides: { coordinator: 'fake-local', worker: 'fake-local', reviewer: 'fake-local' },
      reviewerAlternatives: [],
      expectedRevision: currentBody.settings?.revision ?? 0,
    },
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

test.beforeEach(async () => {
  sandbox = createSandbox('e2e-p03-');
  fake = await startLitellmFake({
    responseText: planJson('P03 browser plan'),
    responsesBySubstring: [
      {
        substring: 'WORKER for an approved plan',
        responseText: JSON.stringify({
          schemaVersion: 1,
          summary: 'worker performed the planned changes',
          changes: [{ operation: 'create', path: 'src/x.ts' }],
        }),
      },
    ],
  });
});

// The fake's response is fixed at startup (beforeEach runs before
// the test body), so plan-variant tests replace it before launch.
async function replaceFake(
  responseText: string,
  extra: Parameters<typeof startLitellmFake>[0] = {},
): Promise<void> {
  await fake.close();
  const routes = [
    {
      substring: 'WORKER for an approved plan',
      responseText: JSON.stringify({
        schemaVersion: 1,
        summary: 'worker inspected the goal',
        analysis: 'analysis: the goal was inspected against the read scope',
      }),
    },
    ...(extra.responsesBySubstring ?? []),
  ];
  fake = await startLitellmFake({ responseText, ...extra, responsesBySubstring: routes });
}

function readOnlyPlanJson(goal: string): string {
  return JSON.stringify({
    goal,
    steps: [
      {
        kind: 'read',
        changes: [],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'inspect only',
      },
    ],
    roleAssignments: { coordinator: 'fake-local', worker: 'fake-local', reviewer: 'fake-local' },
    readScope: ['src/main.txt'],
    commands: [],
  });
}

function questionPlanJson(goal: string): string {
  return JSON.stringify({
    goal,
    steps: [
      {
        kind: 'question',
        changes: [],
        dependencies: [],
        checkResources: [],
        checkFiles: [],
        checks: '',
        reason: 'need clarification',
      },
    ],
    roleAssignments: { coordinator: 'fake-local', worker: 'fake-local', reviewer: 'fake-local' },
    readScope: ['src/main.txt'],
    commands: [],
  });
}

test.afterEach(async () => {
  await fake.close();
  sandbox.cleanup();
});

// Select the launched run's project (by alias), open its
// card, then select the run by its launch-response
// identity, never by title alone: the board shows one
// project at a time, and both journeys create a card titled
// 'P03 browser run' — the previous journey's card must not
// be opened after a reload.
async function selectRunById(page: Page, alias: string, runId: number): Promise<void> {
  const projectSelect = page.getByTestId('project-select');
  await expect(projectSelect).toBeVisible({ timeout: 15_000 });
  await projectSelect.selectOption({ label: alias });
  await expect(page.getByTestId('project-strip')).toBeVisible({ timeout: 15_000 });
  const card = page.getByRole('button', { name: /P03 browser run/ }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.click();
  await expect(page.getByTestId('runs-panel')).toBeVisible({ timeout: 15_000 });
  const runButton = page.getByTestId(`run-${String(runId)}`);
  await expect(runButton).toBeVisible({ timeout: 15_000 });
  await runButton.click();
  await expect(runButton).toHaveClass(/run-selected/);
}

async function launchAndApprove(page: Page): Promise<{ runId: number; alias: string }> {
  const alias = await ensureProjectWithPrefix(
    page,
    `e2e-p03-${randomUUID().slice(0, 6)}-`,
    createNonGitProject(sandbox, 1).path,
  );
  expect(alias).toBeTruthy();
  await configureProvider(page);

  const projectIdResponse = await page.request.get('/api/v1/projects', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  expect(projectIdResponse.ok()).toBeTruthy();
  const projects = (await projectIdResponse.json()) as {
    projects: { id: number; alias: string }[];
  };
  const project = projects.projects.find((p) => p.alias === alias);
  expect(project).toBeDefined();

  const settingsRes = await page.request.get('/api/v1/provider/settings', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const settingsBody = (await settingsRes.json()) as { settings: { revision: number } | null };
  const launchKey = randomUUID();
  const launch = await page.request.post(`/api/v1/projects/${String(project!.id)}/task-launches`, {
    data: {
      title: 'P03 browser run',
      goal: 'P03 browser plan',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: settingsBody.settings?.revision ?? 1,
    },
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': launchKey },
  });
  expect(launch.ok(), await launch.text()).toBeTruthy();
  const dispatch = (await launch.json()) as { data: { runId?: number; cardId?: number } };
  expect(typeof dispatch.data.runId).toBe('number');
  // MODE-02 double Start: repeating the Start with the SAME
  // idempotency key (double-click / lost response) replays the
  // original launch — 200 duplicate, same runId, one plan.
  const secondLaunch = await page.request.post(
    `/api/v1/projects/${String(project!.id)}/task-launches`,
    {
      data: {
        title: 'P03 browser run',
        goal: 'P03 browser plan',
        inQueue: true,
        startPlanning: true,
        expectedModeRevision: 1,
        expectedSettingsRevision: settingsBody.settings?.revision ?? 1,
      },
      headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': launchKey },
    },
  );
  expect(secondLaunch.status()).toBe(200);
  const secondDispatch = (await secondLaunch.json()) as {
    data: { runId?: number };
    duplicate?: boolean;
  };
  expect(secondDispatch.duplicate).toBe(true);
  expect(secondDispatch.data.runId).toBe(dispatch.data.runId);

  // Open the launched run (by id, not by shared title) and
  // approve through the UI.
  await selectRunById(page, alias, dispatch.data.runId!);
  await expect(page.getByTestId('approve-plan')).toBeVisible({ timeout: 15_000 });
  const plannerCallsBeforeApprove = fake
    .requests()
    .filter((r) => r.url === '/v1/chat/completions').length;
  await page.getByTestId('approve-plan').click();
  await expect(page.getByTestId('proceed-approved-plan')).toBeVisible({ timeout: 15_000 });
  // Manual hold: approval alone must not add provider (worker) calls.
  await page.waitForTimeout(500);
  expect(fake.requests().filter((r) => r.url === '/v1/chat/completions').length).toBe(
    plannerCallsBeforeApprove,
  );
  expect(plannerCallsBeforeApprove).toBe(1);

  // Reload before Proceed preserves the held release (handoff
  // interrupted by a reload, not lost): the Proceed control is
  // still offered and the run is still awaiting plan approval.
  await page.reload();
  await selectRunById(page, alias, dispatch.data.runId!);
  await expect(page.getByTestId('proceed-approved-plan')).toBeVisible({ timeout: 15_000 });
  return { runId: dispatch.data.runId!, alias };
}

test('Manual approval holds until UI Proceed, which releases exactly once', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { runId } = await launchAndApprove(page);
  // Proceed through the ordinary UI control after reload.
  await page.getByTestId('proceed-approved-plan').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('resume-worker-step')).toBeVisible({ timeout: 15_000 });
  // Resume through the UI: the worker materializes recorded file
  // intents from the frozen plan (src/x.ts) and submits a real
  // proposal, moving the run to Reviewing.
  await page.getByTestId('resume-worker-step').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, {
    timeout: 15_000,
  });
  void runId;
});

test('Overlapping Proceed Starts settle to a single release', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const { runId, alias } = await launchAndApprove(page);
  // Overlapping Starts: two concurrent Proceed API calls with the
  // same release identity and expected version must settle to a
  // single release (one 201, one duplicate 409/200).
  const nextActionRes = await page.request.get(`/api/v1/runs/${String(runId)}/next-action`, {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  expect(nextActionRes.ok(), await nextActionRes.text()).toBeTruthy();
  const nextActionBody = (await nextActionRes.json()) as {
    nextAction: { releaseId: number; expectedRunVersion: number };
  };
  const nextAction = nextActionBody.nextAction;
  expect(nextAction.releaseId).toBeGreaterThan(0);
  const proceedCsrf = await csrfHeader(page);
  const overlapping = await Promise.all(
    [1, 2].map(() =>
      page.request.post(`/api/v1/runs/${String(runId)}/proceed`, {
        headers: {
          [CSRF_HEADER_NAME]: proceedCsrf,
          'content-type': 'application/json',
        },
        data: {
          releaseId: nextAction.releaseId,
          expectedRunVersion: nextAction.expectedRunVersion,
        },
      }),
    ),
  );
  const statuses = overlapping.map((r) => r.status());
  expect(statuses).toContain(201);
  expect(statuses.filter((s) => s !== 201)).toHaveLength(1);
  expect([200, 409]).toContain(statuses.find((s) => s !== 201));
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  // Double-Start: the Proceed control is gone after release, so a
  // second click cannot create a second release. Reload confirms
  // the released state persists and no duplicate release appears.
  await page.reload();
  await selectRunById(page, alias, runId);
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('proceed-approved-plan')).toHaveCount(0);
  await expect(page.getByTestId('resume-worker-step')).toBeVisible({ timeout: 15_000 });
  expect(fake.requests().filter((r) => r.url === '/v1/chat/completions').length).toBe(1);
  // Reload: the resume control survives (released work is not lost).
  await page.reload();
  await selectRunById(page, alias, runId);
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('resume-worker-step')).toBeVisible({ timeout: 15_000 });
  // Resume through the UI: the worker materializes recorded file
  // intents from the frozen plan (src/x.ts) and submits a real
  // proposal, moving the run to Reviewing — no fabricated analysis.
  await page.getByTestId('resume-worker-step').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, {
    timeout: 15_000,
  });
  const proposalsRes = await page.request.get(`/api/v1/runs/${String(runId)}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  expect(proposalsRes.ok(), await proposalsRes.text()).toBeTruthy();
  const proposalsBody = (await proposalsRes.json()) as { proposals: { id: string }[] };
  expect(proposalsBody.proposals).toHaveLength(1);
  // Exactly two provider calls: one plan + one worker execution.
  expect(fake.requests().filter((r) => r.url === '/v1/chat/completions').length).toBe(2);
});

test('read-only plan proposes from service-owned evidence and reaches Reviewing', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await replaceFake(readOnlyPlanJson('P03 read-only plan'));
  await signIn(page);
  const { runId, alias } = await launchAndApprove(page);
  await page.getByTestId('proceed-approved-plan').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  await page.getByTestId('resume-worker-step').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, {
    timeout: 15_000,
  });
  // Independent of worker output: the persisted proposal carries
  // service-owned evidence for the inspected file.
  const proposalsRes = await page.request.get(`/api/v1/runs/${String(runId)}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  expect(proposalsRes.ok(), await proposalsRes.text()).toBeTruthy();
  const proposalsBody = (await proposalsRes.json()) as {
    proposals: { id: string; analysisResult?: string }[];
  };
  expect(proposalsBody.proposals).toHaveLength(1);
  const analysis = JSON.parse(proposalsBody.proposals[0]!.analysisResult ?? 'null') as {
    source: string;
    evidence: { inspectedPaths: string[]; contentOk: boolean };
  };
  expect(analysis.source).toBe('service-owned');
  expect(analysis.evidence.inspectedPaths).toEqual(['src/main.txt']);
  expect(analysis.evidence.contentOk).toBe(true);
  // Verified-review dispatch through the ordinary control: the
  // fake provider answers with plan JSON, not a review response,
  // so the dispatch must fail closed — no verified review, no
  // acceptance, run stays in Reviewing.
  const reviewRes = await page.request.post(`/api/v1/runs/${String(runId)}/review`, {
    data: {},
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(reviewRes.ok(), await reviewRes.text()).toBeTruthy();
  const reviewBody = (await reviewRes.json()) as {
    status?: string;
    applied?: boolean;
    failureCode?: string;
    invocation?: { status?: string; applied?: boolean };
  };
  expect(reviewBody.status).toBe('failed');
  expect(reviewBody.applied).toBe(false);
  expect(reviewBody.failureCode).toBeDefined();
  expect(reviewBody.invocation?.status).toBe('failed');
  // No verified review was recorded: the run never advanced past
  // Reviewing (asserted below) and the dispatch was not applied.
  await page.reload();
  await selectRunById(page, alias, runId);
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, {
    timeout: 15_000,
  });
});

test('valid independent reviewer approves a P03-produced proposal through /review', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await replaceFake(readOnlyPlanJson('P03 valid review plan'), {
    responsesBySubstring: [
      {
        substring: 'WORKER for an approved plan',
        responseText: JSON.stringify({
          schemaVersion: 1,
          summary: 'worker inspected the goal',
          analysis: 'analysis: the goal was inspected against the read scope',
        }),
      },
      {
        substring: 'READ-ONLY reviewer',
        responseText: JSON.stringify({
          schemaVersion: 1,
          outcome: 'approved',
          findings: [],
          observedCheckIds: [],
        }),
      },
    ],
  });
  await signIn(page);
  const { runId, alias } = await launchAndApprove(page);
  await page.getByTestId('proceed-approved-plan').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, { timeout: 15_000 });
  await page.getByTestId('resume-worker-step').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, { timeout: 15_000 });
  const proposalsBody = (await (
    await page.request.get(`/api/v1/runs/${String(runId)}/proposals`, {
      headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
    })
  ).json()) as { proposals: { id: string; proposalDigest: string }[] };
  expect(proposalsBody.proposals).toHaveLength(1);
  const proposalId = proposalsBody.proposals[0]!.id;
  const proposalDigest = proposalsBody.proposals[0]!.proposalDigest;
  expect(proposalDigest).toBeTruthy();
  const reviewRes = await page.request.post(`/api/v1/runs/${String(runId)}/review`, {
    data: {},
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(reviewRes.ok(), await reviewRes.text()).toBeTruthy();
  const reviewBody = (await reviewRes.json()) as {
    status?: string;
    applied?: boolean;
    invocation?: {
      id?: string;
      status?: string;
      proposalId?: string;
      proposalDigest?: string;
    };
  };
  expect(reviewBody.status).toBe('completed');
  expect(reviewBody.applied).toBe(true);
  expect(reviewBody.invocation?.status).toBe('completed');
  expect(reviewBody.invocation?.proposalId).toBe(proposalId);
  expect(reviewBody.invocation?.proposalDigest).toBe(proposalDigest);
  const detailRes = await page.request.get(
    `/api/v1/runs/${String(runId)}/proposals/${proposalId}`,
    { headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) } },
  );
  expect(detailRes.ok(), await detailRes.text()).toBeTruthy();
  const detail = (await detailRes.json()) as {
    proposal: { proposalDigest: string };
    reviews: {
      verified?: boolean;
      proposalDigest?: string;
      verifiedInvocationId?: string | null;
    }[];
    invocationId?: string;
  };
  expect(detail.proposal.proposalDigest).toBe(proposalDigest);
  const verifiedReview = detail.reviews.find((r) => r.verified === true);
  expect(verifiedReview).toBeDefined();
  expect(verifiedReview?.proposalDigest).toBe(proposalDigest);
  expect(verifiedReview?.verifiedInvocationId).toBe(reviewBody.invocation?.id);
  await page.reload();
  await selectRunById(page, alias, runId);
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Awaiting acceptance/i, {
    timeout: 15_000,
  });
});

test('read-only findings, blocking question and answer, and independent reviewer rejection', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await replaceFake(readOnlyPlanJson('P03 read-only findings plan'));
  await signIn(page);
  const { runId, alias } = await launchAndApprove(page);
  await page.getByTestId('proceed-approved-plan').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  // Ask a blocking question through the ordinary questions API.
  const detailRes = await page.request.get(`/api/v1/runs/${String(runId)}`, {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const detail = (await detailRes.json()) as {
    run: { stateVersion: number };
    planRevisions: { id: number; frozen: boolean }[];
  };
  const frozen = detail.planRevisions.find((r) => r.frozen) ?? detail.planRevisions.at(-1)!;
  const askRes = await page.request.post(`/api/v1/runs/${String(runId)}/questions`, {
    data: {
      planRevisionId: frozen.id,
      question: 'Which file should be inspected first?',
      expectedStateVersion: detail.run.stateVersion,
    },
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(askRes.ok(), await askRes.text()).toBeTruthy();
  await page.reload();
  await selectRunById(page, alias, runId);
  await expect(page.getByTestId('question-controls')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('open-question')).toContainText(
    'Which file should be inspected first?',
  );
  await expect(page.getByTestId('resume-worker-step')).toHaveCount(0);
  // Answer through the ordinary UI control.
  await page.getByTestId('run-answer').fill('src/main.txt');
  await page.getByTestId('answer-question').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Executing/i, {
    timeout: 15_000,
  });
  // Resume: the read-only proposal carries actual findings.
  await page.getByTestId('resume-worker-step').click();
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, {
    timeout: 15_000,
  });
  const proposalsRes = await page.request.get(`/api/v1/runs/${String(runId)}/proposals`, {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const proposalsBody = (await proposalsRes.json()) as {
    proposals: { analysisResult?: string }[];
  };
  const analysis = JSON.parse(proposalsBody.proposals[0]!.analysisResult ?? 'null') as {
    source: string;
    findings: { path: string; digest: string }[];
  };
  expect(analysis.source).toBe('service-owned');
  expect(analysis.findings).toHaveLength(1);
  expect(analysis.findings[0]!.path).toBe('src/main.txt');
  expect(analysis.findings[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
  // Independent reviewer action through the ordinary decision API.
  const detail2 = (await (
    await page.request.get(`/api/v1/runs/${String(runId)}`, {
      headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
    })
  ).json()) as { run: { stateVersion: number } };
  const rejectRes = await page.request.post(`/api/v1/runs/${String(runId)}/decisions`, {
    data: {
      kind: 'acceptance',
      decision: 'reject',
      expectedRunVersion: detail2.run.stateVersion,
    },
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(rejectRes.ok(), await rejectRes.text()).toBeTruthy();
  // A reject in Reviewing records the independent decision
  // without accepting the proposal (acceptance only lands in
  // awaiting_acceptance); the run stays in Reviewing.
  const afterReject = (await (
    await page.request.get(`/api/v1/runs/${String(runId)}`, {
      headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
    })
  ).json()) as { run: { state: string }; decisions: { kind: string; decision: string }[] };
  expect(afterReject.run.state).toBe('reviewing');
  expect(afterReject.decisions).toContainEqual(
    expect.objectContaining({ kind: 'acceptance', decision: 'reject' }),
  );
  await page.reload();
  await selectRunById(page, alias, runId);
  await expect(page.getByTestId('run-detail-state')).toHaveText(/Reviewing/i, {
    timeout: 15_000,
  });
});

test('question plan is presented as an ordinary plan step, not auto-executed', async ({ page }) => {
  test.setTimeout(90_000);
  await replaceFake(questionPlanJson('P03 question plan'));
  await signIn(page);
  const alias = await ensureProjectWithPrefix(
    page,
    `e2e-p03-${randomUUID().slice(0, 6)}-`,
    createNonGitProject(sandbox, 1).path,
  );
  await configureProvider(page);
  const projectIdResponse = await page.request.get('/api/v1/projects', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const projects = (await projectIdResponse.json()) as {
    projects: { id: number; alias: string }[];
  };
  const project = projects.projects.find((p) => p.alias === alias)!;
  const settingsRes = await page.request.get('/api/v1/provider/settings', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const settingsBody = (await settingsRes.json()) as { settings: { revision: number } | null };
  const launch = await page.request.post(`/api/v1/projects/${String(project.id)}/task-launches`, {
    data: {
      title: 'P03 browser run',
      goal: 'P03 question plan',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: settingsBody.settings?.revision ?? 1,
    },
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(launch.ok(), await launch.text()).toBeTruthy();
  const dispatch = (await launch.json()) as { data: { runId?: number } };
  await selectRunById(page, alias, dispatch.data.runId!);
  // The question step is presented read-only for operator
  // decision; it does not auto-ask or auto-execute.
  await expect(page.getByTestId('plan-step-0')).toContainText(/question/i, {
    timeout: 15_000,
  });
  await expect(page.getByTestId('question-controls')).toHaveCount(0);
  await expect(page.getByTestId('approve-plan')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('approve-plan').click();
  await expect(page.getByTestId('proceed-approved-plan')).toBeVisible({ timeout: 15_000 });
});

test('denial through reject-plan holds the release until a later approval', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const alias = await ensureProjectWithPrefix(
    page,
    `e2e-p03-${randomUUID().slice(0, 6)}-`,
    createNonGitProject(sandbox, 1).path,
  );
  await configureProvider(page);
  const projectIdResponse = await page.request.get('/api/v1/projects', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const projects = (await projectIdResponse.json()) as {
    projects: { id: number; alias: string }[];
  };
  const project = projects.projects.find((p) => p.alias === alias)!;
  const settingsRes = await page.request.get('/api/v1/provider/settings', {
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page) },
  });
  const settingsBody = (await settingsRes.json()) as { settings: { revision: number } | null };
  const launch = await page.request.post(`/api/v1/projects/${String(project.id)}/task-launches`, {
    data: {
      title: 'P03 browser run',
      goal: 'P03 denial plan',
      inQueue: true,
      startPlanning: true,
      expectedModeRevision: 1,
      expectedSettingsRevision: settingsBody.settings?.revision ?? 1,
    },
    headers: { [CSRF_HEADER_NAME]: await csrfHeader(page), 'idempotency-key': randomUUID() },
  });
  expect(launch.ok(), await launch.text()).toBeTruthy();
  const dispatch = (await launch.json()) as { data: { runId?: number } };
  await selectRunById(page, alias, dispatch.data.runId!);
  await expect(page.getByTestId('reject-plan')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('reject-plan').click();
  await expect(page.getByTestId('proceed-approved-plan')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('run-detail-state')).not.toHaveText(/Executing/i);
  // Rejection returns the run to planning; drive the ordinary
  // Replan control, then approve the new revision.
  await expect(page.getByTestId('start-planning')).toBeEnabled({ timeout: 15_000 });
  await page.getByTestId('start-planning').click();
  await expect(async () => {
    expect(await page.getByTestId('approve-plan').count()).toBe(1);
    expect(await page.getByTestId('approve-plan').isEnabled()).toBe(true);
  }).toPass({ timeout: 45_000 });
  await page.getByTestId('approve-plan').click();
  await expect(page.getByTestId('proceed-approved-plan')).toBeVisible({ timeout: 15_000 });
});
