import React, { Suspense, lazy, useEffect, useState } from 'react';
import { Compass, Loader2, Rocket, Search, Code2, Users } from 'lucide-react';
import { studioApi, type ExploreItem } from './studioApi';
import type { TemplateInfo } from '../../utils/studioSource';
import { Banner, Modal, Pill, btn, input } from './ui';
import StudioDeployDialog from './StudioDeployDialog';
import type { Account, SymbolData } from '../../types';

const CodeEditor = lazy(() => import('./CodeEditor'));

interface Props {
  accounts: Account[];
  symbols: SymbolData[];
  onDeployed?: () => void;
}

function Stat({ label, value, tone }: { label: string; value: React.ReactNode; tone?: 'emerald' | 'rose' }) {
  return (
    <div>
      <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-bold">{label}</div>
      <div className={`text-sm font-mono font-bold ${tone === 'emerald' ? 'text-emerald-400' : tone === 'rose' ? 'text-rose-400' : 'text-slate-100'}`}>{value}</div>
    </div>
  );
}

function SourceDialog({ item, onClose }: { item: ExploreItem; onClose: () => void }) {
  const [state, setState] = useState<{ template: TemplateInfo; regions: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([studioApi.template(), studioApi.versionSource(item._id, item.latest.version)])
      .then(([template, v]) => setState({ template, regions: v.regions }))
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load the source'));
  }, [item]);
  return (
    <Modal title={`${item.strategy_name} · v${item.latest.version} source`} onClose={onClose} wide>
      {error ? <Banner tone="rose" role="alert">{error}</Banner> : !state ? (
        <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 size={14} className="animate-spin" /> Loading…</p>
      ) : (
        <div className="h-[60vh] border border-slate-800 rounded-md overflow-hidden">
          <Suspense fallback={<p className="p-3 text-xs text-slate-400">Loading editor…</p>}>
            <CodeEditor template={state.template} regions={state.regions} readOnly />
          </Suspense>
        </div>
      )}
    </Modal>
  );
}

export default function ExploreView({ accounts, symbols, onDeployed }: Props) {
  const [items, setItems] = useState<ExploreItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [deploying, setDeploying] = useState<ExploreItem | null>(null);
  const [viewing, setViewing] = useState<ExploreItem | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setError(null);
      studioApi.explore(query).then(setItems).catch((err) => setError(err instanceof Error ? err.message : 'Could not load Explore'));
    }, 250);
    return () => window.clearTimeout(t);
  }, [query]);

  return (
    <div className="p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold text-slate-100 tracking-tight flex items-center gap-2"><Compass size={18} className="text-indigo-400" aria-hidden="true" /> Explore</h1>
          <p className="text-xs text-slate-400">Public strategies from other traders. Stats come from the author’s own backtests.</p>
        </div>
        <div className="relative w-64">
          <label htmlFor="explore-search" className="sr-only">Search strategies</label>
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" aria-hidden="true" />
          <input id="explore-search" className={`${input} pl-8`} placeholder="Search strategies" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </div>

      {error && <Banner tone="rose" role="alert">{error}</Banner>}
      {!items && !error && <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 size={14} className="animate-spin" /> Loading…</p>}
      {items && items.length === 0 && <p className="text-xs text-slate-400">No public strategies match yet.</p>}

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {items?.map((s) => {
          const bt = s.owner_backtest;
          return (
            <article key={s._id} className="bg-slate-950 p-4 rounded-xl border border-slate-800 flex flex-col gap-3" aria-labelledby={`ex-${s._id}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 id={`ex-${s._id}`} className="text-sm font-bold text-slate-100 truncate">{s.strategy_name}</h2>
                  <p className="text-[11px] text-slate-400">by {s.author_name}{s.is_owner ? ' (you)' : ''} · v{s.latest.version}</p>
                </div>
                <div className="flex flex-col items-end gap-1 shrink-0">
                  {s.is_builtin && <Pill tone="emerald">Platform</Pill>}
                  {s.can_read_source && <Pill tone="slate">Code shared</Pill>}
                </div>
              </div>
              {s.strategy_description && <p className="text-xs text-slate-300 line-clamp-3">{s.strategy_description}</p>}
              <div className="flex flex-wrap gap-1">
                {s.latest.requirements.timeframes.map((tf) => <Pill key={tf} tone="indigo">{tf}</Pill>)}
                {s.latest.requirements.ticks && <Pill tone="indigo">Ticks</Pill>}
              </div>
              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800">
                <Stat label="Backtest P&L" value={bt ? `${bt.total_pnl >= 0 ? '+' : ''}${bt.total_pnl.toFixed(2)}` : '—'} tone={bt ? (bt.total_pnl >= 0 ? 'emerald' : 'rose') : undefined} />
                <Stat label="Win rate" value={bt ? bt.win_rate : '—'} />
                <Stat label="Trades" value={bt ? bt.total_trades : '—'} />
              </div>
              <div className="flex items-center justify-between pt-1">
                <span className="text-[11px] text-slate-400 flex items-center gap-1"><Users size={12} aria-hidden="true" /> {s.active_deployments} running</span>
                <div className="flex gap-1">
                  {s.can_read_source && <button type="button" className={btn.ghost} onClick={() => setViewing(s)}><Code2 size={13} /> Source</button>}
                  <button type="button" className={btn.primary} onClick={() => setDeploying(s)}><Rocket size={13} /> Deploy</button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {deploying && (
        <StudioDeployDialog strategy={deploying} accounts={accounts} symbols={symbols} onClose={() => setDeploying(null)} onDeployed={() => { setDeploying(null); onDeployed?.(); }} />
      )}
      {viewing && <SourceDialog item={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}
