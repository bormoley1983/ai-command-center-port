/**
 * P01 provider setup view (first-task.md D1a): authenticated discovery,
 * save, test (probe) and fix. Both optional CLIs start disabled/unprobed
 * and never mask LiteLLM. Stale probes (form/settings changed while the
 * probe was in flight) are discarded. A 409 on save preserves the draft.
 * Analysis readiness is shown separately from write support (writes stay
 * blocked until ADR 0014 proof — P06). The API key is never rendered.
 */
import { useEffect, useRef, useState, type JSX } from 'react';
import {
  getProviderAvailability,
  getProviderSettings,
  probeProvider,
  saveProviderSettings,
  type ProbeReport,
  type ProviderAvailability,
  type ProviderRole,
  type ProviderSettings as Settings,
} from './provider-api.js';
import { BoardApiError } from './board-api.js';

export function ProviderSettings(): JSX.Element {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [hasApiKey, setHasApiKey] = useState<boolean | null>(null);
  const [availability, setAvailability] = useState<ProviderAvailability | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [defaultModel, setDefaultModel] = useState('');
  const [alias, setAlias] = useState('');
  const [classification, setClassification] = useState<'local' | 'cloud' | 'unknown'>('local');
  const [confirmedLocal, setConfirmedLocal] = useState(true);
  const [roleOverrides, setRoleOverrides] = useState<Partial<Record<ProviderRole, string>>>({});
  const [probe, setProbe] = useState<ProbeReport | null>(null);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  // Probe ownership: revision + endpoint + default model + edited model
  // (alias, classification, confirmed-local) captured when the probe starts;
  // a response whose owner no longer matches is stale.
  const probeOwner = useRef<string | null>(null);
  const probeGeneration = useRef(0);
  const saveKey = useRef<string | null>(null);
  const loadedSettings = useRef<Settings | null>(null);
  const liveForm = useRef({
    revision: 0,
    endpoint: '',
    defaultModel: '',
    alias: '',
    classification: 'local' as typeof classification,
    confirmedLocal: true,
    roleOverrides: {} as Partial<Record<ProviderRole, string>>,
  });
  liveForm.current = {
    revision: settings?.revision ?? 0,
    endpoint,
    defaultModel,
    alias,
    classification,
    confirmedLocal,
    roleOverrides,
  };
  const ownerKey = (): string => JSON.stringify(Object.values(liveForm.current));

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const [s, a] = await Promise.all([getProviderSettings(), getProviderAvailability()]);
        if (cancelled) {
          return;
        }
        loadedSettings.current = s.settings;
        setSettings(s.settings);
        setHasApiKey(s.hasApiKey);
        setAvailability(a);
        if (s.settings) {
          setRoleOverrides(s.settings.roleOverrides);
          setEndpoint(s.settings.endpoint);
          setDefaultModel(s.settings.defaultModel);
          const first = s.settings.models[0];
          if (first) {
            setAlias(first.alias);
            setClassification(first.classification);
            setConfirmedLocal(first.operatorConfirmedLocal);
          }
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : 'Failed to load provider settings');
        }
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, []);

  const markDirty = (): void => {
    setDirty(true);
    saveKey.current = null;
    // Any edit invalidates the last probe verdict and its inline errors.
    setProbe(null);
  };

  const handleProbe = async (): Promise<void> => {
    const generation = ++probeGeneration.current;
    probeOwner.current = ownerKey();
    setProbing(true);
    try {
      const report = await probeProvider();
      // Discard stale responses: edits (or a newer save) superseded this probe.
      if (generation !== probeGeneration.current || probeOwner.current !== ownerKey()) {
        return;
      }
      setProbe(report);
    } catch (error) {
      if (generation === probeGeneration.current && probeOwner.current === ownerKey()) {
        setProbe(null);
        setSaveMessage(error instanceof Error ? `Test failed: ${error.message}` : 'Test failed');
      }
    } finally {
      if (generation === probeGeneration.current) {
        setProbing(false);
      }
    }
  };

  const handleSave = async (): Promise<void> => {
    if (!endpoint.trim() || !defaultModel.trim() || !alias.trim()) {
      setSaveMessage('Endpoint, default model and at least one model alias are required.');
      return;
    }
    setSaving(true);
    setSaveMessage(null);
    try {
      // Preserve the loaded document: only endpoint/default-model and the
      // edited model change; other models, role overrides, reviewer
      // alternatives and retryConfig carry forward (PUT replaces wholesale).
      const base = loadedSettings.current;
      const edited = {
        alias: alias.trim(),
        classification,
        operatorConfirmedLocal: confirmedLocal,
      };
      const models =
        base && base.models.length > 0
          ? base.models.map((m, i) => (i === 0 ? edited : m))
          : [edited];
      saveKey.current ??= crypto.randomUUID();
      const saved = await saveProviderSettings(saveKey.current, {
        endpoint: endpoint.trim(),
        defaultModel: defaultModel.trim(),
        models,
        roleOverrides: Object.fromEntries(
          Object.entries(roleOverrides).filter(([, v]) => Boolean(v)),
        ) as Partial<Record<ProviderRole, string>>,
        reviewerAlternatives: base?.reviewerAlternatives ?? [],
        ...(base?.retryConfig ? { retryConfig: base.retryConfig } : {}),
        expectedRevision: settings?.revision ?? 0,
      });
      loadedSettings.current = saved.settings;
      setSettings(saved.settings);
      setDirty(false);
      saveKey.current = null;
      setProbe(null);
      setSaveMessage('Settings saved. Test the connection to check readiness.');
    } catch (error) {
      if (error instanceof BoardApiError && error.status === 409) {
        // Preserve the draft verbatim; tell the operator to reload/compare.
        setSaveMessage(
          'Settings changed in another tab. Your draft is kept — reload to see the latest settings before saving again.',
        );
      } else {
        setSaveMessage(error instanceof Error ? `Save failed: ${error.message}` : 'Save failed');
      }
    } finally {
      setSaving(false);
    }
  };

  const bothClisDisabled =
    availability !== null &&
    ['codex', 'claude'].every((id) => {
      const v = availability.providers[id as 'codex' | 'claude'];
      return v === undefined || !v.probed || v.uiState === 'unprobed';
    });

  return (
    <section aria-labelledby="provider-settings-heading" data-testid="provider-settings">
      <h2 id="provider-settings-heading">Provider setup</h2>
      {loadError && <p role="alert">{loadError}</p>}
      {settings === null && !loadError && (
        <p data-testid="provider-no-settings">Choose a model to start planning.</p>
      )}
      {availability && bothClisDisabled && (
        <p data-testid="provider-clis-disabled">
          Optional CLIs disabled — Codex and Claude are unprobed and unused. LiteLLM is the only
          route.
        </p>
      )}
      {availability && availability.litellm.available && (
        <p>LiteLLM endpoint: {availability.litellm.destination ?? endpoint}</p>
      )}
      {hasApiKey === false && (
        <p role="status" data-testid="provider-missing-key">
          Set the provider key on this host, then test again. Set <code>ACC_LITELLM_API_KEY</code>{' '}
          in the host environment — the key is never entered here.
        </p>
      )}
      <form
        data-testid="provider-settings-form"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
      >
        <label>
          Endpoint
          <input
            data-testid="provider-endpoint"
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              markDirty();
            }}
          />
        </label>
        <label>
          Default model
          <input
            data-testid="provider-default-model"
            value={defaultModel}
            onChange={(e) => {
              setDefaultModel(e.target.value);
              markDirty();
            }}
          />
        </label>
        <label>
          Model alias
          <input
            data-testid="provider-alias"
            value={alias}
            onChange={(e) => {
              setAlias(e.target.value);
              markDirty();
            }}
          />
        </label>
        <label>
          Classification
          <select
            data-testid="provider-classification"
            value={classification}
            onChange={(e) => {
              setClassification(e.target.value as typeof classification);
              markDirty();
            }}
          >
            <option value="local">local</option>
            <option value="cloud">cloud</option>
            <option value="unknown">unknown</option>
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            data-testid="provider-confirmed-local"
            checked={confirmedLocal}
            onChange={(e) => {
              setConfirmedLocal(e.target.checked);
              markDirty();
            }}
          />{' '}
          Operator-confirmed local
        </label>
        <fieldset data-testid="provider-role-matrix">
          <legend>Role matrix</legend>
          {(['coordinator', 'worker', 'reviewer'] as ProviderRole[]).map((role) => {
            const override = roleOverrides[role];
            const effectiveAlias =
              override !== undefined && override !== '' ? override : defaultModel;
            const denial = probe?.roles.find(
              (r) => r.role === role && !r.permitted && r.alias === effectiveAlias,
            );
            const errorId = `provider-role-error-${role}`;
            return (
              <div key={role} data-testid={`provider-role-row-${role}`}>
                <label>
                  {role}
                  <select
                    data-testid={`provider-role-${role}`}
                    aria-describedby={denial ? errorId : undefined}
                    value={roleOverrides[role] ?? ''}
                    onChange={(e) => {
                      setRoleOverrides((prev) => ({ ...prev, [role]: e.target.value }));
                      markDirty();
                    }}
                  >
                    <option value="">
                      {defaultModel ? `Default (${defaultModel})` : 'Default model'}
                    </option>
                    {(settings?.models ?? []).map((m) => (
                      <option key={m.alias} value={m.alias}>
                        {m.alias}
                      </option>
                    ))}
                  </select>
                </label>
                {denial && (
                  <p role="alert" id={errorId} data-testid={`provider-role-error-${role}`}>
                    {denial.alias} is not permitted for {role}
                    {denial.denialReason ? `: ${denial.denialReason}` : ''}
                  </p>
                )}
              </div>
            );
          })}
        </fieldset>
        <div>
          <button type="submit" data-testid="provider-save-button" disabled={saving}>
            {saving ? 'Saving…' : 'Save draft'}
          </button>{' '}
          <button
            type="button"
            data-testid="provider-test-button"
            disabled={probing}
            onClick={() => void handleProbe()}
          >
            {probing ? 'Checking model capabilities…' : 'Test connection'}
          </button>
        </div>
      </form>
      {saveMessage && (
        <p role="status" data-testid="provider-message">
          {saveMessage}
        </p>
      )}
      {dirty && <p>Unsaved changes — readiness shown is for the saved configuration.</p>}
      {probe && probe.allRolesPermitted && (
        <p role="status" data-testid="provider-ready">
          Ready for analysis — tested roles:{' '}
          {probe.roles
            .filter((r) => r.permitted)
            .map((r) => `${r.role} (${r.alias})`)
            .join(', ') || 'none'}
          . Applying edits is unavailable here until write proof exists.
        </p>
      )}
      {probe && !probe.allRolesPermitted && (
        <div role="alert" data-testid="provider-probe-failed">
          <p>Not ready. Fix the failing check and test again.</p>
          <ul>
            {probe.roles
              .filter((r) => !r.permitted)
              .map((r) => (
                <li key={r.role}>
                  {r.role} alias “{r.alias}”
                  {r.denialReason ? `: ${r.denialReason}` : ' is not permitted'}
                </li>
              ))}
            {probe.checks
              .filter((c) => c.status !== 'supported')
              .map((c) => (
                <li key={c.id}>
                  {c.id}: {c.detail}
                </li>
              ))}
          </ul>
        </div>
      )}
    </section>
  );
}
