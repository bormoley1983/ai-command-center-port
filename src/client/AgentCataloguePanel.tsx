import { useEffect, useState, type JSX } from 'react';
import * as api from './catalogue-api.js';
import type { Assignment, EffectiveSettings, Template } from './catalogue-api.js';
import { listProjects, type ProjectRecord } from './board-api.js';

interface Draft {
  name: string;
  role: string;
  model: string;
  guidance: string;
  settings: string;
}
const blank = (): Draft => ({ name: '', role: '', model: '', guidance: '', settings: '{}' });
const fromTemplate = (t: Template): Draft => ({
  name: t.name,
  role: t.role,
  model: t.model,
  guidance: t.guidance,
  settings: JSON.stringify(t.settings),
});
const errMsg = (e: unknown, fallback: string): string =>
  e instanceof Error ? e.message : fallback;
const parseSettings = (s: string): Record<string, unknown> => {
  try {
    const v = JSON.parse(s);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) {
      throw new Error();
    }
    return v as Record<string, unknown>;
  } catch {
    throw new Error('Settings must be a JSON object.');
  }
};

export function AgentCataloguePanel(): JSX.Element {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selected, setSelected] = useState<Template | null>(null);
  const [draft, setDraft] = useState<Draft>(blank());
  const [createDraft, setCreateDraft] = useState<Draft>(blank());
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [transferTo, setTransferTo] = useState<Record<number, number>>({});
  const [effective, setEffective] = useState<EffectiveSettings | null>(null);
  const dirty =
    selected !== null && JSON.stringify(draft) !== JSON.stringify(fromTemplate(selected));

  const reload = async (): Promise<void> => {
    try {
      setTemplates(await api.listTemplates());
      setAssignments(await api.listAssignments());
      const p = await listProjects();
      setProjects(p.projects);
    } catch {
      setError('Could not load the agent catalogue.');
    }
  };
  useEffect(() => {
    void reload();
  }, []);
  useEffect(() => {
    if (selected && projects.length > 0) {
      void api
        .fetchEffective(selected.id, projects[0]!.id)
        .then(setEffective)
        .catch(() => setError('Could not load effective settings.'));
    }
  }, [selected?.id, projects.length]);

  const guardUnsaved = (action: () => void): void => {
    if (dirty) {
      setPendingAction(() => action);
    } else {
      action();
    }
  };
  const select = (t: Template): void =>
    guardUnsaved(() => {
      setSelected(t);
      setDraft(fromTemplate(t));
      setEffective(null);
      setError(null);
    });
  const set = (patch: Partial<Draft>): void => setDraft((d) => ({ ...d, ...patch }));
  const setCreate = (patch: Partial<Draft>): void => setCreateDraft((d) => ({ ...d, ...patch }));

  const save = async (): Promise<void> => {
    if (!selected) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateTemplate(selected.id, {
        ...draft,
        settings: parseSettings(draft.settings),
        expectedRevision: selected.revision,
      });
      setSelected(updated);
      setDraft(fromTemplate(updated));
      await reload();
    } catch (e) {
      setError(errMsg(e, 'Save failed.'));
    } finally {
      setBusy(false);
    }
  };
  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createTemplate({
        ...createDraft,
        settings: parseSettings(createDraft.settings),
      });
      setCreateDraft(blank());
      select(created);
      await reload();
    } catch (e) {
      setError(errMsg(e, 'Create failed.'));
    } finally {
      setBusy(false);
    }
  };
  const addAssignment = async (templateId: number): Promise<void> => {
    if (!projects[0]) {
      setError('Add a project first.');
      return;
    }
    try {
      await api.createAssignment({ templateId, projectId: projects[0].id });
      await reload();
    } catch (e) {
      setError(errMsg(e, 'Assign failed.'));
    }
  };
  const transfer = async (a: Assignment): Promise<void> => {
    const to = transferTo[a.id];
    if (!to) {
      setError('Choose a target project.');
      return;
    }
    try {
      await api.transferAssignment(a.id, to, a.revision);
      await reload();
    } catch (e) {
      setError(errMsg(e, 'Transfer failed.'));
    }
  };
  const remove = async (a: Assignment): Promise<void> => {
    try {
      await api.removeAssignment(a.id, a.revision);
      await reload();
    } catch (e) {
      setError(errMsg(e, 'Removal failed.'));
    }
  };

  return (
    <section data-testid="agent-catalogue-panel" aria-label="Agent catalogue">
      <h2>Agent catalogue</h2>
      {error && (
        <p role="alert" data-testid="catalogue-error">
          {error}
        </p>
      )}
      <h3>Templates</h3>
      {templates.length === 0 && <p data-testid="catalogue-empty">No agent templates yet.</p>}
      <ul>
        {templates.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              data-testid={`template-${t.id}`}
              aria-pressed={selected?.id === t.id}
              onClick={() => select(t)}
            >
              {t.name} ({t.role})
            </button>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
        aria-label="Add agent template"
      >
        <label>
          Name{' '}
          <input
            data-testid="new-template-name"
            value={createDraft.name}
            onChange={(e) => setCreate({ name: e.target.value })}
          />
        </label>
        <label>
          Role{' '}
          <input
            data-testid="new-template-role"
            value={createDraft.role}
            onChange={(e) => setCreate({ role: e.target.value })}
          />
        </label>
        <label>
          Model{' '}
          <input
            data-testid="new-template-model"
            value={createDraft.model}
            onChange={(e) => setCreate({ model: e.target.value })}
          />
        </label>
        <label>
          Guidance{' '}
          <textarea
            data-testid="new-template-guidance"
            value={createDraft.guidance}
            onChange={(e) => setCreate({ guidance: e.target.value })}
          />
        </label>
        <label>
          Settings (JSON){' '}
          <textarea
            data-testid="new-template-settings"
            value={createDraft.settings}
            onChange={(e) => setCreate({ settings: e.target.value })}
          />
        </label>
        <button type="submit" data-testid="add-agent" disabled={busy}>
          Add agent
        </button>
      </form>
      {selected && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          aria-label="Edit agent template"
        >
          <h3>Edit: {selected.name}</h3>
          <label>
            Name{' '}
            <input
              data-testid="edit-name"
              value={draft.name}
              onChange={(e) => set({ name: e.target.value })}
            />
          </label>
          <label>
            Role{' '}
            <input
              data-testid="edit-role"
              value={draft.role}
              onChange={(e) => set({ role: e.target.value })}
            />
          </label>
          <label>
            Model{' '}
            <input
              data-testid="edit-model"
              value={draft.model}
              onChange={(e) => set({ model: e.target.value })}
            />
          </label>
          <label>
            Guidance{' '}
            <textarea
              data-testid="edit-guidance"
              value={draft.guidance}
              onChange={(e) => set({ guidance: e.target.value })}
            />
          </label>
          <label>
            Settings (JSON){' '}
            <textarea
              data-testid="edit-settings"
              value={draft.settings}
              onChange={(e) => set({ settings: e.target.value })}
            />
          </label>
          <p data-testid="edit-revision">Revision {selected.revision}</p>
          <button type="submit" data-testid="save-template" disabled={busy}>
            Save
          </button>
        </form>
      )}
      {effective && (
        <p data-testid="effective-settings">
          Effective guidance: {effective.guidance} (assigned: {String(effective.assigned)})
        </p>
      )}
      <h3>Project assignments</h3>
      {assignments.length === 0 && (
        <p>
          No recipients.{' '}
          <button
            type="button"
            data-testid="no-recipients-add"
            onClick={() =>
              (
                document.querySelector(
                  '[data-testid="new-template-name"]',
                ) as HTMLInputElement | null
              )?.focus()
            }
          >
            Add agent
          </button>
        </p>
      )}
      <ul>
        {assignments.map((a) => (
          <li key={a.id} data-testid={`assignment-${a.id}`}>
            Template {a.templateId} → Project {a.projectId}
            <label>
              Transfer to{' '}
              <select
                data-testid={`transfer-to-${a.id}`}
                value={transferTo[a.id] ?? ''}
                onChange={(e) => setTransferTo((m) => ({ ...m, [a.id]: Number(e.target.value) }))}
              >
                <option value="">Choose…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.alias} (id {p.id})
                  </option>
                ))}
              </select>
            </label>
            <button type="button" data-testid={`transfer-${a.id}`} onClick={() => void transfer(a)}>
              Transfer
            </button>
            <button
              type="button"
              data-testid={`remove-assignment-${a.id}`}
              onClick={() => void remove(a)}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <button
          type="button"
          data-testid="assign-selected"
          onClick={() => void addAssignment(selected.id)}
        >
          Assign to first project
        </button>
      )}
      {pendingAction && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Unsaved edits"
          data-testid="unsaved-dialog"
        >
          <p>You have unsaved edits. Save, discard, or stay?</p>
          <button
            type="button"
            data-testid="unsaved-save"
            onClick={() => {
              const a = pendingAction;
              setPendingAction(null);
              void save().then(a);
            }}
          >
            Save
          </button>
          <button
            type="button"
            data-testid="unsaved-discard"
            onClick={() => {
              const a = pendingAction;
              setPendingAction(null);
              if (selected) {
                setDraft(fromTemplate(selected));
              }
              a();
            }}
          >
            Discard
          </button>
          <button type="button" data-testid="unsaved-stay" onClick={() => setPendingAction(null)}>
            Stay
          </button>
        </div>
      )}
    </section>
  );
}
