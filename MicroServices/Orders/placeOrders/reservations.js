/**
 * Per-account cash reservations for LIVE BUY orders.
 *
 * `account_balance:<account_id>` holds the settled balance (written by the
 * ledger and the balance sync). `account_reserved:<account_id>` is a hash of
 * client_order_id -> amount for orders sent to the broker but not yet booked.
 * Available = balance - sum(reserved). The check and the reservation happen in
 * one Lua script, so two deployments (or two pods) trading the same account can
 * never spend the same rupee. Strategies size orders from the same available
 * figure (shared/Accounts/account_utils.js).
 */
export const RESERVE_SCRIPT = `
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return {1, 'exists'} end
local kind = redis.call('TYPE', KEYS[1])['ok']
local bal = nil
if kind == 'ReJSON-RL' then
  local ok, arr = pcall(cjson.decode, redis.call('JSON.GET', KEYS[1], '$.balance'))
  if ok and arr then bal = tonumber(arr[1]) end
elseif kind == 'string' then
  local ok, obj = pcall(cjson.decode, redis.call('GET', KEYS[1]))
  if ok and type(obj) == 'table' then bal = tonumber(obj.balance) end
end
if bal == nil then return {0, 'no_balance'} end
local reserved = 0
for _, v in ipairs(redis.call('HVALS', KEYS[2])) do reserved = reserved + tonumber(v) end
local amount = tonumber(ARGV[2])
local available = bal - reserved
if available < amount then return {0, tostring(available)} end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[3]))
return {1, tostring(available - amount)}
`;

export const RESERVATION_TTL_SECONDS = 2 * 24 * 60 * 60;

export function balanceKey(accountId) {
    return `account_balance:${accountId}`;
}

export function reservedKey(accountId) {
    return `account_reserved:${accountId}`;
}

/** Cash a BUY needs, with the account's commission, at the price the strategy saw. */
export function estimateOrderCost(body = {}) {
    const sd = body.strategy_details || {};
    const quantity = Number(body.quantity) || 0;
    const price = Number(body.price) > 0 ? Number(body.price) : Number(body.ltp) || 0;
    const value = quantity * price;
    const rate = Number(sd.commission_rate) || 0;
    const commission = sd.commission_type === 'FLAT' ? rate : value * (rate / 100);
    return Math.round((value + commission) * 100) / 100;
}

export function createReservations(getRedisClient) {
    return {
        /**
         * Reserve `amount` for an order. Returns { ok: true, available } or
         * { ok: false, reason: 'insufficient' | 'no_balance', available }.
         * Idempotent per client_order_id.
         */
        async reserve(accountId, clientOrderId, amount) {
            const client = await getRedisClient();
            const [ok, detail] = await client.eval(RESERVE_SCRIPT, {
                keys: [balanceKey(accountId), reservedKey(accountId)],
                arguments: [String(clientOrderId), String(amount), String(RESERVATION_TTL_SECONDS)],
            });
            if (Number(ok) === 1) return { ok: true, available: detail === 'exists' ? null : Number(detail) };
            if (detail === 'no_balance') return { ok: false, reason: 'no_balance', available: null };
            return { ok: false, reason: 'insufficient', available: Number(detail) };
        },

        async release(accountId, clientOrderId) {
            const client = await getRedisClient();
            return client.hDel(reservedKey(accountId), String(clientOrderId));
        },

        async totalReserved(accountId) {
            const client = await getRedisClient();
            const values = await client.hVals(reservedKey(accountId));
            return values.reduce((s, v) => s + (Number(v) || 0), 0);
        },
    };
}
