// Mirrors server insertAtCursor (same cursor-clamping contract).
export function insertAtCursor(
  draft: string,
  cursor: number,
  text: string,
): { text: string; cursor: number } {
  const at = Math.max(0, Math.min(cursor, draft.length));
  return { text: draft.slice(0, at) + text + draft.slice(at), cursor: at + text.length };
}
export interface DraftUndoStack {
  text: string;
  cursor: number;
  previous: { text: string; cursor: number }[];
}
export function createUndoStack(text = '', cursor = 0): DraftUndoStack {
  return { text, cursor, previous: [] };
}
export function applyInsertion(stack: DraftUndoStack, inserted: string): DraftUndoStack {
  const next = insertAtCursor(stack.text, stack.cursor, inserted);
  return { ...next, previous: [...stack.previous, { text: stack.text, cursor: stack.cursor }] };
}
export function undoInsertion(stack: DraftUndoStack): DraftUndoStack {
  const prev = stack.previous.at(-1);
  if (!prev) {
    return stack;
  }
  return { ...prev, previous: stack.previous.slice(0, -1) };
}
export const THEME_TOKENS: Record<string, Record<string, string>> = {
  default: {
    '--color-canvas': '#101116',
    '--color-surface': '#191b23',
    '--color-text': '#f2f3f8',
    '--color-accent': '#bba9ff',
  },
  dark: {
    '--color-canvas': '#0a0b10',
    '--color-surface': '#12141b',
    '--color-text': '#f5f6fa',
    '--color-accent': '#c9bbff',
  },
  light: {
    '--color-canvas': '#f7f7f9',
    '--color-surface': '#ffffff',
    '--color-text': '#17181d',
    '--color-accent': '#5b3ed6',
  },
  'high-contrast': {
    '--color-canvas': '#000000',
    '--color-surface': '#0a0a0a',
    '--color-text': '#ffffff',
    '--color-accent': '#ffff00',
  },
};
export function themeStyle(theme: string): Record<string, string> {
  return THEME_TOKENS[theme] ?? THEME_TOKENS.default!;
}
export function initialsFor(name: string, fallback: string): string {
  const src = name.trim() || fallback.trim();
  return src
    ? src
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => w[0]!.toUpperCase())
        .join('')
    : '?';
}
