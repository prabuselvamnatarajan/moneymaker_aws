import React, { useCallback, useEffect, useState } from 'react';
import { Code2, Plus, Loader2, Globe, Lock, Trash2, Rocket, Compass } from 'lucide-react';
import { studioApi, type StudioStrategy, type VersionStats } from './studioApi';
import { Banner, Modal, VisibilityPill, Pill, btn, input, labelCls } from './ui';
import StudioDeployDialog from './StudioDeployDialog';
import { useToast } from '../Toast';
import type { Account, SymbolData } from '../../types';

interface Props {
  accounts: Account[];
  symbols: SymbolData[];
  onOpenStudio: (strategyId: string) => void;
  onOpenExplore: () => void;
  onDeployed?: () => void;
}

async function runningCount(strategyId: string) {
  const stats: VersionStats[] = await studioApi.versionStats(strategyId).catch(() => []);
  return stats.reduce<number>((n, s) => n + s.active_deployments, 0);
}

function NewStrategyDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (s: StudioStrategy) => void }) {
  const { showError } = useToast();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<'PRIVATE' | 'PUBLIC'>('PRIVATE');
  const [shareSource, setShareSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      onCreated(await studioApi.create({ strategy_name: name.trim(), strategy_description: description.trim(), visibility, share_source: visibility === 'PUBLIC' && shareSource }));
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not create the strategy');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="New strategy" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label htmlFor="ns-name" className={labelCls}>Name</label>
          <input id="ns-name" className={input} value={name} maxLength={60} required autoFocus onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label htmlFor="ns-desc" className={labelCls}>Description</label>
          <textarea id="ns-desc" className={`${input} h-16`} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
        </div>
        <fieldset>
          <legend className={labelCls}>Who can use it</legend>
          <div className="space-y-2">
            {(['PRIVATE', 'PUBLIC'] as const).map((v) => (
              <label key={v} className={`flex items-start gap-2 p-2.5 rounded-md border cursor-pointer ${visibility === v ? 'border-indigo-500 bg-indigo-500/10' : 'border-slate-800 hover:border-slate-700'}`}>
                <input type="radio" name="ns-visibility" className="mt-0.5 accent-indigo-500" checked={visibility === v} onChange={() => setVisibility(v)} />
                <span>
                  <span className="block text-xs font-bold text-slate-100">{v === 'PRIVATE' ? 'Private' : 'Public'}</span>
                  <span className="block text-xs text-slate-400">{v === 'PRIVATE' ? 'Only you can see and deploy it.' : 'Anyone can find it in Explore, see its stats and deploy it. Your code stays hidden unless you share it.'}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {visibility === 'PUBLIC' && (
          <label className="flex items-center gap-2 text-xs text-slate-200">
            <input type="checkbox" className="accent-indigo-500" checked={shareSource} onChange={(e) => setShareSource(e.target.checked)} />
            Let others read the source code
          </label>
        )}
        <p className="text-xs text-slate-400">The Studio opens with a starter template you can change.</p>
        <div className="flex justify-end gap-2">
          <button type="button" className={btn.secondary} onClick={onClose}>Cancel</button>
          <button type="submit" className={btn.primary} disabled={busy || !name.trim()}>{busy ? <Loader2 size={14} className="animate-spin" /> : <Code2 size={14} />} Create and open Studio</button>
        </div>
      </form>
    </Modal>
  );
}

export default function MyStrategiesView({ accounts, symbols, onOpenStudio, onOpenExplore, onDeployed }: Props) {
  const { showError, showSuccess } = useToast();
  const [items, setItems] = useState<StudioStrategy[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deploying, setDeploying] = useState<StudioStrategy | null>(null);
  const [confirm, setConfirm] = useState<null | { kind: 'private' | 'public' | 'delete'; strategy: StudioStrategy; running: number }>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError(null);
    studioApi.mine().then(setItems).catch((err) => setError(err instanceof Error ? err.message : 'Could not load strategies'));
  }, []);
  useEffect(load, [load]);

  const askVisibility = async (s: StudioStrategy) => {
    const running = s.visibility === 'PUBLIC' ? await runningCount(s._id) : 0;
    setConfirm({ kind: s.visibility === 'PUBLIC' ? 'private' : 'public', strategy: s, running });
  };
  const askDelete = async (s: StudioStrategy) => setConfirm({ kind: 'delete', strategy: s, running: await runningCount(s._id) });

  const apply = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === 'delete') {
        await studioApi.remove(confirm.strategy._id);
        showSuccess('Strategy deleted');
      } else {
        await studioApi.update(confirm.strategy._id, { visibility: confirm.kind === 'public' ? 'PUBLIC' : 'PRIVATE', ...(confirm.kind === 'private' && { share_source: false }) });
        showSuccess(confirm.kind === 'public' ? 'Strategy is now public' : 'Strategy is now private');
      }
      setConfirm(null);
      load();
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not apply the change');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="p-6 space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold text-slate-100 tracking-tight">My strategies</h1>
          <p className="text-xs text-slate-400">Write strategies in TypeScript, publish versions and deploy them.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" className={btn.secondary} onClick={onOpenExplore}><Compass size={14} /> Explore</button>
          <button type="button" className={btn.primary} onClick={() => setCreating(true)}><Plus size={14} /> New strategy</button>
        </div>
      </div>

      {error && <Banner tone="rose" role="alert">{error}</Banner>}
      {!items && !error && <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 size={14} className="animate-spin" /> Loading…</p>}
      {items && items.length === 0 && (
        <div className="bg-slate-950 p-8 rounded-xl border border-slate-800 text-center space-y-3">
          <Code2 size={24} className="mx-auto text-slate-500" aria-hidden="true" />
          <p className="text-sm font-bold text-slate-100">No strategies yet</p>
          <p className="text-xs text-slate-400">Start from a template, or see what other traders have published.</p>
          <div className="flex justify-center gap-2">
            <button type="button" className={btn.primary} onClick={() => setCreating(true)}><Plus size={14} /> New strategy</button>
            <button type="button" className={btn.secondary} onClick={onOpenExplore}><Compass size={14} /> Explore</button>
          </div>
        </div>
      )}
      {items && items.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-slate-800">
          {/* Keeps columns and action buttons readable on phones; the wrapper scrolls sideways. */}
          <table className="w-full min-w-[720px] text-xs">
            <thead className="bg-slate-800/60">
              <tr className="text-left text-[10px] font-mono uppercase tracking-wider text-slate-400">
                <th scope="col" className="px-4 py-2.5">Name</th>
                <th scope="col" className="px-4 py-2.5">Visibility</th>
                <th scope="col" className="px-4 py-2.5 text-right">Latest version</th>
                <th scope="col" className="px-4 py-2.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {items.map((s) => (
                <tr key={s._id} className="hover:bg-indigo-600/5 transition-colors">
                  <td className="px-4 py-3">
                    <button type="button" onClick={() => onOpenStudio(s._id)} className="font-bold text-slate-100 hover:text-indigo-300 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 rounded">{s.strategy_name}</button>
                    {s.strategy_description && <p className="text-slate-400 truncate max-w-md">{s.strategy_description}</p>}
                  </td>
                  <td className="px-4 py-3"><VisibilityPill visibility={s.visibility} />{s.share_source && <span className="ml-1"><Pill tone="slate">Code shared</Pill></span>}</td>
                  <td className="px-4 py-3 text-right font-mono text-slate-200">{s.latest_version > 0 ? `v${s.latest_version}` : <span className="text-slate-400">Draft only</span>}</td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-1">
                      <button type="button" className={btn.ghost} onClick={() => onOpenStudio(s._id)}><Code2 size={13} /> Studio</button>
                      <button type="button" className={btn.ghost} onClick={() => setDeploying(s)} disabled={s.latest_version < 1} title={s.latest_version < 1 ? 'Publish a version first' : undefined}><Rocket size={13} /> Deploy</button>
                      <button type="button" className={btn.ghost} onClick={() => askVisibility(s)}>{s.visibility === 'PUBLIC' ? <><Lock size={13} /> Make private</> : <><Globe size={13} /> Make public</>}</button>
                      <button type="button" className={btn.ghost} onClick={() => askDelete(s)} aria-label={`Delete ${s.strategy_name}`}><Trash2 size={13} /></button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && <NewStrategyDialog onClose={() => setCreating(false)} onCreated={(s) => { setCreating(false); onOpenStudio(s._id); }} />}
      {deploying && (
        <StudioDeployDialog strategy={deploying} accounts={accounts} symbols={symbols} onClose={() => setDeploying(null)} onDeployed={() => { setDeploying(null); onDeployed?.(); }} />
      )}
      {confirm && (
        <Modal title={confirm.kind === 'delete' ? 'Delete strategy' : confirm.kind === 'private' ? 'Make strategy private' : 'Make strategy public'} onClose={() => setConfirm(null)}>
          <div className="space-y-4" data-testid="visibility-confirm">
            {confirm.kind === 'public' && <p className="text-xs text-slate-300">Anyone will be able to find <b>{confirm.strategy.strategy_name}</b> in Explore, see its stats and deploy it on their own account. Your code stays hidden.</p>}
            {confirm.kind !== 'public' && (
              <p className="text-xs text-slate-300">
                Others can’t start new deployments. {confirm.running} running deployment{confirm.running === 1 ? '' : 's'} keep{confirm.running === 1 ? 's' : ''} running.
                {confirm.kind === 'delete' && ' The strategy is hidden everywhere else, and your own deployments of it are removed.'}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className={btn.secondary} onClick={() => setConfirm(null)}>Cancel</button>
              <button type="button" className={confirm.kind === 'delete' ? btn.danger : btn.primary} onClick={apply} disabled={busy}>
                {busy && <Loader2 size={14} className="animate-spin" />} {confirm.kind === 'delete' ? 'Delete' : confirm.kind === 'private' ? 'Make private' : 'Make public'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
