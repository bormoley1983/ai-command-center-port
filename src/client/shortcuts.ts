/**
 * D6c shortcuts: Create task (Alt+Shift+N) and Add project (Alt+Shift+P).
 * Alt+Shift avoids browser-reserved Ctrl/Cmd combinations (e.g. Ctrl+N new
 * window, Ctrl+T new tab) and text-editing combinations; editable targets
 * are never intercepted so typing is unaffected. Every shortcut has an
 * accessible menu/button equivalent in SessionActionsPanel / Board chrome.
 */
export type ShortcutAction = 'create-task' | 'add-project';

export interface ShortcutBinding {
  action: ShortcutAction;
  label: string;
  key: string;
  modifiers: readonly string[];
}

export const SHORTCUTS: readonly ShortcutBinding[] = [
  { action: 'create-task', label: 'Create task', key: 'n', modifiers: ['Alt', 'Shift'] },
  { action: 'add-project', label: 'Add project', key: 'p', modifiers: ['Alt', 'Shift'] },
];

export function isEditableTarget(target: unknown): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') {
    return false;
  }
  if (el.isContentEditable === true) {
    return true;
  }
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

export function matchShortcut(event: {
  key: string;
  altKey: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): ShortcutAction | null {
  if (event.ctrlKey || event.metaKey || !event.altKey || !event.shiftKey) {
    return null;
  }
  const binding = SHORTCUTS.find((b) => b.key === event.key.toLowerCase());
  return binding ? binding.action : null;
}

export function handleShortcutKeyDown(
  event: {
    key: string;
    altKey: boolean;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    target?: unknown;
    preventDefault?: () => void;
  },
  actions: Record<ShortcutAction, () => void>,
): boolean {
  if (isEditableTarget(event.target)) {
    return false;
  }
  const action = matchShortcut(event);
  if (!action) {
    return false;
  }
  event.preventDefault?.();
  actions[action]();
  return true;
}
