import { useEffect, useRef, useState, type JSX } from 'react';
import {
  createSavedReply,
  deleteSavedReply,
  fetchAppearance,
  fetchProfile,
  listSavedReplies,
  restoreAppearance,
  restoreProfile,
  updateAppearance,
  updateProfile,
  updateSavedReply,
  type Profile,
  type SavedReply,
} from './preferences-api.js';
import { HostPanel } from './HostPanel.js';
import {
  applyInsertion,
  createUndoStack,
  initialsFor,
  themeStyle,
  undoInsertion,
} from './preferences.js';

export function PreferencesPanel({
  username,
  projectId,
}: {
  username: string;
  projectId?: number;
}): JSX.Element {
  const [replies, setReplies] = useState<SavedReply[]>([]);
  const [name, setName] = useState('');
  const [buttonLabel, setButtonLabel] = useState('');
  const [text, setText] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [release, setRelease] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [colorChoice, setColorChoice] = useState('default');
  const [reducedMotion, setReducedMotion] = useState(false);
  const [theme, setTheme] = useState('default');
  const [draftStack, setDraftStack] = useState(() => createUndoStack());
  const [preview, setPreview] = useState<string | null>(null);
  const [portrait, setPortrait] = useState('');
  const [savingReply, setSavingReply] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  // Set once the user edits a profile field: a late initial fetchProfile
  // response must not clobber in-progress edits (it previously reset a
  // just-filled display name, so Save persisted '').
  const profileEditedRef = useRef(false);

  const refresh = async (): Promise<void> => {
    try {
      setReplies(await listSavedReplies());
    } catch {
      setError('Could not load saved replies.');
    }
    try {
      const p = await fetchProfile();
      setProfile(p.profile);
      setRelease(p.release.version);
      if (!profileEditedRef.current) {
        setDisplayName(p.profile.displayName);
        setColorChoice(p.profile.colorChoice);
        setReducedMotion(p.profile.reducedMotion);
        setPortrait(p.profile.portrait ?? '');
      }
    } catch {
      /* shown on save */
    }
    if (projectId !== undefined) {
      try {
        setTheme((await fetchAppearance(projectId)).theme);
      } catch {
        /* default */
      }
    }
  };
  useEffect(() => {
    void refresh();
  }, [projectId]);

  const saveReply = async (): Promise<void> => {
    if (savingReply) {
      return;
    }
    setSavingReply(true);
    setError(null);
    try {
      const body = { name, text, buttonLabel: buttonLabel || null };
      if (editingId === null) {
        await createSavedReply(body);
      } else {
        await updateSavedReply(editingId, body);
      }
      setName('');
      setButtonLabel('');
      setText('');
      setEditingId(null);
      await refresh();
    } catch {
      setError('Could not save reply. A duplicate label needs a different name.');
    } finally {
      setSavingReply(false);
    }
  };
  const saveProfile = async (): Promise<void> => {
    if (savingProfile) {
      return;
    }
    setSavingProfile(true);
    try {
      const body: Record<string, unknown> = { displayName, colorChoice, reducedMotion };
      if (portrait !== (profile?.portrait ?? '')) {
        body.portrait = portrait || null;
      }
      const saved = await updateProfile(body);
      setProfile(saved);
      setDisplayName(saved.displayName);
      setColorChoice(saved.colorChoice);
      setReducedMotion(saved.reducedMotion);
      profileEditedRef.current = false;
    } catch {
      setError('Could not save profile. Check portrait size/type and color contrast.');
    } finally {
      setSavingProfile(false);
    }
  };
  const insertReply = (reply: SavedReply): void => {
    setDraftStack((s) => applyInsertion(s, reply.text));
    setPreview(`Inserted into draft (not sent): ${reply.text}`);
  };
  return (
    <section aria-label="Preferences" data-testid="preferences-panel" style={themeStyle(theme)}>
      <h2>Preferences</h2>
      <p data-testid="release-info">Release: {release || 'unknown'}</p>
      <HostPanel />
      <p data-testid="identity-preview">
        {profile?.portrait ? (
          <img alt="" src={profile.portrait} style={{ maxWidth: 48 }} />
        ) : (
          <span aria-hidden="true">{initialsFor(displayName, username)}</span>
        )}
        <span>{displayName || username}</span>
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void saveProfile();
        }}
      >
        <label>
          Display name{' '}
          <input
            data-testid="display-name"
            value={displayName}
            onChange={(e) => {
              profileEditedRef.current = true;
              setDisplayName(e.target.value);
            }}
          />
        </label>
        <label>
          Language{' '}
          <select data-testid="language" value="en" disabled>
            <option value="en">English</option>
          </select>
        </label>
        <label>
          Color choice
          <select
            data-testid="color-choice"
            value={colorChoice}
            onChange={(e) => {
              profileEditedRef.current = true;
              setColorChoice(e.target.value);
            }}
          >
            {['default', 'dark', 'light', 'high-contrast'].map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            data-testid="reduced-motion"
            checked={reducedMotion}
            onChange={(e) => {
              profileEditedRef.current = true;
              setReducedMotion(e.target.checked);
            }}
          />{' '}
          Reduced motion
        </label>
        <label>
          Portrait (data URL, max 256 KiB){' '}
          <input
            data-testid="portrait"
            value={portrait}
            onChange={(e) => {
              profileEditedRef.current = true;
              setPortrait(e.target.value);
            }}
          />
        </label>
        <button type="submit" data-testid="save-profile" disabled={savingProfile}>
          Save profile
        </button>
        <button
          type="button"
          data-testid="restore-profile"
          onClick={() => void restoreProfile().then(setProfile)}
        >
          Restore default
        </button>
      </form>
      {projectId !== undefined && (
        <div>
          <h3>Project appearance</h3>
          <label>
            Theme
            <select
              data-testid="project-theme"
              value={theme}
              onChange={(e) => {
                setTheme(e.target.value);
                void updateAppearance(projectId, e.target.value);
              }}
            >
              {['default', 'dark', 'light', 'high-contrast'].map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            data-testid="restore-appearance"
            onClick={() => void restoreAppearance(projectId).then((a) => setTheme(a.theme))}
          >
            Restore default
          </button>
        </div>
      )}
      <h3>Saved replies (private to this account)</h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void saveReply();
        }}
      >
        <label>
          Label{' '}
          <input data-testid="reply-name" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Button label (optional){' '}
          <input
            data-testid="reply-button-label"
            value={buttonLabel}
            onChange={(e) => setButtonLabel(e.target.value)}
          />
        </label>
        <label>
          Text{' '}
          <textarea
            data-testid="reply-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button type="submit" data-testid="save-reply" disabled={savingReply}>
          {editingId === null ? 'Add reply' : 'Save changes'}
        </button>
      </form>
      <ul>
        {replies.map((r) => (
          <li key={r.id} data-testid={`saved-reply-${r.id}`}>
            <button
              type="button"
              data-testid={`insert-reply-${r.id}`}
              onClick={() => insertReply(r)}
            >
              {r.buttonLabel ?? r.name}
            </button>
            <span>
              {r.name}: {r.text}
            </span>
            <button
              type="button"
              onClick={() => {
                setEditingId(r.id);
                setName(r.name);
                setButtonLabel(r.buttonLabel ?? '');
                setText(r.text);
              }}
            >
              Edit
            </button>
            <button type="button" onClick={() => void deleteSavedReply(r.id).then(refresh)}>
              Delete
            </button>
          </li>
        ))}
      </ul>
      <div>
        <h3>Draft preview</h3>
        <p data-testid="draft-preview">{draftStack.text}</p>
        <button
          type="button"
          data-testid="undo-insert"
          onClick={() => setDraftStack(undoInsertion)}
        >
          Undo insertion
        </button>
        {preview && (
          <p role="status" data-testid="insert-preview">
            {preview}
          </p>
        )}
      </div>
      {error && (
        <p role="alert" data-testid="preferences-error">
          {error}
        </p>
      )}
    </section>
  );
}
