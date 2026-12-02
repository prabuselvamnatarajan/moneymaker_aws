/**
 * Pieces every broker adapter shares: outcome classification for a broker
 * call, one timed HTTP call, and our normalised order status.
 */

/**
 * What we know about an order after a place-order call:
 * - REJECTED: the broker answered and refused it. Nothing was placed.
 * - NOT_SENT: the request never left this host (connection refused, DNS). Nothing was placed.
 * - UNKNOWN: the request may have reached the broker (timeout, reset, 5xx, unreadable body).
 *   The order may exist; it must not be sent again.
 */
export const BROKER_OUTCOMES = Object.freeze({ REJECTED: 'REJECTED', NOT_SENT: 'NOT_SENT', UNKNOWN: 'UNKNOWN' });

/** Our order status, whatever the broker calls it. Terminal: FILLED, REJECTED, CANCELLED. */
export const ORDER_STATUS = Object.freeze({
    OPEN: 'OPEN',
    PARTIALLY_FILLED: 'PARTIALLY_FILLED',
    FILLED: 'FILLED',
    REJECTED: 'REJECTED',
    CANCELLED: 'CANCELLED',
    UNKNOWN: 'UNKNOWN',
});
export const TERMINAL_STATUSES = new Set([ORDER_STATUS.FILLED, ORDER_STATUS.REJECTED, ORDER_STATUS.CANCELLED]);

const NOT_SENT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

export function httpError(statusCode, message) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

export function brokerError(outcome, statusCode, message, extra = {}) {
    const err = httpError(statusCode, message);
    err.brokerOutcome = outcome;
    Object.assign(err, extra);
    return err;
}

function isTimeoutError(err) {
    return Boolean(err) && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

function networkErrorCode(err) {
    return (err && (err.code || (err.cause && err.cause.code))) || null;
}

/**
 * One HTTP call to a broker with a hard deadline. Never retries.
 * Resolves { status, data } for any HTTP answer (data is null when the body is
 * not JSON). Rejects with brokerOutcome NOT_SENT when the request certainly
 * never left this host, or UNKNOWN for a timeout or a lost connection.
 */
export async function callBroker(brokerName, url, init, { timeoutMs, fetchImpl = fetch } = {}) {
    let res;
    try {
        res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        const code = networkErrorCode(err);
        if (!isTimeoutError(err) && NOT_SENT_ERROR_CODES.has(code)) {
            throw brokerError(BROKER_OUTCOMES.NOT_SENT, 503, `${brokerName} unreachable (${code}); request not sent`);
        }
        const why = isTimeoutError(err) ? `no answer within ${timeoutMs} ms` : (err.message || String(err));
        throw brokerError(BROKER_OUTCOMES.UNKNOWN, 504, `${brokerName} outcome unknown: ${why}`);
    }
    let data = null;
    try {
        data = await res.json();
    } catch {
        data = null;
    }
    return { status: res.status, data };
}

/**
 * Turn the HTTP answer to a place-order call into a result or an error.
 * `accepted(data)` returns the broker order ids when the body says accepted, else null.
 */
export function placeOrderResult(brokerName, { status, data }, accepted, describeError) {
    const ids = status >= 200 && status < 300 && data ? accepted(data) : null;
    if (ids) return { broker_order_ids: ids.map(String), raw: data };
    const detail = describeError(data) || `HTTP ${status}`;
    if (status >= 400 && status < 500) {
        const authFailed = status === 401 || status === 403;
        throw brokerError(BROKER_OUTCOMES.REJECTED, authFailed ? 401 : 422, `${brokerName} rejected the order: ${detail}`, { authFailed });
    }
    throw brokerError(BROKER_OUTCOMES.UNKNOWN, 502, `${brokerName} order outcome unknown: ${detail}`);
}

/** For read calls (order status, funds): any non-2xx is an error, never an outcome. */
export function readResult(brokerName, what, { status, data }, describeError) {
    if (status >= 200 && status < 300 && data) return data;
    const err = httpError(status === 401 || status === 403 ? 401 : 502, `${brokerName} ${what} failed: ${describeError(data) || `HTTP ${status}`}`);
    err.authFailed = status === 401 || status === 403;
    throw err;
}

export function toNumber(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

/**
 * Normalise filled/total quantities and a terminal hint into our status.
 * A cancelled or rejected order that filled partly keeps its filled quantity.
 */
export function deriveStatus({ terminal, quantity, filled }) {
    if (terminal === 'REJECTED') return ORDER_STATUS.REJECTED;
    if (terminal === 'CANCELLED') return ORDER_STATUS.CANCELLED;
    if (quantity > 0 && filled >= quantity) return ORDER_STATUS.FILLED;
    if (terminal === 'FILLED' && !(quantity > 0)) return ORDER_STATUS.FILLED;
    if (filled > 0) return ORDER_STATUS.PARTIALLY_FILLED;
    if (terminal === 'UNKNOWN') return ORDER_STATUS.UNKNOWN;
    return ORDER_STATUS.OPEN;
}

/** Parse a price that must be positive for priced order types. */
export function positiveNumber(value, name, orderType) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
        throw httpError(400, `${orderType} orders need a positive ${name}; got ${JSON.stringify(value)}`);
    }
    return n;
}

export function enumField(value, allowed, name) {
    const normalized = typeof value === 'string' ? value.trim().toUpperCase() : value;
    if (!allowed.includes(normalized)) {
        throw httpError(400, `Invalid ${name} ${JSON.stringify(value)}; expected one of ${allowed.join(', ')}`);
    }
    return normalized;
}

export function positiveInteger(value, name) {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
        throw httpError(400, `Invalid ${name} ${JSON.stringify(value)}; expected a positive integer`);
    }
    return n;
}

/**
 * Our internal order vocabulary is Upstox's (strategies were built on it).
 * Other adapters translate from it: product D = delivery, I = intraday, MTF.
 */
export const INTERNAL_PRODUCTS = ['I', 'D', 'MTF'];
export const INTERNAL_ORDER_TYPES = ['MARKET', 'LIMIT', 'SL', 'SL-M'];
export const INTERNAL_SIDES = ['BUY', 'SELL'];
export const PRICED_ORDER_TYPES = ['LIMIT', 'SL'];
export const TRIGGERED_ORDER_TYPES = ['SL', 'SL-M'];

/** Validate the broker-independent part of an internal order once. */
export function validateInternalOrder(order = {}) {
    const order_type = enumField(order.order_type, INTERNAL_ORDER_TYPES, 'order_type');
    const transaction_type = enumField(order.transaction_type, INTERNAL_SIDES, 'transaction_type');
    const product = enumField(order.product, INTERNAL_PRODUCTS, 'product');
    const quantity = positiveInteger(order.quantity, 'quantity');
    const price = PRICED_ORDER_TYPES.includes(order_type) ? positiveNumber(order.price, 'price', order_type) : 0;
    const trigger_price = TRIGGERED_ORDER_TYPES.includes(order_type) ? positiveNumber(order.trigger_price, 'trigger_price', order_type) : 0;
    const instrument_token = typeof order.instrument_token === 'string' ? order.instrument_token.trim() : '';
    if (!instrument_token) {
        throw httpError(400, 'instrument_token is required for a broker order');
    }
    return { order_type, transaction_type, product, quantity, price, trigger_price, instrument_token };
}

/**
 * Combine the slices of one order (Upstox and Kite autoslice split a large
 * order into several broker orders) into one normalised view.
 */
export function combineSlices(slices) {
    const list = slices.filter(Boolean);
    if (list.length === 0) return null;
    const quantity = list.reduce((s, o) => s + o.quantity, 0);
    const filled = list.reduce((s, o) => s + o.filled_quantity, 0);
    const value = list.reduce((s, o) => s + o.filled_quantity * o.average_price, 0);
    const allTerminal = list.every((o) => TERMINAL_STATUSES.has(o.status));
    let terminal = null;
    if (allTerminal) {
        if (filled >= quantity && quantity > 0) terminal = 'FILLED';
        else if (list.every((o) => o.status === ORDER_STATUS.REJECTED)) terminal = 'REJECTED';
        else terminal = 'CANCELLED';
    }
    return {
        broker_order_ids: list.map((o) => o.broker_order_id),
        status: deriveStatus({ terminal, quantity, filled }),
        quantity,
        filled_quantity: filled,
        average_price: filled > 0 ? value / filled : 0,
        reason: list.map((o) => o.reason).filter(Boolean).join('; ') || null,
        broker_ref: list[0].broker_ref || null,
    };
}
