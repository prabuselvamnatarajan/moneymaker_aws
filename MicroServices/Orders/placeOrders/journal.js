/**
 * Durable order journal in BackTestApp (`broker_orders` collection). The hot
 * state lives in Redis (liveOrderGate); this is the audit trail and what the
 * reconciliation report links to. Writes never block or fail an order: they
 * run in the background with a short retry, and BackTestApp keeps states
 * moving forward only, so a late write cannot undo a newer one.
 */
const NGINX_ADDRESS = process.env.NGINX_ADDRESS;
const BACKTEST_APP_URL = process.env.BACKTEST_APP_URL || '/backtestapp';
const BROKER_ORDERS_URL = process.env.BROKER_ORDERS_URL || '/api/broker-orders';
const BACKTEST_SERVICE_TOKEN = process.env.BACKTEST_SERVICE_TOKEN;

export function journalEntry(record) {
    const { ledger_body: ledgerBody, ...rest } = record;
    return {
        ...rest,
        instrument_token: ledgerBody && ledgerBody.instrument_token,
        order_type: ledgerBody && ledgerBody.order_type,
    };
}

export function createJournal({ fetchImpl = fetch, url = `${NGINX_ADDRESS}${BACKTEST_APP_URL}${BROKER_ORDERS_URL}`, retries = 2, timeoutMs = 3000 } = {}) {
    async function send(entry) {
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                const headers = { 'Content-Type': 'application/json' };
                if (BACKTEST_SERVICE_TOKEN) headers['X-Service-Token'] = BACKTEST_SERVICE_TOKEN;
                if (entry.user_id) headers['X-User-Id'] = String(entry.user_id);
                const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(entry), signal: AbortSignal.timeout(timeoutMs) });
                if (res.ok || (res.status >= 400 && res.status < 500)) return;
            } catch {
                // retried below
            }
            await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
        }
        console.error(`Order journal write failed for ${entry.client_order_id} (${entry.state}); Redis still holds the order.`);
    }
    return {
        /** Fire and forget. */
        write(record) {
            send(journalEntry(record)).catch(() => {});
        },
    };
}
