import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/db/database.js';
import { runMigrations } from '../../src/server/db/migrations.js';
import { allMigrations } from '../../src/server/db/migrations-baseline.js';
import {
  contrastRatio,
  initialsFor,
  insertAtCursor,
  validateDisplayName,
  validateLanguage,
  validatePortrait,
  validateReply,
  validateTheme,
} from '../../src/server/preferences/validate.js';
import {
  createSavedReply,
  deleteSavedReply,
  getProfilePreferences,
  restoreProfileDefaults,
  updateProfilePreferences,
  updateSavedReply,
} from '../../src/server/preferences/store.js';
import {
  applyInsertion,
  createUndoStack,
  themeStyle,
  undoInsertion,
} from '../../src/client/preferences.js';

const db = openDatabase({ path: ':memory:' });
runMigrations(db, allMigrations);

describe('D7a/D7b validation', () => {
  it('contrast rejects low contrast and accepts themes', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 0);
    expect(() => validateTheme('neon')).toThrow(/Unknown theme/);
    expect(() => validateTheme('light')).not.toThrow();
    expect(initialsFor('Ada Lovelace', 'x')).toBe('AL');
    expect(initialsFor('', 'owner')).toBe('O');
  });
  it('reply validation and portrait bounds', () => {
    expect(validateReply({ name: ' Hi ', text: 'hello', buttonLabel: 'Hi!' }).name).toBe('Hi');
    expect(() => validateReply({ name: '', text: 'x' })).toThrow();
    expect(() => validateReply({ name: 'a', text: '' })).toThrow();
    expect(() => validatePortrait('data:image/gif;base64,AA==')).toThrow(/PNG/);
    expect(validatePortrait(`data:image/png;base64,${'A'.repeat(8)}`)).toContain('png');
    expect(() => validatePortrait(`data:image/png;base64,${'A'.repeat(400000)}`)).toThrow(/256/);
  });
  it('cursor insertion clamps and undo restores', () => {
    expect(insertAtCursor('ab', 99, 'X')).toEqual({ text: 'abX', cursor: 3 });
    expect(insertAtCursor('ab', -1, 'X')).toEqual({ text: 'Xab', cursor: 1 });
    const s = applyInsertion(createUndoStack('hi', 2), '!');
    expect(s.text).toBe('hi!');
    expect(undoInsertion(s).text).toBe('hi');
    expect(undoInsertion(createUndoStack()).text).toBe('');
    expect(themeStyle('nope')).toEqual(themeStyle('default'));
  });
});

describe('D7a/D7b store', () => {
  it('CRUD, duplicate correction, per-account privacy', () => {
    const r = createSavedReply(db, 'alice', { name: 'Greet', text: 'Hello', buttonLabel: 'Hi' });
    expect(() => createSavedReply(db, 'alice', { name: 'greet', text: 'x' })).toThrow(
      /already exists/,
    );
    expect(createSavedReply(db, 'bob', { name: 'Greet', text: 'Bob hello' }).text).toContain('Bob');
    expect(updateSavedReply(db, 'alice', r.id, { name: 'Greet2', text: 'Hey' }).name).toBe(
      'Greet2',
    );
    expect(() => updateSavedReply(db, 'bob', r.id, { name: 'x', text: 'y' })).toThrow(/not found/);
    deleteSavedReply(db, 'alice', r.id);
    expect(() => deleteSavedReply(db, 'alice', r.id)).toThrow(/not found/);
  });
  it('profile portrait versioning preserves other fields; restore defaults', () => {
    updateProfilePreferences(db, 'alice', { displayName: 'Ada', colorChoice: 'light' });
    const p1 = updateProfilePreferences(db, 'alice', {
      portrait: `data:image/png;base64,${'A'.repeat(8)}`,
    });
    expect(p1.portraitVersion).toBe(1);
    expect(p1.displayName).toBe('Ada');
    const p2 = updateProfilePreferences(db, 'alice', { displayName: 'Ada L' });
    expect(p2.portraitVersion).toBe(1); // unchanged portrait: no bump, evidence unaffected
    expect(restoreProfileDefaults(db, 'alice').colorChoice).toBe('default');
    expect(getProfilePreferences(db, 'newbie').displayName).toBe('');
  });
});

describe('extra branch coverage', () => {
  it('validation edges', () => {
    expect(() => contrastRatio('red', '#000000')).toThrow(/RRGGBB/);
    expect(() => validateReply({ name: 'a', text: 'x', buttonLabel: 'y'.repeat(25) })).toThrow(
      /24/,
    );
    expect(validateReply({ name: 'a', text: 'x', buttonLabel: '' }).buttonLabel).toBeNull();
    expect(validateReply({ name: 'a', text: 'x', buttonLabel: null }).buttonLabel).toBeNull();
    expect(() => validateDisplayName(42)).toThrow();
    expect(validateLanguage('fr')).toBe('en');
    expect(validatePortrait('')).toBeNull();
    expect(validatePortrait(null)).toBeNull();
    expect(initialsFor('  ', ' ')).toBe('?');
  });
  it('store edges', async () => {
    const { getProjectAppearance, restoreProjectAppearance, updateProjectAppearance } =
      await import('../../src/server/preferences/store.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { registerProject } = await import('../../src/server/workspace/registration.js');
    const project = registerProject(
      db,
      { path: mkdtempSync(join(tmpdir(), 'd7-unit-')), alias: 'unit' },
      { actor: 'carol' },
    );
    expect(getProjectAppearance(db, project.id).theme).toBe('default');
    expect(updateProjectAppearance(db, project.id, 'dark').theme).toBe('dark');
    expect(restoreProjectAppearance(db, project.id).theme).toBe('default');
    expect(() => updateProjectAppearance(db, project.id, 'neon')).toThrow();
    expect(() => updateProfilePreferences(db, 'carol', { reducedMotion: 'yes' })).toThrow(
      /boolean/,
    );
    expect(() => updateProfilePreferences(db, 'carol', { colorChoice: 'neon' })).toThrow();
    const r = createSavedReply(db, 'carol', { name: 'One', text: '1' });
    createSavedReply(db, 'carol', { name: 'Two', text: '2' });
    expect(() => updateSavedReply(db, 'carol', r.id, { name: 'two', text: 'x' })).toThrow(
      /already exists/,
    );
  });
});
