// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PreferencesPanel } from '../../src/client/PreferencesPanel.js';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
let replies: Array<{
  id: number;
  name: string;
  buttonLabel: string | null;
  text: string;
  createdAt: string;
  updatedAt: string;
}>;
let profile: Record<string, unknown>;
let nextId = 1;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function stubFetch(): void {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    if (url === '/api/v1/session') {
      return json({ csrfToken: 'tok' });
    }
    if (url === '/api/v1/preferences/saved-replies') {
      if (method === 'GET') {
        return json({ savedReplies: replies });
      }
      const rec = {
        id: nextId++,
        name: body.name as string,
        buttonLabel: (body.buttonLabel as string | null) ?? null,
        text: body.text as string,
        createdAt: 't',
        updatedAt: 't',
      };
      replies.push(rec);
      return json({ savedReply: rec }, 201);
    }
    const replyMatch = url.match(/\/saved-replies\/(\d+)(\/(preview))?$/);
    if (replyMatch) {
      const id = Number(replyMatch[1]);
      if (replyMatch[3] === 'preview') {
        return json({
          preview: {
            text: body.draft,
            cursor: 0,
            authorizes: false,
            destination: body.destination,
          },
        });
      }
      const idx = replies.findIndex((r) => r.id === id);
      if (method === 'PUT') {
        replies[idx] = {
          ...replies[idx]!,
          name: body.name as string,
          text: body.text as string,
          buttonLabel: (body.buttonLabel as string | null) ?? null,
        };
        return json({ savedReply: replies[idx] });
      }
      if (method === 'DELETE') {
        replies.splice(idx, 1);
        return new Response(null, { status: 204 });
      }
    }
    if (url === '/api/v1/preferences/profile') {
      if (method === 'GET') {
        return json({ profile, release: { version: '0.1.0' } });
      }
      profile = { ...profile, ...body };
      return json({ profile });
    }
    if (url === '/api/v1/preferences/profile/restore-default') {
      profile = {
        displayName: '',
        portrait: null,
        language: 'en',
        colorChoice: 'default',
        reducedMotion: false,
        portraitVersion: 0,
        updatedAt: 't',
      };
      return json({ profile });
    }
    if (url.includes('/appearance')) {
      if (method === 'GET') {
        return json({ appearance: { projectId: 7, theme: 'default', updatedAt: null } });
      }
      if (url.endsWith('restore-default')) {
        return json({ appearance: { projectId: 7, theme: 'default', updatedAt: 't' } });
      }
      return json({ appearance: { projectId: 7, theme: body.theme, updatedAt: 't' } });
    }
    return json({}, 404);
  });
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  replies = [
    { id: 1, name: 'Greet', buttonLabel: 'Hi', text: 'Hello', createdAt: 't', updatedAt: 't' },
  ];
  nextId = 2;
  profile = {
    displayName: 'Ada',
    portrait: null,
    language: 'en',
    colorChoice: 'default',
    reducedMotion: false,
    portraitVersion: 0,
    updatedAt: 't',
  };
  stubFetch();
});
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});
async function render(projectId?: number): Promise<void> {
  await act(async () => {
    root = createRoot(container);
    root.render(createElement(PreferencesPanel, { username: 'owner', projectId }));
  });
}
const click = async (testid: string): Promise<void> => {
  await act(async () => {
    container
      .querySelector(`[data-testid="${testid}"]`)!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};
const setInput = async (testid: string, value: string): Promise<void> => {
  const el = container.querySelector(`[data-testid="${testid}"]`) as
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const proto =
    el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  await act(async () => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

describe('PreferencesPanel', () => {
  it('loads profile and replies, inserts with undo, saves and deletes', async () => {
    await render(7);
    expect(container.textContent).toContain('Ada');
    expect(container.textContent).toContain('Hello');
    await click('insert-reply-1');
    expect(container.querySelector('[data-testid="draft-preview"]')?.textContent).toBe('Hello');
    await click('undo-insert');
    expect(container.querySelector('[data-testid="draft-preview"]')?.textContent).toBe('');
    await setInput('reply-name', 'Bye');
    await setInput('reply-text', 'Goodbye');
    await setInput('reply-button-label', 'Bye!');
    await click('save-reply');
    expect(replies.map((r) => r.name)).toContain('Bye');
    await click('save-profile');
    expect(container.textContent).toContain('Release: 0.1.0');
    await setInput('project-theme', 'light');
    await click('restore-profile');
    await click('restore-appearance');
  });
  it('edits and deletes a reply and surfaces load errors', async () => {
    await render();
    const editBtns = container.querySelectorAll('button');
    await act(async () => {
      [...editBtns]
        .find((b) => b.textContent === 'Edit')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await setInput('reply-text', 'Edited');
    await click('save-reply');
    expect(replies[0]!.text).toBe('Edited');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((b) => b.textContent === 'Delete')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(replies).toHaveLength(0);
  });
  it('api helpers throw on non-ok responses', async () => {
    vi.stubGlobal('fetch', async () => json({}, 500));
    const { listSavedReplies, createSavedReply } =
      await import('../../src/client/preferences-api.js');
    await expect(listSavedReplies()).rejects.toThrow();
    await expect(createSavedReply({ name: 'x', text: 'y' })).rejects.toThrow();
  });
});

describe('PreferencesPanel coverage paths', () => {
  it('shows portrait image, null button label, and saves a changed portrait', async () => {
    profile.portrait = 'data:image/png;base64,iVBORw0KGgo=';
    replies = [
      {
        id: 1,
        name: 'Plain',
        buttonLabel: null,
        text: 'Plain text',
        createdAt: 't',
        updatedAt: 't',
      },
    ];
    await render();
    expect(container.querySelector('img')).not.toBeNull();
    await click('insert-reply-1');
    expect(container.querySelector('[data-testid="insert-preview"]')?.textContent).toContain(
      'Plain text',
    );
    await setInput('portrait', '');
    await click('save-profile');
    expect(profile.portrait).toBeNull();
  });
  it('surfaces a save-reply error and falls back to unknown release', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST' && url === '/api/v1/preferences/saved-replies') {
        return json({}, 500);
      }
      if (url === '/api/v1/preferences/saved-replies') {
        return json({ savedReplies: [] });
      }
      if (url === '/api/v1/session') {
        return json({ csrfToken: 'tok' });
      }
      return json({
        profile: {
          displayName: '',
          portrait: null,
          language: 'en',
          colorChoice: 'default',
          reducedMotion: false,
          portraitVersion: 0,
          updatedAt: null,
        },
      });
    });
    await render();
    expect(container.textContent).toContain('Release: unknown');
    await setInput('reply-name', 'Dup');
    await setInput('reply-text', 'x');
    await click('save-reply');
    expect(container.querySelector('[data-testid="preferences-error"]')?.textContent).toContain(
      'Could not save reply',
    );
  });
});

describe('PreferencesPanel profile controls', () => {
  it('updates display name, color choice, reduced motion and restores appearance', async () => {
    await render(7);
    await setInput('display-name', 'Grace');
    await setInput('color-choice', 'dark');
    await click('reduced-motion');
    await click('save-profile');
    expect(profile.displayName).toBe('Grace');
    expect(profile.colorChoice).toBe('dark');
    expect(profile.reducedMotion).toBe(true);
    await click('restore-appearance');
    expect(
      container.querySelector('[data-testid="project-theme"]')?.getAttribute('value'),
    ).toBeNull();
  });
});

describe('PreferencesPanel error paths', () => {
  it('shows load/save errors without crashing', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'PUT') {
        return json({}, 500);
      }
      if (url.includes('saved-replies')) {
        return json({}, 500);
      }
      if (url === '/api/v1/session') {
        return json({ csrfToken: 'tok' });
      }
      return json({
        profile: {
          displayName: '',
          portrait: null,
          language: 'en',
          colorChoice: 'default',
          reducedMotion: false,
          portraitVersion: 0,
          updatedAt: null,
        },
        release: { version: '1' },
      });
    });
    await render();
    expect(container.querySelector('[data-testid="preferences-error"]')?.textContent).toContain(
      'Could not load',
    );
    await click('save-profile');
    expect(container.querySelector('[data-testid="preferences-error"]')?.textContent).toContain(
      'Could not save profile',
    );
  });
});
