// MSB (market structure break), ported from kafka/services/Strategies/MSB
// to the strategy SDK. Long only, MARKET orders, one position per symbol.
//
// Same rules as the built-in service, per tradable symbol, on each closed
// candle of the chosen timeframe:
//   - The first candle seeds both swing trackers.
//   - No trend yet: a high above the low tracker's high starts an up trend
//     and buys; a low below the high tracker's low starts a down trend.
//     Otherwise the trackers widen.
//   - Up trend: a low below the high tracker's low ends it and sells the
//     position; otherwise a higher high moves the high tracker.
//   - Down trend: a high above the low tracker's high starts an up trend and
//     buys; otherwise a lower low moves the low tracker.
// A BUY is skipped while a position or an order is already open, and a SELL
// only goes out when there is a position, as in the built-in service.
//
// Differences from the built-in service:
//   - Orders fill at the next price after the candle closes (no in-candle
//     tick price), because the SDK carries orders out after the callback.
//   - The timeframe and order size are deployment parameters.

export const MSB_STRATEGY = Object.freeze({
  name: 'MSB (market structure break)',
  description: 'Buys when price breaks above the last swing structure and sells when it breaks below. Long only.',
  regions: Object.freeze({
    helpers: `type Swing = { high: number; low: number };
type SymbolState = { isUp: boolean | null; prevHigh: Swing; prevLow: Swing };

/** Order size, like the built-in sizing: a fixed quantity, lots, or all available cash. */
function buyQuantity(ctx: Ctx, price: number): number {
  const lot = Number(ctx.params.lotSize) > 0 ? Math.floor(Number(ctx.params.lotSize)) : 1;
  if (ctx.params.sizing === 'ALL_CASH') {
    const pct = Number(ctx.params.commissionPct) || 0;
    const affordable = Math.max(0, ctx.cash() / (1 + pct / 100) + 1e-5);
    return Math.floor(affordable / (price * lot)) * lot;
  }
  if (ctx.params.sizing === 'LOTS') return Math.max(1, Math.floor(Number(ctx.params.lots))) * lot;
  return Math.max(1, Math.floor(Number(ctx.params.quantity)));
}

function pendingFor(ctx: Ctx): { [symbol: string]: string } {
  if (!ctx.state.pending || typeof ctx.state.pending !== 'object' || Array.isArray(ctx.state.pending)) ctx.state.pending = {};
  return ctx.state.pending as { [symbol: string]: string };
}

function buy(ctx: Ctx, symbol: string, price: number): void {
  const pending = pendingFor(ctx);
  if (ctx.position(symbol) || pending[symbol]) {
    ctx.log('MSB: skipping BUY, a position or order is already open', { symbol });
    return;
  }
  const quantity = buyQuantity(ctx, price);
  if (quantity < 1) {
    ctx.log('MSB: skipping BUY, quantity would be zero', { symbol, cash: ctx.cash() });
    return;
  }
  pending[symbol] = ctx.placeOrder({ symbol, side: 'BUY', quantity, tag: 'msb-entry' });
  ctx.log('MSB: opening long', { symbol, price, quantity });
}

function sell(ctx: Ctx, symbol: string, price: number): void {
  const pending = pendingFor(ctx);
  if (pending[symbol]) {
    ctx.log('MSB: skipping SELL, an order is still open', { symbol });
    return;
  }
  const id = ctx.exitPosition(symbol, 'msb-exit');
  if (id === null) {
    ctx.log('MSB: skipping SELL, no position', { symbol });
    return;
  }
  pending[symbol] = id;
  ctx.log('MSB: closing long', { symbol, price });
}

/** One closed candle through the MSB rules. Returns the new symbol state. */
function step(ctx: Ctx, symbol: string, prev: SymbolState | null, candle: Candle): SymbolState {
  const { high, low, close } = candle;
  if (!prev) return { isUp: null, prevHigh: { high, low }, prevLow: { high, low } };
  let { isUp } = prev;
  const prevHigh = { ...prev.prevHigh };
  const prevLow = { ...prev.prevLow };
  if (isUp === null) {
    if (prevLow.high < high) {
      prevHigh.high = high;
      prevHigh.low = low;
      isUp = true;
      buy(ctx, symbol, close);
    } else if (prevHigh.low > low) {
      prevLow.high = high;
      prevLow.low = low;
      isUp = false;
    } else {
      if (prevHigh.high < high) {
        prevHigh.high = high;
        prevHigh.low = low;
      }
      if (prevLow.low > low) {
        prevLow.high = high;
        prevLow.low = low;
      }
    }
  } else if (isUp) {
    if (prevHigh.low > low) {
      prevLow.high = high;
      prevLow.low = low;
      isUp = false;
      sell(ctx, symbol, close);
    } else if (prevHigh.high < high) {
      prevHigh.high = high;
      prevHigh.low = low;
    }
  } else if (prevLow.high < high) {
    prevHigh.high = high;
    prevHigh.low = low;
    isUp = true;
    buy(ctx, symbol, close);
  } else if (prevLow.low > low) {
    prevLow.high = high;
    prevLow.low = low;
  }
  return { isUp, prevHigh, prevLow };
}`,
    requirements: `    timeframes: ['1m', '5m', '15m', '1h'],
    warmup: {},
    ticks: false,
    symbols: { min: 1, max: 5 },
    params: {
      timeframe: { type: 'enum', values: ['1m', '5m', '15m', '1h'], default: '5m', label: 'Timeframe' },
      sizing: { type: 'enum', values: ['FIXED', 'LOTS', 'ALL_CASH'], default: 'FIXED', label: 'Order size' },
      quantity: { type: 'integer', default: 1, min: 1, max: 100000, label: 'Quantity (FIXED)' },
      lots: { type: 'integer', default: 1, min: 1, max: 1000, label: 'Lots (LOTS)' },
      lotSize: { type: 'integer', default: 1, min: 1, max: 100000, label: 'Lot size' },
      commissionPct: { type: 'number', default: 0, min: 0, max: 5, label: 'Commission % (ALL_CASH)' },
    },`,
    onInit: `    ctx.state.symbols = ctx.state.symbols || {};
    ctx.log('MSB started', { timeframe: String(ctx.params.timeframe), symbols: ctx.symbols.length });`,
    onCandleClose: `    if (event.timeframe !== ctx.params.timeframe) return;
    const info = ctx.symbols.find((s) => s.symbol === event.symbol);
    if (!info || !info.tradable) return;
    const all = (ctx.state.symbols || {}) as { [symbol: string]: SymbolState };
    all[event.symbol] = step(ctx, event.symbol, all[event.symbol] || null, event.candle);
    ctx.state.symbols = all;`,
    onTick: `    // MSB acts on closed candles only.`,
    onOrderUpdate: `    if (update.status === 'PLACED' || update.status === 'PARTIALLY_FILLED') return;
    const pending = pendingFor(ctx);
    if (pending[update.symbol] === update.clientOrderId) delete pending[update.symbol];
    if (update.status === 'REJECTED' || update.status === 'CANCELLED') {
      ctx.log('MSB: order not filled', { symbol: update.symbol, side: update.side, reason: update.reason || '' });
    }`,
  }),
});
