import {
    BROKER_OUTCOMES, callBroker, placeOrderResult, readResult, brokerError, httpError, validateInternalOrder,
    deriveStatus, toNumber, combineSlices, TRIGGERED_ORDER_TYPES, PRICED_ORDER_TYPES,
} from './common.js';
import { parseInstrumentKey } from './instruments.js';

/**
 * Groww Trade API v1 adapter. Reference: system_flows/broker_adapters.md and
 * https://groww.in/trade-api/docs/curl/orders. Groww trades CASH and FNO on
 * NSE and BSE. Its order_reference_id is our broker reference, and Groww
 * refuses a duplicate reference (GA007), which makes a resend harmless.
 */
export const GROWW_API_URL = 'https://api.groww.in/v1';
const GROWW_SEGMENT = { EQ: 'CASH', FO: 'FNO' };
const GROWW_TERMINAL = {
    COMPLETED: 'FILLED', EXECUTED: 'FILLED', DELIVERY_AWAITED: 'FILLED',
    REJECTED: 'REJECTED', FAILED: 'REJECTED', CANCELLED: 'CANCELLED',
};
const DUPLICATE_REFERENCE = 'GA007';

/** Groww exchange, segment and trading_symbol for one of our instrument keys. */
export async function resolveGrowwInstrument(order, lookup) {
    const key = parseInstrumentKey(order.instrument_token);
    const segment = GROWW_SEGMENT[key.kind];
    if (!segment || key.exchange === 'MCX') throw httpError(409, `Groww does not trade ${key.segment}`);
    const field = key.kind === 'EQ' ? `isin:${key.exchange}_CASH:${key.id}` : `tok:${key.exchange}_FNO:${key.id}`;
    const entry = await lookup('groww', field);
    if (!entry) {
        throw httpError(409, `Instrument ${order.instrument_token} is not in today's Groww instrument list; order refused`);
    }
    return { exchange: key.exchange, segment, trading_symbol: entry.trading_symbol, kind: key.kind };
}

function growwProduct(product, segment) {
    if (product === 'I') return 'MIS';
    if (product === 'MTF') throw httpError(400, 'Groww does not take MTF orders through its API');
    return segment === 'CASH' ? 'CNC' : 'NRML';
}

/** JSON body for POST /v1/order/create. */
export function buildGrowwOrderBody(order, instrument, { brokerRef } = {}) {
    const base = validateInternalOrder(order);
    const validity = String(order.validity || 'DAY').trim().toUpperCase();
    if (validity !== 'DAY') throw httpError(400, `Groww only accepts DAY validity; got ${JSON.stringify(order.validity)}`);
    if (!brokerRef) throw httpError(400, 'Groww orders need an order_reference_id');
    const body = {
        trading_symbol: instrument.trading_symbol,
        quantity: base.quantity,
        validity,
        exchange: instrument.exchange,
        segment: instrument.segment,
        product: growwProduct(base.product, instrument.segment),
        order_type: base.order_type === 'SL-M' ? 'SL_M' : base.order_type,
        transaction_type: base.transaction_type,
        order_reference_id: brokerRef,
    };
    if (PRICED_ORDER_TYPES.includes(base.order_type)) body.price = base.price;
    if (TRIGGERED_ORDER_TYPES.includes(base.order_type)) body.trigger_price = base.trigger_price;
    return body;
}

function describeGrowwError(data) {
    const e = data && data.error;
    return e ? `${e.code || 'Error'}: ${e.message || ''}`.trim() : null;
}

export function normalizeGrowwOrder(p) {
    if (!p) return null;
    const quantity = toNumber(p.quantity);
    const filled = toNumber(p.filled_quantity);
    const raw = String(p.order_status || '').toUpperCase();
    return {
        broker_order_id: String(p.groww_order_id),
        broker_ref: p.order_reference_id || null,
        status: deriveStatus({ terminal: GROWW_TERMINAL[raw] || null, quantity, filled }),
        raw_status: p.order_status || null,
        quantity,
        filled_quantity: filled,
        average_price: toNumber(p.average_fill_price),
        reason: p.remark || null,
        segment: p.segment || null,
    };
}

export function createGrowwAdapter({ sessions, lookupInstrument, fetchImpl = fetch, orderTimeoutMs = 3000, readTimeoutMs = 3000 } = {}) {
    const name = 'Groww';
    const headers = (session) => ({
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-API-VERSION': '1.0',
        Authorization: `Bearer ${session.access_token}`,
    });

    async function get(session, path) {
        return callBroker(name, `${GROWW_API_URL}${path}`, { method: 'GET', headers: headers(session) }, { timeoutMs: readTimeoutMs, fetchImpl });
    }

    async function read(session, path, what) {
        return readResult(name, what, await get(session, path), describeGrowwError);
    }

    async function detail(session, id, segment) {
        const data = await read(session, `/order/detail/${encodeURIComponent(id)}?segment=${segment}`, 'order detail');
        return normalizeGrowwOrder({ segment, ...data.payload });
    }

    return {
        id: 'groww',
        name,
        // Groww: orders 10/s and 250/min; status, lists and margin 20/s. Keep to 70%.
        limits: { ordersPerSecond: 7, readsPerSecond: 14 },

        async buildOrder(order, { brokerRef } = {}) {
            const instrument = await resolveGrowwInstrument(order, lookupInstrument);
            return buildGrowwOrderBody(order, instrument, { brokerRef });
        },

        async getSession(userId) {
            return sessions.get('groww', userId);
        },

        invalidateSession(userId) {
            sessions.invalidate('groww', userId);
        },

        async placeOrder(session, body) {
            const res = await callBroker(
                name,
                `${GROWW_API_URL}/order/create`,
                { method: 'POST', headers: headers(session), body: JSON.stringify(body) },
                { timeoutMs: orderTimeoutMs, fetchImpl }
            );
            const code = res.data && res.data.error && res.data.error.code;
            if (code === DUPLICATE_REFERENCE) {
                // An order with this reference already exists at Groww: it is ours.
                // Let the resolver adopt it by reference rather than call it rejected.
                throw brokerError(BROKER_OUTCOMES.UNKNOWN, 504, `Groww already holds an order with reference ${body.order_reference_id}`);
            }
            return placeOrderResult(
                name,
                res,
                (data) => (String(data.status).toUpperCase() === 'SUCCESS' && data.payload && data.payload.groww_order_id ? [data.payload.groww_order_id] : null),
                describeGrowwError
            );
        },

        async listOrdersToday(session) {
            const all = [];
            for (const segment of ['CASH', 'FNO']) {
                for (let page = 0; page < 50; page++) {
                    const data = await read(session, `/order/list?segment=${segment}&page=${page}&page_size=100`, 'order list');
                    const rows = (data.payload && data.payload.order_list) || [];
                    all.push(...rows.map((r) => normalizeGrowwOrder({ segment, ...r })));
                    if (rows.length < 100) break;
                }
            }
            return all;
        },

        async getOrder(session, brokerOrderIds, ctx = {}) {
            const ids = Array.isArray(brokerOrderIds) ? brokerOrderIds : [brokerOrderIds];
            const segment = ctx.segment || 'CASH';
            return combineSlices(await Promise.all(ids.map((id) => detail(session, id, segment))));
        },

        async findOrderByRef(session, brokerRef, ctx = {}) {
            const segment = ctx.segment || 'CASH';
            const res = await get(session, `/order/status/reference/${encodeURIComponent(brokerRef)}?segment=${segment}`);
            if (res.status === 404 || (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403)) return null;
            const data = readResult(name, 'order status by reference', res, describeGrowwError);
            const id = data.payload && data.payload.groww_order_id;
            return id ? combineSlices([await detail(session, id, segment)]) : null;
        },

        /** payload.clear_cash of GET /v1/margins/detail/user. */
        async getAvailableMargin(session) {
            const data = await read(session, '/margins/detail/user', 'funds');
            return toNumber(data.payload && data.payload.clear_cash, null);
        },
    };
}
