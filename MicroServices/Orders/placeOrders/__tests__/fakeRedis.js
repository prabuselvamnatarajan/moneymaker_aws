/** Minimal in-memory stand-in for the node-redis calls the order gate uses. */
export function createFakeRedis({ failWith = null } = {}) {
    const data = new Map();
    const check = () => { if (failWith) throw failWith; };
    return {
        data,
        async set(key, value, opts = {}) {
            check();
            if (opts.NX && data.has(key)) return null;
            data.set(key, value);
            return 'OK';
        },
        async get(key) { check(); return data.has(key) ? data.get(key) : null; },
        async del(key) { check(); return data.delete(key) ? 1 : 0; },
    };
}
