import React, { useEffect, useState } from 'react';
import {
  X, ArrowLeft, ArrowRight, Check, Copy, ExternalLink, Loader2, ShieldAlert, CheckCircle2, Landmark, Plug,
} from 'lucide-react';
import { api } from '../api';
import type { Broker, BrokerPlatformSetup, BrokerSetupInfo, BrokerTestResult } from '../types';
import { getUpstoxOAuthStartUrl, getUpstoxRedirectUri } from '../utils/upstoxOAuth';
import {
  redirectUrlFor, fieldFormatError, missingRequiredFields, credentialsPayload, formatCash,
  brokerLoginFromMessage, brokerLoginResultText,
} from '../utils/brokerConnect';

type Step = 'choose' | 'app' | 'keys' | 'connect';
const STEPS: { id: Step; label: string }[] = [
  { id: 'choose', label: 'Broker' },
  { id: 'app', label: 'Create app' },
  { id: 'keys', label: 'Keys' },
  { id: 'connect', label: 'Connect' },
];

interface Props {
  /** Platforms the admin enabled in the API gateway catalog (empty: Upstox only). */
  enabledPlatforms: string[];
  currentUserId: string;
  onClose: () => void;
  /** Called after the broker is saved, so the list refreshes and selects it. */
  onSaved: (broker: Broker) => void;
}

function CopyField({ label, value }: { key?: string; label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="space-y-1">
      <span className="text-[10px] uppercase font-mono tracking-wider font-bold text-slate-400">{label}</span>
      <div className="flex items-center gap-2 bg-slate-950 border border-slate-800 rounded-lg px-3 py-2">
        <code className="flex-1 text-[11px] text-slate-200 break-all">{value}</code>
        <button
          type="button"
          onClick={copy}
          className="shrink-0 p-1.5 rounded-md text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          aria-label={`Copy ${label}`}
          title="Copy"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  );
}

export default function ConnectBrokerWizard({ enabledPlatforms, currentUserId, onClose, onSaved }: Props) {
  const [info, setInfo] = useState<BrokerSetupInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>('choose');
  const [platform, setPlatform] = useState<BrokerPlatformSetup | null>(null);
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [broker, setBroker] = useState<Broker | null>(null);
  const [busy, setBusy] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [connectMsg, setConnectMsg] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<BrokerTestResult | null>(null);

  useEffect(() => {
    api.brokers.setupInfo().then(setInfo).catch((e: any) => setLoadError(e.message || 'Could not load broker setup details'));
  }, []);

  // The Upstox login tab reports back here and closes itself.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const r = brokerLoginFromMessage(e.data);
      if (!r) return;
      if (r.ok) { setError(null); setConnectMsg(`${brokerLoginResultText(r)} Run the connection test below.`); }
      else setError(brokerLoginResultText(r));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const isEnabled = (id: string) => (enabledPlatforms.length === 0 ? id === 'upstox' : enabledPlatforms.includes(id));
  const stepIndex = STEPS.findIndex((s) => s.id === step);
  const origin = window.location.origin;

  const choose = (p: BrokerPlatformSetup) => {
    setPlatform(p);
    setName(`My ${p.label.split(' ')[0]}`);
    setValues({});
    setError(null);
    setStep('app');
  };

  const missing = platform ? missingRequiredFields(platform.fields, values) : [];
  const formatErrors = platform ? platform.fields.map((f) => fieldFormatError(f, values[f.key] || '')).filter(Boolean) : [];

  const save = async () => {
    if (!platform) return;
    setSaving(true);
    setError(null);
    try {
      const credentials = credentialsPayload(platform.fields, values);
      if (platform.id === 'upstox') credentials.redirect_uri = getUpstoxRedirectUri();
      const res = await api.brokers.create({ name: name.trim(), external_broker_id: platform.id, credentials });
      setBroker(res.data);
      onSaved(res.data);
      setStep('connect');
    } catch (e: any) {
      setError(e.message || 'Could not save the broker');
    } finally {
      setSaving(false);
    }
  };

  const kiteLogin = async () => {
    if (!broker) return;
    setBusy(true);
    setError(null);
    try {
      const { url } = await api.brokers.kiteLoginUrl(broker._id);
      window.location.href = url;
    } catch (e: any) {
      setError(e.message || 'Could not start the Kite login');
      setBusy(false);
    }
  };

  const growwConnect = async () => {
    if (!broker) return;
    setBusy(true);
    setError(null);
    try {
      await api.brokers.growwConnect(broker._id, totpCode.trim() || undefined);
      setTotpCode('');
      setConnectMsg('Groww is connected for today.');
    } catch (e: any) {
      setError(e.message || 'Could not connect Groww');
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    if (!broker) return;
    setBusy(true);
    setError(null);
    setTestResult(null);
    try {
      const res = await api.brokers.test(broker._id);
      setTestResult(res.data);
    } catch (e: any) {
      setError(e.message || 'Connection test failed');
    } finally {
      setBusy(false);
    }
  };

  const redirectUrl = platform ? (platform.id === 'upstox' ? getUpstoxRedirectUri() : redirectUrlFor(platform.redirect_path, origin)) : null;
  const hasTotp = Boolean(values.totp_secret && values.totp_secret.trim());

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="connect-broker-title">
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-800">
          <h2 id="connect-broker-title" className="text-base font-extrabold text-white flex items-center gap-2">
            <Plug className="w-5 h-5 text-indigo-400" />
            Connect a broker
          </h2>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Stepper */}
        <ol className="flex items-center gap-2 px-6 pt-4">
          {STEPS.map((s, i) => (
            <li key={s.id} className="flex items-center gap-2 flex-1 min-w-0">
              <span
                className={`w-6 h-6 shrink-0 rounded-full flex items-center justify-center text-[10px] font-bold ${
                  i < stepIndex ? 'bg-emerald-600 text-white' : i === stepIndex ? 'bg-indigo-600 text-white' : 'bg-slate-800 text-slate-500'
                }`}
                aria-current={i === stepIndex ? 'step' : undefined}
              >
                {i < stepIndex ? <Check className="w-3.5 h-3.5" /> : i + 1}
              </span>
              <span className={`text-[11px] truncate ${i === stepIndex ? 'text-white font-bold' : 'hidden sm:inline text-slate-500'}`}>{s.label}</span>
              {i < STEPS.length - 1 && <span className="hidden sm:block flex-1 h-px bg-slate-800" />}
            </li>
          ))}
        </ol>

        <div className="px-6 py-5 space-y-5">
          {loadError && (
            <div className="p-3 bg-rose-950/30 border border-rose-900/40 text-rose-300 rounded-lg text-xs flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0" /> {loadError}
            </div>
          )}

          {/* Step 1: choose */}
          {step === 'choose' && (
            !info ? (
              !loadError && <div className="flex justify-center p-10"><Loader2 className="w-6 h-6 animate-spin text-indigo-400" /></div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-slate-400">Pick the broker your LIVE account trades through. Orders are MARKET only for now.</p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {info.platforms.map((p) => {
                    const enabled = isEnabled(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        disabled={!enabled}
                        onClick={() => choose(p)}
                        className="text-left p-4 rounded-xl border border-slate-800 bg-slate-950/60 hover:border-indigo-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer space-y-1.5"
                      >
                        <Landmark className="w-5 h-5 text-indigo-400" />
                        <p className="text-sm font-bold text-slate-100">{p.label}</p>
                        <p className="text-[10px] text-slate-500 leading-normal">
                          {enabled ? p.session_note : 'Not enabled yet. Ask an admin to add it under API Gateways.'}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )
          )}

          {/* Step 2: create the app on the broker */}
          {step === 'app' && platform && (
            <div className="space-y-4">
              <ol className="list-decimal pl-5 space-y-1.5 text-xs text-slate-300 leading-relaxed">
                {platform.steps.map((s) => <li key={s}>{s}</li>)}
              </ol>
              <a
                href={platform.console_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-950 border border-indigo-900/60 text-indigo-300 hover:text-indigo-200 text-xs font-bold"
              >
                <ExternalLink className="w-3.5 h-3.5" /> Open the {platform.label.split(' ')[0]} developer console
              </a>
              {redirectUrl && <CopyField label="Redirect URL" value={redirectUrl} />}
              {platform.static_ip && (
                info && info.static_ips.length > 0 ? (
                  info.static_ips.map((ip) => <CopyField key={ip} label="Static IP" value={ip} />)
                ) : (
                  <p className="text-[11px] text-amber-300 bg-amber-950/30 border border-amber-900/40 rounded-lg p-3">
                    This broker accepts orders only from a registered static IP. The platform's IP is not configured yet; ask an admin before you trade LIVE.
                  </p>
                )
              )}
            </div>
          )}

          {/* Step 3: keys */}
          {step === 'keys' && platform && (
            <div className="space-y-4">
              <label className="block space-y-1">
                <span className="text-[10px] uppercase font-mono tracking-wider font-bold text-slate-400">Name</span>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-100 focus:outline-hidden focus:border-indigo-500"
                />
              </label>
              {platform.fields.map((f) => {
                const err = fieldFormatError(f, values[f.key] || '');
                return (
                  <label key={f.key} className="block space-y-1">
                    <span className="text-[10px] uppercase font-mono tracking-wider font-bold text-slate-400">
                      {f.label}{f.required ? '' : ' (optional)'}
                    </span>
                    <input
                      type={f.secret ? 'password' : 'text'}
                      autoComplete="off"
                      spellCheck={false}
                      value={values[f.key] || ''}
                      onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                      aria-invalid={Boolean(err)}
                      className={`w-full bg-slate-950 border rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-hidden ${err ? 'border-rose-700' : 'border-slate-800 focus:border-indigo-500'}`}
                    />
                    {err && <span className="block text-[10px] text-rose-300">{err}</span>}
                  </label>
                );
              })}
              {platform.id === 'groww' && !hasTotp && (
                <p className="text-[11px] text-slate-400">Without the TOTP secret you will type a 6-digit code every trading day.</p>
              )}
              <p className="text-[10px] text-slate-500">Secrets are stored encrypted and never shown again in the browser.</p>
            </div>
          )}

          {/* Step 4: connect and test */}
          {step === 'connect' && platform && broker && (
            <div className="space-y-4">
              <p className="text-xs text-emerald-300 flex items-center gap-2"><CheckCircle2 className="w-4 h-4" /> {broker.name} is saved.</p>
              <p className="text-xs text-slate-400">{platform.session_note}</p>

              {platform.login === 'oauth' && (
                <a
                  href={getUpstoxOAuthStartUrl(currentUserId, broker._id)}
                  target="_blank"
                  rel="opener"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Log in with Upstox
                </a>
              )}

              {platform.login === 'kite_redirect' && (
                <button type="button" onClick={kiteLogin} disabled={busy} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold disabled:opacity-60 cursor-pointer">
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ExternalLink className="w-3.5 h-3.5" />} Log in with Kite
                </button>
              )}

              {platform.login === 'groww_token' && (
                <div className="flex flex-wrap items-end gap-3">
                  {!hasTotp && (
                    <label className="block space-y-1">
                      <span className="text-[10px] text-slate-400">6-digit code from your authenticator</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        value={totpCode}
                        onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                        className="w-32 bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-slate-100 focus:outline-hidden focus:border-indigo-500"
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    onClick={growwConnect}
                    disabled={busy || (!hasTotp && !values.api_secret && totpCode.length !== 6)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold disabled:opacity-60 cursor-pointer"
                  >
                    {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plug className="w-3.5 h-3.5" />} Connect Groww
                  </button>
                </div>
              )}
              {connectMsg && <p className="text-xs text-emerald-300">{connectMsg}</p>}

              <div className="border-t border-slate-800 pt-4 space-y-2">
                <button type="button" onClick={runTest} disabled={busy} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 hover:border-indigo-500 text-xs font-bold disabled:opacity-60 cursor-pointer">
                  {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />} Test connection
                </button>
                {testResult && (
                  <p className={`text-xs ${testResult.ok ? 'text-emerald-300' : 'text-amber-300'}`} role="status">
                    {testResult.ok ? `${testResult.message}. Available cash: ${formatCash(testResult.available_cash)}.` : testResult.message}
                  </p>
                )}
                {platform.login !== 'groww_token' && (
                  <p className="text-[10px] text-slate-500">Log in first, then test. You can also test later from the broker's page.</p>
                )}
              </div>
            </div>
          )}

          {error && (
            <div className="p-3 bg-rose-950/30 border border-rose-900/40 text-rose-300 rounded-lg text-xs flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0" /> {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 pb-5">
          {step === 'app' || step === 'keys' ? (
            <button type="button" onClick={() => setStep(step === 'keys' ? 'app' : 'choose')} className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white cursor-pointer">
              <ArrowLeft className="w-3.5 h-3.5" /> Back
            </button>
          ) : <span />}

          {step === 'app' && (
            <button type="button" onClick={() => setStep('keys')} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold cursor-pointer">
              I have created the app <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
          {step === 'keys' && (
            <button
              type="button"
              onClick={save}
              disabled={saving || !name.trim() || missing.length > 0 || formatErrors.length > 0}
              title={missing.length ? `Still needed: ${missing.join(', ')}` : undefined}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
            >
              {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />} Save and continue
            </button>
          )}
          {step === 'connect' && (
            <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold cursor-pointer">
              Done
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
