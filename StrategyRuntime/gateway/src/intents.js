// Turn a runner's order intents into orders the platform will place, or
// refuse them. The runner is untrusted: who places the order (user,
// account, mode, broker) always comes from the deployment record, never
// from the intent.

const MAX_QUANTITY = 1_000_000;
const TAG = /^[A-Za-z0-9 _.:-]{0,40}$/;
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 19_800_000;

/** Trading day of an epoch-ms time, in IST, as YYYY-MM-DD. */
export function istDay(ms) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Per-deployment order counters: per IST day and per rolling second. */
export class OrderCounters {
  constructor() {
    this.day = null;
    this.dayCount = 0;
    this.recent = [];
  }

  roll(now) {
    const day = istDay(now);
    if (day !== this.day) {
      this.day = day;
      this.dayCount = 0;
    }
    this.recent = this.recent.filter((t) => t > now - 1000);
  }

  take(now, limits) {
    this.roll(now);
    if (this.dayCount >= limits.max_orders_per_day) return 'daily-limit';
    if (this.recent.length >= limits.max_orders_per_second) return 'rate-limited';
    this.dayCount += 1;
    this.recent.push(now);
    return null;
  }

  toJSON() {
    return { day: this.day, dayCount: this.dayCount };
  }

  static from(json) {
    const c = new OrderCounters();
    if (json && typeof json.day === 'string' && Number.isInteger(json.dayCount)) {
      c.day = json.day;
      c.dayCount = json.dayCount;
    }
    return c;
  }
}

export function clientOrderId(deploymentId, eventSeq, n) {
  return `${deploymentId}-${eventSeq}-${n}`;
}

/**
 * @param intents   runner output, untrusted
 * @param deployment  { deployment_id, symbols: [{ symbol, tradable }] }
 * @param positions   { [symbol]: { quantity } } as the platform knows them
 * @param counters    OrderCounters for this deployment
 * @param limits      { max_orders_per_day, max_orders_per_second }
 * @param eventSeq    deterministic id of the event that produced the intents
 * @param now         time to count rate limits against (event time)
 * @returns { orders: [{ client_order_id, symbol, side, quantity, tag }], refused: [{ intent, reason }] }
 */
export function checkIntents({ intents, deployment, positions = {}, counters, limits, eventSeq, now }) {
  const orders = [];
  const refused = [];
  const tradable = new Set((deployment.symbols || []).filter((s) => s.tradable).map((s) => s.symbol));
  const pendingSell = {};
  const list = Array.isArray(intents) ? intents.slice(0, 20) : [];
  if (Array.isArray(intents) && intents.length > 20) {
    for (const intent of intents.slice(20)) refused.push({ intent, reason: 'too-many' });
  }

  list.forEach((intent, i) => {
    const refuse = (reason) => refused.push({ intent, reason });
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return refuse('malformed');
    for (const field of ['deployment_id', 'user_id', 'account_id', 'strategy_mode', 'broker', 'external_broker_id']) {
      if (intent[field] !== undefined && String(intent[field]) !== String(deployment[field] ?? '')) return refuse('foreign-deployment');
    }
    if (intent.type !== undefined && intent.type !== 'MARKET') return refuse('market-only');
    if (intent.price !== undefined || intent.trigger_price !== undefined) return refuse('market-only');
    const symbol = typeof intent.symbol === 'string' ? intent.symbol : '';
    if (!tradable.has(symbol)) return refuse('not-tradable');
    if (intent.side !== 'BUY' && intent.side !== 'SELL') return refuse('bad-side');
    if (!Number.isInteger(intent.quantity) || intent.quantity < 1 || intent.quantity > MAX_QUANTITY) return refuse('bad-quantity');
    const tag = intent.tag === undefined ? '' : intent.tag;
    if (typeof tag !== 'string' || !TAG.test(tag)) return refuse('bad-tag');

    let quantity = intent.quantity;
    if (intent.side === 'SELL') {
      const held = Math.max(0, Number(positions[symbol]?.quantity) || 0) - (pendingSell[symbol] || 0);
      if (held <= 0) return refuse('nothing-held');
      quantity = Math.min(quantity, held);
    }

    const limited = counters.take(now, limits);
    if (limited) return refuse(limited);

    if (intent.side === 'SELL') pendingSell[symbol] = (pendingSell[symbol] || 0) + quantity;
    orders.push({
      client_order_id: clientOrderId(deployment.deployment_id, eventSeq, i + 1),
      symbol,
      side: intent.side,
      quantity,
      clamped: quantity !== intent.quantity,
      tag,
    });
  });
  return { orders, refused };
}

export { DAY_MS };
