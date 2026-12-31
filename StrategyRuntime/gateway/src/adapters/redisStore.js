// Everything the gateway keeps per deployment in Redis, under gw:* keys
// that no strategy can reach (runners have no Redis access at all).
// Positions are mirrored into bought_quantity:<deployment>:<symbol> so the
// position tracker and the UI see Studio positions like any other.
const LOG_CAP = 500;

export const keys = {
  state: (id) => `gw:state:${id}`,
  counters: (id) => `gw:counters:${id}`,
  positions: (id) => `gw:positions:${id}`,
  logs: (id) => `gw:logs:${id}`,
  bought: (id, symbol) => `bought_quantity:${id}:${symbol.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
};

async function readJson(client, key) {
  const raw = await client.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Buys add at a weighted average price; sells reduce and never go below 0. */
export function applyFill(position, side, quantity, price) {
  const held = position?.quantity || 0;
  if (side === 'BUY') {
    const qty = held + quantity;
    const avgPrice = qty > 0 ? ((position?.avgPrice || 0) * held + price * quantity) / qty : 0;
    return { quantity: qty, avgPrice };
  }
  const qty = Math.max(0, held - quantity);
  return { quantity: qty, avgPrice: qty > 0 ? position.avgPrice : 0 };
}

export function createRedisStore(client, { clock = Date.now } = {}) {
  async function getPositions(id) {
    return (await readJson(client, keys.positions(id))) || {};
  }
  return {
    getState: (id) => readJson(client, keys.state(id)),
    setState: (id, state) => client.set(keys.state(id), JSON.stringify(state ?? {})),
    getCounters: (id) => readJson(client, keys.counters(id)),
    setCounters: (id, counters) => client.set(keys.counters(id), JSON.stringify(counters)),
    getPositions,
    async recordFill(deployment, order, price) {
      const id = deployment.deployment_id;
      const positions = await getPositions(id);
      positions[order.symbol] = applyFill(positions[order.symbol], order.side, order.quantity, price);
      await client.set(keys.positions(id), JSON.stringify(positions));
      // Same JSON shape the built-in strategies write.
      const bought = JSON.stringify({ quantity: positions[order.symbol].quantity });
      if (typeof client.json?.set === 'function') {
        try {
          await client.json.set(keys.bought(id, order.symbol), '.', { quantity: positions[order.symbol].quantity });
          return;
        } catch {
          // RedisJSON not loaded: fall through to a plain string.
        }
      }
      await client.set(keys.bought(id, order.symbol), bought);
    },
    async appendLogs(id, lines) {
      if (!lines.length) return;
      const at = clock();
      const items = lines.map((l) => JSON.stringify({ at, level: l.level, message: String(l.message).slice(0, 500), ...(l.data !== undefined && { data: l.data }) }));
      await client.rPush(keys.logs(id), items);
      await client.lTrim(keys.logs(id), -LOG_CAP, -1);
    },
    async readCash(deployment) {
      const isBacktest = deployment.strategy_mode === 'BACKTEST';
      const key = isBacktest ? `account_balance:${deployment.deployment_id}` : `account_balance:${deployment.account_id}`;
      let doc = null;
      if (typeof client.json?.get === 'function') {
        try {
          doc = await client.json.get(key);
        } catch {
          doc = null;
        }
      }
      if (doc == null) doc = await readJson(client, key);
      const balance = Number(doc?.balance) || 0;
      if (isBacktest || !balance) return balance;
      // LIVE/PAPER: minus cash reserved for LIVE orders not yet booked.
      const reserved = (await client.hVals(`account_reserved:${deployment.account_id}`)).reduce((s, v) => s + (Number(v) || 0), 0);
      return Math.max(0, balance - reserved);
    },
    async clear(id) {
      await client.del([keys.state(id), keys.counters(id), keys.positions(id)]);
    },
  };
}

/** The read-only view a strategy gets on each event. */
export function createMarketView(store, deploymentsById) {
  // Per deployment: two backtests of one symbol replay different days.
  const ltp = new Map();
  return {
    noteLtp(id, symbol, price) {
      if (!(price > 0)) return;
      if (!ltp.has(id)) ltp.set(id, new Map());
      ltp.get(id).set(symbol, price);
    },
    forget(id) {
      ltp.delete(id);
    },
    async view(id, symbols) {
      const deployment = deploymentsById(id);
      const positions = await store.getPositions(id);
      const cash = deployment ? await store.readCash(deployment) : 0;
      const prices = {};
      const mine = ltp.get(id);
      for (const s of symbols) if (mine?.has(s)) prices[s] = mine.get(s);
      return { positions, cash, ltp: prices };
    },
  };
}
