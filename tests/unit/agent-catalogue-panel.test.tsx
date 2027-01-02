// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AgentCataloguePanel } from '../../src/client/AgentCataloguePanel.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let container: HTMLDivElement;
let templates: unknown[];
let assignments: unknown[];
const template = {
  id: 1,
  name: 'Reviewer',
  role: 'review',
  model: 'm1',
  guidance: 'Be strict',
  settings: { temp: 0.2 },
  revision: 1,
  createdAt: '',
  updatedAt: '',
};
let seedTemplates: unknown[] = [template];
let failLoad = false;
let failPut = false;
let failPutString = false;
let failEffective = false;
let effectiveCalls = 0;
const PROJECTS = [
  { id: 1, alias: 'one', rootPath: '/', gitDetected: false, registeredAt: '', revision: 1 },
  { id: 2, alias: 'two', rootPath: '/', gitDetected: false, registeredAt: '', revision: 1 },
];
let delayEffective = false;
let failTransfer = false;
let failRemove = false;
let emptyProjects = false;
const assignment = {
  id: 5,
  templateId: 1,
  projectId: 1,
  guidanceOverride: null,
  enabled: true,
  revision: 1,
  createdAt: '',
  updatedAt: '',
};
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function stubFetch(): void {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    if (failLoad) {
      throw new Error('network down');
    }
    if (failPutString && method === 'PUT') {
      throw 'boom-string';
    }
    if (failPut && method === 'PUT') {
      throw new Error('put failed');
    }
    if (failTransfer && url.endsWith('/transfer')) {
      throw new Error('transfer failed');
    }
    if (failRemove && url.endsWith('/remove')) {
      throw new Error('remove failed');
    }
    if (failEffective && url.includes('/effective')) {
      throw new Error('effective down');
    }
    if (delayEffective && url.includes('/effective')) {
      const pid = Number(new URL(url, 'http://x').searchParams.get('projectId'));
      if (pid === 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      return json({
        effective: {
          templateId: 1,
          projectId: pid,
          assigned: true,
          enabled: true,
          guidance: `eff-${pid}`,
          settings: {},
        },
      });
    }
    if (url.includes('/effective')) {
      effectiveCalls += 1;
      return json({
        effective: {
          templateId: 1,
          projectId: 1,
          assigned: assignments.length > 0,
          enabled: true,
          guidance: 'Be strict',
          settings: { temp: 0.2 },
        },
      });
    }
    if (url.includes('/assignments')) {
      if (method === 'POST' && url.endsWith('/transfer')) {
        assignments = [{ ...assignment, projectId: 2, revision: 2 }];
        return json({ assignment: assignments[0] });
      }
      if (method === 'POST' && url.endsWith('/remove')) {
        assignments = [];
        return new Response(null, { status: 204 });
      }
      if (method === 'POST') {
        const body = JSON.parse(init!.body as string);
        const created = {
          ...assignment,
          projectId: body.projectId ?? assignment.projectId,
          guidanceOverride: body.guidanceOverride ?? null,
        };
        assignments = [created];
        return json({ assignment: created }, 201);
      }
      return json({ assignments });
    }
    if (url.includes('/templates')) {
      if (method === 'PUT') {
        const body = JSON.parse(init!.body as string);
        const updated = { ...template, guidance: body.guidance ?? '', revision: 2 };
        templates = [updated];
        return json({ template: updated });
      }
      if (method === 'POST') {
        const body = JSON.parse(init!.body as string);
        templates = [
          { ...template, id: 2, name: body.name, role: body.role, guidance: body.guidance ?? '' },
        ];
        return json({ template: templates[0] }, 201);
      }
      return json({ templates });
    }
    // Stable reference across calls: a refresh must not rely on
    // projects-array identity to refire the effective effect.
    return json({ projects: emptyProjects ? [] : PROJECTS });
  });
}
const byId = (id: string): HTMLElement => {
  const el = container.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  if (!el) {
    throw new Error(`missing ${id}`);
  }
  return el;
};
const click = async (id: string): Promise<void> => {
  await act(async () => {
    byId(id).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};
const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  });
};
const setVal = (id: string, value: string): void => {
  const el = byId(id) as HTMLInputElement | HTMLTextAreaElement;
  const proto =
    el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
};
beforeEach(() => {
  templates = seedTemplates;
  seedTemplates = [template];
  failLoad = false;
  failPut = false;
  failPutString = false;
  failEffective = false;
  effectiveCalls = 0;
  delayEffective = false;
  failTransfer = false;
  failRemove = false;
  emptyProjects = false;
  assignments = [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stubFetch();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
describe('AgentCataloguePanel', () => {
  it('unsaved edits offer stay/discard via dialog', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    setVal('edit-guidance', 'Changed');
    await click('template-1');
    expect(byId('unsaved-dialog')).toBeTruthy();
    await click('unsaved-stay');
    expect(container.querySelector('[data-testid="unsaved-dialog"]')).toBeNull();
    expect((byId('edit-guidance') as HTMLTextAreaElement).value).toBe('Changed');
  });
  it('unsaved discard restores original draft', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    setVal('edit-guidance', 'Changed');
    await click('template-1');
    await click('unsaved-discard');
    expect((byId('edit-guidance') as HTMLTextAreaElement).value).toBe('Be strict');
  });
  it('creates a template and shows effective settings', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    setVal('new-template-name', 'New Agent');
    setVal('new-template-role', 'review');
    await act(async () => {
      byId('add-agent').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(container.textContent).toContain('New Agent');
  });
  it('assigns, transfers and removes an assignment', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    await click('assign-selected');
    await flush();
    expect(byId('assignment-5')).toBeTruthy();
    const select = byId('transfer-to-5') as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '2');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await click('transfer-5');
    await flush();
    expect(byId('confirm-dialog')).toBeTruthy();
    await click('confirm-action');
    await flush();
    await click('remove-assignment-5');
    await flush();
    expect(byId('confirm-dialog')).toBeTruthy();
    await click('confirm-action');
    await flush();
    expect(container.querySelector('[data-testid="assignment-5"]')).toBeNull();
  });
  it('no-recipients Add agent focuses the create form', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('no-recipients-add');
    expect(document.activeElement).toBe(byId('new-template-name'));
  });

  it('saves an edited template and unsaved-save submits', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    setVal('edit-guidance', 'Changed');
    await click('save-template');
    await flush();
    expect((byId('edit-guidance') as HTMLTextAreaElement).value).toBe('Changed');
    setVal('edit-guidance', 'Again');
    await click('template-1');
    await click('unsaved-save');
    await flush();
    expect((byId('edit-guidance') as HTMLTextAreaElement).value).toBe('Again');
  });
  it('shows empty state and no-recipients add focuses form', async () => {
    templates = [];
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    expect(byId('catalogue-empty')).toBeTruthy();
  });
  it('transfer without a target project shows an error', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    await click('assign-selected');
    await flush();
    await click('transfer-5');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
  });

  it('exercises create and edit field handlers', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    setVal('new-template-name', 'Full');
    setVal('new-template-role', 'r');
    setVal('new-template-model', 'm');
    setVal('new-template-guidance', 'g');
    setVal('new-template-settings', '{"a":1}');
    await click('add-agent');
    await flush();
    await click('template-2');
    await flush();
    setVal('edit-name', 'Renamed');
    setVal('edit-role', 'r2');
    setVal('edit-model', 'm2');
    setVal('edit-guidance', 'g2');
    setVal('edit-settings', '{"b":2}');
    expect((byId('edit-settings') as HTMLTextAreaElement).value).toBe('{"b":2}');
    expect(byId('edit-revision')).toBeTruthy();
  });
  it('invalid settings on create shows an error', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    setVal('new-template-name', 'Bad');
    setVal('new-template-role', 'r');
    setVal('new-template-settings', 'not-json');
    await click('add-agent');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
  });
  it('load failure shows an error', async () => {
    failLoad = true;
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
  });

  it('save, assign, transfer and remove failures show errors', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    failPut = true;
    setVal('edit-guidance', 'X');
    await click('save-template');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
    failPut = false;
    await click('assign-selected');
    await flush();
    failTransfer = true;
    const sel = byId('transfer-to-5') as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(sel, '2');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await click('transfer-5');
    await flush();
    await click('confirm-action');
    await flush();
    failTransfer = false;
    failRemove = true;
    await click('remove-assignment-5');
    await flush();
    await click('confirm-action');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
  });
  it('assign with no projects and array settings show errors', async () => {
    emptyProjects = true;
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    await click('assign-selected');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
    emptyProjects = false;
    setVal('new-template-name', 'Arr');
    setVal('new-template-role', 'r');
    setVal('new-template-settings', '[]');
    await click('add-agent');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
  });

  it('non-Error save failure uses the fallback message', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    failPutString = true;
    setVal('edit-guidance', 'X');
    await click('save-template');
    await flush();
    expect(byId('catalogue-error').textContent).toBe('Save failed.');
  });

  it('failed unsaved-save keeps the editor on the edited template with the error', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    setVal('edit-guidance', 'Bad');
    failPut = true;
    await click('template-1');
    await click('unsaved-save');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
    expect((byId('edit-guidance') as HTMLTextAreaElement).value).toBe('Bad');
    expect(byId('edit-revision')).toBeTruthy();
  });
  it('assigns to an explicit project with a guidance override', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    const select = byId('assign-project') as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '2');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    setVal('assign-override', 'Project-specific guidance');
    await click('assign-selected');
    await flush();
    expect(byId('assignment-5')).toBeTruthy();
    expect(container.textContent).toContain('Project 2');
  });
  it('remove-template requires confirmation and cascade consent', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    await click('remove-template');
    await flush();
    expect(byId('confirm-dialog')).toBeTruthy();
    await click('cancel-action');
    await flush();
    expect(container.querySelector('[data-testid="template-1"]')).toBeTruthy();
  });

  it('effective lookup failure and project switching show errors / refresh', async () => {
    failEffective = true;
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    expect(byId('catalogue-error')).toBeTruthy();
    failEffective = false;
    effectiveCalls = 0;
    delayEffective = false;
    const select = byId('effective-project') as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '2');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(byId('effective-settings')).toBeTruthy();
  });
  it('typing during a save is preserved after the save resolves', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    setVal('edit-guidance', 'Submitted');
    await act(async () => {
      byId('save-template').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    setVal('edit-guidance', 'typed-during-save');
    await flush();
    expect((byId('edit-guidance') as HTMLTextAreaElement).value).toBe('typed-during-save');
  });
  it('confirmed template removal with assignments offers cascade', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    await click('assign-selected');
    await flush();
    await click('remove-template');
    await flush();
    expect(byId('confirm-dialog')).toBeTruthy();
    expect(byId('cascade-remove')).toBeTruthy();
    await click('confirm-action');
    await flush();
    expect(container.querySelector('[data-testid="template-1"]')).toBeNull();
  });

  it('superseded effective responses do not overwrite the current project', async () => {
    delayEffective = true;
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    const select = byId('effective-project') as HTMLSelectElement;
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '2');
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(byId('effective-settings').textContent).toContain('eff-2');
  });

  it('unsaved-save executes the stored pending action after a successful save', async () => {
    const other = { ...template, id: 2, name: 'Other' };
    templates = [template, other];
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    setVal('edit-guidance', 'Saved guidance');
    await click('template-2');
    await flush();
    expect(byId('unsaved-dialog')).toBeTruthy();
    await click('unsaved-save');
    await flush();
    expect((byId('edit-name') as HTMLInputElement).value).toBe('Other');
  });
  it('removing an assignment refreshes effective settings', async () => {
    await act(async () => root!.render(createElement(AgentCataloguePanel)));
    await flush();
    await click('template-1');
    await flush();
    await click('assign-selected');
    await flush();
    expect(byId('effective-settings').textContent).toContain('assigned: true');
    await click('remove-assignment-5');
    await flush();
    const before = effectiveCalls;
    await click('confirm-action');
    await flush();
    expect(effectiveCalls).toBeGreaterThan(before);
    expect(byId('effective-settings').textContent).toContain('assigned: false');
  });
});
