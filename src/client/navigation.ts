/**
 * Task 10 (S09-S17): stable, privacy-safe deep links.
 *
 * Query string is the primary carrier (`?view=card&projectId=3&cardId=7&runId=11`);
 * the same `&`-separated encoding after `#` is the documented hash fallback
 * for hosts that strip query strings. Query takes precedence when both exist.
 * Allowlist only: view + positive integer ids + scroll + a safe focus testid.
 * Never goal text, folder/root paths, or credentials/secrets.
 */
export const SHELL_VIEWS = [
  'board',
  'metrics',
  'provider',
  'operations',
  'preferences',
  'catalogue',
] as const;
export type ShellView = (typeof SHELL_VIEWS)[number];
export type NavView = ShellView | 'card';

export const PRIVACY_DENIED_KEYS = [
  'goal',
  'path',
  'root',
  'folder',
  'password',
  'passwd',
  'token',
  'secret',
  'credential',
  'credentials',
  'apikey',
  'api_key',
  'session',
  'cookie',
  'auth',
] as const;

export interface NavigationState {
  view?: NavView;
  projectId?: number;
  cardId?: number;
  runId?: number;
  scroll?: number;
  focus?: string;
}

const VIEWS: ReadonlySet<string> = new Set<NavView>([...SHELL_VIEWS, 'card']);
const DENIED = new Set<string>(PRIVACY_DENIED_KEYS);
const ID_KEYS = new Set(['projectId', 'cardId', 'runId']);

function positiveInt(v: string | null): number | undefined {
  if (v === null || !/^\d+$/.test(v)) {
    return undefined;
  }
  const n = Number(v);
  return n > 0 && Number.isSafeInteger(n) ? n : undefined;
}

export function sanitizeNavigation(input: Record<string, unknown>): NavigationState {
  const out: NavigationState = {};
  if (typeof input.view === 'string' && VIEWS.has(input.view)) {
    out.view = input.view as NavView;
  }
  for (const k of ID_KEYS) {
    const v = input[k];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v > 0) {
      (out as Record<string, number>)[k] = v;
    }
  }
  if (typeof input.scroll === 'number' && Number.isFinite(input.scroll) && input.scroll >= 0) {
    out.scroll = Math.floor(input.scroll);
  }
  if (typeof input.focus === 'string' && /^[A-Za-z0-9_-]+$/.test(input.focus)) {
    out.focus = input.focus;
  }
  return out;
}

export function encodeNavigation(state: NavigationState): string {
  const p = new URLSearchParams();
  const s = sanitizeNavigation(state as unknown as Record<string, unknown>);
  if (s.view) {
    p.set('view', s.view);
  }
  if (s.projectId) {
    p.set('projectId', String(s.projectId));
  }
  if (s.cardId) {
    p.set('cardId', String(s.cardId));
  }
  if (s.runId) {
    p.set('runId', String(s.runId));
  }
  if (s.scroll !== undefined) {
    p.set('scroll', String(s.scroll));
  }
  if (s.focus) {
    p.set('focus', s.focus);
  }
  return p.toString();
}

function parseParams(raw: string): NavigationState {
  const params = new URLSearchParams(raw);
  const out: Record<string, unknown> = {};
  for (const [k, v] of params) {
    if (
      DENIED.has(k.toLowerCase()) ||
      k.toLowerCase().includes('goal') ||
      k.toLowerCase().includes('password') ||
      k.toLowerCase().includes('token') ||
      k.toLowerCase().includes('secret')
    ) {
      continue;
    }
    if (ID_KEYS.has(k)) {
      const n = positiveInt(v);
      if (n !== undefined) {
        out[k] = n;
      }
    } else if (k === 'view' && VIEWS.has(v)) {
      out.view = v;
    } else if (k === 'scroll') {
      const n = positiveInt(v);
      if (v !== '0' && n === undefined) {
        /* fallthrough */
      }
      if (n !== undefined) {
        out.scroll = n;
      } else if (v === '0') {
        out.scroll = 0;
      }
    } else if (k === 'focus' && /^[A-Za-z0-9_-]+$/.test(v)) {
      out.focus = v;
    }
  }
  return sanitizeNavigation(out);
}

export function parseNavigation(search: string, hash = ''): NavigationState {
  const q = search.startsWith('?') ? search.slice(1) : search;
  if (q !== '') {
    return parseParams(q);
  }
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  return h !== '' ? parseParams(h) : {};
}

/** Write state as a History entry (push for new navigation, replace for boot). */
export function writeNavigation(state: NavigationState, mode: 'push' | 'replace' = 'push'): void {
  if (typeof window === 'undefined') {
    return;
  }
  // Capture the outgoing screen's scroll + focused element so Back can
  // restore it. Explicit scroll/focus in `state` (the destination)
  // wins; otherwise record where the user actually was.
  const outgoing: NavigationState = { scroll: window.scrollY };
  const active = document.activeElement as HTMLElement | null;
  if (active?.dataset?.testid) {
    outgoing.focus = active.dataset.testid;
  }
  const merged = { ...outgoing, ...state };
  const qs = encodeNavigation(merged);
  const url = qs === '' ? window.location.pathname : `${window.location.pathname}?${qs}`;
  if (mode === 'push') {
    window.history.pushState(merged, '', url);
  } else {
    window.history.replaceState(merged, '', url);
  }
}

export function currentNavigation(): NavigationState {
  return typeof window === 'undefined'
    ? {}
    : parseNavigation(window.location.search, window.location.hash);
}

/** Restore scroll + keyboard focus recorded in a Back/Forward entry. */
export function restoreNavigation(state: NavigationState): void {
  if (typeof window === 'undefined') {
    return;
  }
  // Deferred + retried: popstate fires before React renders (and before
  // async data loads) the destination, so the target may not exist yet.
  // focus({preventScroll:true}) avoids scrollIntoView undoing the
  // restored offset; scroll is re-applied after a successful focus.
  let attempts = 0;
  const attempt = (): void => {
    if (state.scroll !== undefined) {
      window.scrollTo(0, state.scroll);
    }
    if (!state.focus) {
      return;
    }
    const el = document.querySelector(`[data-testid="${state.focus}"]`) as HTMLElement | null;
    if (el !== null) {
      el.focus({ preventScroll: true });
      if (document.activeElement === el && state.scroll !== undefined) {
        window.scrollTo(0, state.scroll);
      }
      return;
    }
    attempts += 1;
    if (attempts < 40) {
      setTimeout(attempt, 50);
    }
  };
  setTimeout(attempt, 0);
}

export function isDeniedKey(key: string): boolean {
  return DENIED.has(key.toLowerCase());
}

/** Safe metrics filter keys preserved when sanitizing the boot entry. */
export const SAFE_FILTER_KEYS = [
  'from',
  'to',
  'model',
  'outcome',
  'agent',
  'service',
  'timeZone',
] as const;

/** Replace the boot entry with a sanitized route (query or hash), preserving safe filters. */
export function sanitizeInitialUrl(): void {
  if (typeof window === 'undefined') {
    return;
  }
  const raw = window.location.search + window.location.hash;
  if (raw === '') {
    return;
  }
  const params = new URLSearchParams(window.location.search);
  const before = params.toString();
  for (const key of [...params.keys()]) {
    if (
      isDeniedKey(key) ||
      key.toLowerCase().includes('goal') ||
      key.toLowerCase().includes('password') ||
      key.toLowerCase().includes('token') ||
      key.toLowerCase().includes('secret')
    ) {
      params.delete(key);
    }
  }
  const nav = parseNavigation(window.location.search, window.location.hash);
  const qs = encodeNavigation(nav);
  const merged = new URLSearchParams(qs);
  for (const k of SAFE_FILTER_KEYS) {
    const v = params.get(k);
    if (v) {
      merged.set(k, v);
    }
  }
  const finalQs = merged.toString();
  if (finalQs !== before || window.location.hash !== '') {
    window.history.replaceState(
      {},
      '',
      finalQs === '' ? window.location.pathname : `${window.location.pathname}?${finalQs}`,
    );
  }
}
