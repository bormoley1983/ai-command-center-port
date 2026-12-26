/**
 * M1-A04 / M1-6 remediation: upgrade a *populated* M0 fixture (schema
 * v6, runs — the last version whose event writes predate the F6
 * team-execution migrations) through runMigrations(allMigrations),
 * then use the board multi-area during an active attempt, restart,
 * and verify history, decision identity, lifecycle and cursor
 * continuity.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createSandbox, type Sandbox } from '../fixtures/harness.js';
import { createCard, getCard, updateCard } from '../../src/server/board/cards.js';
import { listAttempts, startAttempt } from '../../src/server/board/attempts.js';
import { readEvents } from '../../src/server/board/events.js';
import { registerProject, type ProjectRecord } from '../../src/server/workspace/registration.js';

let sandbox: Sandbox;
let app: AppDatabase;
let dbPath: string;
let project: ProjectRecord;

const FIXED = new Date('2026-06-01T12:00:00.000Z');
const deps = { actor: 'tester', now: (): Date => FIXED };

beforeEach(() => {
  sandbox = createSandbox('m1-6-a04-');
  dbPath = join(sandbox.root, 'test.sqlite');
  app = openDatabase({ path: dbPath });
  // Populate as an M0 database: only migrations up to v6 (runs).
  runMigrations(
    app,
    allMigrations.filter((m) => m.version <= 6),
  );
  const projDir = join(sandbox.root, 'proj');
  mkdirSync(projDir, { recursive: true });
  const privateDir = join(sandbox.root, 'private-data');
  mkdirSync(privateDir, { recursive: true });
  project = registerProject(
    app,
    { path: projDir, alias: 'Upgrade Fixture' },
    { privateDataDir: privateDir, now: (): Date => FIXED, actor: 'tester' },
  );
});

afterEach(() => {
  app.close();
  sandbox.cleanup();
});

describe('M1-A04 populated M0 upgrade', () => {
  it('upgrades populated fixture, adds areas, moves a card during a running attempt, survives restart', () => {
    const first = createCard(app, { projectId: project.id, title: 'First card' }, deps);
    const second = createCard(
      app,
      { projectId: project.id, title: 'Backend card', area: 'backend' },
      deps,
    );
    const attempt = startAttempt(app, first.id, deps);
    // Seed an in-flight decision (a run + pending decision) at fixture
    // time, so its identity can be verified after upgrade and restart.
    app
      .statement(
        'INSERT INTO runs (id, card_id, project_id, goal, state, state_version, created_at, updated_at) ' +
          "VALUES (1, ?, ?, 'fixture goal', 'running', 1, ?, ?)",
      )
      .run(first.id, project.id, FIXED.toISOString(), FIXED.toISOString());
    app
      .statement(
        'INSERT INTO run_decisions (id, run_id, actor, kind, decision, expected_run_version, created_at, outcome) ' +
          "VALUES ('decision-fixture-1', 1, 'tester', 'command', 'pending', 1, ?, 'pending')",
      )
      .run(FIXED.toISOString());
    const eventsBefore = readEvents(app, { afterSeq: 0 });
    const lastSeqBefore = eventsBefore.events.at(-1)!.seq;
    const preUpgradeSnapshot = eventsBefore.events; // full records, incl. payload

    // Upgrade: apply the full registry over the populated v4 database.
    runMigrations(app, allMigrations);
    const applied = app
      .statement<{ c: number }>('SELECT COUNT(*) AS c FROM schema_migrations')
      .get()!.c;
    expect(applied).toBe(allMigrations.length);

    // Multi-area use during the still-active attempt.
    const third = createCard(
      app,
      { projectId: project.id, title: 'Frontend card', area: 'frontend' },
      deps,
    );
    expect(third.area).toBe('frontend');
    const moved = updateCard(
      app,
      first.id,
      { status: 'in_progress', expectedRevision: first.revision },
      deps,
    );
    expect(moved.status).toBe('in_progress');
    expect(moved.revision).toBe(first.revision + 1);

    // Restart: close and reopen the same file.
    app.close();
    app = openDatabase({ path: dbPath });
    runMigrations(app, allMigrations);

    const reloaded = getCard(app, first.id);
    expect(reloaded).toBeDefined();
    expect(reloaded!.status).toBe('in_progress');
    expect(reloaded!.revision).toBe(first.revision + 1);
    expect(getCard(app, second.id)!.area).toBe('backend');

    const attempts = listAttempts(app, first.id);
    expect(attempts.map((a) => a.id)).toContain(attempt.id);
    expect(attempts.find((a) => a.id === attempt.id)!.status).toBe('running');

    // History + cursor continuity: the pre-upgrade event prefix is
    // byte-identical (full records, incl. payload), and a cursor read
    // from the saved pre-upgrade cursor yields exactly the suffix.
    const all = readEvents(app, { afterSeq: 0 });
    expect(all.events.slice(0, preUpgradeSnapshot.length)).toEqual(preUpgradeSnapshot);
    const suffix = readEvents(app, { afterSeq: lastSeqBefore }).events;
    // The cursor read returns exactly the post-upgrade suffix, and the
    // two views of history agree event-for-event.
    expect(suffix).toEqual(all.events.slice(preUpgradeSnapshot.length));
    expect(suffix[0]!.type).toBe('card.created');
    expect(suffix.map((e) => e.type)).toContain('card.updated');
    // In-flight decision identity survives upgrade and restart:
    // id, kind, decision value and expected run version all intact.
    const decision = app
      .statement<{
        id: string;
        run_id: number;
        kind: string;
        decision: string;
        expected_run_version: number;
        outcome: string;
      }>(
        'SELECT id, run_id, kind, decision, expected_run_version, outcome ' +
          "FROM run_decisions WHERE id = 'decision-fixture-1'",
      )
      .get();
    expect(decision).toEqual({
      id: 'decision-fixture-1',
      run_id: 1,
      kind: 'command',
      decision: 'pending',
      expected_run_version: 1,
      outcome: 'pending',
    });
    const seqs = all.events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    // Attempt identity: the running attempt keeps its id across the upgrade.
    expect(attempts.find((a) => a.id === attempt.id)!.cardId).toBe(first.id);
  });
});
