import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Save, ShieldCheck, Upload, Rocket, Loader2, AlertTriangle, CheckCircle2, Lock } from 'lucide-react';
import CodeEditor from './CodeEditor';
import StudioDeployDialog from './StudioDeployDialog';
import { studioApi, StudioApiError, type Diagnostic, type StrategyVersionInfo, type StudioStrategy, type ValidationResult, type Requirements } from './studioApi';
import { sameRegions, type TemplateInfo } from '../../utils/studioSource';
import { Banner, Modal, Pill, VisibilityPill, btn, input, labelCls } from './ui';
import { useToast } from '../Toast';
import type { Account, SymbolData } from '../../types';

interface Props {
  strategyId: string;
  accounts: Account[];
  symbols: SymbolData[];
  onBack: () => void;
  onDeployed?: () => void;
}

type Tab = 'problems' | 'requirements' | 'versions';
const AUTOSAVE_MS = 30_000;

function RequirementsSummary({ req }: { req: Requirements | null | undefined }) {
  if (!req) return <p className="text-xs text-slate-400">Validate to see what this strategy needs.</p>;
  return (
    <dl className="space-y-3 text-xs">
      <div><dt className={labelCls}>Timeframes</dt><dd className="font-mono text-slate-200">{req.timeframes.join(', ')}</dd></div>
      <div><dt className={labelCls}>Warm-up candles</dt><dd className="font-mono text-slate-200">{Object.entries(req.warmup).map(([tf, n]) => `${tf}: ${n}`).join(', ') || 'none'}</dd></div>
      <div><dt className={labelCls}>Ticks</dt><dd className="text-slate-200">{req.ticks ? 'On' : 'Off'}</dd></div>
      <div><dt className={labelCls}>Symbols</dt><dd className="font-mono text-slate-200">{req.symbols.min === req.symbols.max ? req.symbols.min : `${req.symbols.min} to ${req.symbols.max}`}</dd></div>
      <div>
        <dt className={labelCls}>Params</dt>
        <dd>
          {Object.keys(req.params).length === 0 ? <span className="text-slate-400">None</span> : (
            <ul className="space-y-1">
              {Object.entries(req.params).map(([k, p]) => (
                <li key={k} className="font-mono text-slate-200">{p.label || k} <span className="text-slate-400">({p.type}, default {String(p.default)})</span></li>
              ))}
            </ul>
          )}
        </dd>
      </div>
    </dl>
  );
}

export default function StrategyStudioView({ strategyId, accounts, symbols, onBack, onDeployed }: Props) {
  const { showError, showSuccess } = useToast();
  const [template, setTemplate] = useState<TemplateInfo | null>(null);
  const [strategy, setStrategy] = useState<StudioStrategy | null>(null);
  const [loaded, setLoaded] = useState<Record<string, string> | null>(null);
  const [saved, setSaved] = useState<Record<string, string> | null>(null);
  const [current, setCurrent] = useState<Record<string, string> | null>(null);
  const [validation, setValidation] = useState<(ValidationResult & { for?: Record<string, string> }) | null>(null);
  const [versions, setVersions] = useState<StrategyVersionInfo[]>([]);
  const [tab, setTab] = useState<Tab>('problems');
  const [busy, setBusy] = useState<'save' | 'validate' | 'publish' | null>(null);
  const [jump, setJump] = useState<{ line: number; nonce: number } | null>(null);
  const [publishOpen, setPublishOpen] = useState(false);
  const [releaseNote, setReleaseNote] = useState('');
  const [deployOpen, setDeployOpen] = useState(false);
  const [lockedNotice, setLockedNotice] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const lockedTimer = useRef<number | undefined>(undefined);

  const dirty = Boolean(current && saved && !sameRegions(current, saved));
  const validFor = validation?.ok && validation.for && current && sameRegions(validation.for, current);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [t, s, d, v] = await Promise.all([studioApi.template(), studioApi.get(strategyId), studioApi.draft(strategyId), studioApi.versions(strategyId)]);
        if (!alive) return;
        setTemplate(t);
        setStrategy(s);
        setLoaded(d.regions);
        setSaved(d.regions);
        setCurrent(d.regions);
        if (d.last_validation) setValidation({ ...d.last_validation, for: d.regions });
        setVersions(v);
      } catch (err) {
        if (alive) setLoadError(err instanceof Error ? err.message : 'Could not open this strategy.');
      }
    })();
    return () => { alive = false; };
  }, [strategyId]);

  const save = useCallback(async (quiet = false) => {
    if (!current) return false;
    setBusy('save');
    try {
      await studioApi.saveDraft(strategyId, current);
      setSaved(current);
      if (!quiet) showSuccess('Draft saved');
      return true;
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not save the draft');
      return false;
    } finally {
      setBusy(null);
    }
  }, [current, strategyId, showError, showSuccess]);

  // Autosave every 30 s while there are unsaved changes.
  useEffect(() => {
    if (!dirty) return undefined;
    const t = window.setTimeout(() => { void save(true); }, AUTOSAVE_MS);
    return () => window.clearTimeout(t);
  }, [dirty, save]);

  // Leaving the page with unsaved changes asks first.
  useEffect(() => {
    if (!dirty) return undefined;
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, [dirty]);

  const back = () => {
    if (dirty && !window.confirm('You have unsaved changes. Leave without saving?')) return;
    onBack();
  };

  const validate = async () => {
    if (!current) return;
    setBusy('validate');
    try {
      const result = await studioApi.validate(strategyId, current);
      setValidation({ ...result, for: current });
      setTab(result.ok ? 'requirements' : 'problems');
      if (result.ok) showSuccess('No problems found');
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Validation failed');
    } finally {
      setBusy(null);
    }
  };

  const publish = async () => {
    setBusy('publish');
    try {
      if (dirty && !(await save(true))) return;
      const v = await studioApi.publish(strategyId, releaseNote.trim());
      setVersions((old) => [v, ...old]);
      setStrategy((s) => (s ? { ...s, latest_version: v.version } : s));
      setPublishOpen(false);
      setReleaseNote('');
      setTab('versions');
      showSuccess(`Published version ${v.version}`);
    } catch (err) {
      if (err instanceof StudioApiError && err.details?.errors) {
        setValidation({ ok: false, errors: err.details.errors, for: current || undefined });
        setTab('problems');
        setPublishOpen(false);
      }
      showError(err instanceof Error ? err.message : 'Could not publish');
    } finally {
      setBusy(null);
    }
  };

  const onLockedEdit = useCallback(() => {
    setLockedNotice(true);
    window.clearTimeout(lockedTimer.current);
    lockedTimer.current = window.setTimeout(() => setLockedNotice(false), 2500);
  }, []);

  const problems: Diagnostic[] = validation && !validation.ok ? validation.errors : [];
  const diagnostics = useMemo(() => (validation && current && validation.for && sameRegions(validation.for, current) ? problems : []), [validation, current, problems]);

  if (loadError) {
    return (
      <div className="p-6 space-y-4">
        <button type="button" className={btn.ghost} onClick={onBack}><ArrowLeft size={14} /> My strategies</button>
        <Banner tone="rose" role="alert">{loadError}</Banner>
      </div>
    );
  }
  if (!template || !strategy || !loaded) {
    return <div className="p-6 flex items-center gap-2 text-xs text-slate-400"><Loader2 size={14} className="animate-spin" /> Opening Strategy Studio…</div>;
  }

  return (
    <div className="flex flex-col min-h-[560px] lg:h-[calc(100vh-4rem)]">
      {/* Top bar */}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-slate-800 bg-slate-950">
        <button type="button" className={btn.ghost} onClick={back} aria-label="Back to My strategies"><ArrowLeft size={14} /></button>
        <div className="min-w-0">
          <h1 className="text-sm font-bold text-slate-100 tracking-tight truncate">
            {strategy.strategy_name}
            {dirty && <span className="ml-1.5 inline-block w-1.5 h-1.5 rounded-full bg-amber-400 align-middle" aria-label="Unsaved changes" />}
          </h1>
          <div className="flex items-center gap-2 mt-0.5">
            <VisibilityPill visibility={strategy.visibility} />
            {strategy.latest_version > 0 ? <Pill tone="emerald">v{strategy.latest_version} published</Pill> : <Pill tone="slate">Not published</Pill>}
            <span className="text-[10px] font-mono text-slate-400">{dirty ? 'Unsaved changes' : 'Draft saved'}</span>
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button type="button" className={btn.secondary} onClick={() => save()} disabled={!dirty || busy !== null} title="Save draft (Ctrl+S)">
            {busy === 'save' ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
          </button>
          <button type="button" className={btn.secondary} onClick={validate} disabled={busy !== null}>
            {busy === 'validate' ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />} Validate
          </button>
          <button type="button" className={btn.secondary} onClick={() => setPublishOpen(true)} disabled={!validFor || busy !== null} title={validFor ? 'Freeze this code as a new version' : 'Validate first: only code with no problems can be published'}>
            <Upload size={14} /> Publish version
          </button>
          <button type="button" className={btn.primary} onClick={() => setDeployOpen(true)} disabled={strategy.latest_version < 1} title={strategy.latest_version < 1 ? 'Publish a version first' : 'Deploy a published version'}>
            <Rocket size={14} /> Deploy
          </button>
        </div>
      </div>

      {lockedNotice && (
        <div className="px-4 pt-2"><Banner tone="amber"><Lock size={12} className="inline mr-1" aria-hidden="true" />Locked by the platform. Edit only the unshaded blocks.</Banner></div>
      )}

      {/* Phones and tablets: editor on top, panels below. Wide screens: side by side. */}
      <div className="flex flex-col lg:flex-row flex-1 min-h-0">
        <div className="h-[60vh] min-h-[360px] lg:h-auto lg:min-h-0 lg:flex-1 min-w-0 border-b lg:border-b-0 lg:border-r border-slate-800">
          <CodeEditor
            template={template}
            regions={loaded}
            diagnostics={diagnostics}
            jumpToLine={jump}
            onChange={setCurrent}
            onLockedEdit={onLockedEdit}
            onSave={() => { void save(); }}
          />
        </div>

        <aside className="w-full lg:w-80 lg:shrink-0 flex flex-col bg-slate-950 min-h-[280px]" aria-label="Strategy details">
          <div role="tablist" aria-label="Studio panels" className="flex border-b border-slate-800">
            {(['problems', 'requirements', 'versions'] as Tab[]).map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`studio-tab-${t}`}
                aria-selected={tab === t}
                aria-controls={`studio-panel-${t}`}
                onClick={() => setTab(t)}
                className={`flex-1 px-3 py-2.5 text-[10px] font-mono font-bold uppercase tracking-wider border-b-2 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${tab === t ? 'border-indigo-500 text-indigo-300' : 'border-transparent text-slate-400 hover:text-slate-200'}`}
              >
                {t}{t === 'problems' && problems.length > 0 ? ` (${problems.length})` : ''}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`studio-panel-${tab}`} aria-labelledby={`studio-tab-${tab}`} className="flex-1 overflow-y-auto p-4">
            {tab === 'problems' && (
              !validation ? <p className="text-xs text-slate-400">Press Validate to check the code on the server.</p>
                : validation.ok ? <p className="flex items-center gap-1.5 text-xs text-emerald-400"><CheckCircle2 size={14} /> No problems. {validFor ? 'Ready to publish.' : 'Validate again after your changes.'}</p>
                  : (
                    <ul className="space-y-2" data-testid="studio-problems">
                      {problems.map((p, i) => (
                        <li key={i}>
                          <button
                            type="button"
                            disabled={!p.sourceLine}
                            onClick={() => p.sourceLine && setJump({ line: p.sourceLine, nonce: Date.now() })}
                            className="w-full text-left p-2.5 rounded-md border border-slate-800 hover:border-slate-700 bg-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                          >
                            <div className="flex items-center gap-1.5 text-[10px] font-mono text-rose-400 uppercase font-bold">
                              <AlertTriangle size={12} aria-hidden="true" /> {p.rule}{p.sourceLine ? ` · line ${p.sourceLine}` : ''}
                            </div>
                            <p className="mt-1 text-xs text-slate-200">{p.message}</p>
                            {p.hint && <p className="mt-1 text-xs text-slate-400">{p.hint}</p>}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )
            )}
            {tab === 'requirements' && <RequirementsSummary req={validation?.ok ? validation.requirements : versions[0]?.requirements} />}
            {tab === 'versions' && (
              versions.length === 0 ? <p className="text-xs text-slate-400">No versions yet. A published version can never change, so deployments always run exactly the code you checked.</p> : (
                <ol className="space-y-2">
                  {versions.map((v) => (
                    <li key={v._id} className="p-2.5 rounded-md border border-slate-800 bg-slate-900">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-slate-100 font-mono">v{v.version}</span>
                        <span className="text-[10px] font-mono text-slate-400">{new Date(v.published_at).toLocaleString()}</span>
                      </div>
                      {v.release_note && <p className="mt-1 text-xs text-slate-300">{v.release_note}</p>}
                    </li>
                  ))}
                </ol>
              )
            )}
          </div>
        </aside>
      </div>

      {publishOpen && (
        <Modal title="Publish a new version" onClose={() => setPublishOpen(false)}>
          <div className="space-y-4">
            <p className="text-xs text-slate-300">This freezes the current code as version {strategy.latest_version + 1}. Published versions can never be edited.</p>
            <div>
              <label htmlFor="release-note" className={labelCls}>Release note</label>
              <textarea id="release-note" className={`${input} h-20`} maxLength={500} value={releaseNote} onChange={(e) => setReleaseNote(e.target.value)} placeholder="What changed in this version" />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className={btn.secondary} onClick={() => setPublishOpen(false)}>Cancel</button>
              <button type="button" className={btn.primary} onClick={publish} disabled={busy !== null}>
                {busy === 'publish' ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Publish v{strategy.latest_version + 1}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {deployOpen && (
        <StudioDeployDialog
          strategy={strategy}
          accounts={accounts}
          symbols={symbols}
          onClose={() => setDeployOpen(false)}
          onDeployed={() => { setDeployOpen(false); onDeployed?.(); }}
        />
      )}
    </div>
  );
}
