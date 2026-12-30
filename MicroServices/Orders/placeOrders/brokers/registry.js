import { httpError } from './common.js';

/**
 * Adapters by broker id (the account's broker `external_broker_id`). The only
 * place that knows which brokers exist; everything else asks the registry.
 */
export function createBrokerRegistry(adapters = []) {
    const byId = new Map(adapters.map((a) => [a.id, a]));
    return {
        ids: () => [...byId.keys()],
        has: (id) => byId.has(id),
        get(id) {
            const adapter = byId.get(id);
            if (!adapter) {
                throw httpError(409, `LIVE order refused: broker ${JSON.stringify(id || null)} is not supported (supported: ${[...byId.keys()].join(', ')})`);
            }
            return adapter;
        },
        all: () => [...byId.values()],
    };
}
