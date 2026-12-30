import React from 'react';
import { X } from 'lucide-react';

export const btn = {
  primary: 'inline-flex items-center gap-1.5 px-3 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-800 disabled:text-slate-500 disabled:cursor-not-allowed text-white font-bold rounded-md text-xs shadow-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400',
  secondary: 'inline-flex items-center gap-1.5 px-3 py-2 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed text-slate-200 font-bold rounded-md text-xs border border-slate-700 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400',
  danger: 'inline-flex items-center gap-1.5 px-3 py-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-bold rounded-md text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-400',
  ghost: 'inline-flex items-center gap-1.5 px-2 py-1.5 text-slate-300 hover:text-slate-100 hover:bg-slate-800 rounded-md text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400',
};

export const input = 'w-full bg-slate-950 border border-slate-800 rounded-md p-2.5 text-xs text-slate-100 focus:border-indigo-500 focus:outline-none';
export const labelCls = 'block text-[10px] text-slate-400 uppercase font-mono tracking-wider font-bold mb-1';

export function Pill({ tone, children }: { tone: 'emerald' | 'rose' | 'amber' | 'indigo' | 'slate'; children: React.ReactNode; key?: React.Key }) {
  const tones: Record<string, string> = {
    emerald: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
    rose: 'bg-rose-500/10 text-rose-400 border-rose-500/20',
    amber: 'bg-amber-500/10 text-amber-400 border-amber-500/20',
    indigo: 'bg-indigo-500/10 text-indigo-300 border-indigo-500/20',
    slate: 'bg-slate-800 text-slate-300 border-slate-700',
  };
  const dot: Record<string, string> = { emerald: 'bg-emerald-400', rose: 'bg-rose-400', amber: 'bg-amber-400', indigo: 'bg-indigo-400', slate: 'bg-slate-400' };
  return (
    <span className={`inline-flex items-center gap-1 text-[9px] font-mono font-bold uppercase px-1.5 py-0.5 rounded border ${tones[tone]}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${dot[tone]}`} aria-hidden="true" />
      {children}
    </span>
  );
}

export function VisibilityPill({ visibility }: { visibility: 'PRIVATE' | 'PUBLIC' }) {
  return <Pill tone={visibility === 'PUBLIC' ? 'indigo' : 'slate'}>{visibility === 'PUBLIC' ? 'Public' : 'Private'}</Pill>;
}

export function Modal({ title, onClose, children, wide = false, labelledBy }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean; labelledBy?: string }) {
  const id = labelledBy || `modal-${title.replace(/\W+/g, '-').toLowerCase()}`;
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby={id} className={`w-full ${wide ? 'max-w-3xl' : 'max-w-md'} max-h-[90vh] overflow-y-auto bg-slate-900 border border-slate-800 rounded-xl shadow-2xl`}>
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <h2 id={id} className="text-sm font-bold text-slate-100 tracking-tight">{title}</h2>
          <button type="button" onClick={onClose} className={btn.ghost} aria-label="Close"><X size={14} /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

export function Banner({ tone, children, role = 'status' }: { tone: 'amber' | 'rose' | 'indigo'; children: React.ReactNode; role?: 'status' | 'alert' }) {
  const tones = {
    amber: 'bg-amber-500/10 border-amber-500/30 text-amber-300',
    rose: 'bg-rose-500/10 border-rose-500/30 text-rose-300',
    indigo: 'bg-indigo-500/10 border-indigo-500/30 text-indigo-200',
  };
  return <div role={role} className={`text-xs rounded-md border px-3 py-2.5 ${tones[tone]}`}>{children}</div>;
}
