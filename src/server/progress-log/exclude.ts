/**
 * F5-6 slice 2 — the Git-local exclude service operation (ADR 0011 §6).
 *
 * The reused path-guard REFUSES `.git` under DEFAULT_EXCLUSIONS, so writing
 * the local exclude is NOT a general path-guard operation — it is a NARROWLY
 * SCOPED service operation targeting the exact local exclude file
 * (`.git/info/exclude`). Tracked ignore files (`.gitignore`) are NEVER
 * modified.
 *
 * Identity discipline (ADR 0011 §6): metadata traversal, reads and writes
 * are anchored to VERIFIED identities — the registered root is validated
 * (a redirected/symlink root is refused), `.git` / `.git/info` are
 * realpath-checked for containment and PINNED (dev+ino) before use, and the
 * exclude append is an atomic identity-verified replacement (safe-write.ts).
 * ONLY a CONFIRMED absence (ENOENT) is treated as missing — a permission or
 * read failure is SURFACED (typed error), never conflated with absence, so
 * an unreadable existing rule set is never replaced by a fresh file.
 *
 * Fail-closed rules:
 *   - `.git` a FILE (linked worktree / submodule / separate Git dir): REFUSED.
 *   - `.git` / `.git/info` / the exclude file a SYMLINK or resolving outside
 *     the canonical root: REFUSED (redirected / unverifiable metadata).
 *   - No `.git`: a non-Git workspace — the limitation is REPORTED (no error,
 *     no fabricated exclusion).
 */
import { lstatSync, readFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { createPathGuard } from '../workspace/path-guard.js';
import { ProgressLogError, type EnsureGitExcludeResult } from './types.js';
import {
  pinDirectoryIdentity,
  safeWriteFileVerified,
  type SafeWriteOptions,
} from './safe-write.js';
import { requireMutationBackend } from './mutation-backend.js';

function isUnder(parentCanonical: string, childCanonical: string): boolean {
  return childCanonical === parentCanonical || childCanonical.startsWith(parentCanonical + sep);
}

/** True only for a CONFIRMED absence (ENOENT) — never a permission error. */
function isConfirmedMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function ensureGitExclude(
  db: AppDatabase,
  projectId: number,
  logFileName: string,
  options: SafeWriteOptions = {},
): EnsureGitExcludeResult {
  const projectRow = db.statement('SELECT root_path FROM projects WHERE id = ?').get(projectId) as
    { root_path: string } | undefined;
  if (projectRow === undefined) {
    throw new ProgressLogError('project-not-found', `project ${String(projectId)} not found`);
  }
  const rootPath = projectRow.root_path;

  // CAPABILITY GATE (ADR 0011 §6; round-2 P1): the verified backend covers
  // metadata traversal, directory creation and exclude reading — fail BEFORE
  // any filesystem traversal/mutation when it is unavailable (the current
  // runtime). Nothing is touched.
  requireMutationBackend();

  // Validate the REGISTERED root before traversal: a redirected/symlink root
  // is refused (the exclusion is anchored to the registered canonical root).
  let rootStat;
  try {
    rootStat = lstatSync(rootPath);
  } catch (err) {
    if (isConfirmedMissing(err)) {
      throw new ProgressLogError('root-not-found', 'project root is not accessible');
    }
    throw new ProgressLogError('root-unreadable', 'project root could not be inspected', {
      cause: err,
    });
  }
  // root_path is stored as its realpath identity, so the registered root must
  // BE its own canonical form: a symlink/junction redirect is REFUSED. realpath
  // catches BOTH POSIX symlinks and Windows junctions cross-platform (a junction
  // does not flag under lstat.isSymbolicLink), so this single check precedes
  // the isDirectory check.
  const realRoot = realpathSync(rootPath);
  if (realRoot !== rootPath) {
    return { status: 'refused', reason: 'redirected-root' };
  }
  if (!rootStat.isDirectory()) {
    throw new ProgressLogError('root-not-found', 'the registered project root is not a directory');
  }

  // Reuse the F4 guard for the canonical root.
  const guard = createPathGuard(rootPath);
  const canonicalRoot = guard.root;

  const gitPath = join(canonicalRoot, '.git');
  let gitStat;
  try {
    gitStat = lstatSync(gitPath);
  } catch (err) {
    if (isConfirmedMissing(err)) {
      // No `.git` — a non-Git workspace: report the limitation, fabricate nothing.
      return { status: 'non-git' };
    }
    // A permission/inspection failure is surfaced, never conflated with absence.
    throw new ProgressLogError('git-metadata-unreadable', '.git could not be inspected', {
      cause: err,
    });
  }
  if (gitStat.isFile()) {
    // A `.git` FILE: a linked worktree / submodule / separate Git dir.
    return { status: 'refused', reason: 'linked-worktree' };
  }

  // `.git` must resolve inside the canonical root (not redirected). This
  // realpath check precedes the isDirectory check: a Windows junction does
  // NOT report isDirectory() under lstat, so the containment check (which
  // resolves the junction) must run first to classify a redirect correctly.
  const canonicalGit = realpathSync(gitPath);
  if (!isUnder(canonicalRoot, canonicalGit)) {
    return { status: 'refused', reason: 'redirected-metadata' };
  }
  if (!gitStat.isDirectory()) {
    return { status: 'refused', reason: 'unexpected-git-layout' };
  }
  // PIN the .git identity before traversing into it.
  const gitFacts = pinDirectoryIdentity(canonicalGit);

  const infoDir = join(canonicalGit, 'info');
  // The info directory: a CONFIRMED absence is created; anything else is
  // verified + PINNED (a permission failure is surfaced, not treated as absence).
  try {
    lstatSync(infoDir);
  } catch (err) {
    if (isConfirmedMissing(err)) {
      try {
        mkdirSync(infoDir, { recursive: true });
      } catch (mkdirErr) {
        throw new ProgressLogError('info-create-failed', '.git/info could not be created', {
          cause: mkdirErr,
        });
      }
    } else {
      throw new ProgressLogError('info-unreadable', '.git/info could not be inspected', {
        cause: err,
      });
    }
  }
  // Redirect detection (realpath resolves any symlink/junction): the info
  // directory must resolve to itself and stay under the pinned .git.
  let canonicalInfo: string;
  try {
    canonicalInfo = realpathSync(infoDir);
  } catch (err) {
    throw new ProgressLogError('info-unreadable', '.git/info could not be resolved', {
      cause: err,
    });
  }
  if (canonicalInfo !== infoDir || !isUnder(canonicalGit, canonicalInfo)) {
    return { status: 'refused', reason: 'redirected-metadata' };
  }
  const canonicalInfoStat = lstatSync(canonicalInfo);
  if (!canonicalInfoStat.isDirectory()) {
    return { status: 'refused', reason: 'unexpected-info-layout' };
  }
  // PIN the info identity (the exclusion write is anchored to it).
  const infoFacts = pinDirectoryIdentity(canonicalInfo);
  // The .git identity must still hold after the info traversal (fail closed
  // if the metadata changed identity underneath us).
  const gitNow = lstatSync(canonicalGit);
  if (gitNow.dev !== gitFacts.dev || gitNow.ino !== gitFacts.ino) {
    return { status: 'refused', reason: 'redirected-metadata' };
  }

  const excludePath = join(canonicalInfo, 'exclude');
  let existing = '';
  try {
    const exStat = lstatSync(excludePath);
    // A symlinked or non-regular exclude is refused (a symlink's lstat is not
    // a regular file); testable cross-platform via a directory at the path.
    if (!exStat.isFile()) {
      return { status: 'refused', reason: 'unexpected-exclude-layout' };
    }
    // A READ failure on an existing exclude is surfaced — never conflated
    // with absence (an unreadable rule set is never replaced by a fresh file).
    existing = readFileSync(excludePath, 'utf-8');
  } catch (err) {
    if (!isConfirmedMissing(err)) {
      throw new ProgressLogError('exclude-read-failed', 'the local exclude could not be read', {
        cause: err,
      });
    }
    // Confirmed absence: the exclude file will be created.
    existing = '';
  }

  // Idempotent: the entry is present as its own line -> already-present.
  const lines = existing.split('\n').map((l) => l.trim());
  if (lines.includes(logFileName)) {
    return { status: 'already-present', path: excludePath };
  }

  // Append (idempotent) via an atomic, identity-verified replacement anchored
  // to the pinned info identity.
  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  const content = `${prefix}${logFileName}\n`;
  safeWriteFileVerified(canonicalInfo, infoFacts, 'exclude', content, options);
  return { status: 'written', path: excludePath };
}
