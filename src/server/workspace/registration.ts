/**
 * Workspace registration (F2, technical specification "accounts and
 * board": "Register an existing accessible directory using its canonical
 * filesystem identity. Reject duplicates, overlapping registered roots,
 * and aliases of the application's private data directory. Show the
 * Git/workspace strategy, exclusions, and capability status.").
 *
 * This module is the ONLY database surface for projects (routes and any
 * future host command go through it), mirroring the F1 account-store
 * contract:
 *
 * - Identity: the registered root is stored as its CANONICAL filesystem
 *   identity (absolute, symlink/junction-resolved — workspace/identity.ts;
 *   the F0 `fs.canonical-identity` probe proves alias resolution on the
 *   live filesystem).
 *
 * - Rejections, all inside ONE write transaction (BEGIN IMMEDIATE) so
 *   concurrent registrations serialize on the SQLite writer lock and the
 *   checks can never be raced — the same in-transaction re-check pattern
 *   the F0 migration runner and F1 account creation use:
 *   * duplicate alias (409),
 *   * duplicate root — same canonical directory (409),
 *   * overlapping root — parent/child of an existing registration (409),
 *   * the application's private data directory, in any overlap direction
 *     (409): registering the data directory itself, a path inside it, or
 *     an ancestor of it would expose app-private state as a workspace.
 *
 * - Git recognition is a registration-time fact: a `.git` entry exists in
 *   the root (directory = repository, file = linked worktree/submodule).
 *   A directory NESTED inside a repository is reported non-Git here;
 *   repository-aware detection (`git rev-parse`) belongs to the F4
 *   worktree work and is deliberately not guessed at.
 *
 * - `registered_at` comes from the injectable clock (tests control time);
 *   `revision` starts at 1 for the expected-revision mutation contract.
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { appendEvent } from '../board/events.js';
import {
  probeCanonicalIdentity,
  probeCaseSensitivity,
  probeGit,
  type CapabilityResult,
} from '../capabilities/index.js';
import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import {
  duplicateAliasError,
  duplicateRootError,
  inaccessibleDirectoryError,
  invalidAliasError,
  notADirectoryError,
  overlappingRootError,
  pathNotFoundError,
  privateDataDirectoryError,
} from './errors.js';
import { canonicalizePath, pathsEqual, pathsOverlap } from './identity.js';

/** Maximum length of a project alias (display name). */
export const MAX_ALIAS_LENGTH = 128;

export type AliasPolicyResult = { ok: true } | { ok: false; reason: string };

/**
 * Alias policy: non-empty after trimming, within MAX_ALIAS_LENGTH.
 * Aliases are case-SENSITIVE display identifiers (the schema's UNIQUE is
 * exact); the board shows them as given.
 */
export function validateAlias(alias: string): AliasPolicyResult {
  if (alias.trim().length === 0) {
    return { ok: false, reason: 'Project alias must not be empty.' };
  }
  if (alias.length > MAX_ALIAS_LENGTH) {
    return {
      ok: false,
      reason: `Project alias must be at most ${String(MAX_ALIAS_LENGTH)} characters long`,
    };
  }
  return { ok: true };
}

export interface ProjectRecord {
  id: number;
  alias: string;
  /** Canonical filesystem identity at registration time. */
  rootPath: string;
  /** Registration-time Git recognition (a `.git` entry exists). */
  gitDetected: boolean;
  /** ISO-8601, written from the service clock. */
  registeredAt: string;
  /** Expected-revision contract basis (technical specification routes). */
  revision: number;
}

interface ProjectRow {
  id: number;
  alias: string;
  rootPath: string;
  gitDetected: number;
  registeredAt: string;
  revision: number;
}

const PROJECT_SELECT = `
  SELECT id, alias, root_path AS rootPath, git_detected AS gitDetected,
         registered_at AS registeredAt, revision
  FROM projects
`;

function toRecord(row: ProjectRow): ProjectRecord {
  return { ...row, gitDetected: row.gitDetected === 1 };
}

/**
 * The application's private data directory: the directory holding the
 * ACTIVE database. Projects may never overlap it in any direction.
 *
 * Derived from the database in use — NOT from config.dbPath — because
 * createServer may open an override path or a shared instance (F2 review
 * finding 6): a service started with an override must guard ITS actual
 * database directory, not the configured default.
 *
 * The directory is CANONICALIZED before comparison (F2 review P3): a
 * workspace root is stored/compared as its realpath identity, so the
 * protected directory must be canonical too — otherwise a SYMLINKED
 * data directory misses the overlap entirely (macOS: /tmp is a symlink
 * to /private/tmp, and the uncanonicalized guard let a project inside
 * the database's directory through). Canonicalization is lenient: a
 * not-yet-existing directory (fresh install) still yields a valid
 * comparison basis via `resolve`.
 *
 * An in-memory database has no persistent private directory (nothing on
 * disk to protect): returns null and the overlap guard is skipped.
 */
export function privateDataDirFor(db: AppDatabase): string | null {
  if (db.path === ':memory:') {
    return null;
  }
  return canonicalizeLenient(dirname(resolve(db.path)));
}

export interface RegisterProjectDeps {
  /** Injectable clock for `registered_at` (tests control time). */
  now?: () => Date;
  /** Override the private data directory (tests isolate sandboxes). */
  privateDataDir?: string;
  /**
   * Accessibility check for the candidate directory (default: fs
   * accessSync R_OK). Injectable so the refusal path is testable on every
   * platform — Windows ACLs do not fail accessSync the way POSIX
   * permissions do.
   */
  isReadable?: (path: string) => boolean;
  /**
   * Who performs the registration (recorded on the `project.registered`
   * event; the route layer passes the session username). Defaults to
   * 'system' for host-context callers.
   */
  actor?: string;
}

/**
 * Canonicalize leniently: the private data directory may not exist yet on
 * a fresh install (the database itself creates it). A missing data
 * directory still yields a valid comparison basis via `resolve`.
 */
function canonicalizeLenient(path: string): string {
  try {
    return canonicalizePath(path);
  } catch {
    return resolve(path);
  }
}

/** Best-effort readability check (fs accessSync R_OK). */
function directoryIsReadable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Stat + accessibility gate before anything is stored. */
function assertAccessibleDirectory(
  inputPath: string,
  isReadable?: (path: string) => boolean,
): void {
  let stats;
  try {
    stats = statSync(resolve(inputPath));
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ENOENT') {
      throw pathNotFoundError(inputPath);
    }
    throw inaccessibleDirectoryError(inputPath);
  }
  if (!stats.isDirectory()) {
    throw notADirectoryError(inputPath);
  }
  const resolved = resolve(inputPath);
  const readable = isReadable?.(resolved) ?? directoryIsReadable(resolved);
  if (!readable) {
    throw inaccessibleDirectoryError(inputPath);
  }
}

/**
 * Registration-time Git recognition: a `.git` entry exists in the root
 * (directory = repository; file = linked worktree or submodule pointer).
 */
export function detectGit(canonicalRoot: string): boolean {
  return existsSync(join(canonicalRoot, '.git'));
}

/**
 * Register an existing accessible directory as a project. Returns the
 * stored record. Throws WorkspaceError (400/409) for every rejection in
 * the module docstring; the database is unchanged on rejection.
 */
export function registerProject(
  app: AppDatabase,
  input: { path: string; alias: string },
  deps: RegisterProjectDeps = {},
): ProjectRecord {
  const aliasPolicy = validateAlias(input.alias);
  if (!aliasPolicy.ok) {
    throw invalidAliasError(aliasPolicy.reason);
  }
  const alias = input.alias.trim();

  assertAccessibleDirectory(input.path, deps.isReadable);

  // Canonical identity (realpath resolves symlinks/junctions/8.3 forms).
  // statSync already proved existence, so a realpath failure here is an
  // I/permissions problem, not a missing path.
  let canonical: string;
  try {
    canonical = canonicalizePath(input.path);
  } catch {
    throw inaccessibleDirectoryError(input.path);
  }

  // Private data directory guard — ANY overlap direction (itself, inside,
  // or an ancestor containing it) would expose app-private state. The
  // protected directory is derived from the ACTIVE database (deps
  // override for tests); an in-memory database has nothing to protect.
  const privateDir =
    deps.privateDataDir !== undefined
      ? canonicalizeLenient(deps.privateDataDir)
      : privateDataDirFor(app);
  if (privateDir !== null && pathsOverlap(canonical, privateDir)) {
    throw privateDataDirectoryError();
  }

  const gitDetected = detectGit(canonical) ? 1 : 0;
  const registeredAt = (deps.now?.() ?? new Date()).toISOString();

  return withWriteTransaction(app, () => {
    // Root facts first (identity), then the display name.
    const rows = app
      .statement<{ rootPath: string }>('SELECT root_path AS rootPath FROM projects')
      .all();
    for (const row of rows) {
      if (pathsEqual(canonical, row.rootPath)) {
        throw duplicateRootError();
      }
      if (pathsOverlap(canonical, row.rootPath)) {
        throw overlappingRootError();
      }
    }
    const aliasRow = app
      .statement<{ id: number }>('SELECT id FROM projects WHERE alias = ?')
      .get(alias);
    if (aliasRow !== undefined) {
      throw duplicateAliasError(alias);
    }

    const result = app
      .statement(
        `INSERT INTO projects (alias, root_path, git_detected, registered_at, revision)
         VALUES (?, ?, ?, ?, 1)`,
      )
      .run(alias, canonical, gitDetected, registeredAt);
    const projectId = Number(result.lastInsertRowid);
    // State and events together (technical specification "event records"):
    // the registration event lands in the SAME transaction as the row.
    appendEvent(
      app,
      {
        type: 'project.registered',
        actor: deps.actor ?? 'system',
        payload: { projectId, alias, rootPath: canonical, gitDetected: gitDetected === 1 },
      },
      { now: deps.now },
    );

    return {
      id: projectId,
      alias,
      rootPath: canonical,
      gitDetected: gitDetected === 1,
      registeredAt,
      revision: 1,
    };
  });
}

/** All registered projects, ordered by alias (stable board order). */
export function listProjects(app: AppDatabase): ProjectRecord[] {
  return app.statement<ProjectRow>(`${PROJECT_SELECT} ORDER BY alias`).all().map(toRecord);
}

/** One project by id, or undefined. */
export function getProject(app: AppDatabase, id: number): ProjectRecord | undefined {
  const row = app.statement<ProjectRow>(`${PROJECT_SELECT} WHERE id = ?`).get(id);
  return row === undefined ? undefined : toRecord(row);
}

/**
 * Capability status for a registered root (technical specification: "Show
 * the Git/workspace strategy, exclusions, and capability status."). The
 * filesystem probes are scoped to the project directory — results are
 * only valid for that volume/settings (CapabilityResult.probedIn).
 * Fail-closed: an unproven probe disables the dependent feature surface.
 *
 * READ-ONLY contract (F2 review finding 5): a root that was moved or
 * deleted after registration is reported as unproven with an explicit
 * detail — the probes never recreate workspace directories (a detail GET
 * must not resurrect a deleted root).
 */
export function projectCapabilitySnapshot(rootPath: string): CapabilityResult[] {
  const rootAvailable = directoryExists(rootPath);
  return [
    probeGit(),
    rootAvailable
      ? probeCanonicalIdentity({ dir: rootPath })
      : unavailableWorkspaceResult('fs.canonical-identity', rootPath),
    rootAvailable
      ? probeCaseSensitivity({ dir: rootPath })
      : unavailableWorkspaceResult('fs.case-sensitivity', rootPath),
  ];
}

/** True when rootPath is an existing directory (stat, no throw). */
function directoryExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function unavailableWorkspaceResult(id: string, rootPath: string): CapabilityResult {
  return {
    id,
    category: 'filesystem',
    status: 'unproven',
    detail: `workspace root unavailable (${rootPath} moved or deleted); not recreated — workspace-scoped capabilities stay disabled`,
  };
}
