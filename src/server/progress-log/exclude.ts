/**
 * F5-6 slice 2 — the Git-local exclude service operation (ADR 0011 §6).
 *
 * The reused path-guard REFUSES `.git` under DEFAULT_EXCLUSIONS, so writing
 * the local exclude is NOT a general path-guard operation — it is a NARROWLY
 * SCOPED service operation targeting the exact local exclude file
 * (`.git/info/exclude`). Tracked ignore files (`.gitignore`) are NEVER
 * modified.
 *
 * Fail-closed rules:
 *   - `.git` a FILE (linked worktree / submodule / separate Git dir): REFUSED
 *     (recorded limitation; supporting it needs an ADR extension).
 *   - `.git` (or `.git/info`, or the exclude file) a SYMLINK / resolving
 *     outside the canonical root: REFUSED (redirected / unverifiable metadata).
 *   - No `.git`: a non-Git workspace — the limitation is REPORTED (no error,
 *     no fabricated exclusion).
 *
 * The exclude append is an atomic, identity-verified replacement
 * (safe-write.ts); an entry is added only when absent (idempotent).
 */
import { lstatSync, readFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { AppDatabase } from '../db/database.js';
import { ProgressLogError, type EnsureGitExcludeResult } from './types.js';
import {
  pinDirectoryIdentity,
  safeWriteFileVerified,
  type SafeWriteOptions,
} from './safe-write.js';

function isUnder(parentCanonical: string, childCanonical: string): boolean {
  return childCanonical === parentCanonical || childCanonical.startsWith(parentCanonical + sep);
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

  // Canonical root (fail closed if it is not accessible).
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(projectRow.root_path);
  } catch {
    throw new ProgressLogError('root-not-found', 'project root is not accessible');
  }

  const gitPath = join(canonicalRoot, '.git');
  let gitStat;
  try {
    gitStat = lstatSync(gitPath);
  } catch {
    // No `.git` — a non-Git workspace: report the limitation, fabricate nothing.
    return { status: 'non-git' };
  }
  if (gitStat.isSymbolicLink()) {
    return { status: 'refused', reason: 'redirected-metadata' };
  }
  if (gitStat.isFile()) {
    // A `.git` FILE: a linked worktree / submodule / separate Git dir.
    return { status: 'refused', reason: 'linked-worktree' };
  }
  if (!gitStat.isDirectory()) {
    return { status: 'refused', reason: 'unexpected-git-layout' };
  }

  // `.git` must resolve inside the canonical root (not redirected).
  const canonicalGit = realpathSync(gitPath);
  if (!isUnder(canonicalRoot, canonicalGit)) {
    return { status: 'refused', reason: 'redirected-metadata' };
  }

  const infoDir = join(canonicalGit, 'info');
  // The info directory: create if absent.
  let infoStat;
  try {
    infoStat = lstatSync(infoDir);
  } catch {
    infoStat = undefined;
  }
  if (infoStat === undefined) {
    mkdirSync(infoDir, { recursive: true });
  }
  // Redirect detection FIRST (realpath resolves any symlink/junction): the
  // info directory must resolve to itself and stay under the canonical .git.
  let canonicalInfo: string;
  try {
    canonicalInfo = realpathSync(infoDir);
  } catch {
    return { status: 'refused', reason: 'redirected-metadata' };
  }
  if (canonicalInfo !== infoDir || !isUnder(canonicalGit, canonicalInfo)) {
    return { status: 'refused', reason: 'redirected-metadata' };
  }
  // Canonical now (no symlink): it must be a real directory.
  if (!lstatSync(canonicalInfo).isDirectory()) {
    return { status: 'refused', reason: 'unexpected-info-layout' };
  }

  const excludePath = join(canonicalInfo, 'exclude');
  let existing = '';
  try {
    const exStat = lstatSync(excludePath);
    if (exStat.isSymbolicLink()) {
      return { status: 'refused', reason: 'redirected-metadata' };
    }
    if (!exStat.isFile()) {
      return { status: 'refused', reason: 'unexpected-exclude-layout' };
    }
    existing = readFileSync(excludePath, 'utf-8');
  } catch {
    // The exclude file is absent — it will be created.
    existing = '';
  }

  // Idempotent: the entry is present as its own line -> already-present.
  const lines = existing.split('\n').map((l) => l.trim());
  if (lines.includes(logFileName)) {
    return { status: 'already-present', path: excludePath };
  }

  // Append (idempotent) via an atomic, identity-verified replacement.
  const prefix = existing.length === 0 || existing.endsWith('\n') ? existing : `${existing}\n`;
  const content = `${prefix}${logFileName}\n`;
  const infoFacts = pinDirectoryIdentity(canonicalInfo);
  safeWriteFileVerified(canonicalInfo, infoFacts, 'exclude', content, options);
  return { status: 'written', path: excludePath };
}
