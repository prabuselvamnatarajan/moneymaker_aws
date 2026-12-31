import { createHash } from 'node:crypto';
import { Sandbox } from '../src/sandbox.js';

export const sha = (s) => createHash('sha256').update(s).digest('hex');

/** Wrap hook bodies into a module like the compiler emits (no static checks). */
export function strategyJs({ top = '', requirements = "{ timeframes: ['5m'] }", onInit = '', onCandleClose = '', onTick = '', onOrderUpdate = '' } = {}) {
  return `import { defineStrategy, indicators } from '@moneymaker/strategy-sdk';
${top}
export default defineStrategy({
  requirements: ${requirements},
  onInit(ctx, history) { ${onInit} },
  onCandleClose(ctx, event) { ${onCandleClose} },
  onTick(ctx, tick) { ${onTick} },
  onOrderUpdate(ctx, update) { ${onOrderUpdate} },
});
`;
}

export const initEvent = (over = {}) => ({
  kind: 'init',
  seq: 0,
  ts: 1_700_000_000_000,
  view: { cash: 100000, positions: {} },
  config: { mode: 'BACKTEST', params: { quantity: 2 }, symbols: [{ symbol: 'NIFTY', tradable: true }, { symbol: 'BANKNIFTY', tradable: false }] },
  history: {},
  ...over,
});

export const candle = (i, close = 100 + i) => ({ ts: 1_700_000_000_000 + i * 300_000, open: close, high: close + 1, low: close - 1, close, volume: 10 });

export async function loaded(js, opts = {}, init = initEvent()) {
  const sb = new Sandbox(opts);
  await sb.load(js, sha(js));
  const first = await sb.run(init, {});
  return { sb, first };
}
