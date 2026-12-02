import {
    callBroker, placeOrderResult, readResult, httpError, enumField, validateInternalOrder,
    deriveStatus, toNumber, combineSlices, TRIGGERED_ORDER_TYPES, PRICED_ORDER_TYPES,
} from './common.js';
import { parseInstrumentKey } from './instruments.js';

/**
 * Zerodha Kite Connect v3 adapter. Reference: system_flows/broker_adapters.md
 * and https://kite.trade/docs/connect/v3/orders/.
 * Orders must come from a static IP registered on the API key (since 1 Apr 2025).
 */
export const KITE_API_URL = 'https://api.kite.trade';
const KITE_EXCHANGE = { EQ: { NSE: 'NSE', BSE: 'BSE' }, FO: { NSE: 'NFO', BSE: 'BFO', MCX: 'MCX' }, CD: { NSE: 'CDS', BSE: 'BCD' } };
const KITE_VALIDITIES = ['DAY', 'IOC'];
const KITE_TERMINAL = { COMPLETE: 'FILLED', REJECTED: 'REJECTED', CANCELLED: 'CANCELLED' };

/** Kite exchange + tradingsymbol for one of our instrument keys. */
export async function resolveKiteInstrument(order, lookup) {
    const key = parseInstrumentKey(order.instrument_token);
    const exchange = KITE_EXCHANGE[key.kind] && KITE_EXCHANGE[key.kind][key.exchange];
    if (!exchange) throw httpError(409, `Zerodha does not trade ${key.segment}`);
    let entry;
    if (key.kind === 'EQ') {
        // Kite's list has no ISIN; equities are matched on the exchange symbol.
        const symbol = String((order.strategy_details && order.strategy_details.symbol) || '').trim().toUpperCase();
        if (!symbol) throw httpError(409, `No trading symbol on the deployment for ${order.instrument_token}; cannot route to Zerodha`);
        entry = await lookup('zerodha', `sym:${exchange}:${symbol}`);
    } else {
        entry = await lookup('zerodha', `tok:${exchange}:${key.id}`);
    }
    if (!entry) {
        throw httpError(409, `Instrument ${order.instrument_token} is not in today's Zerodha instrument list; order refused`);
    }
    return { exchange, tradingsymbol: entry.tradingsymbol, kind: key.kind };
}

function kiteProduct(product, kind) {
    if (product === 'I') return 'MIS';
    if (product === 'MTF') {
        if (kind !== 'EQ') throw httpError(400, 'MTF is only available for equities');
        return 'MTF';
    }
    return kind === 'EQ' ? 'CNC' : 'NRML';
}

/** Form fields for POST /orders/regular. */
export function buildKiteOrderFields(order, instrument, { brokerRef } = {}) {
    const base = validateInternalOrder(order);
    const validity = enumField(order.validity || 'DAY', KITE_VALIDITIES, 'validity');
    if (validity === 'IOC' && instrument.exchange === 'MCX') {
        throw httpError(400, 'Zerodha does not accept IOC algo orders on MCX; use DAY');
    }
    const fields = {
        tradingsymbol: instrument.tradingsymbol,
        exchange: instrument.exchange,
        transaction_type: base.transaction_type,
        order_type: base.order_type,
        quantity: String(base.quantity),
        product: kiteProduct(base.product, instrument.kind),
        validity,
    };
    if (PRICED_ORDER_TYPES.includes(base.order_type)) fields.price = String(base.price);
    if (TRIGGERED_ORDER_TYPES.includes(base.order_type)) fields.trigger_price = String(base.trigger_price);
    // Kite rejects MARKET and SL-M orders without market protection; -1 = automatic.
    if (base.order_type === 'MARKET' || base.order_type === 'SL-M') fields.market_protection = '-1';
    const disclosed = Number(order.disclosed_quantity || 0);
    if (instrument.kind === 'EQ' && Number.isInteger(disclosed) && disclosed > 0 && disclosed <= base.quantity) {
        fields.disclosed_quantity = String(disclosed);
    }
    if (order.slice === true || order.slice === 'true') fields.autoslice = 'true';
    if (brokerRef) fields.tag = brokerRef;
    return fields;
}

function describeKiteError(data) {
    return data && (data.message || data.error_type) ? `${data.error_type || 'Error'}: ${data.message || ''}`.trim() : null;
}

export function normalizeKiteOrder(row) {
    if (!row) return null;
    const quantity = toNumber(row.quantity);
    const filled = toNumber(row.filled_quantity);
    const raw = String(row.status || '').toUpperCase();
    return {
        broker_order_id: String(row.order_id),
        broker_ref: row.tag || null,
        status: deriveStatus({ terminal: KITE_TERMINAL[raw] || null, quantity, filled }),
        raw_status: row.status || null,
        quantity,
        filled_quantity: filled,
        average_price: toNumber(row.average_price),
        reason: row.status_message || null,
    };
}

export function createZerodhaAdapter({ sessions, lookupInstrument, fetchImpl = fetch, orderTimeoutMs = 3000, readTimeoutMs = 3000 } = {}) {
    const name = 'Zerodha';
    const headers = (session, form = false) => ({
        'X-Kite-Version': '3',
        Authorization: `token ${session.api_key}:${session.access_token}`,
        ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    });

    async function read(session, path, what) {
        const res = await callBroker(name, `${KITE_API_URL}${path}`, { method: 'GET', headers: headers(session) }, { timeoutMs: readTimeoutMs, fetchImpl });
        return readResult(name, what, res, describeKiteError);
    }

    return {
        id: 'zerodha',
        name,
        // Kite: 10 orders/s (hard sliding window), 10 req/s for other endpoints. Keep to 70%.
        limits: { ordersPerSecond: 7, readsPerSecond: 7 },

        async buildOrder(order, { brokerRef } = {}) {
            const instrument = await resolveKiteInstrument(order, lookupInstrument);
            return buildKiteOrderFields(order, instrument, { brokerRef });
        },

        async getSession(userId) {
            const session = await sessions.get('zerodha', userId);
            if (!session.api_key) throw httpError(401, `Unauthorized: the Zerodha session for user ${userId} has no api_key; reconnect the broker`);
            return session;
        },

        invalidateSession(userId) {
            sessions.invalidate('zerodha', userId);
        },

        async placeOrder(session, fields) {
            const res = await callBroker(
                name,
                `${KITE_API_URL}/orders/regular`,
                { method: 'POST', headers: headers(session, true), body: new URLSearchParams(fields).toString() },
                { timeoutMs: orderTimeoutMs, fetchImpl }
            );
            return placeOrderResult(
                name,
                res,
                (data) => (data.status === 'success' && data.data && data.data.order_id ? [data.data.order_id] : null),
                describeKiteError
            );
        },

        async listOrdersToday(session) {
            const data = await read(session, '/orders', 'order book');
            return (Array.isArray(data.data) ? data.data : []).map(normalizeKiteOrder);
        },

        async getOrder(session, brokerOrderIds) {
            const ids = Array.isArray(brokerOrderIds) ? brokerOrderIds : [brokerOrderIds];
            const slices = await Promise.all(ids.map(async (id) => {
                // GET /orders/:id returns the order's status history; the last entry is current.
                const data = await read(session, `/orders/${encodeURIComponent(id)}`, 'order history');
                const history = Array.isArray(data.data) ? data.data : [];
                return normalizeKiteOrder(history[history.length - 1]);
            }));
            return combineSlices(slices);
        },

        async findOrderByRef(session, brokerRef) {
            const orders = await this.listOrdersToday(session);
            return combineSlices(orders.filter((o) => o.broker_ref === brokerRef));
        },

        /** data.available.live_balance of GET /user/margins/equity. */
        async getAvailableMargin(session) {
            const data = await read(session, '/user/margins/equity', 'funds');
            const equity = data.data || {};
            const live = equity.available && equity.available.live_balance;
            return toNumber(live ?? equity.net, null);
        },
    };
}
