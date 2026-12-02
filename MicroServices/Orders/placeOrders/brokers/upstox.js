import {
    BROKER_OUTCOMES, callBroker, placeOrderResult, readResult, httpError, enumField,
    validateInternalOrder, deriveStatus, toNumber, combineSlices,
} from './common.js';

/**
 * Upstox adapter. Orders go to the HFT V3 endpoint; reads use the V2 API.
 * Payload reference: system_flows/upstox_place_order_v3.md.
 */
export const UPSTOX_PLACE_URL = 'https://api-hft.upstox.com/v3/order/place';
export const UPSTOX_API_URL = 'https://api.upstox.com/v2';
const UPSTOX_VALIDITIES = ['DAY', 'IOC'];

function toBool(value) {
    return value === true || value === 'true';
}

/**
 * Body for POST /v3/order/place. Throws 400 for anything Upstox would reject,
 * before the broker is called. Only documented fields are sent.
 */
export async function buildUpstoxOrder(order = {}, { brokerRef } = {}) {
    const base = validateInternalOrder(order);
    const validity = enumField(order.validity, UPSTOX_VALIDITIES, 'validity');
    const disclosed_quantity = order.disclosed_quantity == null ? 0 : Number(order.disclosed_quantity);
    if (!Number.isInteger(disclosed_quantity) || disclosed_quantity < 0 || disclosed_quantity > base.quantity) {
        throw httpError(400, `Invalid disclosed_quantity ${JSON.stringify(order.disclosed_quantity)}; expected an integer from 0 to quantity`);
    }
    const payload = {
        quantity: base.quantity,
        product: base.product,
        validity,
        price: base.price,
        instrument_token: base.instrument_token,
        order_type: base.order_type,
        transaction_type: base.transaction_type,
        disclosed_quantity,
        trigger_price: base.trigger_price,
        is_amo: toBool(order.is_amo),
        slice: toBool(order.slice),
    };
    if (brokerRef) payload.tag = brokerRef;
    return payload;
}

function describeUpstoxError(data) {
    return data && data.errors ? JSON.stringify(data.errors) : null;
}

const UPSTOX_TERMINAL = { complete: 'FILLED', rejected: 'REJECTED', cancelled: 'CANCELLED' };

/** One Upstox order (order book row or order details) in our terms. */
export function normalizeUpstoxOrder(row) {
    if (!row) return null;
    const quantity = toNumber(row.quantity);
    const filled = toNumber(row.filled_quantity);
    const raw = String(row.status || '').toLowerCase();
    return {
        broker_order_id: String(row.order_id),
        broker_ref: row.tag || null,
        status: deriveStatus({ terminal: UPSTOX_TERMINAL[raw] || null, quantity, filled }),
        raw_status: row.status || null,
        quantity,
        filled_quantity: filled,
        average_price: toNumber(row.average_price),
        reason: row.status_message || null,
    };
}

export function createUpstoxAdapter({ getAccessTokenFromRedis, getAvailableMargin, fetchImpl = fetch, orderTimeoutMs = 3000, readTimeoutMs = 3000 } = {}) {
    const name = 'Upstox';
    const authHeaders = (session) => ({
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
    });

    async function readJson(session, path, what) {
        const res = await callBroker(name, `${UPSTOX_API_URL}${path}`, { method: 'GET', headers: authHeaders(session) }, { timeoutMs: readTimeoutMs, fetchImpl });
        return readResult(name, what, res, describeUpstoxError);
    }

    return {
        id: 'upstox',
        name,
        /** Kept well under Upstox's limits; enforced per user by the rate limiter. */
        limits: { ordersPerSecond: 7, readsPerSecond: 7 },
        buildOrder: buildUpstoxOrder,

        async getSession(userId) {
            // Throws 401 when the token is missing or expired.
            const access_token = await getAccessTokenFromRedis(userId);
            return { access_token };
        },

        async placeOrder(session, body) {
            const res = await callBroker(
                name,
                UPSTOX_PLACE_URL,
                { method: 'POST', headers: authHeaders(session), body: JSON.stringify(body) },
                { timeoutMs: orderTimeoutMs, fetchImpl }
            );
            return placeOrderResult(
                name,
                res,
                (data) => (data.status === 'success' ? (data.data && data.data.order_ids) || [] : null),
                describeUpstoxError
            );
        },

        async listOrdersToday(session) {
            const data = await readJson(session, '/order/retrieve-all', 'order book');
            // The docs show both a bare array and { data: [...] }; accept either.
            const rows = Array.isArray(data) ? data : (Array.isArray(data.data) ? data.data : []);
            return rows.map(normalizeUpstoxOrder);
        },

        async getOrder(session, brokerOrderIds, _ctx) {
            const ids = Array.isArray(brokerOrderIds) ? brokerOrderIds : [brokerOrderIds];
            const slices = await Promise.all(ids.map(async (id) => {
                const data = await readJson(session, `/order/details?order_id=${encodeURIComponent(id)}`, 'order details');
                return normalizeUpstoxOrder(data.data);
            }));
            return combineSlices(slices);
        },

        async findOrderByRef(session, brokerRef, _ctx) {
            const orders = await this.listOrdersToday(session);
            return combineSlices(orders.filter((o) => o.broker_ref === brokerRef));
        },

        /** Equity available margin, via the FundsAndMargin service (data.equity.available_margin). */
        async getAvailableMargin(_session, userId) {
            return getAvailableMargin(userId);
        },
    };
}

export { BROKER_OUTCOMES };
