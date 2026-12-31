import { requestJson } from './http.js';

/** Placeorder sets this on errors: 'true' only when a resend cannot double-place. */
const RETRY_SAFE_HEADER = 'x-order-retry-safe';

/**
 * Sends a checked order to placeorder as the strategy gateway. Identity in
 * strategy_details comes from the trusted run spec; placeorder overwrites it
 * again from the running-deployment cache anyway. A timeout is never retried:
 * the order may already be at the broker.
 */
export function createPlaceOrderClient({ url, token, fetchImpl = fetch, timeoutMs = 25_000, onFilled = async () => {} }) {
  if (!url) throw new Error('PLACEORDER_API is required');
  if (!token || token.length < 16) throw new Error('PLACEORDER_CALLER_TOKEN must be at least 16 characters');
  const headers = { 'X-Service-Name': 'strategy-gateway', 'X-Service-Token': token };

  return {
    async place(order, deployment, { ltp, ts }) {
      const sym = deployment.symbols.find((s) => s.symbol === order.symbol);
      if (!sym) return { status: 'REJECTED', reason: 'unknown symbol' };
      if (!(ltp > 0)) return { status: 'REJECTED', reason: 'no price yet for this symbol' };
      const body = {
        quantity: order.quantity,
        product: 'D',
        validity: 'DAY',
        price: ltp,
        ltp,
        tag: order.symbol.replace(/[^a-zA-Z0-9_-]/g, '_'),
        instrument_token: sym.instrument_token,
        order_type: 'MARKET',
        transaction_type: order.side,
        disclosed_quantity: 0,
        trigger_price: 0,
        is_amo: false,
        slice: true,
        client_order_id: order.client_order_id,
        strategy_details: {
          deployment_id: deployment.deployment_id,
          user_id: deployment.user_id,
          account_id: deployment.account_id,
          strategy_id: deployment.strategy_id,
          strategy_mode: deployment.strategy_mode,
          symbol: order.symbol,
          instrument_token: sym.instrument_token,
          isTest: deployment.strategy_mode === 'BACKTEST',
          execution_time: new Date(ts).toISOString(),
        },
      };
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        let res;
        try {
          res = await requestJson(fetchImpl, url, { method: 'POST', headers, body, timeoutMs });
        } catch (err) {
          const code = err.code || err.cause?.code;
          if (attempt < 3 && ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) continue;
          return { status: 'REJECTED', reason: `order service unreachable (${code || err.name}); check the order book before retrying` };
        }
        if (res.ok) {
          // PAPER/BACKTEST answer after the ledger write; LIVE on broker accept.
          // The position is booked on accept, as the built-in strategies do;
          // the order tracker reconciles LIVE fills against the broker.
          await onFilled(deployment, order, ltp);
          const status = deployment.strategy_mode === 'LIVE' ? 'PLACED' : 'FILLED';
          return { status, filledQuantity: order.quantity, avgPrice: ltp };
        }
        const retrySafe = String(res.headers?.get?.(RETRY_SAFE_HEADER)).toLowerCase() === 'true';
        if (!(res.status >= 500 && retrySafe) || attempt === 3) {
          return { status: 'REJECTED', reason: String(typeof res.data === 'string' ? res.data : res.data?.message || `HTTP ${res.status}`).slice(0, 200) };
        }
      }
      return { status: 'REJECTED', reason: 'not placed' };
    },
  };
}
