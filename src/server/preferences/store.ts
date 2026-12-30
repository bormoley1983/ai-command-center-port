import type { AppDatabase } from '../db/database.js';
import { withWriteTransaction } from '../db/transaction.js';
import { duplicateReplyError, invalidPreferenceError, preferenceNotFoundError } from './errors.js';
import {
  validateColorChoice,
  validateDisplayName,
  validateLanguage,
  validatePortrait,
  validateReply,
  validateTheme,
  type ColorChoice,
  type Theme,
} from './validate.js';

export interface SavedReply {
  id: number;
  name: string;
  buttonLabel: string | null;
  text: string;
  createdAt: string;
  updatedAt: string;
}
export interface ProfilePreferences {
  displayName: string;
  portrait: string | null;
  language: 'en';
  colorChoice: ColorChoice;
  reducedMotion: boolean;
  portraitVersion: number;
  updatedAt: string | null;
}
export interface ProjectAppearance {
  projectId: number;
  theme: Theme;
  updatedAt: string | null;
}
const iso = (now?: () => Date): string => (now?.() ?? new Date()).toISOString();
const DEFAULT_PROFILE = (): ProfilePreferences => ({
  displayName: '',
  portrait: null,
  language: 'en',
  colorChoice: 'default',
  reducedMotion: false,
  portraitVersion: 0,
  updatedAt: null,
});

interface ReplyRow {
  id: number;
  name: string;
  button_label: string | null;
  text: string;
  created_at: string;
  updated_at: string;
}
const toReply = (r: ReplyRow): SavedReply => ({
  id: r.id,
  name: r.name,
  buttonLabel: r.button_label,
  text: r.text,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function listSavedReplies(db: AppDatabase, user: string): SavedReply[] {
  return db
    .statement<ReplyRow>(
      'SELECT * FROM saved_replies WHERE user = ? ORDER BY name COLLATE NOCASE, id',
    )
    .all(user)
    .map(toReply);
}
function assertNameFree(db: AppDatabase, user: string, name: string, exceptId?: number): void {
  const row = db
    .statement<{ id: number }>(
      'SELECT id FROM saved_replies WHERE user = ? AND name = ? COLLATE NOCASE',
    )
    .get(user, name);
  if (row && row.id !== exceptId) {
    throw duplicateReplyError(name);
  }
}
export function createSavedReply(
  db: AppDatabase,
  user: string,
  input: { name: unknown; text: unknown; buttonLabel?: unknown },
  deps: { now?: () => Date } = {},
): SavedReply {
  const v = validateReply(input);
  return withWriteTransaction(db, () => {
    assertNameFree(db, user, v.name);
    const ts = iso(deps.now);
    const info = db
      .statement(
        'INSERT INTO saved_replies (user,name,button_label,text,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      )
      .run(user, v.name, v.buttonLabel, v.text, ts, ts);
    return toReply(
      db
        .statement<ReplyRow>('SELECT * FROM saved_replies WHERE id = ?')
        .get(Number(info.lastInsertRowid))!,
    );
  });
}
export function updateSavedReply(
  db: AppDatabase,
  user: string,
  id: number,
  input: { name: unknown; text: unknown; buttonLabel?: unknown },
  deps: { now?: () => Date } = {},
): SavedReply {
  const v = validateReply(input);
  return withWriteTransaction(db, () => {
    if (!db.statement('SELECT 1 FROM saved_replies WHERE id = ? AND user = ?').get(id, user)) {
      throw preferenceNotFoundError();
    }
    assertNameFree(db, user, v.name, id);
    db.statement(
      'UPDATE saved_replies SET name=?,button_label=?,text=?,updated_at=? WHERE id=? AND user=?',
    ).run(v.name, v.buttonLabel, v.text, iso(deps.now), id, user);
    return toReply(db.statement<ReplyRow>('SELECT * FROM saved_replies WHERE id = ?').get(id)!);
  });
}
export function deleteSavedReply(db: AppDatabase, user: string, id: number): void {
  const info = db.statement('DELETE FROM saved_replies WHERE id = ? AND user = ?').run(id, user);
  if (Number(info.changes) === 0) {
    throw preferenceNotFoundError();
  }
}
export function getProfilePreferences(db: AppDatabase, user: string): ProfilePreferences {
  const r = db
    .statement<{
      display_name: string;
      portrait: string | null;
      language: string;
      color_choice: string;
      reduced_motion: number;
      portrait_version: number;
      updated_at: string;
    }>('SELECT * FROM profile_preferences WHERE user = ?')
    .get(user);
  if (!r) {
    return DEFAULT_PROFILE();
  }
  return {
    displayName: r.display_name,
    portrait: r.portrait,
    language: r.language === 'en' ? 'en' : 'en',
    colorChoice: r.color_choice as ColorChoice,
    reducedMotion: r.reduced_motion === 1,
    portraitVersion: r.portrait_version,
    updatedAt: r.updated_at,
  };
}
export function updateProfilePreferences(
  db: AppDatabase,
  user: string,
  input: Record<string, unknown>,
  deps: { now?: () => Date } = {},
): ProfilePreferences {
  const current = getProfilePreferences(db, user);
  const next = { ...current };
  if ('displayName' in input) {
    next.displayName = validateDisplayName(input.displayName);
  }
  if ('language' in input) {
    next.language = validateLanguage(input.language);
  }
  if ('colorChoice' in input) {
    validateColorChoice(input.colorChoice);
    next.colorChoice = input.colorChoice as ColorChoice;
  }
  if ('reducedMotion' in input) {
    if (typeof input.reducedMotion !== 'boolean') {
      throw invalidPreferenceError('reducedMotion must be a boolean.');
    }
    next.reducedMotion = input.reducedMotion;
  }
  // Portrait is the only field with a version bump; other profile fields
  // and any historical role evidence are untouched by this update.
  let portraitVersion = current.portraitVersion;
  if ('portrait' in input) {
    const p = validatePortrait(input.portrait);
    if (p !== current.portrait) {
      next.portrait = p;
      portraitVersion += 1;
    }
  }
  next.updatedAt = iso(deps.now);
  return withWriteTransaction(db, () => {
    db.statement(
      `INSERT INTO profile_preferences (user,display_name,portrait,language,color_choice,reduced_motion,portrait_version,updated_at)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user) DO UPDATE SET display_name=excluded.display_name,portrait=excluded.portrait,language=excluded.language,color_choice=excluded.color_choice,reduced_motion=excluded.reduced_motion,portrait_version=excluded.portrait_version,updated_at=excluded.updated_at`,
    ).run(
      user,
      next.displayName,
      next.portrait,
      next.language,
      next.colorChoice,
      next.reducedMotion ? 1 : 0,
      portraitVersion,
      next.updatedAt,
    );
    return { ...next, portraitVersion };
  });
}
export function restoreProfileDefaults(
  db: AppDatabase,
  user: string,
  deps: { now?: () => Date } = {},
): ProfilePreferences {
  return updateProfilePreferences(
    db,
    user,
    {
      displayName: '',
      portrait: null,
      language: 'en',
      colorChoice: 'default',
      reducedMotion: false,
    },
    deps,
  );
}
export function getProjectAppearance(db: AppDatabase, projectId: number): ProjectAppearance {
  const r = db
    .statement<{ theme: string; updated_at: string }>(
      'SELECT theme, updated_at FROM project_appearance WHERE project_id = ?',
    )
    .get(projectId);
  return r
    ? { projectId, theme: r.theme as Theme, updatedAt: r.updated_at }
    : { projectId, theme: 'default', updatedAt: null };
}
export function updateProjectAppearance(
  db: AppDatabase,
  projectId: number,
  theme: unknown,
  deps: { now?: () => Date } = {},
): ProjectAppearance {
  validateTheme(theme);
  const ts = iso(deps.now);
  withWriteTransaction(db, () => {
    db.statement(
      'INSERT INTO project_appearance (project_id,theme,updated_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET theme=excluded.theme,updated_at=excluded.updated_at',
    ).run(projectId, theme as Theme, ts);
  });
  return { projectId, theme: theme as Theme, updatedAt: ts };
}
export function restoreProjectAppearance(
  db: AppDatabase,
  projectId: number,
  deps: { now?: () => Date } = {},
): ProjectAppearance {
  return updateProjectAppearance(db, projectId, 'default', deps);
}
