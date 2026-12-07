import { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { useT } from '../utils/i18n';

const rowStyle = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem' };
const EFFORT_KEYS = {
  none: 'aiDeck.effortNone', minimal: 'aiDeck.effortMinimal', low: 'aiDeck.effortLow',
  medium: 'aiDeck.effortMedium', high: 'aiDeck.effortHigh', xhigh: 'aiDeck.effortXhigh',
};
const HOSTED_PROVIDERS = {
  gemini: { name: 'Gemini', keyUrl: 'https://aistudio.google.com/apikey' },
  openrouter: { name: 'OpenRouter', keyUrl: 'https://openrouter.ai/settings/keys' },
};

async function request(path, options, fallback) {
  const response = await fetch(`/api/ai-decks${path}`, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || fallback);
  return data;
}

export default function CodexSettings() {
  const { t } = useT();
  const [account, setAccount] = useState(null);
  const [login, setLogin] = useState(null);
  const [accountError, setAccountError] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [accountLoading, setAccountLoading] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState('');
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [checkedOllamaUrl, setCheckedOllamaUrl] = useState(undefined);
  const [preferences, setPreferences] = useState(null);
  const [preferencesError, setPreferencesError] = useState('');
  const [preferencesRevision, setPreferencesRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState(false);
  const lifetime = useRef(null);
  const providerSession = useRef(null);
  const provider = preferences?.provider;
  const isOllama = provider === 'ollama';
  const hosted = HOSTED_PROVIDERS[provider];
  const isChatGPT = provider === 'chatgpt';

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setPreferencesError('');
    setSaved(false);
    request('/preferences', { signal: controller.signal }, t('codexSettings.errPreferences'))
      .then(data => {
        if (controller.signal.aborted) return;
        setPreferences(current => current || data);
        setCheckedOllamaUrl(current => current === undefined ? data.ollama_url || '' : current);
      })
      .catch(err => { if (!controller.signal.aborted) setPreferencesError(err.message); });
    return () => controller.abort();
  }, [preferencesRevision, t]);

  const query = new URLSearchParams(isOllama
    ? { provider, ollama_url: checkedOllamaUrl || '' }
    : { provider }).toString();
  const loadModels = useCallback(async signal => {
    setModelsLoading(true);
    setModelsError('');
    try {
      const result = await request(`/models?${query}`, { signal, cache: 'no-store' }, t('aiDeck.errModels'));
      if (signal.aborted) return;
      setModels(result.models);
      if (!result.models.length) setModelsError(t('aiDeck.emptyModels'));
    } catch (err) {
      if (!signal.aborted) setModelsError(err.message);
    } finally {
      if (!signal.aborted) setModelsLoading(false);
    }
  }, [query, t]);

  useEffect(() => {
    if (!provider || (provider === 'ollama' && typeof checkedOllamaUrl !== 'string')) return;
    const controller = new AbortController();
    const { signal } = controller;
    providerSession.current = controller;
    setAccount(null);
    setAccountError('');
    setAccountBusy(false);
    setAccountLoading(true);
    setModels([]);
    setModelsError('');
    setModelsLoading(false);
    const load = async () => {
      let data;
      try {
        data = await request(`/account?${query}`, { signal }, t('aiDeck.errAccount'));
        if (signal.aborted) return;
        setAccount(data);
        if (provider === 'ollama' && !data.connected) throw new Error(t('codexSettings.ollamaUnavailable'));
      } catch (err) {
        if (!signal.aborted) setAccountError(err.message);
      } finally {
        if (!signal.aborted) setAccountLoading(false);
      }
      if ((!data?.connected && provider !== 'ollama') || signal.aborted) return;
      await loadModels(signal);
    };
    load();
    return () => controller.abort();
  }, [provider, checkedOllamaUrl, connectionRevision, query, loadModels, t]);

  useEffect(() => {
    if (!login || provider !== 'chatgpt') return;
    const session = providerSession.current.signal;
    const controller = new AbortController();
    let timer;
    const timeout = setTimeout(() => {
      controller.abort();
      clearTimeout(timer);
      if (session.aborted) return;
      setLogin(null);
      setAccountError(t('aiDeck.loginExpired'));
    }, Math.max(0, login.expiresAt - Date.now()));
    const poll = async () => {
      if (controller.signal.aborted || session.aborted) return;
      try {
        const data = await request('/account?provider=chatgpt', { signal: controller.signal }, t('aiDeck.errAccount'));
        if (controller.signal.aborted || session.aborted) return;
        setAccount(data);
        setAccountError('');
        if (data.connected) { setLogin(null); setConnectionRevision(value => value + 1); return; }
      } catch (err) {
        if (controller.signal.aborted || session.aborted) return;
        setAccountError(err.message);
      }
      timer = setTimeout(poll, 3000);
    };
    timer = setTimeout(poll, 1500);
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(timeout); };
  }, [login, provider, t]);

  const handleAccount = async (disconnect = false) => {
    if (provider !== 'chatgpt' || accountBusy || accountLoading || saving) return;
    setAccountBusy(true);
    setAccountError('');
    const signal = providerSession.current.signal;
    if (disconnect) setLogin(null);
    try {
      const data = await request(disconnect ? '/account' : '/account/login', {
        method: disconnect ? 'DELETE' : 'POST', signal,
      }, t('aiDeck.errAccount'));
      if (signal.aborted) return;
      if (disconnect) { setAccount({ provider: 'chatgpt', connected: false }); setModels([]); }
      else setLogin({ ...data, expiresAt: Date.now() + 10 * 60 * 1000 });
    } catch (err) {
      if (!signal.aborted) setAccountError(err.message);
    } finally {
      if (!signal.aborted) setAccountBusy(false);
    }
  };

  const saveCredential = async (remove = false) => {
    if (!hosted || accountBusy || accountLoading || saving || (!remove && !apiKey.trim())) return;
    const signal = providerSession.current.signal;
    setAccountBusy(true);
    setAccountError('');
    const key = apiKey.trim();
    setApiKey('');
    try {
      await request(remove ? `/credentials?${new URLSearchParams({ provider })}` : '/credentials', {
        method: remove ? 'DELETE' : 'PUT', signal,
        ...(!remove && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, api_key: key }) }),
      }, t('codexSettings.errCredential'));
      if (signal.aborted) return;
      setAccount(null);
      setModels([]);
      setSaved(false);
      setConnectionRevision(value => value + 1);
    } catch (err) {
      if (!signal.aborted) setAccountError(err.message);
    } finally {
      if (!signal.aborted) setAccountBusy(false);
    }
  };

  const changeProvider = event => {
    providerSession.current?.abort();
    setLogin(null);
    setApiKey('');
    setAccount(null);
    setAccountError('');
    setAccountBusy(false);
    setAccountLoading(false);
    setModels([]);
    setModelsError('');
    setModelsLoading(false);
    setPreferences(current => ({ ...current, provider: event.target.value, model: null, reasoning_effort: null }));
    setSaved(false);
    setSaveError('');
  };

  const changeOllamaUrl = event => {
    providerSession.current?.abort();
    setCheckedOllamaUrl(null);
    setPreferences(current => ({ ...current, ollama_url: event.target.value, model: null, reasoning_effort: null }));
    setAccount(null);
    setAccountError('');
    setAccountLoading(false);
    setModels([]);
    setModelsError('');
    setModelsLoading(false);
    setSaved(false);
    setSaveError('');
  };

  const checkConnection = () => {
    providerSession.current?.abort();
    if (isOllama) setCheckedOllamaUrl(preferences.ollama_url || '');
    setConnectionRevision(value => value + 1);
  };

  const providerDefault = models.find(model => model.isDefault) || models[0];
  const selectedModel = preferences?.model ? models.find(model => model.id === preferences.model) : isChatGPT ? providerDefault : null;
  const staleModel = models.length > 0 && !!preferences?.model && !selectedModel;
  const staleEffort = isChatGPT && !!selectedModel && !!preferences?.reasoning_effort && !selectedModel.reasoningEfforts.includes(preferences.reasoning_effort);
  const defaultEffort = selectedModel?.reasoningEfforts.includes(selectedModel.defaultReasoningEffort)
    ? selectedModel.defaultReasoningEffort : selectedModel?.reasoningEfforts[0];
  const effortLabel = effort => EFFORT_KEYS[effort] ? t(EFFORT_KEYS[effort]) : effort;
  const canSave = account?.connected && preferences && selectedModel && (!isOllama || typeof checkedOllamaUrl === 'string') && !accountBusy && !accountLoading && !saving && !modelsLoading && !modelsError && !staleEffort;

  const save = async event => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setSaved(false);
    setSaveError('');
    const signal = lifetime.current.signal;
    try {
      const data = await request('/preferences', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal,
        body: JSON.stringify({ ...preferences, reasoning_effort: isChatGPT ? preferences.reasoning_effort : null }),
      }, t('codexSettings.errSave'));
      if (signal.aborted) return;
      setPreferences(data);
      setSaved(true);
    } catch (err) {
      if (!signal.aborted) setSaveError(err.message);
    } finally {
      if (!signal.aborted) setSaving(false);
    }
  };

  return (
    <section className="view-section ai-settings" aria-labelledby="codex-settings-title">
      <div style={rowStyle}>
        <Sparkles size={20} aria-hidden="true" />
        <h3 id="codex-settings-title" tabIndex={-1} className="section-heading">{t('codexSettings.title')}</h3>
      </div>
      <div className="form-group">
        <label htmlFor="ai-provider">{t('codexSettings.provider')}</label>
        <select id="ai-provider" className="input-control" value={provider || ''} disabled={!preferences || saving} onChange={changeProvider}>
          {!provider && <option value="">{t('common.loading')}</option>}
          <option value="chatgpt">ChatGPT</option>
          <option value="ollama">Ollama</option>
          {Object.entries(HOSTED_PROVIDERS).map(([id, entry]) => <option key={id} value={id}>{entry.name}</option>)}
        </select>
      </div>
      {provider && <div className="ai-connection">
      <h4>{hosted ? hosted.name : isOllama ? 'Ollama' : t('aiDeck.accountTitle')}</h4>
      {isOllama && (
        <div className="form-group">
          <label htmlFor="ai-ollama-url">{t('codexSettings.ollamaUrl')}</label>
          <input id="ai-ollama-url" type="url" className="input-control" value={preferences.ollama_url || ''} placeholder="http://127.0.0.1:11434" maxLength={2048} disabled={saving} onChange={changeOllamaUrl} aria-describedby="ai-ollama-url-hint" />
          <p id="ai-ollama-url-hint" style={{ color: 'var(--text-secondary)', margin: 0 }}>{t('codexSettings.ollamaUrlHint')}</p>
        </div>
      )}
      <div style={rowStyle}>
        <span role="status">{account?.connected ? t('aiDeck.connected') : isOllama && checkedOllamaUrl === null ? t('codexSettings.checkRequired') : account === null && !accountError ? t('common.loading') : t('aiDeck.disconnected')}{isChatGPT && account?.connected && account.email ? ` · ${account.email}` : ''}</span>
        {isOllama || hosted ? (
          !accountError && <button type="button" className="btn btn-secondary" disabled={accountBusy || accountLoading || modelsLoading || saving} onClick={checkConnection}>
            {t(accountLoading ? 'common.loading' : 'codexSettings.checkConnection')}
          </button>
        ) : (
          <button type="button" className="btn btn-secondary" disabled={accountBusy || accountLoading || saving || !!login} onClick={() => handleAccount(!!account?.connected)}>
            {accountBusy ? t('common.loading') : t(account?.connected ? 'aiDeck.disconnect' : 'aiDeck.connect')}
          </button>
        )}
      </div>
      {hosted && (
        <form onSubmit={event => { event.preventDefault(); saveCredential(); }}>
          <div className="form-group">
            <label htmlFor="ai-api-key">{t('codexSettings.apiKey', { provider: hosted.name })}</label>
            <input id="ai-api-key" name="ai-api-key" type="password" className="input-control" value={apiKey} autoComplete="new-password" spellCheck={false} required disabled={accountBusy || accountLoading || saving} onChange={event => setApiKey(event.target.value)} aria-describedby="ai-api-key-hint" />
            <p id="ai-api-key-hint" style={{ color: 'var(--text-secondary)', margin: 0 }}>{t(import.meta.env.VITE_DEMO ? 'codexSettings.demoKeyHint' : 'codexSettings.apiKeyHint')}</p>
            <a className="ai-provider-key-link" href={hosted.keyUrl} target="_blank" rel="noopener noreferrer">{t('codexSettings.getApiKey', { provider: hosted.name })}</a>
          </div>
          <div style={rowStyle}>
            <button type="submit" className="btn btn-secondary" disabled={accountBusy || accountLoading || saving || !apiKey.trim()}>{t(accountBusy ? 'common.loading' : account?.connected ? 'codexSettings.replaceApiKey' : 'codexSettings.saveApiKey')}</button>
            {account?.connected && <button type="button" className="btn btn-secondary" disabled={accountBusy || accountLoading || saving} onClick={() => saveCredential(true)}>{t('codexSettings.removeApiKey')}</button>}
          </div>
        </form>
      )}
      {isChatGPT && login && (
        <div style={{ overflowWrap: 'anywhere' }}>
          <p>{t('aiDeck.loginInstructions')}</p>
          <a href={/^https:\/\//i.test(login.verificationUrl) ? login.verificationUrl : undefined} target="_blank" rel="noopener noreferrer">{login.verificationUrl}</a>
          <p>{t('aiDeck.userCode')}: <code style={{ fontSize: 'var(--text-lg)', userSelect: 'all' }}>{login.userCode}</code></p>
          <p role="status">{t('aiDeck.waiting')}</p>
          <button type="button" className="btn btn-secondary" disabled={accountBusy} onClick={() => handleAccount(true)}>{t('common.cancel')}</button>
        </div>
      )}
      {accountError && <div className="ai-connection-error" role="alert">
        <p>{accountError}</p>
        <button type="button" className="btn btn-secondary" disabled={accountBusy || accountLoading || modelsLoading || saving} onClick={checkConnection}>{t('aiDeck.retry')}</button>
      </div>}
      <div className="ai-privacy">
        <p>{t('codexSettings.privacySummary')}</p>
        <details key={provider}>
          <summary>{t('codexSettings.privacyDetails')}</summary>
          <p>{t(hosted ? `codexSettings.${provider}Hint` : isOllama ? 'codexSettings.ollamaHint' : 'aiDeck.accountHint')}</p>
          <p>{t(hosted ? `codexSettings.${provider}Privacy` : isOllama ? 'codexSettings.ollamaPrivacy' : 'aiDeck.privacy')}</p>
        </details>
      </div>
      </div>}
      <p style={{ color: 'var(--text-secondary)', margin: 0 }}>{t('codexSettings.hint')}</p>
      {!preferences && !preferencesError && <p role="status">{t('common.loading')}</p>}
      {preferencesError && <p role="alert" style={{ color: 'var(--text-negative)' }}>{preferencesError} <button type="button" className="btn btn-secondary" onClick={() => setPreferencesRevision(value => value + 1)}>{t('aiDeck.retry')}</button></p>}
      {account?.connected && preferences && (
        <form onSubmit={save}>
          <button type="button" className="btn btn-secondary" disabled={accountBusy || accountLoading || modelsLoading || saving} onClick={() => loadModels(providerSession.current.signal)}>
            {t('codexSettings.updateModels')}
          </button>
          <fieldset disabled={accountBusy || saving || modelsLoading || !models.length} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <div style={{ ...rowStyle, alignItems: 'start' }}>
              <div className="form-group" style={{ flex: '1 1 180px', minWidth: 0 }}>
                <label htmlFor="ai-model">{t('aiDeck.model')}</label>
                <select id="ai-model" className="input-control" value={preferences.model || ''} onChange={event => {
                  setPreferences(current => ({ ...current, model: event.target.value || null, reasoning_effort: null }));
                  setSaved(false);
                  setSaveError('');
                }}>
                  <option value="">{isChatGPT ? `${t('codexSettings.providerDefault')}${providerDefault ? ` · ${providerDefault.name}` : ''}` : t(hosted ? 'codexSettings.chooseHostedModel' : 'codexSettings.chooseModel')}</option>
                  {preferences.model && !models.some(model => model.id === preferences.model) && <option value={preferences.model}>{preferences.model}</option>}
                  {models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}
                </select>
              </div>
              {isChatGPT && <div className="form-group" style={{ flex: '1 1 180px', minWidth: 0 }}>
                <label htmlFor="ai-effort">{t('aiDeck.thinkingLevel')}</label>
                <select id="ai-effort" className="input-control" value={preferences.reasoning_effort || ''} disabled={!preferences.model || !selectedModel || (!selectedModel.reasoningEfforts.length && !staleEffort)} onChange={event => {
                  setPreferences(current => ({ ...current, reasoning_effort: event.target.value || null }));
                  setSaved(false);
                  setSaveError('');
                }}>
                  <option value="">{t('aiDeck.modelDefault')}{defaultEffort ? ` · ${effortLabel(defaultEffort)}` : ''}</option>
                  {preferences.reasoning_effort && !selectedModel?.reasoningEfforts.includes(preferences.reasoning_effort) && <option value={preferences.reasoning_effort}>{effortLabel(preferences.reasoning_effort)}</option>}
                  {selectedModel?.reasoningEfforts.map(effort => <option key={effort} value={effort}>{effortLabel(effort)}</option>)}
                </select>
              </div>}
            </div>
            <button type="submit" className="btn btn-primary" disabled={!canSave}>{t(saving ? 'common.loading' : 'codexSettings.save')}</button>
          </fieldset>
          {staleModel && <p role="alert" style={{ color: 'var(--text-negative)' }}>{t('codexSettings.staleModel')}</p>}
          {staleEffort && <p role="alert" style={{ color: 'var(--text-negative)' }}>{t('codexSettings.staleEffort')}</p>}
        </form>
      )}
      {modelsLoading && <p role="status">{t('aiDeck.loadingModels')}</p>}
      {modelsError && (!isOllama || modelsError !== accountError) && <div className="ai-connection-error" role="alert"><p>{modelsError}</p><button type="button" className="btn btn-secondary" disabled={accountBusy || accountLoading || modelsLoading || saving} onClick={checkConnection}>{t('aiDeck.retry')}</button></div>}
      {saveError && <p role="alert" style={{ color: 'var(--text-negative)' }}>{saveError}</p>}
      {saved && <p role="status">{t('codexSettings.saved')}</p>}
    </section>
  );
}
