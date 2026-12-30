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

export async function main(env = process.env) {
  const redis = createClient({ url: required('REDIS_URL') });
  redis.on('error', (e) => console.error('redis:', e.message));
  await redis.connect();
  // The market-data token is in the secrets Redis; the gateway only reads it.
  let secrets = redis;
  if (env.SECRETS_REDIS_URL) {
    secrets = createClient({ url: env.SECRETS_REDIS_URL });
    secrets.on('error', (e) => console.error('secrets redis:', e.message));
    await secrets.connect();
  }

  const store = createRedisStore(redis);
  let manager;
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
      await redis.set(`backtest_completed:${id}`, JSON.stringify({
        completed: true, run_id: runId, last_ltp: last.lastLtp > 0 ? last.lastLtp : null, last_tick_at: last.lastTickAt > 0 ? last.lastTickAt : null,
      }), { EX: 120 });
    },
  });

  const kafka = new Kafka({ ...(env.KAFKA_SASL_USERNAME ? { sasl: { mechanism: 'scram-sha-512', username: env.KAFKA_SASL_USERNAME, password: env.KAFKA_SASL_PASSWORD || '' } } : {}), clientId: 'strategy-gateway', brokers: required('KAFKA_BROKERS').split(',') });
  const consumer = kafka.consumer({ groupId: env.GATEWAY_GROUP_ID || 'strategy_gateway_group', sessionTimeout: 30_000 });
  await consumer.connect();
  for (const topic of TOPICS) await consumer.subscribe({ topic, fromBeginning: false });

  let ready = false;
  const tick = async () => {
    try {
      await manager.reconcile();
      ready = true;
    } catch (e) {
      console.error('reconcile:', e.message);
    }
  };
  await tick();
  const timer = setInterval(tick, RECONCILE_MS);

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

  const health = http.createServer((req, res) => {
    res.writeHead(req.url === '/healthz' && ready ? 200 : 503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ready, sessions: manager.sessions.size }));
  }).listen(Number(env.PORT) || 8080);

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
