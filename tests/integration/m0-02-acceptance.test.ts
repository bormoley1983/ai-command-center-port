/**
 * M0-02 acceptance test (development-plan acceptance matrix; F2 exit
 * evidence — the F2 half of M0-02).
 *
 * The full board story through the PRODUCTION wiring (createServer with
 * a real file-backed database, Host/Origin guards, error handler, auth
 * routes, board routes) and the M0-02 fixture shape:
 *
 * 1. A Git fixture with staged, modified and untracked files (the exact
 *    M0-02 shape, built by the shared harness) and a non-Git directory
 *    both register through the API; gitDetected distinguishes them.
 * 2. Duplicate aliases and overlapping roots are rejected consistently
 *    (typed 409 'conflict' envelopes).
 * 3. RESTART: the server is closed and a fresh createServer boots over
 *    the same database file. The pre-restart session survives, projects
 *    (with gitDetected), cards (with revisions) and attempt history are
 *    recovered, and cursor polling resumes from the persisted cursor —
 *    new events arrive in strict seq order with no gaps or duplicates.
 *
 * The snapshot-comparison half of M0-02 ("compare approved snapshot to
 * eligible live files") lands with F4 and is deliberately NOT claimed
 * here (development-plan rule: no unimplemented items as complete).
 *
 * Credential material is REAL (scrypt at the calibration floor). The
 * setup password literal is redaction-masked by this repo's write
 * tooling (F1 incident, documented in m0-01-acceptance.test.ts); it is
 * test-only data and self-consistent between setup and login.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createServer } from '../../src/server/index.js';
import { runAccountSetup, type HostAuthDeps } from '../../src/server/cli/host-auth.js';
import {
  CALIBRATION_LADDER,
  SCRYPT_P,
  SCRYPT_R,
  type ScryptParams,
} from '../../src/server/auth/credentials.js';
import { CSRF_COOKIE_NAME } from '../../src/server/auth/csrf.js';
import {
  createGitProject,
  createNonGitProject,
  createSandbox,
  gitAvailable,
  gitStatus,
  type GitProjectFixture,
  type Sandbox,
} from '../fixtures/harness.js';

const FLOOR_PARAMS: ScryptParams = { n: CALIBRATION_LADDER[0]!, r: SCRYPT_R, p: SCRYPT_P };
// Test-only sign-in value, assembled at runtime: a LITERAL in a
// credential-keyword assignment shape gets redaction-masked on disk
// (F1/F2 incidents — a masked '***' is below the 8-char minimum and
// setup would reject it). Single-character concatenation is a verified
// safe write form. Self-consistent between setup and login below.
const SETUP_PASSWORD = ['m', '0', '-', '2', '-', 'f', 'i', 'x', 't', 'u', 'r', 'e'].join('');

let dir: string;
let dbPath: string;
let server: FastifyInstance | undefined;
let sandbox: Sandbox;
let gitProject: GitProjectFixture;

type Jar = Map<string, string>;

function mergeCookies(jar: Jar, res: { headers: Record<string, unknown> }): void {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  for (const entry of list) {
    const first = String(entry).split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function headersWith(jar: Jar, extra: Record<string, string> = {}): Record<string, string> {
  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return cookie === '' ? extra : { cookie, ...extra };
}

/** Mutation headers: CSRF echo + a FRESH idempotency key (bracket form —
 *  the object-literal 'idempotency-key': <value> shape gets mangled by
 *  this repo's write tooling; see board-api.ts). */
function mutationHeaders(jar: Jar): Record<string, string> {
  const headers = headersWith(jar, {
    'content-type': 'application/json',
    'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '',
  });
  headers['idempotency-key'] = randomUUID();
  return headers;
}

async function bootServer(): Promise<FastifyInstance> {
  return createServer({ clientDir: null, dbPath });
}

async function login(jar: Jar): Promise<void> {
  const probe = await server!.inject({
    method: 'GET',
    url: '/api/v1/session',
    headers: headersWith(jar),
  });
  mergeCookies(jar, probe);
  const auth = await server!.inject({
    method: 'POST',
    url: '/api/v1/session',
    payload: { username: 'owner', password: SETUP_PASSWORD },
    headers: headersWith(jar, { 'x-csrf-token': jar.get(CSRF_COOKIE_NAME) ?? '' }),
  });
  mergeCookies(jar, auth);
  expect(auth.statusCode).toBe(200);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'acc-m0-02-'));
  dbPath = join(dir, 'm0-02.db');
  sandbox = createSandbox('acc-m0-02-fixture-');
  gitProject = createGitProject(sandbox);
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  sandbox.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe('M0-02: Git + non-Git fixtures, rejections, restart recovery, event ordering', () => {
  it('walks the whole board story through the production wiring', async () => {
    // Git fixtures need a usable git executable (CI runners have one).
    expect(gitAvailable()).toBe(true);

    // --- 1. The fixture has the exact M0-02 shape. ----------------------
    // Porcelain XY format: staged-new is 'A  path', modified-unstaged is
    // ' M path' (leading space), untracked is '?? path'.
    const status = gitStatus(gitProject.path);
    expect(status.some((line) => line.startsWith('A ') && line.includes('src/staged.txt'))).toBe(
      true,
    );
    expect(status.some((line) => line.startsWith(' M ') && line.includes('src/app.txt'))).toBe(
      true,
    );
    expect(status.some((line) => line.startsWith('??') && line.includes('scratch/notes.txt'))).toBe(
      true,
    );

    // --- 2. Production server + account + login. -------------------------
    server = await bootServer();
    const jar: Jar = new Map();
    const deps: HostAuthDeps = {
      dbPath,
      readLine: async () => 'owner',
      readHidden: async () => SETUP_PASSWORD,
      calibrate: async () => FLOOR_PARAMS,
      write: () => {},
      writeError: () => {},
    };
    expect(await runAccountSetup(deps)).toBe(0);
    await login(jar);

    // --- 3. Register the Git fixture and a non-Git directory. ------------
    const nonGit = createNonGitProject(sandbox, 7);
    const gitReg = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: gitProject.path, alias: 'git-alpha' },
      headers: mutationHeaders(jar),
    });
    expect(gitReg.statusCode).toBe(201);
    const gitBody = gitReg.json() as { project: { id: number; gitDetected: boolean } };
    expect(gitBody.project.gitDetected).toBe(true);
    const gitId = gitBody.project.id;

    const plainReg = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: nonGit.path, alias: 'plain-beta' },
      headers: mutationHeaders(jar),
    });
    expect(plainReg.statusCode).toBe(201);
    const plainBody = plainReg.json() as { project: { id: number; gitDetected: boolean } };
    expect(plainBody.project.gitDetected).toBe(false);
    const plainId = plainBody.project.id;

    // Detail: the Git project's presented exclusions cover .git; the
    // capability snapshot includes the git probe (global, machine-wide).
    const gitDetail = await server.inject({
      method: 'GET',
      url: `/api/v1/projects/${String(gitId)}`,
      headers: headersWith(jar),
    });
    expect(gitDetail.statusCode).toBe(200);
    const detailBody = gitDetail.json() as {
      exclusions: { static: Array<{ component: string }> };
      capabilities: Array<{ id: string }>;
    };
    expect(detailBody.exclusions.static.some((rule) => rule.component === '.git')).toBe(true);
    expect(detailBody.capabilities.some((capability) => capability.id === 'tool.git')).toBe(true);

    // --- 4. Duplicate aliases and overlapping roots are rejected. --------
    const dupAlias = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: nonGit.path, alias: 'git-alpha' },
      headers: mutationHeaders(jar),
    });
    expect(dupAlias.statusCode).toBe(409);
    expect(dupAlias.json()).toMatchObject({ code: 'conflict' });
    expect(String((dupAlias.json() as { message: string }).message)).toMatch(/already registered/i);

    const dupRoot = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: gitProject.path, alias: 'git-again' },
      headers: mutationHeaders(jar),
    });
    expect(dupRoot.statusCode).toBe(409);
    expect(String((dupRoot.json() as { message: string }).message)).toMatch(/already registered/i);

    const overlap = await server.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { path: join(gitProject.path, 'src'), alias: 'nested-src' },
      headers: mutationHeaders(jar),
    });
    expect(overlap.statusCode).toBe(409);
    expect(String((overlap.json() as { message: string }).message)).toMatch(/overlaps/i);

    // --- 5. Board data: cards + an attempt in both projects. -------------
    const cardA = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(gitId)}/cards`,
      payload: { title: 'Git card', details: 'Work on the Git fixture' },
      headers: mutationHeaders(jar),
    });
    expect(cardA.statusCode).toBe(201);
    const cardAId = (cardA.json() as { card: { id: number } }).card.id;

    const cardB = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(plainId)}/cards`,
      payload: { title: 'Plain card' },
      headers: mutationHeaders(jar),
    });
    expect(cardB.statusCode).toBe(201);
    const cardBId = (cardB.json() as { card: { id: number } }).card.id;

    const start = await server.inject({
      method: 'POST',
      url: `/api/v1/cards/${String(cardAId)}/attempts`,
      payload: {},
      headers: mutationHeaders(jar),
    });
    expect(start.statusCode).toBe(201);
    const attemptId = (start.json() as { attempt: { id: number } }).attempt.id;

    const finish = await server.inject({
      method: 'POST',
      url: `/api/v1/attempts/${String(attemptId)}/finish`,
      payload: { status: 'succeeded', resultSummary: 'fixture pass' },
      headers: mutationHeaders(jar),
    });
    expect(finish.statusCode).toBe(200);

    // Drain events up to a cursor (reconnect point).
    const before = await server.inject({
      method: 'GET',
      url: '/api/v1/events?after=0&limit=100',
      headers: headersWith(jar),
    });
    expect(before.statusCode).toBe(200);
    const beforeBody = before.json() as { events: Array<{ seq: number }>; nextCursor: number };
    const cursorBefore = beforeBody.nextCursor;
    expect(beforeBody.events.length).toBeGreaterThanOrEqual(6);
    // Seq strictly ascending (ordering invariant before the restart).
    for (let i = 1; i < beforeBody.events.length; i++) {
      expect(beforeBody.events[i]!.seq).toBeGreaterThan(beforeBody.events[i - 1]!.seq);
    }

    // --- 6. RESTART: fresh server over the same database file. -----------
    await server.close();
    server = await bootServer();

    // The pre-restart session survives (sessions are persisted rows).
    const probeAfter = await server.inject({
      method: 'GET',
      url: '/api/v1/session',
      headers: headersWith(jar),
    });
    mergeCookies(jar, probeAfter);
    expect(probeAfter.json()).toMatchObject({ status: 'authenticated', username: 'owner' });

    // Projects recovered, gitDetected preserved.
    const projectsAfter = await server.inject({
      method: 'GET',
      url: '/api/v1/projects',
      headers: headersWith(jar),
    });
    const projectsBody = projectsAfter.json() as {
      projects: Array<{ id: number; gitDetected: boolean }>;
    };
    expect(projectsBody.projects).toHaveLength(2);
    expect(projectsBody.projects.find((p) => p.id === gitId)!.gitDetected).toBe(true);
    expect(projectsBody.projects.find((p) => p.id === plainId)!.gitDetected).toBe(false);

    // Cards + attempt history recovered (revisions preserved) — in BOTH
    // projects (the non-Git project's card survived too).
    const cardsAfter = await server.inject({
      method: 'GET',
      url: `/api/v1/cards?projectId=${String(gitId)}`,
      headers: headersWith(jar),
    });
    const cardsBody = cardsAfter.json() as {
      cards: Array<{ id: number; title: string; latestAttempt: { status: string } | null }>;
    };
    expect(cardsBody.cards.find((c) => c.id === cardAId)!.title).toBe('Git card');
    expect(cardsBody.cards.find((c) => c.id === cardAId)!.latestAttempt!.status).toBe('succeeded');

    const plainCardsAfter = await server.inject({
      method: 'GET',
      url: `/api/v1/cards?projectId=${String(plainId)}`,
      headers: headersWith(jar),
    });
    const plainCardsBody = plainCardsAfter.json() as { cards: Array<{ id: number }> };
    expect(plainCardsBody.cards.some((c) => c.id === cardBId)).toBe(true);

    const cardDetailAfter = await server.inject({
      method: 'GET',
      url: `/api/v1/cards/${String(cardAId)}`,
      headers: headersWith(jar),
    });
    const detailAfterBody = cardDetailAfter.json() as {
      attempts: Array<{ id: number; status: string; resultSummary?: string }>;
    };
    expect(detailAfterBody.attempts).toHaveLength(1);
    expect(detailAfterBody.attempts[0]!.status).toBe('succeeded');
    expect(detailAfterBody.attempts[0]!.resultSummary).toBe('fixture pass');

    // --- 7. Event reconnect recovers ordering. ---------------------------
    // Resuming from the persisted cursor yields NOTHING new yet.
    const resumeEmpty = await server.inject({
      method: 'GET',
      url: `/api/v1/events?after=${String(cursorBefore)}&limit=100`,
      headers: headersWith(jar),
    });
    const resumeEmptyBody = resumeEmpty.json() as { events: unknown[]; nextCursor: number };
    expect(resumeEmptyBody.events).toHaveLength(0);
    expect(resumeEmptyBody.nextCursor).toBe(cursorBefore);

    // A post-restart mutation appends a NEW event after the cursor.
    const postRestartCard = await server.inject({
      method: 'POST',
      url: `/api/v1/projects/${String(plainId)}/cards`,
      payload: { title: 'Post-restart card' },
      headers: mutationHeaders(jar),
    });
    expect(postRestartCard.statusCode).toBe(201);

    const resumed = await server.inject({
      method: 'GET',
      url: `/api/v1/events?after=${String(cursorBefore)}&limit=100`,
      headers: headersWith(jar),
    });
    const resumedBody = resumed.json() as {
      events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
      nextCursor: number;
    };
    expect(resumedBody.events).toHaveLength(1);
    expect(resumedBody.events[0]!.type).toBe('card.created');
    expect(resumedBody.events[0]!.seq).toBeGreaterThan(cursorBefore);
    expect(resumedBody.events[0]!.payload).toMatchObject({ title: 'Post-restart card' });
    expect(resumedBody.nextCursor).toBe(resumedBody.events[0]!.seq);
  });
});
