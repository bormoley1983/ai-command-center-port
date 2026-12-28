import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { parseWorkerOutput, executeWorkerStep } from '../../src/server/launch/worker-execution.js';
import { saveProviderSettings } from '../../src/server/provider/settings.js';
import { applyDecision } from '../../src/server/runs/planner.js';

let app: AppDatabase;
beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
});
afterEach(() => app.close());

const FROZEN = [{ operation: 'edit' as const, path: 'src/a.ts' }];
const EVIDENCE = {
  source: 'service-owned' as const,
  observedAt: '2026-12-26T00:00:00.000Z',
  inspectedPaths: ['src/a.ts'],
  stepDigests: ['a'.repeat(64)],
  contentDigests: ['b'.repeat(64)],
  findings: [{ path: 'src/a.ts', digest: 'b'.repeat(64) }],
  contentOk: true,
};

describe('parseWorkerOutput', () => {
  it('accepts goal-specific write output matching the frozen plan', () => {
    const out = parseWorkerOutput(
      JSON.stringify({ schemaVersion: 1, summary: 'edited', changes: FROZEN }),
      FROZEN,
      EVIDENCE,
      1,
    );
    expect(out.changes).toEqual(FROZEN);
  });
  it('refuses malformed envelopes and empty fields', () => {
    expect(() => parseWorkerOutput('[]', [], EVIDENCE, 1)).toThrow(/malformed/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 2, summary: 'x', analysis: 'a' }),
        [],
        EVIDENCE,
        1,
      ),
    ).toThrow(/malformed/);
    expect(() =>
      parseWorkerOutput(JSON.stringify({ schemaVersion: 1, summary: '  ' }), [], EVIDENCE, 1),
    ).toThrow(/malformed/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', analysis: '' }),
        [],
        EVIDENCE,
        1,
      ),
    ).toThrow(/empty analysis/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', analysis: 'a', findings: 'nope' }),
        [],
        EVIDENCE,
        1,
      ),
    ).toThrow(/malformed findings/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', changes: [{ operation: 'edit' }] }),
        FROZEN,
        EVIDENCE,
        1,
      ),
    ).toThrow(/malformed changes/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', changes: [] }),
        FROZEN,
        EVIDENCE,
        1,
      ),
    ).toThrow(/does not exactly match the frozen plan change set/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({
          schemaVersion: 1,
          summary: 'x',
          analysis: 'a',
          changes: [{ operation: 'edit', path: 'src/a.ts', destination: 42 }],
        }),
        FROZEN,
        EVIDENCE,
        1,
      ),
    ).toThrow(/malformed changes/);
  });

  it('requires the complete frozen change set: omitted or duplicate-masked changes refused, reordered accepted', () => {
    const two = [FROZEN[0]!, { operation: 'create' as const, path: 'src/b.ts' }];
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', changes: [FROZEN[0]] }),
        two,
        EVIDENCE,
        1,
      ),
    ).toThrow(/does not exactly match/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', changes: [FROZEN[0], FROZEN[0]] }),
        two,
        EVIDENCE,
        1,
      ),
    ).toThrow(/does not exactly match/);
    expect(
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', changes: [two[1], two[0]] }),
        two,
        EVIDENCE,
        1,
      ),
    ).toEqual({ summary: 'x', changes: [two[1], two[0]] });
  });

  it('accepts move changes with a destination and rejects non-string destinations', () => {
    const move = [{ operation: 'move' as const, path: 'src/a.ts', destination: 'src/b.ts' }];
    expect(
      parseWorkerOutput(
        JSON.stringify({ schemaVersion: 1, summary: 'x', changes: move }),
        move,
        EVIDENCE,
        1,
      ).changes,
    ).toEqual(move);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({
          schemaVersion: 1,
          summary: 'x',
          changes: [{ operation: 'move', path: 'src/a.ts', destination: 7 }],
        }),
        move,
        EVIDENCE,
        1,
      ),
    ).toThrow(/malformed changes/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({
          schemaVersion: 1,
          summary: 'x',
          analysis: 'a',
          findings: [{ path: 'src/nope.ts', digest: 'b'.repeat(64) }],
        }),
        [],
        EVIDENCE,
        1,
      ),
    ).toThrow(/outside the inspected evidence/);
  });

  it('rejects unknown change operations', () => {
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({
          schemaVersion: 1,
          summary: 'x',
          changes: [{ operation: 'rename', path: 'src/a.ts' }],
        }),
        FROZEN,
        EVIDENCE,
        1,
      ),
    ).toThrow(/malformed changes/);
  });

  it('refuses invented changes, hash-only findings, and missing analysis', () => {
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({
          schemaVersion: 1,
          summary: 'x',
          changes: [{ operation: 'delete', path: 'src/a.ts' }],
        }),
        FROZEN,
        EVIDENCE,
        1,
      ),
    ).toThrow(/does not exactly match the frozen plan change set/);
    expect(() =>
      parseWorkerOutput(
        JSON.stringify({
          schemaVersion: 1,
          summary: 'x',
          analysis: 'a',
          findings: [{ path: 'src/a.ts', digest: 'c'.repeat(64) }],
        }),
        [],
        EVIDENCE,
        1,
      ),
    ).toThrow(/outside the inspected evidence/);
    expect(() =>
      parseWorkerOutput(JSON.stringify({ schemaVersion: 1, summary: 'x' }), [], EVIDENCE, 1),
    ).toThrow(/no analysis/);
    expect(() => parseWorkerOutput('not json', FROZEN, EVIDENCE, 1)).toThrow(/not valid JSON/);
  });
});

describe('executeWorkerStep', () => {
  it('fails closed without a configured provider', async () => {
    await expect(
      executeWorkerStep(
        app,
        1,
        { releaseId: 1, stepId: 's', serviceEvidence: EVIDENCE },
        { actor: 't' },
      ),
    ).rejects.toThrow(/no frozen plan revision/);
  });

  function seedFrozen(steps: unknown[]): void {
    const now = '2026-12-26T00:00:00.000Z';
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision, launch_mode, launch_mode_revision) VALUES ('P','/tmp/p',1,?,1,'manual',1)",
      )
      .run(now);
    app
      .statement(
        "INSERT INTO cards (project_id, title, status, revision, created_at, updated_at) VALUES (1,'T','todo',1,?,?)",
      )
      .run(now, now);
    app
      .statement(
        "INSERT INTO runs (card_id, project_id, goal, state, state_version, created_at, updated_at) VALUES (1,1,'g','awaiting_plan_approval',3,?,?)",
      )
      .run(now, now);
    app
      .statement(
        `INSERT INTO plan_revisions (run_id, revision, schema_version, goal, steps_json, role_assignments_json, read_scope_json, commands_json, created_at) VALUES (1,1,1,'g',?,?,'["src/a.ts"]','[]',?)`,
      )
      .run(JSON.stringify(steps), '{}', now);
    applyDecision(
      app,
      { runId: 1, kind: 'plan', decision: 'approve', expectedRunVersion: 3, targetPlanRevision: 1 },
      { actor: 'owner' },
    );
  }

  function seedSettings(): void {
    saveProviderSettings(
      app,
      {
        endpoint: 'http://127.0.0.1:1',
        defaultModel: 'fake-local',
        models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
        roleOverrides: {},
        reviewerAlternatives: [],
      },
      0,
    );
  }

  function workerFetch(payload: unknown): never {
    return (async () =>
      new Response(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          created: 0,
          model: 'fake-local',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: typeof payload === 'string' ? payload : JSON.stringify(payload),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as never;
  }

  const READ_STEP = [
    {
      kind: 'read',
      changes: [],
      dependencies: [],
      checkResources: [],
      checkFiles: [],
      checks: 'x',
      reason: 'r',
    },
  ];
  const WRITE_STEP = [
    {
      kind: 'files',
      changes: [{ operation: 'edit', path: 'src/a.ts' }],
      dependencies: [],
      checkResources: [],
      checkFiles: [],
      checks: 'x',
      reason: 'r',
    },
  ];

  describe('executeWorkerStep (real call)', () => {
    it('returns goal-specific analysis from the worker role', async () => {
      seedFrozen(READ_STEP);
      seedSettings();
      const out = await executeWorkerStep(
        app,
        1,
        { releaseId: 1, stepId: 's', serviceEvidence: EVIDENCE },
        {
          actor: 't',
          providerDeps: {
            fetchImpl: workerFetch({
              schemaVersion: 1,
              summary: 'done',
              analysis: 'goal inspected',
            }),
          },
        },
      );
      expect(out.analysis).toBe('goal inspected');
    });
    it('returns frozen-plan changes for a write plan', async () => {
      seedFrozen(WRITE_STEP);
      seedSettings();
      const out = await executeWorkerStep(
        app,
        1,
        { releaseId: 1, stepId: 's', serviceEvidence: EVIDENCE },
        {
          actor: 't',
          providerDeps: {
            fetchImpl: workerFetch({
              schemaVersion: 1,
              summary: 'done',
              changes: [{ operation: 'edit', path: 'src/a.ts' }],
            }),
          },
        },
      );
      expect(out.changes).toEqual([{ operation: 'edit', path: 'src/a.ts' }]);
    });
    it('fails closed without configured provider and on provider failure', async () => {
      seedFrozen(READ_STEP);
      await expect(
        executeWorkerStep(app, 1, { releaseId: 1, stepId: 's' }, { actor: 't' }),
      ).rejects.toThrow(/no configured provider/);
      seedSettings();
      await expect(
        executeWorkerStep(
          app,
          1,
          { releaseId: 1, stepId: 's' },
          {
            actor: 't',
            providerDeps: {
              fetchImpl: (async () => new Response('boom', { status: 500 })) as never,
            },
          },
        ),
      ).rejects.toThrow(/worker execution for run 1 failed/);
    });
    it('proceeds when the frozen request carries no settingsRevision and stringifies non-Error provider failures', async () => {
      seedFrozen(READ_STEP);
      seedSettings();
      seedFrozenLaunch({ localOnly: false, workerModel: 'fake-local' });
      const out = await executeWorkerStep(
        app,
        1,
        { releaseId: 1, stepId: 's', serviceEvidence: EVIDENCE },
        {
          actor: 't',
          providerDeps: {
            fetchImpl: workerFetch({ schemaVersion: 1, summary: 'done', analysis: 'ok' }),
          },
        },
      );
      expect(out.analysis).toBe('ok');
      await expect(
        executeWorkerStep(
          app,
          1,
          { releaseId: 1, stepId: 's' },
          {
            actor: 't',
            providerDeps: {
              fetchImpl: (async () => {
                throw 'plain string failure';
              }) as never,
            },
          },
        ),
      ).rejects.toThrow(/plain string failure/);
    });

    it('fails closed without providerDeps (default fetch to unconfigured endpoint)', async () => {
      seedFrozen(READ_STEP);
      seedSettings();
      await expect(
        executeWorkerStep(app, 1, { releaseId: 1, stepId: 's' }, { actor: 't' }),
      ).rejects.toThrow(/worker execution for run 1 failed/);
    });

    it('refuses malformed worker output end to end', async () => {
      seedFrozen(READ_STEP);
      seedSettings();
      await expect(
        executeWorkerStep(
          app,
          1,
          { releaseId: 1, stepId: 's' },
          { actor: 't', providerDeps: { fetchImpl: workerFetch('not json') } },
        ),
      ).rejects.toThrow(/not valid JSON/);
    });
  });

  function seedFrozenLaunch(frozen: Record<string, unknown>): void {
    app
      .statement(
        "INSERT INTO task_launches (id, receipt_id, idempotency_key, project_id, card_id, run_id, goal, mode, mode_revision, settings_summary_json, frozen_request_json, placement_only, created_at) VALUES (1,'r1','k1',1,1,1,'g','manual',1,'{}',?,0,'2026-12-26T00:00:00.000Z')",
      )
      .run(JSON.stringify(frozen));
  }

  describe('executeWorkerStep authorized route (review c4d8f1a2 finding 1)', () => {
    it('holds with zero fetches when provider settings changed after launch', async () => {
      seedFrozen(READ_STEP);
      seedSettings();
      seedFrozenLaunch({ settingsRevision: 1, localOnly: false, workerModel: 'fake-local' });
      let fetches = 0;
      const fetchImpl = (async () => {
        fetches += 1;
        return new Response('{}', { status: 200 });
      }) as never;
      // Bump settings revision (a post-approval settings change).
      saveProviderSettings(
        app,
        {
          endpoint: 'http://127.0.0.1:1',
          defaultModel: 'fake-local',
          models: [{ alias: 'fake-local', classification: 'local', operatorConfirmedLocal: true }],
          roleOverrides: {},
          reviewerAlternatives: [],
        },
        1,
      );
      await expect(
        executeWorkerStep(
          app,
          1,
          { releaseId: 1, stepId: 's' },
          { actor: 't', providerDeps: { fetchImpl } },
        ),
      ).rejects.toThrow(/provider settings changed after launch/);
      expect(fetches).toBe(0);
    });

    it('refuses a local-only launch whose worker route is remote, before any fetch', async () => {
      seedFrozen(READ_STEP);
      // Settings at revision 1 matching the frozen request, but the
      // worker route is an unconfirmed remote model.
      saveProviderSettings(
        app,
        {
          endpoint: 'https://remote.example/v1',
          defaultModel: 'remote-worker',
          models: [
            { alias: 'remote-worker', classification: 'cloud', operatorConfirmedLocal: false },
          ],
          roleOverrides: { worker: 'remote-worker' },
          reviewerAlternatives: [],
        },
        0,
      );
      seedFrozenLaunch({ settingsRevision: 1, localOnly: true, workerModel: 'fake-local' });
      let fetches = 0;
      const fetchImpl = (async () => {
        fetches += 1;
        return new Response('{}', { status: 200 });
      }) as never;
      await expect(
        executeWorkerStep(
          app,
          1,
          { releaseId: 1, stepId: 's' },
          { actor: 't', providerDeps: { fetchImpl } },
        ),
      ).rejects.toThrow(/worker execution for run 1 failed|local-only/);
      expect(fetches).toBe(0);
    });
  });
});
