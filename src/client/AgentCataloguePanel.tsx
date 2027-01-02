import { useEffect, useRef, useState, type JSX } from 'react';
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
type PendingConfirm =
  | { kind: 'transfer'; assignment: Assignment }
  | { kind: 'remove-assignment'; assignment: Assignment }
  | { kind: 'remove-template'; template: Template };

export function AgentCataloguePanel(): JSX.Element {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selected, setSelected] = useState<Template | null>(null);
  const [draft, setDraft] = useState<Draft>(blank());
  const [createDraft, setCreateDraft] = useState<Draft>(blank());
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const templatesRef = useRef(templates);
  templatesRef.current = templates;
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [transferTo, setTransferTo] = useState<Record<number, number>>({});
  const [effective, setEffective] = useState<EffectiveSettings | null>(null);
  const [assignProjectId, setAssignProjectId] = useState<number | ''>('');
  const [assignOverride, setAssignOverride] = useState('');
  const [effectiveProjectId, setEffectiveProjectId] = useState<number | ''>('');
  const [cascade, setCascade] = useState(false);
  const draftRef = useRef(draft);
  const effectiveSeq = useRef(0);
  draftRef.current = draft;
  const dirty =
    selected !== null && JSON.stringify(draft) !== JSON.stringify(fromTemplate(selected));

  const refreshEffective = (projectId?: number): void => {
    if (!selected) {
      return;
    }
    const pid = projectId ?? (effectiveProjectId === '' ? projects[0]?.id : effectiveProjectId);
    if (pid !== undefined) {
      void loadEffective(selected.id, pid);
    }
  };

  const loadEffective = async (templateId: number, projectId: number): Promise<void> => {
    const seq = ++effectiveSeq.current;
    try {
      const result = await api.fetchEffective(templateId, projectId);
      if (seq === effectiveSeq.current) {
        setEffective(result);
      }
    } catch {
      if (seq === effectiveSeq.current) {
        setError('Could not load effective settings.');
      }
    }
  };

  const reload = async (): Promise<void> => {
    try {
      const [nextTemplates, nextAssignments, p] = await Promise.all([
        api.listTemplates(),
        api.listAssignments(),
        listProjects(),
      ]);
      setTemplates(Array.isArray(nextTemplates) ? nextTemplates : []);
      setAssignments(Array.isArray(nextAssignments) ? nextAssignments : []);
      const nextProjects = Array.isArray(p?.projects) ? p.projects : [];
      setProjects(nextProjects);
      if (selected) {
        const fresh = nextTemplates.find((t) => t.id === selected.id);
        if (fresh && !dirty) {
          setSelected(fresh);
          setDraft(fromTemplate(fresh));
        }
      }
    } catch {
      setError('Could not load the agent catalogue.');
    }
  };
  useEffect(() => {
    void reload();
  }, []);
  useEffect(() => {
    const projectId = effectiveProjectId === '' ? projects[0]?.id : effectiveProjectId;
    if (selected && projectId !== undefined) {
      void loadEffective(selected.id, projectId);
    }
  }, [selected?.id, effectiveProjectId, projects[0]?.id]);

  const guardUnsaved = (action: () => void): void => {
    if (dirty) {
      setPendingAction(() => action);
    } else {
      action();
    }
  };
  const applySelect = (t: Template): void => {
    setSelected(t);
    setDraft(fromTemplate(t));
    setEffective(null);
    setError(null);
  };
  const select = (t: Template): void =>
    guardUnsaved(() => {
      const fresh = templatesRef.current.find((x) => x.id === t.id) ?? t;
      applySelect(fresh);
    });
  const set = (patch: Partial<Draft>): void => setDraft((d) => ({ ...d, ...patch }));
  const setCreate = (patch: Partial<Draft>): void => setCreateDraft((d) => ({ ...d, ...patch }));

  const save = async (): Promise<Template | null> => {
    const target = selected!;
    const submitted = draft;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.updateTemplate(target.id, {
        ...submitted,
        settings: parseSettings(submitted.settings),
        expectedRevision: target.revision,
      });
      // Preserve typing made after submission: only reset the draft when
      // it is still exactly what was submitted.
      if (draftRef.current === submitted) {
        setDraft(fromTemplate(updated));
      }
      setSelected(updated);
      // Keep the ref fresh for pending actions executed right after save.
      templatesRef.current = templatesRef.current.map((t) => (t.id === updated.id ? updated : t));
      await reload();
      return updated;
    } catch (e) {
      setError(errMsg(e, 'Save failed.'));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const create = async (): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createTemplate({
        ...createDraft,
        settings: parseSettings(createDraft.settings),
      });
      setCreateDraft(blank());
      setSelected(created);
      setDraft(fromTemplate(created));
      setEffective(null);
      await reload();
      return true;
    } catch (e) {
      setError(errMsg(e, 'Create failed.'));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const addAssignment = async (templateId: number): Promise<void> => {
    const targetProjectId = assignProjectId === '' ? projects[0]?.id : assignProjectId;
    if (targetProjectId === undefined) {
      setError('Choose a project to assign to.');
      return;
    }
    setBusy(true);
    try {
      await api.createAssignment({
        templateId,
        projectId: targetProjectId,
        guidanceOverride: assignOverride.trim() || undefined,
      });
      await reload();
      refreshEffective();
    } catch (e) {
      setError(errMsg(e, 'Assign failed.'));
    } finally {
      setBusy(false);
    }
  };
  const doTransfer = async (a: Assignment): Promise<void> => {
    const to = transferTo[a.id]!;
    setBusy(true);
    try {
      await api.transferAssignment(a.id, to, a.revision);
      await reload();
      refreshEffective(to);
    } catch (e) {
      setError(errMsg(e, 'Transfer failed.'));
    } finally {
      setBusy(false);
    }
  };
  const doRemoveAssignment = async (a: Assignment): Promise<void> => {
    setBusy(true);
    try {
      await api.removeAssignment(a.id, a.revision);
      await reload();
      refreshEffective();
    } catch (e) {
      setError(errMsg(e, 'Removal failed.'));
    } finally {
      setBusy(false);
    }
  };
  const doRemoveTemplate = async (t: Template): Promise<void> => {
    setBusy(true);
    try {
      await api.removeTemplate(t.id, t.revision, cascade);
      if (selected?.id === t.id) {
        setSelected(null);
        setDraft(blank());
        setEffective(null);
      }
      await reload();
    } catch (e) {
      setError(errMsg(e, 'Removal failed.'));
    } finally {
      setBusy(false);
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
          <button
            type="button"
            data-testid="remove-template"
            disabled={busy}
            onClick={() => setConfirm({ kind: 'remove-template', template: selected })}
          >
            Remove template
          </button>
        </form>
      )}
      {selected && (
        <div>
          <label>
            Effective for project{' '}
            <select
              data-testid="effective-project"
              value={String(effectiveProjectId)}
              onChange={(e) => setEffectiveProjectId(Number(e.target.value))}
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.alias} (id {p.id})
                </option>
              ))}
            </select>
          </label>
          {effective && (
            <p data-testid="effective-settings">
              Effective guidance: {effective.guidance} (assigned: {String(effective.assigned)});
              settings: {JSON.stringify(effective.settings)}
            </p>
          )}
        </div>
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
            {a.guidanceOverride ? ` (override: ${a.guidanceOverride})` : ''}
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
            <button
              type="button"
              data-testid={`transfer-${a.id}`}
              disabled={busy}
              onClick={() => {
                if (!transferTo[a.id]) {
                  setError('Choose a target project.');
                  return;
                }
                setConfirm({ kind: 'transfer', assignment: a });
              }}
            >
              Transfer
            </button>
            <button
              type="button"
              data-testid={`remove-assignment-${a.id}`}
              disabled={busy}
              onClick={() => setConfirm({ kind: 'remove-assignment', assignment: a })}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {selected && (
        <div>
          <label>
            Assign to project{' '}
            <select
              data-testid="assign-project"
              value={String(assignProjectId)}
              onChange={(e) => setAssignProjectId(Number(e.target.value))}
            >
              <option value="">Choose…</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.alias} (id {p.id})
                </option>
              ))}
            </select>
          </label>
          <label>
            Guidance override{' '}
            <input
              data-testid="assign-override"
              value={assignOverride}
              onChange={(e) => setAssignOverride(e.target.value)}
            />
          </label>
          <button
            type="button"
            data-testid="assign-selected"
            disabled={busy}
            onClick={() => void addAssignment(selected.id)}
          >
            Assign selected
          </button>
        </div>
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
            disabled={busy}
            onClick={async () => {
              const action = pendingAction;
              if (await save()) {
                setPendingAction(null);
                action?.();
              }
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
              setDraft(fromTemplate(selected!));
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
      {confirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm action"
          data-testid="confirm-dialog"
        >
          <p>
            {confirm.kind === 'transfer' &&
              `Transfer assignment ${confirm.assignment.id} to project ${transferTo[confirm.assignment.id]}?`}
            {confirm.kind === 'remove-assignment' && `Remove assignment ${confirm.assignment.id}?`}
            {confirm.kind === 'remove-template' &&
              `Remove template "${confirm.template.name}"? ${
                assignments.some((a) => a.templateId === confirm.template.id)
                  ? `It has ${assignments.filter((a) => a.templateId === confirm.template.id).length} assignment(s).`
                  : 'It has no assignments.'
              }`}
          </p>
          {confirm.kind === 'remove-template' &&
            assignments.some((a) => a.templateId === confirm.template.id) && (
              <label>
                <input
                  type="checkbox"
                  data-testid="cascade-remove"
                  checked={cascade}
                  onChange={(e) => setCascade(e.target.checked)}
                />{' '}
                Also remove its assignments
              </label>
            )}
          <button
            type="button"
            data-testid="confirm-action"
            disabled={busy}
            onClick={async () => {
              const action = confirm;
              setConfirm(null);
              if (action.kind === 'transfer') {
                await doTransfer(action.assignment);
              } else if (action.kind === 'remove-assignment') {
                await doRemoveAssignment(action.assignment);
              } else {
                await doRemoveTemplate(action.template);
              }
            }}
          >
            Confirm
          </button>
          <button type="button" data-testid="cancel-action" onClick={() => setConfirm(null)}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
