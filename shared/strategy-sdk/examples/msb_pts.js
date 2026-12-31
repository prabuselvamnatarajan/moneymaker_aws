// msb_pts (MSB with target and stop loss), ported from
// kafka/services/Strategies/msb_pts to the strategy SDK. Long only.
//
// Same rules as the built-in service, per tradable symbol:
//   - Every tick: with "advance trade decision" on and a long position open,
//     a price at or past the target or the stop loss sells the position and
//     marks it as closed by target/stop.
//   - Each closed candle of the chosen timeframe runs the MSB structure
//     rules. An up break buys (when flat); a down break sells the long,
//     unless target/stop already closed it, in which case the mark is
//     cleared instead.
// Target and stop are in points or percent of the entry price.
//
// Differences from the built-in service:
//   - The entry price is the actual fill price from the order update; until
//     the fill arrives the candle close is used.
//   - The built-in SHORT branches are left out. The built-in service never
//     opens a short, and the SDK does not allow them.
//   - The timeframe and order size are deployment parameters.

export const MSB_PTS_STRATEGY = Object.freeze({
  name: 'MSB with target and stop loss',
  description: 'MSB structure entries with a target and stop loss in points or percent, checked on every tick. Long only.',
  regions: Object.freeze({
    helpers: `type Swing = { high: number; low: number };
type Entry = { entryPrice: number };
type SymbolState = {
  isUp: boolean | null;
  prevHigh: Swing;
  prevLow: Swing;
  position: Entry | null;
  closedByTargetOrSl: boolean;
};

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

function allStates(ctx: Ctx): { [symbol: string]: SymbolState } {
  if (!ctx.state.symbols || typeof ctx.state.symbols !== 'object' || Array.isArray(ctx.state.symbols)) ctx.state.symbols = {};
  return ctx.state.symbols as { [symbol: string]: SymbolState };
}

function isTradable(ctx: Ctx, symbol: string): boolean {
  const info = ctx.symbols.find((s) => s.symbol === symbol);
  return !!info && info.tradable;
}

/** Queue a BUY when flat. Returns true when an order went out. */
function openLong(ctx: Ctx, symbol: string, price: number): boolean {
  const pending = pendingFor(ctx);
  if (pending[symbol]) return false;
  const quantity = buyQuantity(ctx, price);
  if (quantity < 1) {
    ctx.log('msb_pts: skipping BUY, quantity would be zero', { symbol, cash: ctx.cash() });
    return false;
  }
  pending[symbol] = ctx.placeOrder({ symbol, side: 'BUY', quantity, tag: 'msb_pts-entry' });
  ctx.log('msb_pts: opening long', { symbol, price, quantity });
  return true;
}

/** Queue a SELL of the whole position. Returns true when an order went out. */
function closeLong(ctx: Ctx, symbol: string, tag: string): boolean {
  const pending = pendingFor(ctx);
  if (pending[symbol]) return false;
  const id = ctx.exitPosition(symbol, tag);
  if (id === null) return false;
  pending[symbol] = id;
  ctx.log('msb_pts: closing long', { symbol, reason: tag });
  return true;
}

function targetOrStopHit(ctx: Ctx, entry: Entry, ltp: number): 'target' | 'stop' | null {
  if (ctx.params.advanceTradeDecision !== true) return null;
  const pct = ctx.params.targetType === 'PERCENTAGE';
  const target = pct ? entry.entryPrice * (1 + Number(ctx.params.targetPct) / 100) : entry.entryPrice + Number(ctx.params.targetPts);
  const stop = pct ? entry.entryPrice * (1 - Number(ctx.params.slPct) / 100) : entry.entryPrice - Number(ctx.params.slPts);
  if (ltp >= target) return 'target';
  if (ltp <= stop) return 'stop';
  return null;
}

/** Price check, as the built-in service runs on every tick. */
function checkExit(ctx: Ctx, symbol: string, s: SymbolState, ltp: number): SymbolState {
  if (!s.position) return s;
  const hit = targetOrStopHit(ctx, s.position, ltp);
  if (!hit) return s;
  if (!ctx.position(symbol)) return s;
  if (!closeLong(ctx, symbol, hit === 'target' ? 'msb_pts-target' : 'msb_pts-stop')) return s;
  return { ...s, position: null, closedByTargetOrSl: true };
}

/** One closed candle through the structure rules. */
function step(ctx: Ctx, symbol: string, prev: SymbolState | null, candle: Candle): SymbolState {
  const { high, low, close } = candle;
  if (!prev) {
    return { isUp: null, prevHigh: { high, low }, prevLow: { high, low }, position: null, closedByTargetOrSl: false };
  }
  let { isUp, position, closedByTargetOrSl } = prev;
  const prevHigh = { ...prev.prevHigh };
  const prevLow = { ...prev.prevLow };
  const held = ctx.position(symbol);

  if (isUp === null) {
    if (prevLow.high < high) {
      if (held || position) {
        if (!position) position = { entryPrice: held ? held.avgPrice : close };
        isUp = true;
        prevHigh.high = high;
        prevHigh.low = low;
      } else if (openLong(ctx, symbol, close)) {
        position = { entryPrice: close };
        closedByTargetOrSl = false;
        isUp = true;
        prevHigh.high = high;
        prevHigh.low = low;
      }
    } else if (prevHigh.low > low) {
      isUp = false;
      prevLow.high = high;
      prevLow.low = low;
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
      isUp = false;
      if (closedByTargetOrSl) {
        closedByTargetOrSl = false;
        position = null;
      } else if (position && closeLong(ctx, symbol, 'msb_pts-break')) {
        position = null;
      }
      prevLow.high = high;
      prevLow.low = low;
    } else if (prevHigh.high < high) {
      prevHigh.high = high;
      prevHigh.low = low;
    }
  } else if (prevLow.high < high) {
    isUp = true;
    if (closedByTargetOrSl) {
      closedByTargetOrSl = false;
      position = null;
    }
    if (!position) {
      if (held) {
        position = { entryPrice: held.avgPrice };
      } else if (openLong(ctx, symbol, close)) {
        position = { entryPrice: close };
        closedByTargetOrSl = false;
      }
    }
    prevHigh.high = high;
    prevHigh.low = low;
  } else if (prevLow.low > low) {
    prevLow.high = high;
    prevLow.low = low;
  }
  return { isUp, prevHigh, prevLow, position, closedByTargetOrSl };
}`,
    requirements: `    timeframes: ['1m', '5m', '15m', '1h'],
    warmup: {},
    ticks: true,
    symbols: { min: 1, max: 5 },
    params: {
      timeframe: { type: 'enum', values: ['1m', '5m', '15m', '1h'], default: '5m', label: 'Timeframe' },
      targetType: { type: 'enum', values: ['POINTS', 'PERCENTAGE'], default: 'POINTS', label: 'Target and stop in' },
      targetPts: { type: 'number', default: 500, min: 0, max: 100000, label: 'Target (points)' },
      slPts: { type: 'number', default: 500, min: 0, max: 100000, label: 'Stop loss (points)' },
      targetPct: { type: 'number', default: 2, min: 0, max: 100, label: 'Target (%)' },
      slPct: { type: 'number', default: 2, min: 0, max: 100, label: 'Stop loss (%)' },
      advanceTradeDecision: { type: 'boolean', default: true, label: 'Exit on target or stop' },
      sizing: { type: 'enum', values: ['FIXED', 'LOTS', 'ALL_CASH'], default: 'FIXED', label: 'Order size' },
      quantity: { type: 'integer', default: 1, min: 1, max: 100000, label: 'Quantity (FIXED)' },
      lots: { type: 'integer', default: 1, min: 1, max: 1000, label: 'Lots (LOTS)' },
      lotSize: { type: 'integer', default: 1, min: 1, max: 100000, label: 'Lot size' },
      commissionPct: { type: 'number', default: 0, min: 0, max: 5, label: 'Commission % (ALL_CASH)' },
    },`,
    onInit: `    allStates(ctx);
    ctx.log('msb_pts started', { timeframe: String(ctx.params.timeframe), symbols: ctx.symbols.length });`,
    onCandleClose: `    if (event.timeframe !== ctx.params.timeframe || !isTradable(ctx, event.symbol)) return;
    const all = allStates(ctx);
    let s = all[event.symbol] || null;
    if (s) s = checkExit(ctx, event.symbol, s, event.candle.close);
    all[event.symbol] = step(ctx, event.symbol, s, event.candle);`,
    onTick: `    if (!isTradable(ctx, tick.symbol)) return;
    const all = allStates(ctx);
    const s = all[tick.symbol];
    if (s) all[tick.symbol] = checkExit(ctx, tick.symbol, s, tick.ltp);`,
    onOrderUpdate: `    if (update.status === 'PLACED' || update.status === 'PARTIALLY_FILLED') return;
    const pending = pendingFor(ctx);
    if (pending[update.symbol] === update.clientOrderId) delete pending[update.symbol];
    const s = allStates(ctx)[update.symbol];
    if (!s) return;
    if (update.status === 'FILLED' && update.side === 'BUY' && s.position && typeof update.avgPrice === 'number') {
      s.position = { entryPrice: update.avgPrice };
    }
    if (update.status === 'REJECTED' || update.status === 'CANCELLED') {
      ctx.log('msb_pts: order not filled', { symbol: update.symbol, side: update.side, reason: update.reason || '' });
      if (update.side === 'BUY') s.position = null;
      if (update.side === 'SELL') {
        const held = ctx.position(update.symbol);
        s.position = held ? { entryPrice: held.avgPrice } : null;
        s.closedByTargetOrSl = false;
      }
    }`,
  }),
});
