import express from 'express';
import cors from 'cors';

const app = express();
const port = process.env.PORT || 80;

app.use(cors());
app.use(express.json());

import {
    storeOrderDetails,
    recordTradeInLedger,
    getLiveAccountBalance,
    resolveExecutionMode,
    getClientOrderId,
    connectProducer,
    disconnectProducer,
    BROKER_ORDER_TIMEOUT_MS,
    BROKER_READ_TIMEOUT_MS,
} from './dependency.js';
import { getAccessTokenFromRedis } from './redis_utils/AuthoriseUpstoxClient.js';
import { setAccountBalanceToRedis } from './redis_utils/account_utils.js';
import { resolveBalanceAfterLiveOrder } from './resolveBalanceAfterLiveOrder.js';
import { isMissingRequiredOrderFields, isMissingClientOrderId, isUnsupportedOrderType } from './orderValidation.js';
import { createOrderFlow, closingBalanceOf } from './orderFlow.js';
import { createLiveOrderGate } from './liveOrderGate.js';
import { getRedisClient, closeRedisClient, getSecretsRedisClient, closeSecretsRedisClient } from './redisClient.js';
import { createBrokerRegistry } from './brokers/registry.js';
import { createUpstoxAdapter } from './brokers/upstox.js';
import { createZerodhaAdapter } from './brokers/zerodha.js';
import { createGrowwAdapter } from './brokers/groww.js';
import { createSessionStore } from './brokers/sessions.js';
import { createInstrumentLookup } from './brokers/instruments.js';
import { createReservations } from './reservations.js';
import { createRateLimiter } from './rateLimiter.js';
import { createEntryFreeze } from './entryFreeze.js';
import { createJournal } from './journal.js';
import { createOrderTracker } from './orderTracker.js';
import { createReconciler } from './reconciler.js';
import { startMaintenance } from './maintenance.js';
import { createCallerAuth } from './callerAuth.js';
import { createDeploymentIdentity } from './deploymentIdentity.js';

const timeouts = { orderTimeoutMs: BROKER_ORDER_TIMEOUT_MS, readTimeoutMs: BROKER_READ_TIMEOUT_MS };
const sessions = createSessionStore(getSecretsRedisClient);
const lookupInstrument = createInstrumentLookup(getRedisClient);

/** Every broker the gateway can route LIVE orders to, by the account broker's external_broker_id. */
export const registry = createBrokerRegistry([
    createUpstoxAdapter({ getAccessTokenFromRedis, getAvailableMargin: getLiveAccountBalance, ...timeouts }),
    createZerodhaAdapter({ sessions, lookupInstrument, ...timeouts }),
    createGrowwAdapter({ sessions, lookupInstrument, ...timeouts }),
]);

const liveOrderGate = createLiveOrderGate(getRedisClient);
const reservations = createReservations(getRedisClient);
const entryFreeze = createEntryFreeze(getRedisClient);
const journal = createJournal();
const authenticateCaller = createCallerAuth();
const resolveDeploymentIdentity = createDeploymentIdentity(getRedisClient);

/** After a fill is booked: store the broker's available cash, or the ledger's if the broker reads 0. */
async function refreshBalance(rec, adapter, session, ledgerResponse) {
    let live = null;
    try {
        live = await adapter.getAvailableMargin(session, rec.user_id);
    } catch (err) {
        console.error(`Failed to read ${rec.broker} funds after order ${rec.client_order_id} (keeping the ledger balance):`, err.message || err);
    }
    const { balanceToStore } = resolveBalanceAfterLiveOrder(closingBalanceOf(ledgerResponse), live);
    if (balanceToStore !== null) {
        await setAccountBalanceToRedis(rec.account_id, balanceToStore, rec.deployment_id, false);
    }
}

const tracker = createOrderTracker({
    getRedisClient, gate: liveOrderGate, registry, reservations, recordTradeInLedger, refreshBalance, journal, freeze: entryFreeze,
});
const reconciler = createReconciler({ getRedisClient, gate: liveOrderGate, tracker, registry, freeze: entryFreeze });

const { handleLiveBrokerOrder, handleInternalOrder } = createOrderFlow({
    registry,
    liveOrderGate,
    getClientOrderId,
    rateLimiter: createRateLimiter(getRedisClient),
    reservations,
    entryFreeze,
    tracker,
    journal,
    recordTradeInLedger,
    setAccountBalanceToRedis,
});

/**
 * Tells the strategy whether resending the same order is safe. Only true when
 * the broker was certainly not reached, or for ledger-only orders. A resend
 * after the broker accepted is answered from the gate, never sent twice.
 */
export const RETRY_SAFE_HEADER = 'X-Order-Retry-Safe';

app.post('/', async (req, res) => {
    // Only known services may call; nothing about the order is read first.
    const auth = authenticateCaller(req.headers);
    if (!auth.ok) {
        // One line for CloudWatch metric filters (terraform/prod/monitoring.tf).
        console.warn(`MM_EVENT ${JSON.stringify({ event: 'order_caller_refused', status: auth.status })}`);
        res.set(RETRY_SAFE_HEADER, 'false');
        return res.status(auth.status).send(auth.message);
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.set(RETRY_SAFE_HEADER, 'false');
        return res.status(400).send('Bad Request: the order must be a JSON object');
    }
    // Broker execution details are set by this service after the broker
    // accepts, never taken from the caller.
    delete body.broker_execution;
    let strategy_details = body.strategy_details || {};

    if (isMissingRequiredOrderFields(body)) {
        return res.status(400).send('Bad Request: Missing required order fields (instrument_token, price, quantity, transaction_type, strategy_details with user_id)');
    }

    if (isMissingClientOrderId(body)) {
        return res.status(400).send('Bad Request: client_order_id is required (reuse the same id when retrying an order)');
    }

    if (isUnsupportedOrderType(body)) {
        res.set(RETRY_SAFE_HEADER, 'false');
        return res.status(400).send(`Bad Request: only MARKET orders are supported for now; got order_type ${JSON.stringify(body.order_type)}`);
    }

    if ((body.price === null || body.price <= 0) && !(body.ltp > 0)) {
        console.warn(`⚠️ Warning: Incoming order has no price or tick LTP (${body.price}).`);
    }

    try {
        // Account, user and mode come from the running deployment, not the caller.
        strategy_details = await resolveDeploymentIdentity(strategy_details, { caller: auth.caller, instrumentToken: body.instrument_token });
        body.strategy_details = strategy_details;

        console.log(`Order from ${auth.caller}:`, body);

        // Throws 400/409 for an unknown mode or a LIVE order on an account that
        // cannot reach a supported broker. PAPER/BACKTEST never reach the broker.
        const { shouldCallExternalBroker, isBacktest } = resolveExecutionMode(strategy_details, registry.ids());
        const result = shouldCallExternalBroker
            ? await handleLiveBrokerOrder(body, strategy_details)
            : await handleInternalOrder(body, strategy_details, isBacktest);

        res.send(result);

        // Order history only; nothing on the strategy's next tick reads it.
        storeOrderDetails(body.instrument_token, body);
    } catch (e) {
        console.error(e);
        const status = e.statusCode || 500;
        res.set(RETRY_SAFE_HEADER, e.retrySafe === true ? 'true' : 'false');
        res.status(status).send(e.message || 'Internal Server Error');
    }
});

if (process.env.NODE_ENV !== 'test') {
    connectProducer();
    const maintenance = startMaintenance({ getRedisClient, tracker, reconciler });
    const server = app.listen(port, () => {
        console.log(`Server is running on port ${port}`);
    });
    const shutdown = () => {
        maintenance.stop();
        server.close(() => {
            Promise.allSettled([disconnectProducer(), closeRedisClient(), closeSecretsRedisClient()]).finally(() => process.exit(0));
        });
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}

export default app;
