import React, { useEffect, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { api } from '../api';
import type { BrokerStatusItem } from '../types';
import { loginReminderText } from '../utils/brokerConnect';

const POLL_MS = 5 * 60 * 1000;

/**
 * Banner shown when a broker that a LIVE account trades through has no
 * session for today (Kite and Groww sessions end at 6 AM IST, Upstox at 3:30 AM).
 */
export default function BrokerLoginReminder({ onOpenBrokers }: { onOpenBrokers: () => void }) {
  const [items, setItems] = useState<BrokerStatusItem[]>([]);
  const [dismissedText, setDismissedText] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      api.brokers
        .status()
        .then((res) => { if (!cancelled) setItems(res.items || []); })
        .catch(() => { /* best effort: no banner when the status call fails */ });
    };
    load();
    const timer = window.setInterval(load, POLL_MS);
    window.addEventListener('broker-updated', load);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('broker-updated', load);
    };
  }, []);

  const text = loginReminderText(items);
  if (!text || text === dismissedText) return null;

  return (
    <div className="p-3 bg-amber-950/40 border border-amber-900/50 text-amber-200 rounded-xl text-xs flex items-center gap-3" role="alert">
      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
      <span className="flex-1">{text}</span>
      <button
        type="button"
        onClick={onOpenBrokers}
        className="shrink-0 px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-slate-950 font-bold cursor-pointer"
      >
        Log in now
      </button>
      <button
        type="button"
        onClick={() => setDismissedText(text)}
        className="shrink-0 p-1 rounded-md text-amber-300 hover:text-white cursor-pointer"
        aria-label="Dismiss"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
