import { requestJson } from './http.js';

// Warm-up history the strategy declared in requirements.warmup, from the
// Upstox v3 historical candle API, using the platform's market-data token.
// Only closed candles that end at or before `before` are sent, oldest first.
// https://upstox.com/developer/api-documentation/v3/get-historical-candle-data

export const TF = {
  '1m': { unit: 'minutes', interval: 1, ms: 60_000 },
  '3m': { unit: 'minutes', interval: 3, ms: 180_000 },
  '5m': { unit: 'minutes', interval: 5, ms: 300_000 },
  '15m': { unit: 'minutes', interval: 15, ms: 900_000 },
  '30m': { unit: 'minutes', interval: 30, ms: 1_800_000 },
  '1h': { unit: 'hours', interval: 1, ms: 3_600_000 },
  '1d': { unit: 'days', interval: 1, ms: 86_400_000 },
};
const DAY = 86_400_000;
const SESSION_MINUTES = 375; // NSE 09:15-15:30
const MAX_REQUESTS_PER_SERIES = 6;

/** IST calendar date (YYYY-MM-DD) of an epoch-ms instant. */
export function istDate(ms) {
  return new Date(ms + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

/** Largest window one request may cover: 1 month up to 15m, 1 quarter for 30m/1h, 10 years for days. */
function windowDays(tf) {
  if (TF[tf].unit === 'days') return 3_650;
  return TF[tf].ms <= 900_000 ? 28 : 85;
}

/** Calendar days likely needed for n candles, with room for weekends and holidays. */
export function calendarDaysFor(tf, n) {
  const perDay = TF[tf].unit === 'days' ? 1 : Math.floor(SESSION_MINUTES / (TF[tf].ms / 60_000));
  return Math.ceil((n / Math.max(1, perDay)) * 1.6) + 4;
}

export function parseCandles(data) {
  const rows = Array.isArray(data?.data?.candles) ? data.data.candles : [];
  const out = [];
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const ts = Date.parse(r[0]);
    const [open, high, low, close, volume] = r.slice(1, 6).map(Number);
    if (!Number.isFinite(ts) || ![open, high, low, close].every(Number.isFinite)) continue;
    out.push({ ts, open, high, low, close, volume: Number.isFinite(volume) ? volume : 0, ...(Number.isFinite(Number(r[6])) && { oi: Number(r[6]) }) });
  }
  return out;
}

export function createUpstoxWarmup({ getToken, fetchImpl = fetch, baseUrl = 'https://api.upstox.com/v3', clock = Date.now, maxCandles = 500 }) {
  async function get(path) {
    const token = await getToken();
    if (!token) throw new Error('no market data token');
    const res = await requestJson(fetchImpl, `${baseUrl}${path}`, { headers: { Authorization: `Bearer ${token}` }, timeoutMs: 10_000 });
    if (!res.ok) throw new Error(`history answered ${res.status}`);
    return parseCandles(res.data);
  }

  async function series(instrumentKey, tf, n, before) {
    const { unit, interval, ms } = TF[tf];
    const key = encodeURIComponent(instrumentKey);
    const byTs = new Map();
    const today = istDate(clock());
    // Today's candles only come from the intraday endpoint.
    if (istDate(before) === today && unit !== 'days') {
      for (const c of await get(`/historical-candle/intraday/${key}/${unit}/${interval}`)) byTs.set(c.ts, c);
    }
    let to = before - (istDate(before) === today ? DAY : 0);
    let remainingDays = calendarDaysFor(tf, n);
    for (let i = 0; i < MAX_REQUESTS_PER_SERIES && remainingDays > 0; i += 1) {
      const span = Math.min(windowDays(tf), remainingDays);
      const from = to - (span - 1) * DAY;
      for (const c of await get(`/historical-candle/${key}/${unit}/${interval}/${istDate(to)}/${istDate(from)}`)) byTs.set(c.ts, c);
      const closed = [...byTs.values()].filter((c) => c.ts + ms <= before).length;
      if (closed >= n) break;
      remainingDays -= span;
      to = from - DAY;
    }
    return [...byTs.values()].filter((c) => c.ts + ms <= before).sort((a, b) => a.ts - b.ts).slice(-n);
  }

  return {
    /** @returns {{ [symbol]: { [tf]: Candle[] } }} */
    async load({ symbols, requirements, before }) {
      const history = {};
      const warmup = requirements?.warmup || {};
      for (const s of symbols) {
        history[s.symbol] = {};
        for (const tf of requirements.timeframes) {
          const n = Math.min(maxCandles, Number(warmup[tf]) || 0);
          if (n > 0 && TF[tf]) history[s.symbol][tf] = await series(s.instrument_token, tf, n, before);
        }
      }
      return history;
    },
  };
}
