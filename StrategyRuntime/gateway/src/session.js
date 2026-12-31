// One running sdk deployment as the gateway sees it. Events go to the
// runner one at a time, in order. The runner's answer is checked here and
// only then turned into state writes, log lines and orders.
import { checkIntents, OrderCounters } from './intents.js';
import { orderCandleEvents } from './ordering.js';

const MAX_CONSECUTIVE_ERRORS = 20;

/** Warm-up ends where the data starts: now, or a backtest's day at 09:15 IST. */
export function warmupBefore(deployment, now) {
  if (deployment.strategy_mode === 'BACKTEST' && /^\d{4}-\d{2}-\d{2}$/.test(deployment.backtest_date || '')) {
    return Date.parse(`${deployment.backtest_date}T09:15:00+05:30`);
  }
  return now;
}

export class DeploymentSession {
  /**
   * @param deployment  trusted record: { deployment_id, user_id, account_id, strategy_mode, symbols: [{ symbol, tradable }], params }
   * @param version     { compiled_js, compiled_hash, requirements }
   * @param deps        { runner, orders, store, market, warmup, status, logs, limits, clock }
   */
  constructor(deployment, version, deps) {
    this.deployment = deployment;
    this.version = version;
    this.deps = deps;
    this.queue = Promise.resolve();
    this.stopped = null;
    this.errors = 0;
    this.counters = new OrderCounters();
  }

  enqueue(task) {
    const next = this.queue.then(() => (this.stopped ? null : task()));
    this.queue = next.catch(() => {});
    return next;
  }

  async fail(reason, message) {
    if (this.stopped) return;
    this.stopped = { reason, message };
    // One line for CloudWatch metric filters (terraform/prod/monitoring.tf).
    console.warn(`MM_EVENT ${JSON.stringify({ event: 'strategy_failed', deployment_id: String(this.deployment.deployment_id), reason })}`);
    await this.deps.logs.append(this.deployment.deployment_id, [{ level: 'error', message: `Stopped: ${message}` }]);
    await this.deps.status.markFailed(this.deployment.deployment_id, reason, message);
  }

  /** Load the code, send warm-up history and run onInit. */
  start() {
    return this.enqueue(async () => {
      const { deployment, version, deps } = this;
      this.counters = OrderCounters.from(await deps.store.getCounters(deployment.deployment_id));
      const loaded = await this.callRunner(() => deps.runner.load(version.compiled_js, version.compiled_hash));
      if (!loaded) return;
      let history;
      try {
        history = await deps.warmup.load({
          symbols: deployment.symbols,
          requirements: version.requirements,
          mode: deployment.strategy_mode,
          before: warmupBefore(deployment, deps.clock()),
        });
      } catch (err) {
        await this.fail('warmup', 'Warm-up history could not be loaded. Try starting it again later.');
        return;
      }
      await this.runEvent({
        kind: 'init',
        seq: 'init',
        ts: deps.clock(),
        config: { mode: deployment.strategy_mode, params: deployment.params || {}, symbols: deployment.symbols },
        history,
      });
    });
  }

  /** Candles that closed on one market event. seqBase must be deterministic (e.g. the Kafka offset). */
  onCandles(seqBase, candles) {
    return this.enqueue(async () => {
      const wanted = new Set(this.version.requirements.timeframes);
      const mine = new Set(this.deployment.symbols.map((s) => s.symbol));
      const ordered = orderCandleEvents(candles.filter((c) => wanted.has(c.timeframe) && mine.has(c.symbol)), this.deployment.symbols.map((s) => s.symbol));
      for (let i = 0; i < ordered.length && !this.stopped; i += 1) {
        const c = ordered[i];
        await this.runEvent({ kind: 'candle', seq: `${seqBase}.${i}`, ts: c.candle.ts, symbol: c.symbol, timeframe: c.timeframe, candle: c.candle });
      }
    });
  }

  onTick(seq, tick) {
    if (this.version.requirements.ticks !== true) return Promise.resolve();
    if (!this.deployment.symbols.some((s) => s.symbol === tick.symbol)) return Promise.resolve();
    return this.enqueue(() => this.runEvent({ kind: 'tick', seq: String(seq), ts: tick.ts, tick }));
  }

  onOrderUpdate(update) {
    return this.enqueue(() => this.runEvent({ kind: 'order', seq: `order:${update.clientOrderId}:${update.status}`, ts: this.deps.clock(), update }));
  }

  async callRunner(fn) {
    let res;
    try {
      res = await fn();
    } catch (err) {
      await this.fail('runner-unreachable', 'The strategy runner stopped responding.');
      return null;
    }
    if (res?.fatal) {
      await this.fail(res.reason || 'fatal', res.message || 'The strategy stopped.');
      return null;
    }
    return res;
  }

  async runEvent(event) {
    const { deployment, deps } = this;
    const id = deployment.deployment_id;
    const view = await deps.market.view(id, deployment.symbols.map((s) => s.symbol));
    const state = (await deps.store.getState(id)) || {};
    const res = await this.callRunner(() => deps.runner.event({ ...event, view }, state));
    if (!res) return;

    const lines = [
      ...(res.logs || []).map((l) => ({ level: 'info', message: String(l.message ?? ''), data: l.data })),
      ...(res.warnings || []).map((w) => ({ level: 'warn', message: String(w) })),
    ];

    if (res.error) {
      this.errors += 1;
      lines.push({ level: 'error', message: `${event.kind} failed: ${res.error}` });
      await deps.logs.append(id, lines);
      if (this.errors >= MAX_CONSECUTIVE_ERRORS) await this.fail('errors', `${MAX_CONSECUTIVE_ERRORS} callbacks in a row failed.`);
      return;
    }
    this.errors = 0;
    await deps.store.setState(id, res.state ?? state);

    const { orders, refused } = checkIntents({
      intents: res.intents,
      deployment,
      positions: view.positions,
      counters: this.counters,
      limits: deps.limits,
      eventSeq: event.seq,
      now: event.ts,
    });
    for (const r of refused) console.warn(`MM_EVENT ${JSON.stringify({ event: 'order_intent_refused', deployment_id: String(id), reason: r.reason })}`);
    for (const r of refused) lines.push({ level: 'warn', message: `Order refused (${r.reason}): ${JSON.stringify(r.intent).slice(0, 200)}` });
    for (const o of orders.filter((x) => x.clamped)) lines.push({ level: 'warn', message: `SELL ${o.symbol} reduced to ${o.quantity}, the quantity held.` });
    await deps.logs.append(id, lines);
    if (orders.length) await deps.store.setCounters(id, this.counters.toJSON());

    for (const order of orders) {
      const ltp = view.ltp?.[order.symbol];
      const outcome = await deps.orders.place(order, deployment, { ltp, ts: event.ts });
      this.onOrderUpdate({
        clientOrderId: order.client_order_id,
        symbol: order.symbol,
        side: order.side,
        quantity: order.quantity,
        filledQuantity: outcome.filledQuantity ?? 0,
        avgPrice: outcome.avgPrice,
        status: outcome.status,
        reason: outcome.reason,
        tag: order.tag,
      });
    }
  }

  stop(reason = 'stopped') {
    this.stopped = this.stopped || { reason, message: 'Stopped by the platform.' };
    return this.queue;
  }
}
