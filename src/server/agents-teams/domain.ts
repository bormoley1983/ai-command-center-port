// D4/D5 pure domain logic: guidance preview, handoff, interchange, team
// selection, quota/assistance, integration accounting. No I/O, no authority:
// suggestions/imports never grant access; recipients inherit their own policy.
export interface AgentRef {
  id: string;
  projectId: string;
  archived: boolean;
  liveTasks: number;
  access: string[];
}

export function previewGuidance(input: {
  template: string;
  defaults?: Record<string, string>;
  overrides?: { template?: string };
  card: Record<string, string>;
}): { text: string; unsaved: boolean } {
  const unsaved =
    input.overrides?.template !== undefined && input.overrides.template !== input.template;
  const tpl = input.overrides?.template ?? input.template;
  const text = tpl.replace(/\{\{([^}]+)\}\}/g, (_m, key: string) => {
    const k = key.trim();
    const short = k.split('.').pop() ?? k;
    if (short in input.card) {
      return input.card[short] ?? '';
    }
    if (input.defaults && k in input.defaults) {
      return input.defaults[k] ?? '';
    }
    if (input.defaults && short in input.defaults) {
      return input.defaults[short] ?? '';
    }
    return '';
  });
  return { text, unsaved };
}

export interface GuidanceProposal {
  text: string;
  status: 'proposed' | 'confirmed' | 'undone';
  grantsAuthority: boolean;
}
export function promoteReply(
  text: string,
  _opts?: { grantsAuthority?: boolean },
): GuidanceProposal {
  // Model suggestions and imported rules never grant authority.
  return { text, status: 'proposed', grantsAuthority: false };
}
export function undoProposal(p: GuidanceProposal): GuidanceProposal {
  return { ...p, status: 'undone' };
}

export const MAX_EXPORT_BYTES = 262_144; // 256 KiB
// Stored lowercase: the check compares k.toLowerCase(), so entries
// must be normalized the same way or camelCase names slip through.
const SENSITIVE = new Set([
  'apikey',
  'password',
  'secret',
  'token',
  'credentials',
  'connection',
  'projectconnections',
  'history',
]);
export function validateExport(raw: string): {
  ok: boolean;
  reason?: string;
  preview?: {
    format: string;
    version: number;
    models: string[];
    promptChanges: string[];
    accessSubstitutions: string[];
    unsupportedFields: string[];
  };
} {
  if (Buffer.byteLength(raw, 'utf8') > MAX_EXPORT_BYTES) {
    return { ok: false, reason: 'oversized' };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'malformed' };
  }
  if (parsed.format !== 'agent' || typeof parsed.version !== 'number') {
    return { ok: false, reason: 'malformed' };
  }
  if (parsed.version < 2) {
    return { ok: false, reason: 'legacy-format' };
  }
  // Recursive scan: sensitive keys at any depth (nested objects/arrays),
  // not just the root, must be rejected before any preview is returned.
  const hasSensitive = (v: unknown): boolean => {
    if (typeof v !== 'object' || v === null) {
      return false;
    }
    if (Array.isArray(v)) {
      return v.some(hasSensitive);
    }
    return Object.entries(v).some(
      ([k, val]) => SENSITIVE.has(k.toLowerCase()) || hasSensitive(val),
    );
  };
  if (hasSensitive(parsed)) {
    return { ok: false, reason: 'sensitive-fields' };
  }
  if (
    (parsed.model !== undefined && typeof parsed.model !== 'string') ||
    (parsed.prompt !== undefined && typeof parsed.prompt !== 'string')
  ) {
    return { ok: false, reason: 'malformed' };
  }
  if (
    parsed.access !== undefined &&
    (!Array.isArray(parsed.access) || parsed.access.some((a) => typeof a !== 'string'))
  ) {
    return { ok: false, reason: 'invalid-access' };
  }
  const allowed = new Set(['format', 'version', 'name', 'model', 'prompt', 'access', 'guidance']);
  const unsupportedFields = Object.keys(parsed).filter((k) => !allowed.has(k));
  return {
    ok: true,
    preview: {
      format: 'agent',
      version: parsed.version,
      models: typeof parsed.model === 'string' ? [parsed.model] : [],
      promptChanges: typeof parsed.prompt === 'string' ? ['prompt'] : [],
      accessSubstitutions: Array.isArray(parsed.access) ? (parsed.access as string[]) : [],
      unsupportedFields,
    },
  };
}

export function eligibleRecipients(agents: AgentRef[], projectId: string): AgentRef[] {
  return agents.filter((a) => a.projectId === projectId && !a.archived);
}
export function validateHandoff(input: {
  recipientId: string;
  agents: AgentRef[];
  targetRevision: number;
  currentRevision: number;
  blocked?: boolean;
  projectId?: string;
}): { ok: boolean; reason?: string } {
  if (input.blocked) {
    return { ok: false, reason: 'blocked-destination' };
  }
  if (input.targetRevision !== input.currentRevision) {
    return { ok: false, reason: 'stale-target' };
  }
  const r = input.agents.find((a) => a.id === input.recipientId);
  if (!r) {
    return { ok: false, reason: 'no-eligible-recipient' };
  }
  if (r.archived) {
    return { ok: false, reason: 'archived-peer' };
  }
  if (input.projectId && r.projectId !== input.projectId) {
    return { ok: false, reason: 'recipient-not-in-project' };
  }
  return { ok: true };
}
export function transitionHandoff(
  from: string,
  to: string,
): { ok: boolean; sourceIntact: boolean; reason?: string } {
  if (from === to) {
    return { ok: false, sourceIntact: true, reason: 'duplicate-submission' };
  }
  const allowed: Record<string, string[]> = {
    draft: ['saved', 'started', 'clarification_requested', 'declined', 'returned'],
    saved: ['started', 'declined'],
    started: ['returned', 'completed'],
  };
  if (!allowed[from]?.includes(to)) {
    return { ok: false, sourceIntact: true, reason: 'invalid-transition' };
  }
  return { ok: true, sourceIntact: to !== 'completed' && to !== 'started' };
}

export type TeamMode =
  | 'solo'
  | 'quota-based'
  | 'parallel-analysis'
  | 'ordered-handoff'
  | 'bounded-alternating'
  | 'independent-review';
export function previewTeam(
  mode: TeamMode,
  opts: {
    worker?: string;
    reviewer?: string | null;
    requestedAccess?: string[];
    effectiveAccess?: string[];
  } = {},
): {
  mode: TeamMode;
  kind: 'correction-cycle' | 'discussion';
  worker: string | null;
  reviewer: string | null;
  requestedAccess: string[];
  effectiveAccess: string[];
  stopCondition: string;
} {
  const stop: Record<TeamMode, string> = {
    solo: 'worker completes or requests clarification',
    'quota-based': 'quota exhausted or worker completes',
    'parallel-analysis': 'all analyses returned',
    'ordered-handoff': 'chain exhausted',
    'bounded-alternating': 'round bound reached',
    'independent-review': 'reviewer decision recorded',
  };
  return {
    mode,
    kind: mode === 'bounded-alternating' ? ('correction-cycle' as const) : ('discussion' as const),
    worker: opts.worker ?? null,
    reviewer: opts.reviewer ?? null,
    requestedAccess: opts.requestedAccess ?? [],
    effectiveAccess: opts.effectiveAccess ?? [],
    stopCondition: stop[mode],
  };
}
export function rejectUnsupportedTeam(
  mode: TeamMode,
  opts: { reviewer?: string | null },
): { ok: boolean; reason?: string } {
  if ((mode === 'independent-review' || mode === 'ordered-handoff') && !opts.reviewer) {
    return { ok: false, reason: 'reviewer-required' };
  }
  return { ok: true };
}

export function decideQuotaExhaustion(input: {
  assistanceEnabled: boolean;
  localOnly?: boolean;
  destination?: string;
  budget?: number;
  sharedContext?: string;
  returnConditions?: string;
}): Record<string, unknown> {
  if (input.localOnly) {
    return { action: 'refuse-local-only', destination: null };
  }
  if (!input.assistanceEnabled) {
    return { action: 'pause', destination: null };
  }
  return {
    action: 'propose-transfer',
    destination: input.destination ?? null,
    sharedContext: input.sharedContext ?? '',
    budget: input.budget ?? 0,
    returnConditions: input.returnConditions ?? '',
  };
}
export function checkTransfer(input: { backupAvailable: boolean }): { action: string } {
  return { action: input.backupAvailable ? 'proceed' : 'unavailable-backup' };
}

export function isStaleAcceptance(seenRevision: number, currentRevision: number): boolean {
  return seenRevision !== currentRevision;
}
export function resolveConflict(input: {
  resolution: string;
  verified: boolean;
  reviewed: boolean;
  stale: boolean;
}): { ok: boolean; reason?: string } {
  if (input.stale) {
    return { ok: false, reason: 'stale-acceptance' };
  }
  if (!input.verified || !input.reviewed) {
    return { ok: false, reason: 'fresh-verification-and-review-required' };
  }
  return { ok: true };
}
export function aggregateAccounting(children: { cost: number; time: number }[]): {
  cost: number;
  time: number;
  children: number;
} {
  return {
    cost: children.reduce((s, c) => s + c.cost, 0),
    time: children.reduce((s, c) => s + c.time, 0),
    children: children.length,
  };
}
