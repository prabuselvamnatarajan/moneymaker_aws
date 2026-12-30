import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, Plus, Rocket, Trash2, AlertTriangle, UserRound } from 'lucide-react';
import { studioApi, type StrategyVersionInfo, type StudioStrategy, type VersionStats, type ParamSpec } from './studioApi';
import { Banner, Modal, btn, input, labelCls } from './ui';
import { useToast } from '../Toast';
import type { Account, SymbolData } from '../../types';
import { accountsForMode, MODE_LABEL, type DeploymentMode } from '../../utils/deploymentMode';
import { addSymbol, canAddSymbol, checkDeploy, defaultParams, maxSymbols, paramError, removeSymbol, type PickedSymbol } from '../../utils/studioDeploy';

interface Props {
  strategy: Pick<StudioStrategy, '_id' | 'strategy_name' | 'is_owner'> & { author_name?: string };
  accounts: Account[];
  symbols: SymbolData[];
  onClose: () => void;
  onDeployed: (deploymentId: string) => void;
}

const MODES: DeploymentMode[] = ['paper', 'backtest', 'live'];
const SERVER_MODE: Record<DeploymentMode, string> = { live: 'LIVE', paper: 'PAPER', backtest: 'BACKTEST' };

function ParamField({ name, spec, value, onChange }: { name: string; spec: ParamSpec; value: unknown; onChange: (v: unknown) => void; key?: React.Key }) {
  const id = `param-${name}`;
  const error = paramError(spec, value);
  const label = spec.label || name;
  if (spec.type === 'boolean') {
    return (
      <label htmlFor={id} className="flex items-center gap-2 text-xs text-slate-200">
        <input id={id} type="checkbox" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} className="accent-indigo-500" />
        {label}
      </label>
    );
  }
  return (
    <div>
      <label htmlFor={id} className={labelCls}>{label}</label>
      {spec.type === 'enum' ? (
        <select id={id} className={input} value={String(value)} onChange={(e) => onChange(e.target.value)}>
          {(spec.values || []).map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
      ) : (
        <input
          id={id}
          type="number"
          inputMode={spec.type === 'integer' ? 'numeric' : 'decimal'}
          step={spec.type === 'integer' ? 1 : 'any'}
          min={spec.min}
          max={spec.max}
          className={`${input} font-mono`}
          value={value === undefined ? '' : String(value)}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
        />
      )}
      {error && <p id={`${id}-error`} className="mt-1 text-[11px] text-rose-400">{error}</p>}
    </div>
  );
}

export default function StudioDeployDialog({ strategy, accounts, symbols, onClose, onDeployed }: Props) {
  const { showError, showSuccess } = useToast();
  const [versions, setVersions] = useState<StrategyVersionInfo[] | null>(null);
  const [stats, setStats] = useState<VersionStats[]>([]);
  const [versionId, setVersionId] = useState('');
  const [mode, setMode] = useState<DeploymentMode>('paper');
  const [accountId, setAccountId] = useState('');
  const [name, setName] = useState(`${strategy.strategy_name}`);
  const [backtestDate, setBacktestDate] = useState('');
  const [picked, setPicked] = useState<PickedSymbol[]>([]);
  const [pickNext, setPickNext] = useState('');
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [submitting, setSubmitting] = useState(false);
  const [tried, setTried] = useState(false);

  useEffect(() => {
    Promise.all([studioApi.versions(strategy._id), studioApi.versionStats(strategy._id).catch(() => [])])
      .then(([v, s]) => {
        setVersions(v);
        setStats(s);
        if (v[0]) {
          setVersionId(v[0]._id);
          setParams(defaultParams(v[0].requirements.params));
        }
      })
      .catch((err) => showError(err instanceof Error ? err.message : 'Could not load versions'));
  }, [strategy._id, showError]);

  const version = versions?.find((v) => v._id === versionId);
  const req = version?.requirements;
  const usableAccounts = useMemo(() => accountsForMode(accounts, mode), [accounts, mode]);
  useEffect(() => { if (!usableAccounts.some((a) => a.id === accountId)) setAccountId(usableAccounts[0]?.id || ''); }, [usableAccounts, accountId]);

  const activeSymbols = symbols.filter((s) => s.id && s.isActive !== false && !picked.some((p) => p.user_symbol_id === s.id));
  const hasBacktest = stats.find((s) => s.version_id === versionId)?.has_completed_backtest ?? false;
  const check = checkDeploy({ mode, accountId, picked, required: req?.symbols, params, specs: req?.params || {}, hasCompletedBacktest: hasBacktest, backtestDate });
  const limit = maxSymbols(req?.symbols);

  const chooseVersion = (id: string) => {
    setVersionId(id);
    const v = versions?.find((x) => x._id === id);
    if (v) setParams(defaultParams(v.requirements.params));
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (check.errors.length || !version) return;
    setSubmitting(true);
    try {
      const dep = await studioApi.deploy({
        strategy_id: strategy._id,
        strategy_version_id: version._id,
        account_id: accountId,
        strategy_mode: SERVER_MODE[mode],
        deployment_name: name.trim() || strategy.strategy_name,
        current_status: 'RUNNING',
        start_time: new Date().toISOString(),
        ...(mode === 'backtest' && { backtest_date: backtestDate }),
        symbols: picked.map((p) => ({ user_symbol_id: p.user_symbol_id, tradable: p.tradable })),
        params,
      });
      showSuccess('Deployment created. The runtime starts in a few seconds.');
      onDeployed(dep._id);
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not deploy');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal title={`Deploy ${strategy.strategy_name}`} onClose={onClose} wide>
      {!versions ? (
        <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 size={14} className="animate-spin" /> Loading versions…</p>
      ) : versions.length === 0 ? (
        <Banner tone="amber">This strategy has no published version yet. Publish one in Strategy Studio first.</Banner>
      ) : (
        <form onSubmit={submit} className="space-y-5" noValidate>
          {!strategy.is_owner && (
            <Banner tone="indigo"><UserRound size={12} className="inline mr-1" aria-hidden="true" />Written by {strategy.author_name || 'another trader'}. Their code will run on your account and place orders for you.</Banner>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="dep-version" className={labelCls}>Version</label>
              <select id="dep-version" className={input} value={versionId} onChange={(e) => chooseVersion(e.target.value)}>
                {versions.map((v) => <option key={v._id} value={v._id}>v{v.version}{v.release_note ? ` · ${v.release_note.slice(0, 40)}` : ''}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="dep-name" className={labelCls}>Deployment name</label>
              <input id="dep-name" className={input} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
            </div>
          </div>

          <fieldset>
            <legend className={labelCls}>Mode</legend>
            <div className="flex gap-2" role="radiogroup">
              {MODES.map((m) => (
                <label key={m} className={`cursor-pointer px-3 py-2 rounded-md border text-xs font-bold ${mode === m ? 'border-indigo-500 bg-indigo-500/10 text-indigo-200' : 'border-slate-800 text-slate-300 hover:border-slate-700'}`}>
                  <input type="radio" name="dep-mode" value={m} checked={mode === m} onChange={() => setMode(m)} className="sr-only" />
                  {MODE_LABEL[m]}
                </label>
              ))}
            </div>
          </fieldset>

          {check.showNoBacktestWarning && (
            <Banner tone="amber" role="alert"><AlertTriangle size={12} className="inline mr-1" aria-hidden="true" />This version has no completed backtest. Live orders will use real money.</Banner>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="dep-account" className={labelCls}>Account</label>
              <select id="dep-account" className={input} value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                {usableAccounts.length === 0 && <option value="">No {MODE_LABEL[mode].toLowerCase()} account</option>}
                {usableAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
            </div>
            {mode === 'backtest' && (
              <div>
                <label htmlFor="dep-date" className={labelCls}>Backtest date</label>
                <input id="dep-date" type="date" className={`${input} font-mono`} value={backtestDate} onChange={(e) => setBacktestDate(e.target.value)} />
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between">
              <span className={labelCls} id="dep-symbols-label">Symbols ({picked.length}/{limit})</span>
              <span className="text-[10px] font-mono text-slate-400">Timeframes: {req?.timeframes.join(', ')}</span>
            </div>
            <ul className="space-y-1.5 mb-2" aria-labelledby="dep-symbols-label">
              {picked.map((p) => (
                <li key={p.user_symbol_id} className="flex items-center gap-3 px-3 py-2 rounded-md border border-slate-800 bg-slate-950">
                  <span className="text-xs font-mono font-bold text-slate-100 flex-1">{p.ticker}</span>
                  <label className="flex items-center gap-1.5 text-xs text-slate-300">
                    <input type="checkbox" className="accent-indigo-500" checked={p.tradable} onChange={(e) => setPicked((old) => old.map((x) => (x.user_symbol_id === p.user_symbol_id ? { ...x, tradable: e.target.checked } : x)))} />
                    Tradable
                  </label>
                  <button type="button" className={btn.ghost} aria-label={`Remove ${p.ticker}`} onClick={() => setPicked((old) => removeSymbol(old, p.user_symbol_id))}><Trash2 size={13} /></button>
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              <label htmlFor="dep-add-symbol" className="sr-only">Add a symbol</label>
              <select id="dep-add-symbol" className={input} value={pickNext} onChange={(e) => setPickNext(e.target.value)} disabled={!canAddSymbol(picked, req?.symbols)}>
                <option value="">Choose a symbol</option>
                {activeSymbols.map((s) => <option key={s.id} value={s.id}>{s.ticker}</option>)}
              </select>
              <button
                type="button"
                className={btn.secondary}
                disabled={!pickNext || !canAddSymbol(picked, req?.symbols)}
                onClick={() => {
                  const s = symbols.find((x) => x.id === pickNext);
                  if (s?.id) setPicked((old) => addSymbol(old, { user_symbol_id: s.id!, ticker: s.ticker }, req?.symbols));
                  setPickNext('');
                }}
              >
                <Plus size={13} /> Add
              </button>
            </div>
            {!canAddSymbol(picked, req?.symbols) && <p className="mt-1 text-[11px] text-slate-400">Up to {limit} symbol{limit === 1 ? '' : 's'} for this strategy.</p>}
            <p className="mt-1 text-[11px] text-slate-400">The strategy watches every symbol here but can only place orders on tradable ones.</p>
          </div>

          {req && Object.keys(req.params).length > 0 && (
            <fieldset className="space-y-3">
              <legend className={labelCls}>Settings</legend>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {(Object.entries(req.params) as [string, ParamSpec][]).map(([k, spec]) => (
                  <ParamField key={k} name={k} spec={spec} value={params[k]} onChange={(v) => setParams((old) => ({ ...old, [k]: v }))} />
                ))}
              </div>
            </fieldset>
          )}

          {tried && check.errors.length > 0 && (
            <Banner tone="rose" role="alert">
              <ul className="list-disc ml-4 space-y-0.5">{check.errors.map((e) => <li key={e}>{e}</li>)}</ul>
            </Banner>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-800">
            <button type="button" className={btn.secondary} onClick={onClose}>Cancel</button>
            <button type="submit" className={btn.primary} disabled={submitting}>
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <Rocket size={14} />} Deploy {MODE_LABEL[mode].toLowerCase()}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
