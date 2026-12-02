/**
 * Sliding one-second window per broker account, shared by every pod through
 * Redis. Kite's 10 orders/s limit is a hard sliding window, so a fixed window
 * could burst past it across a second boundary; this cannot.
 */
export const RATE_LIMIT_SCRIPT = `
local now = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 1000)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now, ARGV[3])
redis.call('PEXPIRE', KEYS[1], 2000)
return 1
`;

export function createRateLimiter(getRedisClient, { now = () => Date.now() } = {}) {
    let seq = 0;
    return {
        /** True when one more call fits in the last second's budget. */
        async take(key, perSecond) {
            const client = await getRedisClient();
            const t = now();
            seq = (seq + 1) % 1e9;
            const member = `${t}-${process.pid}-${seq}-${Math.random().toString(36).slice(2, 8)}`;
            const res = await client.eval(RATE_LIMIT_SCRIPT, {
                keys: [`ratelimit:${key}`],
                arguments: [String(t), String(perSecond), member],
            });
            return Number(res) === 1;
        },
    };
}
