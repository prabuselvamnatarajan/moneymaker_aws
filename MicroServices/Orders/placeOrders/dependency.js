import { Kafka } from 'kafkajs';
import retry from 'async-retry';


// Use environment variables with fallback defaults
const KAFKA_BROKERS = (process.env.KAFKA_BROKERS || 'localhost:9092').split(',');
const TARGET_TOPIC = process.env.TARGET_TOPIC;
const NGINX_ADDRESS = process.env.NGINX_ADDRESS;
const BACKTEST_APP_URL = process.env.BACKTEST_APP_URL || '/backtestapp';
const BACKTEST_TRADE_URL = process.env.BACKTEST_TRADE_URL || '/api/trades';
const BACKTEST_SERVICE_TOKEN = process.env.BACKTEST_SERVICE_TOKEN;
// Called on the cluster network directly, never through the public reverse
// proxy: the funds service reads any user's broker account by user id.
const FUNDS_AND_MARGIN_URL = process.env.FUNDS_AND_MARGIN_URL || 'http://get-funds-and-margin';

// Every outbound call on the order path has a hard deadline, so a stalled
// broker or ledger can never hold the strategy's order lock indefinitely.
export const BROKER_ORDER_TIMEOUT_MS = Number(process.env.BROKER_ORDER_TIMEOUT_MS) || 3000;
export const BROKER_READ_TIMEOUT_MS = Number(process.env.BROKER_READ_TIMEOUT_MS) || 3000;
const LEDGER_TIMEOUT_MS = Number(process.env.LEDGER_TIMEOUT_MS) || 5000;
const FUNDS_TIMEOUT_MS = Number(process.env.FUNDS_TIMEOUT_MS) || 2000;

const kafka = new Kafka({
    // SASL/SCRAM login in k8s (KAFKA_SASL_*); none for local runs.
    ...(process.env.KAFKA_SASL_USERNAME ? { sasl: { mechanism: 'scram-sha-512', username: process.env.KAFKA_SASL_USERNAME, password: process.env.KAFKA_SASL_PASSWORD || '' } } : {}),
    clientId: 'stock-app',
    brokers: KAFKA_BROKERS,
    retry: {
      initialRetryTime: 300,
      retries: 20
    }
  });

// ---------------------------------------------------------------------------
// Single long-lived Kafka producer, shared by every order for the life of the
// process. Concurrent callers share one in-flight connect. If a send fails or
// the producer disconnects, it is dropped and the next send reconnects.
// ---------------------------------------------------------------------------
let producer = null;
let connectingPromise = null;

function getProducer() {
    if (producer) return Promise.resolve(producer);
    if (!connectingPromise) {
        connectingPromise = (async () => {
            const p = kafka.producer();
            p.on(p.events.DISCONNECT, () => {
                if (producer === p) {
                    console.warn('Kafka producer disconnected; will reconnect on next send.');
                    producer = null;
                }
            });
            await p.connect();
            producer = p;
            console.log('Kafka producer connected.');
            return p;
        })().finally(() => {
            connectingPromise = null;
        });
    }
    return connectingPromise;
}

function dropProducer(p) {
    if (producer === p) producer = null;
    p.disconnect().catch(() => {});
}

/** Warm the producer at startup so the first order does not pay the connect cost. */
async function connectProducer() {
    try {
        await getProducer();
    } catch (err) {
        console.error('Initial Kafka producer connect failed (will retry on first send):', err.message);
    }
}

async function disconnectProducer() {
    const p = producer;
    producer = null;
    if (p) await p.disconnect().catch(() => {});
}

/**
 * Publish order details for the order-storer consumer. Never throws: order
 * history is not on the strategy's critical path.
 */
async function storeOrderDetails(symbol, order_details) {
    const topic = TARGET_TOPIC;
    if (order_details.Symbol_Name == null && order_details.tag) {
        order_details.Symbol_Name = order_details.tag;
    }

    try {
        await retry(async () => {
            const p = await getProducer();
            try {
                await p.send({
                    topic,
                    messages: [{ key: String(symbol), value: JSON.stringify(order_details) }],
                });
            } catch (err) {
                dropProducer(p);
                throw err;
            }
        }, {
            retries: 3,
            minTimeout: 200,
            onRetry: (error, attempt) => {
                console.log(`Retry attempt ${attempt} for topic ${topic} due to error: ${error.message}`);
            }
        });
    } catch (err) {
        console.error(`Failed to produce order details to topic ${topic} for ${symbol}:`, err.message);
    }
}

function httpError(statusCode, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

const DEPLOYMENT_MODES = ['LIVE', 'PAPER', 'BACKTEST'];

/**
 * Decide where an order goes. Only a LIVE deployment on a LIVE account linked to
 * a supported external broker reaches the broker. PAPER and BACKTEST orders are
 * always booked internally (ledger only), whatever else the payload says.
 * A LIVE order whose account does not qualify is refused rather than booked
 * internally, because the strategy believes it is trading real money.
 * `isTest` is deliberately ignored: strategy_mode is the single source of truth.
 */
function resolveExecutionMode(strategyDetails, supportedBrokers = []) {
    const strategy_details = strategyDetails || {};
    const mode = strategy_details.strategy_mode;
    if (!DEPLOYMENT_MODES.includes(mode)) {
        throw httpError(400, `strategy_details.strategy_mode must be one of ${DEPLOYMENT_MODES.join(', ')}; got ${JSON.stringify(mode)}`);
    }
    if (mode !== 'LIVE') {
        return { mode, isBacktest: mode === 'BACKTEST', shouldCallExternalBroker: false };
    }
    if (strategy_details.account_type !== 'LIVE') {
        throw httpError(409, `LIVE order refused: account type is ${strategy_details.account_type || 'unknown'}, not LIVE`);
    }
    if (strategy_details.is_internal_broker !== false) {
        throw httpError(409, 'LIVE order refused: the account is not linked to an external broker');
    }
    if (!supportedBrokers.includes(strategy_details.external_broker_id)) {
        throw httpError(409, `LIVE order refused: broker ${JSON.stringify(strategy_details.external_broker_id || null)} is not supported (supported: ${supportedBrokers.join(', ')})`);
    }
    return { mode, isBacktest: false, shouldCallExternalBroker: true };
}

function isMissingPrice(price) {
    return price === 0 || price === '0' || price === undefined || price === null;
}

/**
 * Ledger price comes from the tick that triggered the order: body.price, or
 * body.ltp when price is zero/missing. No LTP lookup is made here.
 */
function buildTradePayload(body) {
    const strategy_details = body.strategy_details || {};
    let price = body.price;
    if (isMissingPrice(price) && !isMissingPrice(body.ltp)) {
        price = body.ltp;
    }
    const clientOrderId = getClientOrderId(body);
    const { broker, broker_ref, broker_order_ids } = body.broker_execution || {};
    return {
        type_of_order: body.transaction_type,
        price,
        quantity: body.quantity,
        ...strategy_details,
        ...(clientOrderId ? { client_order_id: clientOrderId } : {}),
        ...(broker ? { broker } : {}),
        ...(broker_ref ? { broker_ref } : {}),
        ...(Array.isArray(broker_order_ids) && broker_order_ids.length ? { broker_order_ids } : {}),
    };
}

async function triggerBackTestApp(body) {
    const url = `${NGINX_ADDRESS}${BACKTEST_APP_URL}${BACKTEST_TRADE_URL}`;

    try {
        let { strategy_details = {} } = body;

        const testAPIBody = buildTradePayload(body);
        console.log('Triggering Test API Call Body:', testAPIBody);
        console.log('URL:', url);
        const headers = {
            'Content-Type': 'application/json',
        };
        if (BACKTEST_SERVICE_TOKEN) {
            headers['X-Service-Token'] = BACKTEST_SERVICE_TOKEN;
        }
        const callerUserId = strategy_details.user_id || testAPIBody.user_id;
        if (callerUserId) {
            headers['X-User-Id'] = String(callerUserId);
        }
        const res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(testAPIBody),
            signal: AbortSignal.timeout(LEDGER_TIMEOUT_MS),
        });
        let data;
        try {
            data = await res.json();
        } catch {
            data = null;
        }
        console.log('Response from BackTestApp:', data);
        if (!res.ok) {
            const message =
                (data && (data.message || data.error)) ||
                `BackTestApp createTrade failed with status ${res.status}`;
            const err = new Error(message);
            err.statusCode = res.status;
            throw err;
        }
        return data;
    } catch (err) {
        console.error('Error triggering BackTestApp:', err.message);
        throw err;
    }
}

/**
 * Record the trade in BackTestApp, retrying network/5xx failures. Safe to retry
 * because createTrade is idempotent on client_order_id, which every order must
 * carry (server.js rejects orders without one).
 * 4xx responses are not retried.
 */
async function recordTradeInLedger(body, retries = 2) {
    return retry(async (bail) => {
        try {
            return await triggerBackTestApp(body);
        } catch (err) {
            if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) {
                bail(err);
                return undefined;
            }
            throw err;
        }
    }, {
        retries,
        minTimeout: 100,
        maxTimeout: 500,
        onRetry: (error, attempt) => {
            console.warn(`Retrying BackTestApp trade record (attempt ${attempt}): ${error.message}`);
        },
    });
}

/** The id that makes ledger retries idempotent; strategies always send it. */
function getClientOrderId(body = {}) {
    return body.client_order_id || (body.strategy_details && body.strategy_details.client_order_id) || null;
}

function buildFundsAndMarginUrl(userId, base = FUNDS_AND_MARGIN_URL) {
    return `${String(base).replace(/\/+$/, '')}/?userId=${encodeURIComponent(userId)}`;
}

async function getLiveAccountBalance(userId) {
    if (!userId) {
        throw new Error('userId is required to fetch live account balance');
    }
    const url = buildFundsAndMarginUrl(userId);
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json',
            },
            signal: AbortSignal.timeout(FUNDS_TIMEOUT_MS),
        });
        const { data } = await response.json();
        console.log('Live Account Balance Response:', data);
        return data.equity.availableMargin;
    } catch (error) {
        console.error('Error fetching live account balance:', error);
        throw error;
    }
}


export {
  resolveExecutionMode,
  getClientOrderId,
  recordTradeInLedger,
  connectProducer,
  disconnectProducer,
  buildTradePayload,
  storeOrderDetails,
  triggerBackTestApp,
  getLiveAccountBalance,
  buildFundsAndMarginUrl
};