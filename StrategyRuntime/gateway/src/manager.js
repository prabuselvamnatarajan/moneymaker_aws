import { DeploymentSession } from './session.js';
import { decodeMessage } from './messages.js';
import { failReason } from './adapters/backtestApp.js';

// A multi-symbol backtest replays each symbol as its own stream, so their
// messages arrive interleaved in no fixed order. The gateway holds them and
// releases the earliest event across symbols once every symbol still
// streaming has one waiting (ties: the user's symbol order). The runner then
// sees one time-ordered stream, and the same backtest gives the same result
// every run. A symbol stops holding the others back once it sends done.
export const MAX_BACKTEST_BUFFER = 50_000;

function eventTs(m) {
  return m.kind === 'tick' ? m.tick.ts : m.ts;
}

/**
 * Keeps one DeploymentSession (and one runner pod) per running Studio
 * deployment, in step with BackTestApp, and routes market data to them.
 */
export function createManager({ backtestApp, runners, makeRunnerClient, store, market, warmup, orders, clock = Date.now, log = console, onBacktestDone = async () => {} }) {
  const sessions = new Map(); // deployment_id -> { session, spec, done:Set }
  const starting = new Map();

  const specOf = (id) => sessions.get(id)?.spec || null;

  async function startOne(id) {
    const spec = await backtestApp.getRunSpec(id);
    if (spec.status !== 'RUNNING') return;
    const pod = await runners.start(id, spec.limits);
    const deployment = {
      deployment_id: spec.deployment_id, user_id: spec.user_id, account_id: spec.account_id,
      strategy_id: spec.strategy_id, strategy_mode: spec.strategy_mode, backtest_date: spec.backtest_date, backtest_run_id: spec.backtest_run_id,
      symbols: spec.symbols, params: spec.params,
    };
    const status = {
      markFailed: async (depId, reason, message) => {
        await backtestApp.markFailed(depId, failReason(reason), message).catch((e) => log.error(`markFailed ${depId}: ${e.message}`));
        await stopOne(depId);
      },
    };
    const session = new DeploymentSession(deployment, spec.version, {
      runner: makeRunnerClient({ ...pod, deploymentId: id }),
      orders,
      store,
      market,
      warmup,
      status,
      logs: { append: (depId, lines) => store.appendLogs(depId, lines) },
      limits: { max_orders_per_day: spec.limits.max_orders_per_day, max_orders_per_second: spec.limits.max_orders_per_second },
      clock,
    });
    sessions.set(id, {
      session, spec: deployment, done: new Set(),
      merge: spec.strategy_mode === 'BACKTEST' && spec.symbols.length > 1 ? { queues: new Map(spec.symbols.map((s) => [s.symbol, []])), size: 0 } : null,
    });
    await session.start();
  }

  async function deliver(entry, seq, m) {
    if (m.kind === 'candles') {
      market.noteLtp(m.deploymentId, m.symbol, m.ltp);
      if (m.candles.length) await entry.session.onCandles(seq, m.candles);
      return;
    }
    market.noteLtp(m.deploymentId, m.symbol, m.tick.ltp);
    await entry.session.onTick(seq, m.tick);
  }

  async function finishSymbol(entry, m) {
    entry.done.add(m.symbol);
    // Each symbol's own final tick, so the end-of-run close never prices one
    // symbol's position with another symbol's last price.
    entry.lastBySymbol = { ...entry.lastBySymbol, [m.symbol]: { lastLtp: m.lastLtp, lastTickAt: m.lastTickAt } };
    if (entry.spec.symbols.every((s) => entry.done.has(s.symbol))) {
      await entry.session.queue;
      await onBacktestDone(m.deploymentId, m.runId, { lastLtp: m.lastLtp, lastTickAt: m.lastTickAt, bySymbol: entry.lastBySymbol });
    }
  }

  async function drain(entry) {
    const { queues } = entry.merge;
    const order = entry.spec.symbols.map((s) => s.symbol);
    for (;;) {
      let best = null;
      for (const symbol of order) {
        const q = queues.get(symbol);
        if (!q.length) {
          if (!entry.done.has(symbol)) return; // still streaming: wait for it
          continue;
        }
        if (!best || q[0].ts < best.q[0].ts) best = { q };
      }
      if (!best) return;
      const item = best.q.shift();
      entry.merge.size -= 1;
      await deliver(entry, item.seq, item.m);
    }
  }

  async function dispatchMerged(entry, seq, m) {
    if (m.kind === 'done') {
      entry.done.add(m.symbol);
      await drain(entry);
      entry.done.delete(m.symbol);
      return finishSymbol(entry, m);
    }
    const q = entry.merge.queues.get(m.symbol);
    if (!q) return; // not one of this deployment's symbols
    const ts = eventTs(m);
    if (!Number.isFinite(ts)) return;
    q.push({ ts, seq, m });
    entry.merge.size += 1;
    if (entry.merge.size > MAX_BACKTEST_BUFFER) {
      await entry.session.fail('errors', 'The backtest symbols are too far out of step; try fewer symbols or a slower replay.');
      return;
    }
    await drain(entry);
  }

  async function stopOne(id) {
    const entry = sessions.get(id);
    sessions.delete(id);
    if (entry) entry.session.stop();
    market.forget(id);
    await runners.stop(id).catch((e) => log.error(`stop runner ${id}: ${e.message}`));
  }

  return {
    specOf,
    sessions,
    /** Start sessions for newly running deployments and stop the rest. */
    async reconcile() {
      const running = await backtestApp.listRunning();
      const wanted = new Set(running.filter((d) => d.status === 'RUNNING' || d.status === 'PAUSED').map((d) => d.deployment_id));
      for (const id of [...sessions.keys()]) if (!wanted.has(id)) await stopOne(id);
      for (const d of running) {
        if (d.status !== 'RUNNING' || sessions.has(d.deployment_id) || starting.has(d.deployment_id)) continue;
        const p = startOne(d.deployment_id)
          .catch(async (e) => {
            log.error(`start ${d.deployment_id}: ${e.message}`);
            await backtestApp.markFailed(d.deployment_id, 'runner', 'The strategy runner could not be started.').catch(() => {});
            await stopOne(d.deployment_id);
          })
          .finally(() => starting.delete(d.deployment_id));
        starting.set(d.deployment_id, p);
      }
      this.paused = new Set(running.filter((d) => d.status === 'PAUSED').map((d) => d.deployment_id));
    },
    paused: new Set(),
    /** One Kafka message. seq must be deterministic (partition:offset). */
    async dispatch(seq, raw) {
      const m = decodeMessage(raw);
      if (m.kind === 'skip') return;
      await starting.get(m.deploymentId);
      const entry = sessions.get(m.deploymentId);
      if (!entry || this.paused.has(m.deploymentId)) return;
      if (entry.spec.strategy_mode === 'BACKTEST' && m.runId && entry.spec.backtest_run_id && m.runId !== entry.spec.backtest_run_id) return;
      if (entry.merge) return dispatchMerged(entry, seq, m);
      if (m.kind === 'done') return finishSymbol(entry, m);
      return deliver(entry, seq, m);
    },
    async stopAll() {
      for (const id of [...sessions.keys()]) await stopOne(id);
    },
  };
}
