// Turns chooser messages on user_strategy_{live,backtest}_data into
// session calls. Only strategy_details.deployment_id is read from the
// message for routing; the session uses its own trusted run spec.
const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));

function toTs(v) {
  if (typeof v === 'number') return v;
  const n = num(v);
  if (Number.isFinite(n)) return n;
  const p = Date.parse(v);
  return Number.isFinite(p) ? p : NaN;
}

/** @returns {{ deploymentId, kind: 'candles'|'tick'|'done'|'skip', ... }} */
export function decodeMessage(msg) {
  const deploymentId = String(msg?.strategy_details?.deployment_id || '');
  if (!/^[a-f0-9]{24}$/.test(deploymentId)) return { kind: 'skip' };
  const symbol = String(msg.symbol || msg.name || '').toUpperCase();
  const runId = msg.run_id ? String(msg.run_id) : null;
  if (msg.done) return { kind: 'done', deploymentId, symbol, runId, lastLtp: num(msg.last_ltp), lastTickAt: num(msg.last_tick_at) };
  if (!symbol) return { kind: 'skip' };
  if (msg.timeframes && typeof msg.timeframes === 'object') {
    const candles = [];
    for (const [timeframe, tf] of Object.entries(msg.timeframes)) {
      const c = tf?.closedCandle;
      if (!c) continue;
      const candle = { ts: toTs(c.startTime), open: num(c.open), high: num(c.high), low: num(c.low), close: num(c.close), volume: Number.isFinite(num(c.volume)) ? num(c.volume) : 0 };
      if ([candle.ts, candle.open, candle.high, candle.low, candle.close].every(Number.isFinite)) candles.push({ symbol, timeframe, candle });
    }
    return { kind: 'candles', deploymentId, symbol, runId, ltp: num(msg.ltp), ts: toTs(msg.eventTimestamp), candles };
  }
  const ltp = num(msg.ltp);
  const ts = toTs(msg.ts ?? msg.timestamp ?? msg.eventTimestamp ?? msg.ltt);
  if (!Number.isFinite(ltp) || !Number.isFinite(ts)) return { kind: 'skip' };
  return { kind: 'tick', deploymentId, symbol, runId, tick: { symbol, ts, ltp, ...(Number.isFinite(num(msg.volume)) && { volume: num(msg.volume) }) } };
}
