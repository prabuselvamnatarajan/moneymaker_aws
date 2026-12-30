import React, { useEffect, useState } from 'react';
import { Activity, Loader2 } from 'lucide-react';
import { studioApi, type RuntimeInfo } from './studioApi';
import { Banner, Pill } from './ui';

const REASON: Record<string, string> = {
  timeout: 'A callback ran past its time limit.',
  memory: 'The strategy used more memory than allowed.',
  crash: 'The strategy code crashed.',
  state: 'The saved state grew past its limit.',
  errors: '20 callbacks in a row failed.',
  hash: 'The code did not match the published version.',
  warmup: 'Warm-up history could not be loaded.',
  runner: 'The strategy runner could not be started or stopped responding.',
};

const statusTone = (s: string): 'emerald' | 'amber' | 'rose' | 'slate' =>
  s === 'RUNNING' ? 'emerald' : s === 'PAUSED' || s === 'SCHEDULED' ? 'amber' : s === 'FAILED' ? 'rose' : 'slate';

/** Runtime status and the gateway's log lines for a Studio deployment. Polls every 5 s. */
export default function RuntimePanel({ deploymentId }: { deploymentId: string }) {
  const [info, setInfo] = useState<RuntimeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => studioApi.runtime(deploymentId).then((r) => { if (alive) { setInfo(r); setError(null); } }).catch((e) => { if (alive) setError(e instanceof Error ? e.message : 'Could not load the runtime'); });
    load();
    const t = window.setInterval(load, 5_000);
    return () => { alive = false; window.clearInterval(t); };
  }, [deploymentId]);

  if (error && !info) return <Banner tone="rose" role="alert">{error}</Banner>;
  if (!info) return <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 size={14} className="animate-spin" /> Loading runtime…</p>;

  return (
    <section className="bg-slate-950 p-4 rounded-xl border border-slate-800 space-y-3" aria-labelledby={`rt-${deploymentId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={`rt-${deploymentId}`} className="text-xs font-bold text-slate-100 flex items-center gap-1.5"><Activity size={14} className="text-indigo-400" aria-hidden="true" /> Runtime</h3>
        <Pill tone={statusTone(info.status)}>{info.status}</Pill>
        {info.version !== null && <span className="text-[10px] font-mono text-slate-400">v{info.version}</span>}
        <span className="text-[10px] font-mono text-slate-400">{info.symbols.map((s) => `${s.symbol}${s.tradable ? '' : ' (watch)'}`).join(', ')}</span>
      </div>
      {info.status === 'FAILED' && (
        <Banner tone="rose" role="alert">
          Stopped: {REASON[info.failure_reason || ''] || 'The strategy stopped.'} {info.failure_message && <span className="text-rose-200/80">{info.failure_message}</span>} Fix the code, publish a new version and deploy again, or restart this one.
        </Banner>
      )}
      <div className="max-h-72 overflow-y-auto rounded-md border border-slate-800 bg-slate-900 p-2 font-mono text-[11px] space-y-0.5" role="log" aria-live="polite" aria-label="Strategy log">
        {info.logs.length === 0 ? <p className="text-slate-400">No log lines yet.</p> : info.logs.map((l, i) => (
          <p key={i} className={l.level === 'error' ? 'text-rose-400' : l.level === 'warn' ? 'text-amber-400' : 'text-slate-100'}>
            {l.at && <span className="text-slate-500 mr-2">{new Date(l.at).toLocaleTimeString()}</span>}
            {l.level !== 'info' && <span className="uppercase mr-1">[{l.level}]</span>}
            {l.message}{l.data !== undefined ? ` ${JSON.stringify(l.data)}` : ''}
          </p>
        ))}
      </div>
    </section>
  );
}
