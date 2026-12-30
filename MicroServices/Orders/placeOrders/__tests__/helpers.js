import { createOrderFlow } from '../orderFlow.js';
import { getClientOrderId } from '../dependency.js';
import { createLiveOrderGate } from '../liveOrderGate.js';
import { createBrokerRegistry } from '../brokers/registry.js';
import { createFakeRedis } from './fakeRedis.js';

export function brokerFailure(outcome, statusCode, extra = {}) {
    const err = new Error(`broker ${outcome}`);
    err.brokerOutcome = outcome;
    err.statusCode = statusCode;
    Object.assign(err, extra);
    return err;
}

/** A broker adapter whose calls are scripted by the test. */
export function fakeAdapter(id = 'upstox', { place, order, byRef, margin = async () => 1000, session = async () => ({ access_token: 't' }) } = {}) {
    const calls = { place: [], getOrder: 0, findOrderByRef: 0, invalidated: 0 };
    return {
        id,
        name: id,
        limits: { ordersPerSecond: 7, readsPerSecond: 7 },
        calls,
        async buildOrder(o, { brokerRef }) {
            if (o.product === 'CNC') { const e = new Error('bad product'); e.statusCode = 400; throw e; }
            return { qty: o.quantity, ref: brokerRef, segment: o.segment || 'CASH' };
        },
        getSession: (userId) => session(userId),
        invalidateSession() { calls.invalidated++; },
        async placeOrder(s, body) { calls.place.push(body); return place(calls.place.length, body); },
        async getOrder(s, ids, ctx) { calls.getOrder++; return order(ids, ctx); },
        async findOrderByRef(s, ref, ctx) { calls.findOrderByRef++; return byRef ? byRef(ref, ctx) : null; },
        async listOrdersToday() { return []; },
        getAvailableMargin: (s, userId) => margin(userId),
    };
}

/** In-memory stand-ins for the Lua-backed pieces (the scripts are tested against a real Redis). */
export function memoryReservations(balances = {}) {
    const held = new Map();
    const total = (acc) => [...held.entries()].filter(([k]) => k.startsWith(`${acc}|`)).reduce((s, [, v]) => s + v, 0);
    return {
        held,
        async reserve(acc, id, amount) {
            if (held.has(`${acc}|${id}`)) return { ok: true, available: null };
            if (!(acc in balances)) return { ok: false, reason: 'no_balance', available: null };
            const available = balances[acc] - total(acc);
            if (available < amount) return { ok: false, reason: 'insufficient', available };
            held.set(`${acc}|${id}`, amount);
            return { ok: true, available: available - amount };
        },
        async release(acc, id) { return held.delete(`${acc}|${id}`) ? 1 : 0; },
        async totalReserved(acc) { return total(acc); },
    };
}

export function memoryFreeze() {
    const frozen = new Map();
    return {
        frozen,
        async isFrozen(acc) { return frozen.get(acc) || null; },
        async freeze(acc, reason) { if (!frozen.has(acc)) frozen.set(acc, { reason }); },
    };
}

export function memoryTracker() {
    const scheduled = new Map();
    return {
        scheduled,
        async schedule(id, delay = 0) { scheduled.set(id, delay); },
        async stopTracking(id) { scheduled.delete(id); },
        async isTracked(id) { return scheduled.has(id); },
    };
}

export function setupFlow({ adapters = [fakeAdapter()], redis = createFakeRedis(), balances = { a1: 100000 }, rateAllowed = () => true } = {}) {
    const journal = [];
    const ledger = [];
    const balanceWrites = [];
    const deps = {
        registry: createBrokerRegistry(adapters),
        liveOrderGate: createLiveOrderGate(async () => redis),
        getClientOrderId,
        rateLimiter: { take: async (key, n) => rateAllowed(key, n) },
        reservations: memoryReservations(balances),
        entryFreeze: memoryFreeze(),
        tracker: memoryTracker(),
        journal: { write: (r) => journal.push(r) },
        recordTradeInLedger: async (b) => { ledger.push(b); return { data: { closing_balance: 900 } }; },
        setAccountBalanceToRedis: async (_a, bal) => { balanceWrites.push(bal); },
        logger: { error() {}, warn() {}, log() {} },
    };
    return { flow: createOrderFlow(deps), deps, redis, journal, ledger, balanceWrites };
}

export const liveBody = {
    client_order_id: 'dep1_RELIANCE_BUY_1700000000000_1', transaction_type: 'BUY', order_type: 'MARKET', price: 100, ltp: 100,
    quantity: 10, product: 'D', validity: 'DAY', instrument_token: 'NSE_EQ|INE002A01018', tag: 'RELIANCE',
};
export const liveSd = { user_id: 'u1', account_id: 'a1', deployment_id: 'd1', external_broker_id: 'upstox', strategy_mode: 'LIVE' };
