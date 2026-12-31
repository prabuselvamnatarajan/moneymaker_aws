// Source of the module that runs INSIDE the isolate, around the user's
// strategy. It is plain ECMAScript with no host objects. Everything crosses
// the boundary as JSON text, so no reference to the host ever reaches user
// code. It cannot grant more than the gateway allows: every intent it
// returns is checked again by the gateway against the deployment record.
export const BOOTSTRAP_SOURCE = String.raw`
import strategy from 'user-strategy';

const parse = JSON.parse;
const stringify = JSON.stringify;
const freeze = Object.freeze;
const isInteger = Number.isInteger;
const isArray = Array.isArray;
const StringCtor = String;

const MAX_INTENTS = 20;
const MAX_LOGS = 20;
const MAX_LOG_CHARS = 500;
const MAX_LOG_DATA = 2000;
const MAX_STORE = 1000;
const TAG = /^[A-Za-z0-9 _.:-]{0,40}$/;

let config = null;
const store = {}; // symbol -> timeframe -> candles, oldest first
const keyOf = (symbol, tf) => symbol + '|' + tf;

function remember(symbol, tf, candle) {
  const k = keyOf(symbol, tf);
  const list = store[k] || (store[k] = []);
  list.push(freeze({ ...candle }));
  if (list.length > MAX_STORE) list.splice(0, list.length - MAX_STORE);
}

function setup(event) {
  config = freeze({
    mode: event.config.mode,
    params: freeze({ ...event.config.params }),
    symbols: freeze(event.config.symbols.map((s) => freeze({ symbol: StringCtor(s.symbol), tradable: s.tradable === true }))),
  });
  const history = event.history || {};
  for (const symbol of Object.keys(history)) {
    for (const tf of Object.keys(history[symbol])) {
      for (const c of history[symbol][tf]) remember(symbol, tf, c);
    }
  }
}

function handle(input) {
  const { event, state: inState } = parse(input);
  if (event.kind === 'init') {
    if (config) return stringify({ state: null, intents: [], logs: [], warnings: [], error: 'already initialised' });
    setup(event);
  }
  const intents = [];
  const logs = [];
  const warnings = [];
  let seqOrder = 0;
  const view = event.view || {};
  const positions = view.positions || {};
  const symbols = config ? config.symbols : [];
  const symbolSet = new Set(symbols.map((s) => s.symbol));
  const state = inState && typeof inState === 'object' && !isArray(inState) ? inState : {};

  const ctx = freeze({
    now: event.ts,
    mode: config ? config.mode : 'BACKTEST',
    params: config ? config.params : freeze({}),
    symbols,
    state,
    candles(symbol, timeframe, count = 100) {
      const list = store[keyOf(StringCtor(symbol), StringCtor(timeframe))] || [];
      const n = isInteger(count) ? Math.max(1, Math.min(MAX_STORE, count)) : 100;
      return freeze(list.slice(-n));
    },
    position(symbol) {
      const p = positions[StringCtor(symbol)];
      return p && p.quantity > 0 ? freeze({ symbol: StringCtor(symbol), quantity: p.quantity, avgPrice: p.avgPrice }) : null;
    },
    cash() {
      return typeof view.cash === 'number' ? view.cash : 0;
    },
    placeOrder(order) {
      if (!order || typeof order !== 'object') throw new TypeError('placeOrder needs { symbol, side, quantity }');
      const symbol = StringCtor(order.symbol);
      if (!symbolSet.has(symbol)) throw new TypeError('placeOrder: ' + symbol + ' is not one of this deployment\'s symbols');
      if (order.side !== 'BUY' && order.side !== 'SELL') throw new TypeError('placeOrder: side must be BUY or SELL');
      if (!isInteger(order.quantity) || order.quantity < 1) throw new TypeError('placeOrder: quantity must be a whole number of at least 1');
      const tag = order.tag === undefined ? '' : StringCtor(order.tag);
      if (!TAG.test(tag)) throw new TypeError('placeOrder: tag must be up to 40 letters, digits, spaces or _.:-');
      if (intents.length >= MAX_INTENTS) throw new RangeError('placeOrder: at most ' + MAX_INTENTS + ' orders per event');
      seqOrder += 1;
      const id = event.seq + '-' + seqOrder;
      intents.push({ id, symbol, side: order.side, quantity: order.quantity, tag });
      return id;
    },
    exitPosition(symbol, tag) {
      const p = this.position(symbol);
      if (!p) return null;
      return this.placeOrder({ symbol, side: 'SELL', quantity: p.quantity, tag });
    },
    log(message, data) {
      if (logs.length >= MAX_LOGS) {
        if (logs.length === MAX_LOGS) warnings.push('log lines over ' + MAX_LOGS + ' per event were dropped');
        return;
      }
      let text = StringCtor(message).slice(0, MAX_LOG_CHARS);
      let extra;
      if (data !== undefined) {
        try {
          extra = stringify(data);
        } catch (e) {
          extra = '"[unserialisable]"';
        }
        if (extra && extra.length > MAX_LOG_DATA) extra = '"[too large]"';
      }
      logs.push(extra === undefined ? { message: text } : { message: text, data: extra });
    },
  });

  let error = null;
  try {
    if (!config) throw new Error('not initialised');
    switch (event.kind) {
      case 'init':
        strategy.onInit(ctx, freeze({ candles: (symbol, tf) => freeze((store[keyOf(StringCtor(symbol), StringCtor(tf))] || []).slice()) }));
        break;
      case 'candle':
        remember(event.symbol, event.timeframe, event.candle);
        strategy.onCandleClose(ctx, freeze({ symbol: event.symbol, timeframe: event.timeframe, candle: freeze({ ...event.candle }) }));
        break;
      case 'tick':
        if (strategy.requirements.ticks === true) strategy.onTick(ctx, freeze({ ...event.tick }));
        break;
      case 'order':
        strategy.onOrderUpdate(ctx, freeze({ ...event.update }));
        break;
      default:
        throw new Error('unknown event kind');
    }
  } catch (e) {
    error = e && e.message ? StringCtor(e.message).slice(0, MAX_LOG_CHARS) : 'error';
  }

  let stateText;
  try {
    stateText = stringify(state);
  } catch (e) {
    stateText = null;
    error = error || 'ctx.state must hold plain data (text, numbers, true/false, lists, objects)';
  }
  return stringify({ state: stateText, intents: error ? [] : intents, logs, warnings, error });
}

Object.defineProperty(globalThis, '__mm_handle', { value: handle, writable: false, configurable: false, enumerable: false });
`;
