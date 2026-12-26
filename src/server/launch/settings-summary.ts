/**
 * Run settings summary (P02): the effective settings shown BEFORE a launch.
 * Pure function over persisted provider settings + project facts; no I/O,
 * so domain tests pin every row. Each row records inherited/requested/
 * effective/reason so a launch never hides what it will do.
 */
import type { ProviderSettings } from '../provider/settings.js';
import { resolveModelForRole } from '../provider/settings.js';

export interface LaunchSettingRow {
  field: string;
  inherited: string;
  requested: string;
  effective: string;
  reason: string;
}

export interface LaunchSettingsSummary {
  rows: LaunchSettingRow[];
  workerModel: string | null;
  reviewerModel: string | null;
  coordinatorModel: string | null;
  localOnly: boolean;
  localOnlyProminent: boolean;
  providerConfigured: boolean;
  gitDetected: boolean;
  settingsRevision: number | null;
  assignment: { coordinator: string | null; worker: string | null; reviewer: string | null };
  limits: { maxReviewCycles: number; retryWindowSeconds: number };
}

export function buildLaunchSettingsSummary(input: {
  settings: ProviderSettings | null;
  gitDetected: boolean;
  requestedRoute?: 'local-only' | 'any';
}): LaunchSettingsSummary {
  const { settings, gitDetected } = input;
  const requestedRoute = input.requestedRoute ?? 'any';
  const roleModel = (role: 'coordinator' | 'worker' | 'reviewer'): string | null =>
    settings === null ? null : safeResolve(settings, role);

  const assignment = {
    coordinator: roleModel('coordinator'),
    worker: roleModel('worker'),
    reviewer: roleModel('reviewer'),
  };
  // Local-only is a property of the ACTUAL destinations: every resolved
  // role model must be operator-confirmed local. One unrelated local
  // alias in the catalogue does not make a remote coordinator local.
  const allResolvedLocal =
    settings !== null &&
    (Object.keys(assignment) as Array<keyof typeof assignment>).every((role) => {
      const alias = assignment[role];
      return (
        alias !== null && settings.models.some((m) => m.alias === alias && m.operatorConfirmedLocal)
      );
    });
  const localOnly = requestedRoute === 'local-only' || allResolvedLocal;
  const coordinatorLocal =
    settings?.models.some((m) => m.alias === assignment.coordinator && m.operatorConfirmedLocal) ===
    true;
  const retryWindowSeconds = settings?.retryConfig?.fallbackDelaySeconds ?? 60;
  const rows: LaunchSettingRow[] = [
    {
      field: 'provider',
      inherited: settings ? settings.endpoint : 'none configured',
      requested: 'project default',
      effective: settings ? settings.endpoint : 'not configured',
      reason: settings ? 'inherited from provider settings' : 'no provider settings saved',
    },
    {
      field: 'worker model',
      inherited: roleModel('worker') ?? 'none',
      requested: 'project default',
      effective: roleModel('worker') ?? 'none',
      reason: 'role override or default model',
    },
    {
      field: 'reviewer model',
      inherited: roleModel('reviewer') ?? 'none',
      requested: 'project default',
      effective: roleModel('reviewer') ?? 'none',
      reason: 'role override or default model',
    },
    {
      field: 'model',
      inherited: settings ? settings.defaultModel : 'none',
      requested: 'project default',
      effective: settings ? settings.defaultModel : 'none',
      reason: 'default model from provider settings',
    },
    {
      field: 'effort',
      inherited: 'default',
      requested: 'default',
      effective: 'default',
      reason: 'effort is not configured; provider default applies',
    },
    {
      field: 'speed',
      inherited: 'default',
      requested: 'default',
      effective: 'default',
      reason: 'speed is not configured; provider default applies',
    },
    {
      field: 'disclosure',
      inherited: coordinatorLocal ? 'operator + local coordinator' : 'operator + coordinator route',
      requested: coordinatorLocal ? 'operator + local coordinator' : 'operator + coordinator route',
      effective: coordinatorLocal ? 'operator + local coordinator' : 'operator + coordinator route',
      reason: coordinatorLocal
        ? 'goal is sent to the local coordinator only; plan shown to operator'
        : 'goal is sent to the configured coordinator route (not operator-only); plan shown to operator',
    },
    {
      field: 'access',
      inherited: 'project workspace only',
      requested: 'project workspace only',
      effective: 'project workspace only',
      reason: 'plan read scope is confined to the project root',
    },
    {
      field: 'containment',
      inherited: 'local service',
      requested: 'local service',
      effective: 'local service',
      reason: 'work runs through this local service; no external write path',
    },
    {
      field: 'consent',
      inherited: 'required for commands',
      requested: 'required for commands',
      effective: 'required for commands',
      reason: 'every planned command still needs explicit approval',
    },
    {
      field: 'Git',
      inherited: gitDetected ? 'Git detected' : 'no Git',
      requested: 'project detection',
      effective: gitDetected ? 'Git detected' : 'no Git',
      reason: 'registration-time Git recognition',
    },
    {
      field: 'limits',
      inherited: '1 review cycle (default)',
      requested: 'default',
      effective: '1 review cycle (default)',
      reason: 'review-cycle cap from run policy',
    },
    {
      field: 'retry',
      inherited: settings?.retryConfig
        ? `${settings.retryConfig.fallbackDelaySeconds}s fallback window`
        : 'ADR 0008 defaults',
      requested: 'default',
      effective: settings?.retryConfig
        ? `${settings.retryConfig.fallbackDelaySeconds}s fallback window`
        : 'ADR 0008 defaults',
      reason: 'retry timing inherited from provider settings',
    },
    {
      field: 'review cycles',
      inherited: '1',
      requested: '1',
      effective: '1',
      reason: 'bounded independent review',
    },
  ];
  return {
    rows,
    workerModel: assignment.worker,
    reviewerModel: assignment.reviewer,
    coordinatorModel: assignment.coordinator,
    localOnly,
    localOnlyProminent: true,
    providerConfigured: settings !== null,
    gitDetected,
    settingsRevision: settings?.revision ?? null,
    assignment,
    limits: { maxReviewCycles: 1, retryWindowSeconds },
  };
}

function safeResolve(
  settings: ProviderSettings,
  role: 'coordinator' | 'worker' | 'reviewer',
): string | null {
  try {
    return resolveModelForRole(settings, role);
  } catch {
    return null;
  }
}
