import { contrastError, invalidPreferenceError } from './errors.js';

export const THEMES = ['default', 'dark', 'light', 'high-contrast'] as const;
export type Theme = (typeof THEMES)[number];
export const COLOR_CHOICES = ['default', 'dark', 'light', 'high-contrast'] as const;
export type ColorChoice = (typeof COLOR_CHOICES)[number];
export const LANGUAGES = ['en'] as const;
export const MAX_PORTRAIT_BYTES = 256 * 1024;
export const MAX_REPLY_TEXT = 4000;
export const MAX_LABEL = 80;
export const MAX_BUTTON_LABEL = 24;

export function relativeLuminance(hex: string): number {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) {
    throw invalidPreferenceError('Color must be a #RRGGBB value.');
  }
  const chans = [0, 2, 4].map((i) => parseInt(m[1]!.slice(i, i + 2), 16) / 255);
  const lin = chans.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
}
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
/** Theme tokens (must stay in sync with tokens.css / theme-token table). */
export const THEME_TOKENS: Record<Theme, { canvas: string; text: string; accent: string }> = {
  default: { canvas: '#101116', text: '#f2f3f8', accent: '#bba9ff' },
  dark: { canvas: '#0a0b10', text: '#f5f6fa', accent: '#c9bbff' },
  light: { canvas: '#f7f7f9', text: '#17181d', accent: '#5b3ed6' },
  'high-contrast': { canvas: '#000000', text: '#ffffff', accent: '#ffff00' },
};
export function validateTheme(theme: unknown): asserts theme is Theme {
  if (typeof theme !== 'string' || !(THEMES as readonly string[]).includes(theme)) {
    throw invalidPreferenceError('Unknown theme.');
  }
  const t = THEME_TOKENS[theme as Theme];
  if (contrastRatio(t.text, t.canvas) < 4.5) {
    throw contrastError(contrastRatio(t.text, t.canvas));
  }
}
export function validateColorChoice(c: unknown): asserts c is ColorChoice {
  if (typeof c !== 'string' || !(COLOR_CHOICES as readonly string[]).includes(c)) {
    throw invalidPreferenceError('Unknown color choice.');
  }
  validateTheme(c as Theme);
}
export function validateReply(input: { name: unknown; text: unknown; buttonLabel?: unknown }): {
  name: string;
  text: string;
  buttonLabel: string | null;
} {
  if (
    typeof input.name !== 'string' ||
    input.name.trim() === '' ||
    input.name.trim().length > MAX_LABEL
  ) {
    throw invalidPreferenceError('Label is required and must be at most 80 characters.');
  }
  if (
    typeof input.text !== 'string' ||
    input.text.trim() === '' ||
    input.text.length > MAX_REPLY_TEXT
  ) {
    throw invalidPreferenceError('Reply text is required and must be at most 4000 characters.');
  }
  let buttonLabel: string | null = null;
  if (input.buttonLabel !== undefined && input.buttonLabel !== null && input.buttonLabel !== '') {
    if (
      typeof input.buttonLabel !== 'string' ||
      input.buttonLabel.trim().length > MAX_BUTTON_LABEL
    ) {
      throw invalidPreferenceError('Button label must be at most 24 characters.');
    }
    buttonLabel = input.buttonLabel.trim();
  }
  return { name: input.name.trim(), text: input.text, buttonLabel };
}
export function validateDisplayName(v: unknown): string {
  if (v === null || v === undefined) {
    return '';
  }
  if (typeof v !== 'string' || v.length > 80) {
    throw invalidPreferenceError('Display name must be at most 80 characters.');
  }
  return v.trim();
}
export function validateLanguage(v: unknown): 'en' {
  if (v === undefined || v === null || v === 'en') {
    return 'en';
  }
  // Persist only English for first release; unknown packs fall back, never guess.
  return 'en';
}
export function validatePortrait(v: unknown): string | null {
  if (v === null || v === undefined || v === '') {
    return null;
  }
  if (typeof v !== 'string') {
    throw invalidPreferenceError('Portrait must be a data URL.');
  }
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(v);
  if (!m) {
    throw invalidPreferenceError('Portrait must be a PNG, JPEG or WebP data URL.');
  }
  const bytes = Buffer.from(m[2]!, 'base64').length;
  if (bytes === 0 || bytes > MAX_PORTRAIT_BYTES) {
    throw invalidPreferenceError('Portrait must be between 1 byte and 256 KiB.');
  }
  return v;
}
export function initialsFor(name: string, fallback: string): string {
  const src = name.trim() || fallback.trim();
  if (!src) {
    return '?';
  }
  return src
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}
/** Pure cursor insertion; never sends, authorizes, or mutates stored replies. */
export function insertAtCursor(
  draft: string,
  cursor: number,
  text: string,
): { text: string; cursor: number } {
  const at = Math.max(0, Math.min(cursor, draft.length));
  return { text: draft.slice(0, at) + text + draft.slice(at), cursor: at + text.length };
}
