/**
 * Minimal in-memory stand-in for the node-redis calls these modules use.
 * Lua scripts are not run here; tests that need them use a real Redis
 * (see redisScripts.integration.test.js).
 */
export function createFakeRedis({ failWith = null } = {}) {
    const data = new Map();
    const sets = new Map();
    const zsets = new Map();
    const hashes = new Map();
    const check = () => { if (failWith) throw failWith; };
    const setOf = (k) => { if (!sets.has(k)) sets.set(k, new Set()); return sets.get(k); };
    const zOf = (k) => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };
    const hOf = (k) => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };
    return {
        data, sets, zsets, hashes,
        async set(key, value, opts = {}) {
            check();
            if (opts.NX && data.has(key)) return null;
            data.set(key, value);
            return 'OK';
        },
        async get(key) { check(); return data.has(key) ? data.get(key) : null; },
        async del(key) { check(); const had = data.delete(key) || hashes.delete(key); return had ? 1 : 0; },
        async expire() { check(); return 1; },
        async sAdd(key, m) { check(); setOf(key).add(m); return 1; },
        async sRem(key, m) { check(); return setOf(key).delete(m) ? 1 : 0; },
        async sMembers(key) { check(); return [...setOf(key)]; },
        async zAdd(key, items) { check(); for (const { score, value } of [].concat(items)) zOf(key).set(value, score); return 1; },
        async zRem(key, m) { check(); return zOf(key).delete(m) ? 1 : 0; },
        async zScore(key, m) { check(); const v = zOf(key).get(m); return v === undefined ? null : v; },
        async hSet(key, field, value) {
            check();
            if (typeof field === 'object') { for (const [f, v] of Object.entries(field)) hOf(key).set(f, String(v)); return 1; }
            hOf(key).set(field, String(value)); return 1;
        },
        async hGet(key, field) { check(); const v = hOf(key).get(field); return v === undefined ? null : v; },
        async hDel(key, field) { check(); return hOf(key).delete(field) ? 1 : 0; },
        async hVals(key) { check(); return [...hOf(key).values()]; },
        /** Queues calls and runs them in order on exec(), like a node-redis MULTI. */
        multi() {
            const ops = [];
            const self = this;
            const chain = new Proxy({}, {
                get(_t, prop) {
                    if (prop === 'exec') return async () => { check(); const out = []; for (const [m, a] of ops) out.push(await self[m](...a)); return out; };
                    return (...args) => { ops.push([prop, args]); return chain; };
                },
            });
            return chain;
        },
    };
}
