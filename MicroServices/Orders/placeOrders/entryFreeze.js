/**
 * When the ledger and a broker disagree about an account (a partial fill, an
 * order the broker later rejected, a reconciliation mismatch), new BUY entries
 * on that LIVE account stop until someone checks it. Exits stay allowed.
 * Clear with: DEL account_entries_frozen:<account_id>
 */
export function freezeKey(accountId) {
    return `account_entries_frozen:${accountId}`;
}

export function createEntryFreeze(getRedisClient, { now = () => Date.now() } = {}) {
    return {
        async isFrozen(accountId) {
            const client = await getRedisClient();
            const raw = await client.get(freezeKey(accountId));
            return raw ? JSON.parse(raw) : null;
        },
        async freeze(accountId, reason) {
            const client = await getRedisClient();
            const value = JSON.stringify({ reason, at: new Date(now()).toISOString() });
            // NX keeps the first reason; the log carries the rest.
            await client.set(freezeKey(accountId), value, { NX: true });
            console.error(`CRITICAL: new entries frozen on account ${accountId}: ${reason}`);
        },
    };
}
