/**
 * F4.1 workspace foundation integration tests: project reservations,
 * named verification resources and durable operations.
 *
 * Covers the store contracts (src/server/workspace/reservations.ts +
 * operations.ts):
 * - ONE held reservation per project (writes serialize per project);
 *   a second run conflicts (typed 409), the same run re-acquires
 *   idempotently; run/project validation (404/400).
 * - Release on terminal state (idempotent; cascades to resources).
 * - Verification resources nested under a reservation: conflicts across
 *   reservations (409), idempotent within one, project-scoped (a
 *   different project may hold the same name), dedup/trim/empty rules.
 * - Startup reconciliation: held owners become stale (reservations +
 *   resources), released/stale untouched; restart persistence.
 * - Durable operations: intent persisted BEFORE mutation; the
 *   intent -> started -> completed|failed marker flow with typed 400s
 *   on illegal transitions; authorized-input + owner-evidence identity
 *   validation; per-path before/after identities with the spec's
 *   per-path states; duplicate/empty path refusal.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openDatabase, type AppDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import { createRun, savePlanRevision } from '../../src/server/runs/store.js';
import type { PlanRevisionInput } from '../../src/server/runs/plan-schema.js';
import {
  acquireReservation,
  acquireResources,
  getReservation,
  isProcessAlive,
  listHeldReservations,
  listResources,
  reconcileReservationOwnership,
  reconcileStaleReservations,
  releaseReservation,
  releaseResources,
} from '../../src/server/workspace/reservations.js';
import {
  getOperation,
  listOperations,
  listOperationPaths,
  markOperationCompleted,
  markOperationFailed,
  markOperationStarted,
  recordOperationIntent,
  recordOperationPaths,
  updateOperationPath,
} from '../../src/server/workspace/operations.js';
import type { WorkspaceError } from '../../src/server/workspace/errors.js';

let app: AppDatabase;
let sandboxRoot: string;
let projectId: number;
let cardId: number;
let secondProjectId: number;

const DEPS = { now: (): Date => new Date('2026-12-07T12:00:00.000Z'), actor: 'owner' };

// F4 review #9: a token standing in for a DEAD predecessor process. The
// liveness predicate is injected wherever a genuinely dead owner is
// needed (a real dead PID cannot be guaranteed on every platform).
const DEAD_OWNER_PID = 424242;

function insertProject(alias: string): number {
  return Number(
    app
      .statement(
        "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES (?, ?, 0, '2026-12-06T00:00:00.000Z', 1)",
      )
      .run(alias, join(sandboxRoot, alias)).lastInsertRowid,
  );
}

function insertCard(project: number): number {
  return Number(
    app
      .statement(
        "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
      )
      .run(project).lastInsertRowid,
  );
}

function newRun(project: number, card: number, goal = 'feature'): number {
  return createRun(app, { cardId: card, projectId: project, goal }, DEPS).id;
}

function validPlan(): PlanRevisionInput {
  return {
    goal: 'feature',
    steps: [
      {
        kind: 'files',
        changes: [{ operation: 'create', path: 'src/feature.ts' }],
        dependencies: [],
        checkResources: ['db'],
        checkFiles: [],
        checks: 'tests pass',
        reason: 'implements the feature',
      },
    ],
    roleAssignments: { coordinator: 'local', worker: 'local', reviewer: 'local' },
    readScope: ['src/'],
    commands: [],
  };
}

function expectStatus(fn: () => unknown, statusCode: number, part?: string): void {
  try {
    fn();
    expect.unreachable('expected a throw');
  } catch (error) {
    expect((error as WorkspaceError).statusCode).toBe(statusCode);
    if (part !== undefined) {
      expect((error as Error).message).toContain(part);
    }
  }
}

beforeEach(() => {
  app = openDatabase({ path: ':memory:' });
  runMigrations(app, allMigrations);
  sandboxRoot = mkdtempSync(join(tmpdir(), 'acc-workspace-'));
  projectId = insertProject('alpha');
  cardId = insertCard(projectId);
  secondProjectId = insertProject('beta');
});

afterEach(() => {
  app.close();
  rmSync(sandboxRoot, { recursive: true, force: true });
});

describe('project reservations', () => {
  it('acquires a held reservation with the canonical root as ownership evidence', () => {
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    expect(reservation.projectId).toBe(projectId);
    expect(reservation.runId).toBe(runId);
    expect(reservation.rootPath).toBe(join(sandboxRoot, 'alpha'));
    expect(reservation.state).toBe('held');
    expect(reservation.acquiredAt).toBe('2026-12-07T12:00:00.000Z');
    expect(reservation.releasedAt).toBeNull();
    expect(reservation.releaseReason).toBeNull();
    // F4 review #9: ownership evidence — the acquiring process is the
    // recorded owner (production default; tests may inject a token).
    expect(reservation.ownerPid).toBe(process.pid);
    expect(listHeldReservations(app)).toHaveLength(1);
  });

  it('404s an unknown run and 400s a project mismatch or unknown project', () => {
    expectStatus(() => acquireReservation(app, { projectId, runId: 999 }, DEPS), 404);
    const runId = newRun(projectId, cardId);
    expectStatus(
      () => acquireReservation(app, { projectId: secondProjectId, runId }, DEPS),
      400,
      'belongs to project',
    );
    expectStatus(
      () => acquireReservation(app, { projectId: 999, runId }, DEPS),
      400,
      // The run exists but the project does not: the run's project
      // mismatch fires first (400), never a raw FK error.
      'belongs to project',
    );
  });

  it('conflicts when ANOTHER run holds the project reservation (409)', () => {
    const runA = newRun(projectId, cardId);
    const runB = newRun(projectId, insertCard(projectId));
    acquireReservation(app, { projectId, runId: runA }, DEPS);
    expectStatus(
      () => acquireReservation(app, { projectId, runId: runB }, DEPS),
      409,
      `run ${String(runA)}`,
    );
    // The holder is untouched.
    expect(listHeldReservations(app)).toHaveLength(1);
  });

  it('re-acquires idempotently for the SAME run (retries preserve prior outcomes)', () => {
    const runId = newRun(projectId, cardId);
    const first = acquireReservation(app, { projectId, runId }, DEPS);
    const again = acquireReservation(app, { projectId, runId }, DEPS);
    expect(again.id).toBe(first.id);
    expect(again.acquiredAt).toBe(first.acquiredAt);
    expect(listHeldReservations(app)).toHaveLength(1);
  });

  it('refuses re-acquisition by a DIFFERENT service instance for the same run (F4 review #8)', () => {
    const runId = newRun(projectId, cardId);
    // Service instance A (pid 111) acquires the run's hold.
    const held = acquireReservation(app, { projectId, runId }, { now: DEPS.now, pid: 111 });
    expect(held.ownerPid).toBe(111);
    // Service instance B (pid 222) re-acquiring the SAME run: REFUSED —
    // a second service must not silently reuse a live reservation; the
    // ownership transfer requires the explicit reconciliation step.
    expectStatus(
      () => acquireReservation(app, { projectId, runId }, { now: DEPS.now, pid: 222 }),
      409,
      'explicit reconciliation',
    );
    // The SAME instance (A) re-acquiring: idempotent (retries preserved).
    const again = acquireReservation(app, { projectId, runId }, { now: DEPS.now, pid: 111 });
    expect(again.id).toBe(held.id);
    expect(listHeldReservations(app)).toHaveLength(1);
  });

  it('refuses to re-acquire a legacy reservation whose owner is unknown', () => {
    const runId = newRun(projectId, cardId);
    const held = acquireReservation(app, { projectId, runId }, DEPS);
    app.statement('UPDATE reservations SET owner_pid = NULL WHERE id = ?').run(held.id);

    expectStatus(
      () => acquireReservation(app, { projectId, runId }, DEPS),
      409,
      'an unknown (pre-v9) owner',
    );
    expect(listHeldReservations(app)).toMatchObject([{ id: held.id, ownerPid: null }]);
  });

  it('reconcileReservationOwnership: the explicit transfer step moves ownership (F4 review #8)', () => {
    const runId = newRun(projectId, cardId);
    const held = acquireReservation(app, { projectId, runId }, { now: DEPS.now, pid: 111 });
    // The deliberate handoff: ownership moves to the new owner process.
    const transferred = reconcileReservationOwnership(app, held.id, { newOwnerPid: 222 });
    expect(transferred.ownerPid).toBe(222);
    // Now instance B (222) re-acquires idempotently; A (111) is refused.
    expect(acquireReservation(app, { projectId, runId }, { now: DEPS.now, pid: 222 }).id).toBe(
      held.id,
    );
    expectStatus(
      () => acquireReservation(app, { projectId, runId }, { now: DEPS.now, pid: 111 }),
      409,
    );
    // Reconciling a RELEASED reservation is refused (400).
    releaseReservation(app, held.id, 'terminal', DEPS);
    expectStatus(
      () => reconcileReservationOwnership(app, held.id, { newOwnerPid: 333 }),
      400,
      'HELD',
    );
  });

  it('releases (idempotently) and 404s unknown reservations', () => {
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    const released = releaseReservation(app, reservation.id, 'run reached a terminal state', DEPS);
    expect(released.state).toBe('released');
    expect(released.releasedAt).toBe('2026-12-07T12:00:00.000Z');
    expect(released.releaseReason).toBe('run reached a terminal state');
    // Idempotent: a second release returns the current record.
    const twice = releaseReservation(app, reservation.id, 'again', DEPS);
    expect(twice.state).toBe('released');
    expect(twice.releaseReason).toBe('run reached a terminal state');
    expect(listHeldReservations(app)).toHaveLength(0);
    // After release, ANOTHER run can acquire.
    const runB = newRun(projectId, insertCard(projectId));
    expect(acquireReservation(app, { projectId, runId: runB }, DEPS).state).toBe('held');
    expectStatus(() => releaseReservation(app, 999, 'x', DEPS), 404);
    expectStatus(() => getReservation(app, 999), 404);
  });

  it('uses the real clock when no deps are provided', () => {
    // Production callers pass no clock — the fallback path must work
    // (and produce a valid ISO timestamp).
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId });
    expect(reservation.state).toBe('held');
    expect(Number.isNaN(Date.parse(reservation.acquiredAt))).toBe(false);

    const held = acquireResources(app, { reservationId: reservation.id, names: ['db'] });
    expect(held).toHaveLength(1);
    expect(Number.isNaN(Date.parse(held[0]!.acquiredAt))).toBe(false);
    expect(releaseResources(app, reservation.id)).toBe(1);

    const released = releaseReservation(app, reservation.id, 'terminal');
    expect(released.state).toBe('released');
    expect(Number.isNaN(Date.parse(released.releasedAt!))).toBe(false);
  });
});

describe('verification resources', () => {
  it('holds named resources under a held reservation', () => {
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    const held = acquireResources(
      app,
      { reservationId: reservation.id, names: ['db', ' port-5432 '] },
      DEPS,
    );
    expect(held.map((resource) => resource.name)).toEqual(['db', 'port-5432']);
    expect(held.every((resource) => resource.state === 'held')).toBe(true);
    expect(held.every((resource) => resource.reservationId === reservation.id)).toBe(true);
    expect(listResources(app, reservation.id)).toHaveLength(2);
  });

  it('validates the reservation (404 unknown, 400 released or foreign project)', () => {
    expectStatus(() => acquireResources(app, { reservationId: 999, names: ['db'] }, DEPS), 404);
    const runA = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId: runA }, DEPS);
    releaseReservation(app, reservation.id, 'done', DEPS);
    expectStatus(
      () => acquireResources(app, { reservationId: reservation.id, names: ['db'] }, DEPS),
      400,
      'held reservation',
    );
  });

  it('is idempotent within one reservation and project-scoped across projects', () => {
    const runA = newRun(projectId, cardId);
    const reservationA = acquireReservation(app, { projectId, runId: runA }, DEPS);
    acquireResources(app, { reservationId: reservationA.id, names: ['db'] }, DEPS);
    // The same run re-acquiring its own resource: idempotent.
    const again = acquireResources(app, { reservationId: reservationA.id, names: ['db'] }, DEPS);
    expect(again).toHaveLength(1);
    // Resources are PROJECT-scoped: a different project holds the same
    // name concurrently (separate originals).
    const runB = newRun(secondProjectId, insertCard(secondProjectId));
    const reservationB = acquireReservation(app, { projectId: secondProjectId, runId: runB }, DEPS);
    expect(
      acquireResources(app, { reservationId: reservationB.id, names: ['db'] }, DEPS),
    ).toHaveLength(1);
    expect(listResources(app, reservationB.id)).toHaveLength(1);
  });

  it('guards cross-reservation resource conflicts (defense in depth, 409)', () => {
    // The one-held-reservation-per-project invariant makes a held
    // resource of the same project unreachable under a DIFFERENT
    // reservation through the public API — the store still guards the
    // conflict (a manual DB edit could break the invariant). Simulate:
    // release the reservation WITHOUT cascading its resources.
    const runA = newRun(projectId, cardId);
    const reservationA = acquireReservation(app, { projectId, runId: runA }, DEPS);
    acquireResources(app, { reservationId: reservationA.id, names: ['db'] }, DEPS);
    app.statement("UPDATE reservations SET state = 'released' WHERE id = ?").run(reservationA.id);

    // The project is acquirable again (A is released) — but the stale
    // 'db' hold still blocks the same name (typed 409).
    const runB = newRun(projectId, insertCard(projectId));
    const reservationB = acquireReservation(app, { projectId, runId: runB }, DEPS);
    expectStatus(
      () => acquireResources(app, { reservationId: reservationB.id, names: ['db'] }, DEPS),
      409,
      'db',
    );
  });

  it('refuses empty name lists and deduplicates within one call', () => {
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    expectStatus(
      () => acquireResources(app, { reservationId: reservation.id, names: [] }, DEPS),
      400,
    );
    expectStatus(
      () => acquireResources(app, { reservationId: reservation.id, names: ['  ', ''] }, DEPS),
      400,
    );
    const held = acquireResources(
      app,
      { reservationId: reservation.id, names: ['db', 'db', ' db '] },
      DEPS,
    );
    expect(held).toHaveLength(1);
    expect(held[0]!.name).toBe('db');
  });

  it('releases resources explicitly and cascades from the reservation', () => {
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    acquireResources(app, { reservationId: reservation.id, names: ['db', 'cache'] }, DEPS);

    // Explicit release (without releasing the reservation).
    expect(releaseResources(app, reservation.id, DEPS)).toBe(2);
    expect(
      listResources(app, reservation.id).every((resource) => resource.state === 'released'),
    ).toBe(true);
    expect(releaseResources(app, reservation.id, DEPS)).toBe(0);

    // Cascade: a fresh reservation's resources are released WITH it.
    const reservation2 = acquireReservation(app, { projectId, runId }, DEPS);
    acquireResources(app, { reservationId: reservation2.id, names: ['db'] }, DEPS);
    releaseReservation(app, reservation2.id, 'terminal', DEPS);
    expect(
      listResources(app, reservation2.id).every((resource) => resource.state === 'released'),
    ).toBe(true);
  });
});

describe('startup reconciliation', () => {
  it('marks held owners stale (reservations + resources) and leaves the rest', () => {
    // A released reservation from an earlier attempt: untouched by
    // reconcile (acquire+release first — the project is free afterwards).
    const runB = newRun(projectId, insertCard(projectId));
    const earlier = acquireReservation(app, { projectId, runId: runB }, DEPS);
    releaseReservation(app, earlier.id, 'terminal', DEPS);
    // The held owner — a DEAD predecessor (F4 review #9: only owners
    // that are provably dead are orphans; the liveness predicate is
    // injected because a genuinely dead PID cannot be guaranteed).
    const runA = newRun(projectId, cardId);
    const held = acquireReservation(
      app,
      { projectId, runId: runA },
      { now: DEPS.now, pid: DEAD_OWNER_PID },
    );
    acquireResources(app, { reservationId: held.id, names: ['db'] }, DEPS);

    const result = reconcileStaleReservations(app, { isProcessAlive: () => false });
    expect(result).toEqual({ reservations: 1, resources: 1 });
    expect(getReservation(app, held.id).state).toBe('stale');
    expect(getReservation(app, held.id).releaseReason).toBe('startup reconciliation');
    expect(getReservation(app, earlier.id).state).toBe('released');
    expect(listResources(app, held.id)[0]!.state).toBe('stale');
    // Idempotent.
    expect(reconcileStaleReservations(app, { isProcessAlive: () => false })).toEqual({
      reservations: 0,
      resources: 0,
    });
    // A stale owner no longer blocks a new acquisition.
    const runC = newRun(projectId, insertCard(projectId));
    expect(acquireReservation(app, { projectId, runId: runC }, DEPS).state).toBe('held');
  });

  it('survives a restart (file database): held reservations reconcile to stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acc-workspace-restart-'));
    const dbPath = join(dir, 'workspace.db');
    try {
      const first = openDatabase({ path: dbPath });
      runMigrations(first, allMigrations);
      const project = Number(
        first
          .statement(
            "INSERT INTO projects (alias, root_path, git_detected, registered_at, revision) VALUES ('fixture', ?, 0, '2026-12-06T00:00:00.000Z', 1)",
          )
          .run(join(dir, 'workspace')).lastInsertRowid,
      );
      const card = Number(
        first
          .statement(
            "INSERT INTO cards (project_id, area, title, details, status, revision, created_at, updated_at) VALUES (?, 'default', 'feature', '', 'open', 1, '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z')",
          )
          .run(project).lastInsertRowid,
      );
      const runId = createRun(
        first,
        { cardId: card, projectId: project, goal: 'feature' },
        DEPS,
      ).id;
      // F4 review #9: the predecessor process is DEAD (that is what a
      // restart means) — recorded as the owner; the restarted side
      // injects the liveness verdict.
      const reservation = acquireReservation(
        first,
        { projectId: project, runId },
        { now: DEPS.now, pid: DEAD_OWNER_PID },
      );
      acquireResources(first, { reservationId: reservation.id, names: ['db'] }, DEPS);
      first.close();

      // "Restart": a fresh connection sees the durable held owner — and
      // the startup reconciliation marks it stale (its owner is dead).
      const second = openDatabase({ path: dbPath });
      try {
        expect(getReservation(second, reservation.id).state).toBe('held');
        expect(reconcileStaleReservations(second, { isProcessAlive: () => false })).toEqual({
          reservations: 1,
          resources: 1,
        });
        expect(getReservation(second, reservation.id).state).toBe('stale');
      } finally {
        second.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a LIVE owner's hold untouched — a second server must not invalidate it (F4 review #9)", () => {
    const runId = newRun(projectId, cardId);
    // The reservation is held by the CURRENT process (the production
    // default owner identity — alive).
    const held = acquireReservation(app, { projectId, runId }, { now: DEPS.now });
    acquireResources(app, { reservationId: held.id, names: ['db'] }, DEPS);
    // A second server boots against the same database: startup
    // reconciliation runs with the REAL liveness check. The owner (this
    // process) is alive, so the hold must survive — the old
    // reconcile-everything behavior invalidated it.
    const result = reconcileStaleReservations(app);
    expect(result).toEqual({ reservations: 0, resources: 0 });
    expect(getReservation(app, held.id).state).toBe('held');
    expect(listResources(app, held.id)[0]!.state).toBe('held');
    // The live hold still serializes writes: another run conflicts.
    const runB = newRun(projectId, insertCard(projectId));
    expectStatus(() => acquireReservation(app, { projectId, runId: runB }, DEPS), 409);
  });

  it('leaves a NULL-owner (pre-v9) reservation held even when every owner looks dead', () => {
    const runId = newRun(projectId, cardId);
    const held = acquireReservation(app, { projectId, runId }, DEPS);
    // Simulate a pre-v9 row: the owner identity is unknown. Conservative
    // direction: never invalidate what cannot be proven orphaned.
    app.statement('UPDATE reservations SET owner_pid = NULL WHERE id = ?').run(held.id);
    const result = reconcileStaleReservations(app, { isProcessAlive: () => false });
    expect(result).toEqual({ reservations: 0, resources: 0 });
    expect(getReservation(app, held.id).state).toBe('held');
  });

  it('isProcessAlive: the current process is alive; an exited child is dead', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    // A child that has already exited: its pid is (for the duration of
    // the test) free — the real check reports it dead.
    const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    expect(child.pid).toBeGreaterThan(0);
    expect(isProcessAlive(child.pid!)).toBe(false);
  });
});

describe('durable operations', () => {
  it('records the intent BEFORE mutation with validated identities', () => {
    const runId = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId }, DEPS);
    const revision = savePlanRevision(app, { runId, plan: validPlan() }, DEPS);

    const operation = recordOperationIntent(
      app,
      {
        kind: 'file_write',
        runId,
        projectId,
        reservationId: reservation.id,
        planRevisionId: revision.id,
        authorizedInputIdentity: { kind: 'plan_revision_digest', digest: 'sha256:abc' },
      },
      DEPS,
    );
    expect(operation.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(operation.kind).toBe('file_write');
    expect(operation.status).toBe('intent');
    expect(operation.intentAt).toBe('2026-12-07T12:00:00.000Z');
    expect(operation.startedAt).toBeNull();
    expect(operation.reservationId).toBe(reservation.id);
    expect(operation.planRevisionId).toBe(revision.id);
    expect(operation.authorizedInputIdentity).toContain('plan_revision_digest');
    expect(getOperation(app, operation.id).id).toBe(operation.id);
  });

  it('validates run, project, reservation and plan-revision inputs (404/400)', () => {
    const runId = newRun(projectId, cardId);
    expectStatus(
      () => recordOperationIntent(app, { kind: 'snapshot', runId: 999, projectId }, DEPS),
      404,
    );
    expectStatus(
      () =>
        recordOperationIntent(app, { kind: 'snapshot', runId, projectId: secondProjectId }, DEPS),
      400,
      'belongs to project',
    );

    // Reservation: unknown / released / foreign project.
    expectStatus(
      () =>
        recordOperationIntent(
          app,
          { kind: 'snapshot', runId, projectId, reservationId: 999 },
          DEPS,
        ),
      400,
      'not found',
    );
    const otherRun = newRun(secondProjectId, insertCard(secondProjectId));
    const foreignReservation = acquireReservation(
      app,
      { projectId: secondProjectId, runId: otherRun },
      DEPS,
    );
    expectStatus(
      () =>
        recordOperationIntent(
          app,
          { kind: 'snapshot', runId, projectId, reservationId: foreignReservation.id },
          DEPS,
        ),
      400,
      'another project',
    );
    const ownReservation = acquireReservation(app, { projectId, runId }, DEPS);
    releaseReservation(app, ownReservation.id, 'done', DEPS);
    expectStatus(
      () =>
        recordOperationIntent(
          app,
          { kind: 'snapshot', runId, projectId, reservationId: ownReservation.id },
          DEPS,
        ),
      400,
      'held reservation',
    );

    // Plan revision: unknown / belonging to another run.
    const revision = savePlanRevision(app, { runId, plan: validPlan() }, DEPS);
    const otherRunRevision = savePlanRevision(app, { runId: otherRun, plan: validPlan() }, DEPS);
    expectStatus(
      () =>
        recordOperationIntent(
          app,
          { kind: 'snapshot', runId, projectId, planRevisionId: 999 },
          DEPS,
        ),
      400,
      'does not belong',
    );
    expectStatus(
      () =>
        recordOperationIntent(
          app,
          { kind: 'snapshot', runId, projectId, planRevisionId: otherRunRevision.id },
          DEPS,
        ),
      400,
      'does not belong',
    );
    expect(revision.id).toBeGreaterThan(0);

    // Authorized-input identity validation.
    for (const bad of [42, 'string', null, [], {}, { kind: 42 }]) {
      expectStatus(
        () =>
          recordOperationIntent(
            app,
            { kind: 'snapshot', runId, projectId, authorizedInputIdentity: bad },
            DEPS,
          ),
        400,
        'string "kind"',
      );
    }
  });

  it('refuses a reservation held by ANOTHER run of the same project (F4 review #9)', () => {
    const runA = newRun(projectId, cardId);
    const reservation = acquireReservation(app, { projectId, runId: runA }, DEPS);
    // Run B (SAME project) records an operation binding run A's
    // reservation: the project matches but the RUN does not. The old
    // project-only check accepted it (misassigned ownership).
    const runB = newRun(projectId, insertCard(projectId));
    expectStatus(
      () =>
        recordOperationIntent(
          app,
          { kind: 'file_write', runId: runB, projectId, reservationId: reservation.id },
          DEPS,
        ),
      400,
      'belongs to run',
    );
    // The owning run's own operation is accepted.
    const op = recordOperationIntent(
      app,
      { kind: 'file_write', runId: runA, projectId, reservationId: reservation.id },
      DEPS,
    );
    expect(op.reservationId).toBe(reservation.id);
  });

  it('walks intent -> started -> completed with markers and evidence', () => {
    const runId = newRun(projectId, cardId);
    const operation = recordOperationIntent(app, { kind: 'file_write', runId, projectId }, DEPS);

    const started = markOperationStarted(
      app,
      operation.id,
      { ownerEvidence: { kind: 'service_instance', pid: process.pid } },
      DEPS,
    );
    expect(started.status).toBe('started');
    expect(started.startedAt).toBe('2026-12-07T12:00:00.000Z');
    expect(started.ownerEvidence).toContain('service_instance');

    // Illegal transitions are typed 400s.
    expectStatus(() => markOperationStarted(app, operation.id, {}, DEPS), 400, 'only an intent');
    // (started -> failed is LEGAL — covered in the next test; this test
    // continues the happy path to completed.)

    const completed = markOperationCompleted(
      app,
      operation.id,
      { output: { applied: 1 }, reconciliationStatus: 'verified' },
      DEPS,
    );
    expect(completed.status).toBe('completed');
    expect(completed.completedAt).toBe('2026-12-07T12:00:00.000Z');
    expect(completed.output).toContain('"applied":1');
    expect(completed.reconciliationStatus).toBe('verified');
    expectStatus(() => markOperationCompleted(app, operation.id, {}, DEPS), 400, 'only a started');
    expectStatus(
      () => markOperationFailed(app, operation.id, {}, DEPS),
      400,
      'only an intent or started',
    );
    expectStatus(() => markOperationStarted(app, 999 as unknown as string, {}, DEPS), 404);
  });

  it('fails from intent or started; refuses invalid owner evidence', () => {
    const runId = newRun(projectId, cardId);
    const fromIntent = recordOperationIntent(app, { kind: 'command', runId, projectId }, DEPS);
    const failed = markOperationFailed(app, fromIntent.id, { output: { reason: 'denied' } }, DEPS);
    expect(failed.status).toBe('failed');
    expect(failed.output).toContain('denied');

    const fromStarted = recordOperationIntent(app, { kind: 'command', runId, projectId }, DEPS);
    markOperationStarted(app, fromStarted.id, {}, DEPS);
    expect(markOperationFailed(app, fromStarted.id, {}, DEPS).status).toBe('failed');

    expectStatus(
      () => markOperationStarted(app, fromIntent.id, { ownerEvidence: 42 }, DEPS),
      400,
      'string "kind"',
    );
  });

  it('records per-path before/after identities with the spec states', () => {
    const runId = newRun(projectId, cardId);
    const operation = recordOperationIntent(app, { kind: 'file_write', runId, projectId }, DEPS);

    const paths = recordOperationPaths(app, operation.id, [
      { relPath: 'src/a.ts', beforeIdentity: { kind: 'file', digest: 'sha256:aaa' } },
      { relPath: 'src/b.ts' },
    ]);
    expect(paths.map((path) => path.relPath)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(paths.every((path) => path.state === 'pending')).toBe(true);
    expect(paths[1]!.beforeIdentity).toBeNull();

    // Duplicates and empties are refused (400), not raw constraint errors.
    expectStatus(
      () => recordOperationPaths(app, operation.id, [{ relPath: 'src/a.ts' }]),
      400,
      'already records',
    );
    expectStatus(
      () => recordOperationPaths(app, operation.id, [{ relPath: '  ' }]),
      400,
      'non-empty',
    );
    expectStatus(
      () => recordOperationPaths(app, operation.id, [{ relPath: 'src/c.ts', beforeIdentity: 42 }]),
      400,
      'string "kind"',
    );
    expectStatus(() => recordOperationPaths(app, 'missing-op', [{ relPath: 'x' }]), 404);

    // The observed postimage + per-path outcome.
    const updated = updateOperationPath(app, operation.id, 'src/a.ts', {
      afterIdentity: { kind: 'file', digest: 'sha256:bbb' },
      state: 'applied',
    });
    expect(updated.afterIdentity).toContain('sha256:bbb');
    expect(updated.state).toBe('applied');
    // A restore outcome on another path.
    expect(updateOperationPath(app, operation.id, 'src/b.ts', { state: 'restored' }).state).toBe(
      'restored',
    );
    expectStatus(
      () => updateOperationPath(app, operation.id, 'src/missing.ts', { state: 'applied' }),
      400,
      'no recorded path',
    );
  });

  it('lists operations filtered by run and status', () => {
    const runA = newRun(projectId, cardId);
    const runB = newRun(projectId, insertCard(projectId));
    const opA = recordOperationIntent(app, { kind: 'snapshot', runId: runA, projectId }, DEPS);
    recordOperationIntent(app, { kind: 'snapshot', runId: runB, projectId }, DEPS);
    markOperationStarted(app, opA.id, {}, DEPS);
    markOperationCompleted(app, opA.id, {}, DEPS);

    expect(listOperations(app)).toHaveLength(2);
    expect(listOperations(app, { runId: runA })).toHaveLength(1);
    expect(listOperations(app, { status: 'intent' })).toHaveLength(1);
    expect(listOperations(app, { runId: runA, status: 'completed' })).toHaveLength(1);
    expect(listOperations(app, { runId: runB, status: 'completed' })).toHaveLength(0);
    expect(listOperationPaths(app, opA.id)).toEqual([]);
  });
});
