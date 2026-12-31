import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { Kafka } from 'kafkajs';
import { createClient } from 'redis';
import { createManager } from './manager.js';
import { createRunnerClient } from './adapters/runnerClient.js';
import { createPlaceOrderClient } from './adapters/placeOrderClient.js';
import { createRedisStore, createMarketView } from './adapters/redisStore.js';
import { createUpstoxWarmup } from './adapters/warmup.js';
import { createBacktestAppClient } from './adapters/backtestApp.js';
import { createKubeClient } from './adapters/kube.js';
import { createRunnerController } from './adapters/runnerController.js';

export const TOPICS = ['user_strategy_live_data', 'user_strategy_backtest_data'];
const RECONCILE_MS = 10_000;

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

async function readMarketToken(redis) {
  const raw = await redis.get(process.env.UPSTOX_TOKEN_KEY || 'redis_upstox_access_token');
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return typeof v === 'string' ? v : v?.access_token || v?.token || null;
  } catch {
    return raw;
  }
}

/** The backtest_completed:<id> value BackTestApp's completion watcher reads. */
export function backtestCompletedFlag(runId, last) {
  const pos = (v) => (Number(v) > 0 ? Number(v) : null);
  const bySymbol = {};
  for (const [symbol, l] of Object.entries(last.bySymbol || {})) bySymbol[symbol] = { lastLtp: pos(l.lastLtp), lastTickAt: pos(l.lastTickAt) };
  return {
    completed: true, run_id: runId, last_ltp: pos(last.lastLtp), last_tick_at: pos(last.lastTickAt),
    ...(Object.keys(bySymbol).length && { last_by_symbol: bySymbol }),
  };
}

/**
 * Runs fn until it succeeds, waiting longer after each failure (capped).
 * A dependency that is not up yet (Kafka, its ACLs, Redis) makes the
 * gateway wait and say why, not crash-loop.
 */
export async function retry(what, fn, { status, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), baseMs = 1000, maxMs = 30_000, log = console } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const v = await fn();
      if (status) status.waiting = null;
      return v;
    } catch (e) {
      const ms = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      if (status) status.waiting = { step: what, error: e.message, attempt };
      log.error(`MM_EVENT gateway_startup_waiting step=${what} attempt=${attempt} retry_in_ms=${ms}: ${e.message}`);
      await sleep(ms);
    }
  }
}

/**
 * /healthz. Ready once the gateway is consuming market data. A failing
 * reconcile with BackTestApp is reported (and logged) but does not make
 * the pod unready: the next reconcile retries it, and an unready pod would
 * only hide the reason behind a stuck rollout.
 */
export function healthResponse(state, sessions) {
  const ready = state.consuming;
  return {
    code: ready ? 200 : 503,
    body: {
      ready,
      stage: state.stage,
      sessions,
      ...(state.waiting && { waiting: state.waiting }),
      ...(state.reconcileError && { reconcile_error: state.reconcileError }),
      ...(state.lastReconcileAt && { last_reconcile_at: state.lastReconcileAt }),
    },
  };
}

export async function main(env = process.env) {
  const state = { stage: 'starting', consuming: false, waiting: null, reconcileError: null, lastReconcileAt: null };
  let manager;
  // Health first, so a stuck start shows its reason (kubectl describe / logs)
  // instead of a bare failed probe.
  const health = http.createServer((req, res) => {
    if (req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    const { code, body } = healthResponse(state, manager ? manager.sessions.size : 0);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }).listen(Number(env.PORT) || 8080);

  state.stage = 'redis';
  const redis = createClient({ url: required('REDIS_URL') });
  redis.on('error', (e) => console.error('redis:', e.message));
  await retry('redis', () => redis.connect(), { status: state });
  // The market-data token is in the secrets Redis; the gateway only reads it.
  let secrets = redis;
  if (env.SECRETS_REDIS_URL) {
    state.stage = 'secrets-redis';
    secrets = createClient({ url: env.SECRETS_REDIS_URL });
    secrets.on('error', (e) => console.error('secrets redis:', e.message));
    await retry('secrets-redis', () => secrets.connect(), { status: state });
  }

  const store = createRedisStore(redis);
  const market = createMarketView(store, (id) => manager?.specOf(id));
  const backtestApp = createBacktestAppClient({ baseUrl: required('BACKTESTAPP_URL'), token: required('STRATEGY_GATEWAY_TOKEN') });
  const runners = createRunnerController({
    kube: createKubeClient(),
    image: required('RUNNER_IMAGE'),
    runtimeClass: env.RUNNER_RUNTIME_CLASS || '',
    requireSandbox: env.RUNNER_REQUIRE_SANDBOX === 'true',
  });
  const orders = createPlaceOrderClient({
    url: required('PLACEORDER_API'),
    token: required('PLACEORDER_CALLER_TOKEN'),
    onFilled: (deployment, order, price) => store.recordFill(deployment, order, price),
  });
  manager = createManager({
    backtestApp, runners, store, market, orders,
    makeRunnerClient: createRunnerClient,
    warmup: createUpstoxWarmup({ getToken: () => readMarketToken(secrets) }),
    onBacktestDone: async (id, runId, last) => {
      await redis.set(`backtest_completed:${id}`, JSON.stringify(backtestCompletedFlag(runId, last)), { EX: 120 });
    },
  });

  const kafka = new Kafka({ ...(env.KAFKA_SASL_USERNAME ? { sasl: { mechanism: 'scram-sha-512', username: env.KAFKA_SASL_USERNAME, password: env.KAFKA_SASL_PASSWORD || '' } } : {}), clientId: 'strategy-gateway', brokers: required('KAFKA_BROKERS').split(',') });
  // The gateway may only read its topics, never create them: the kafka-acls
  // Job creates them. Until it has, subscribe fails and is retried.
  const consumer = kafka.consumer({ groupId: env.GATEWAY_GROUP_ID || 'strategy_gateway_group', sessionTimeout: 30_000, allowAutoTopicCreation: false });
  state.stage = 'kafka';
  await retry('kafka-connect', () => consumer.connect(), { status: state });
  state.stage = 'kafka-subscribe';
  await retry('kafka-subscribe', async () => {
    for (const topic of TOPICS) await consumer.subscribe({ topic, fromBeginning: false });
  }, { status: state });

  const tick = async () => {
    try {
      await manager.reconcile();
      state.reconcileError = null;
      state.lastReconcileAt = new Date().toISOString();
    } catch (e) {
      const msg = `${e.message}${e.status === 401 || e.status === 403 ? ' (check STRATEGY_GATEWAY_TOKEN matches BackTestApp)' : ''}`;
      if (state.reconcileError !== msg) console.error(`MM_EVENT gateway_reconcile_failed: ${msg}`);
      state.reconcileError = msg;
    }
  };
  state.stage = 'reconcile';
  await tick();
  const timer = setInterval(tick, RECONCILE_MS);

  state.stage = 'consuming';
  await consumer.run({
    eachMessage: async ({ topic, partition, message }) => {
      let raw;
      try {
        raw = JSON.parse(message.value.toString());
      } catch {
        return;
      }
      await manager.dispatch(`${topic === TOPICS[0] ? "l" : "b"}${partition}.${message.offset}`, raw);
    },
  });

  state.consuming = true;
  consumer.on(consumer.events.CRASH, (e) => {
    state.consuming = false;
    state.waiting = { step: 'kafka-consume', error: e.payload?.error?.message || 'consumer crashed' };
    console.error(`MM_EVENT gateway_consumer_crashed: ${state.waiting.error}`);
    // kafkajs restarts retriable crashes itself; a non-retriable one ends
    // the process so Kubernetes restarts it.
    if (e.payload?.restart === false) process.exit(1);
  });
  consumer.on(consumer.events.GROUP_JOIN, () => {
    state.consuming = true;
    state.waiting = null;
  });

  const shutdown = async () => {
    clearInterval(timer);
    health.close();
    await consumer.disconnect().catch(() => {});
    // Runner pods stay; the next gateway picks them up by recreating them.
    await redis.quit().catch(() => {});
    if (secrets !== redis) await secrets.quit().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => {
    console.error('strategy-gateway failed to start:', e);
    process.exit(1);
  });
}
