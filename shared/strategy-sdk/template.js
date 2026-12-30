// The locked strategy template. The server stores only the editable regions
// and rebuilds the full source from this file, so locked text can never be
// changed by a user. The editor gets the same pieces through the API, so the
// browser and the server can never disagree about what is locked.

export const TEMPLATE_VERSION = 1;

export const REGIONS = Object.freeze([
  { id: 'helpers', kind: 'module', label: 'Helpers' },
  { id: 'requirements', kind: 'object', label: 'Requirements' },
  { id: 'onInit', kind: 'body', label: 'onInit' },
  { id: 'onCandleClose', kind: 'body', label: 'onCandleClose' },
  { id: 'onTick', kind: 'body', label: 'onTick' },
  { id: 'onOrderUpdate', kind: 'body', label: 'onOrderUpdate' },
]);

export const REGION_IDS = Object.freeze(REGIONS.map((r) => r.id));

// Locked text between regions. LOCKED[i] comes before REGIONS[i];
// LOCKED[REGIONS.length] closes the file.
const LOCKED = Object.freeze([
  `// ── locked ─────────────────────────────────────────────
import { defineStrategy, indicators } from '@moneymaker/strategy-sdk';
import type { Ctx, Candle, CandleEvent, Tick, OrderUpdate, History } from '@moneymaker/strategy-sdk';

// ── editable: helpers (functions, constants, types) ────
`,
  `
// ── locked ─────────────────────────────────────────────
export default defineStrategy({
  requirements: {
    // ── editable: literal values only ──────────────────
`,
  `
  },
  onInit(ctx: Ctx, history: History): void {
    // ── editable ───────────────────────────────────────
`,
  `
  },
  onCandleClose(ctx: Ctx, event: CandleEvent): void {
    // ── editable ───────────────────────────────────────
`,
  `
  },
  onTick(ctx: Ctx, tick: Tick): void {
    // ── editable ───────────────────────────────────────
`,
  `
  },
  onOrderUpdate(ctx: Ctx, update: OrderUpdate): void {
    // ── editable ───────────────────────────────────────
`,
  `
  },
});
`,
]);

const DEFAULT_REGIONS = Object.freeze({
  helpers: `function isBreakout(candle: Candle, previousHigh: number): boolean {
  return candle.close > previousHigh;
}`,
  requirements: `    timeframes: ['5m'],
    warmup: { '5m': 50 },
    ticks: false,
    symbols: { min: 1, max: 1 },
    params: {
      quantity: { type: 'integer', default: 1, min: 1, max: 50, label: 'Quantity' },
      lookback: { type: 'integer', default: 20, min: 2, max: 200, label: 'Breakout lookback' },
    },`,
  onInit: `    ctx.log('started', { symbols: ctx.symbols.length });`,
  onCandleClose: `    const lookback = Number(ctx.params.lookback);
    const candles = ctx.candles(event.symbol, event.timeframe, lookback + 1);
    if (candles.length <= lookback) return;
    const previousHigh = Math.max(...candles.slice(0, -1).map((c) => c.high));
    const position = ctx.position(event.symbol);
    if (!position && isBreakout(event.candle, previousHigh)) {
      ctx.placeOrder({ symbol: event.symbol, side: 'BUY', quantity: Number(ctx.params.quantity), tag: 'breakout' });
    }`,
  onTick: `    // Runs only when requirements.ticks is true.`,
  onOrderUpdate: `    if (update.status === 'REJECTED') ctx.log('order rejected', { reason: update.reason ?? '' });`,
});

export function defaultRegions() {
  return { ...DEFAULT_REGIONS };
}

export function lockedSegments() {
  return [...LOCKED];
}

/** Normalise one region: LF line endings, no trailing newline, strings only. */
export function normaliseRegion(value) {
  if (typeof value !== 'string') return null;
  return value.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

/**
 * Check the shape of a regions object. Returns { regions } with every region
 * normalised, or { error } naming what is wrong. Never throws.
 */
export function checkRegions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'regions must be an object' };
  }
  const extra = Object.keys(input).filter((k) => !REGION_IDS.includes(k));
  if (extra.length) return { error: `unknown regions: ${extra.join(', ')}` };
  const regions = {};
  for (const id of REGION_IDS) {
    const value = normaliseRegion(input[id] ?? '');
    if (value === null) return { error: `region ${id} must be a string` };
    if (value.includes('\u0000')) return { error: `region ${id} contains a NUL character` };
    regions[id] = value;
  }
  return { regions };
}

/**
 * Join the locked text and the regions into the full source. Returns the
 * source and, for each region, its character span and 1-based line span in
 * that source, so diagnostics can be mapped back to the region.
 */
export function buildSource(regions) {
  let source = '';
  const spans = [];
  REGION_IDS.forEach((id, i) => {
    source += LOCKED[i];
    const start = source.length;
    const text = regions[id] ?? '';
    source += text;
    const startLine = lineAt(source, start);
    spans.push({ id, start, end: source.length, startLine, endLine: startLine + countLines(text) - 1 });
  });
  source += LOCKED[REGION_IDS.length];
  return { source, spans };
}

function countLines(text) {
  let n = 1;
  for (const ch of text) if (ch === '\n') n += 1;
  return n;
}

function lineAt(text, offset) {
  let n = 1;
  for (let i = 0; i < offset; i += 1) if (text.charCodeAt(i) === 10) n += 1;
  return n;
}
