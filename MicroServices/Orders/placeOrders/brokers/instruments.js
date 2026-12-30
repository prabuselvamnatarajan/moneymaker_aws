import { httpError } from './common.js';

/**
 * Maps our instrument keys (Upstox instrument_key, e.g. `NSE_FO|43919` or
 * `NSE_EQ|INE002A01018`) to another broker's symbol. Market data stays on the
 * admin Upstox feed, so every order arrives with an Upstox key.
 *
 * - Derivatives: the part after `|` is the exchange token, which every broker
 *   shares, so we join on (exchange, exchange_token).
 * - Equities: the part after `|` is the ISIN. Groww lists ISINs; Kite does not,
 *   so for Kite we use the deployment's trading symbol and check it exists.
 *
 * Each broker's list is loaded daily into the Redis hash `instruments:<broker>`
 * (fields `tok:<EXCH>:<token>`, `sym:<EXCH>:<symbol>`, `isin:<EXCH>:<isin>`)
 * and cached per pod.
 */
export const UPSTOX_SEGMENTS = Object.freeze({
    NSE_EQ: { exchange: 'NSE', kind: 'EQ' },
    BSE_EQ: { exchange: 'BSE', kind: 'EQ' },
    NSE_FO: { exchange: 'NSE', kind: 'FO' },
    BSE_FO: { exchange: 'BSE', kind: 'FO' },
    MCX_FO: { exchange: 'MCX', kind: 'FO' },
    NCD_FO: { exchange: 'NSE', kind: 'CD' },
    BCD_FO: { exchange: 'BSE', kind: 'CD' },
});

export function parseInstrumentKey(instrumentKey) {
    const [segment, id] = String(instrumentKey || '').split('|');
    const seg = UPSTOX_SEGMENTS[segment];
    if (!seg || !id) {
        throw httpError(409, `Instrument ${JSON.stringify(instrumentKey)} cannot be traded through an external broker adapter`);
    }
    return { segment, id, ...seg };
}

export function instrumentsKey(broker) {
    return `instruments:${broker}`;
}

/** Minimal CSV line parser with quoted fields (Groww names contain commas). */
export function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (quoted) {
            if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
            else if (ch === '"') quoted = false;
            else cur += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',') { out.push(cur); cur = ''; }
        else cur += ch;
    }
    out.push(cur);
    return out;
}

/** Rows of a CSV text as objects keyed by the header row. */
export function* csvRows(text) {
    const lines = text.split(/\r?\n/);
    const header = parseCsvLine(lines[0] || '').map((h) => h.trim());
    for (let i = 1; i < lines.length; i++) {
        if (!lines[i]) continue;
        const cells = parseCsvLine(lines[i]);
        const row = {};
        header.forEach((h, j) => { row[h] = cells[j]; });
        yield row;
    }
}

/**
 * Build hash fields from instrument rows. `toEntry(row)` returns
 * { exchange, exchangeToken, symbol, isin, value } or null to skip the row.
 */
export function instrumentFields(rows, toEntry) {
    const fields = {};
    let count = 0;
    for (const row of rows) {
        const e = toEntry(row);
        if (!e) continue;
        const value = JSON.stringify(e.value);
        if (e.exchangeToken) fields[`tok:${e.exchange}:${e.exchangeToken}`] = value;
        if (e.symbol) fields[`sym:${e.exchange}:${e.symbol}`] = value;
        if (e.isin && /^IN[A-Z0-9]{10}$/.test(e.isin)) fields[`isin:${e.exchange}:${e.isin}`] = value;
        count++;
    }
    return { fields, count };
}

/** Replace the broker's hash atomically: write a temporary key, then RENAME. */
export async function storeInstrumentFields(client, broker, fields, batchSize = 2000) {
    const key = instrumentsKey(broker);
    const tmp = `${key}:loading`;
    await client.del(tmp);
    const entries = Object.entries(fields);
    for (let i = 0; i < entries.length; i += batchSize) {
        await client.hSet(tmp, Object.fromEntries(entries.slice(i, i + batchSize)));
    }
    if (entries.length === 0) return 0;
    await client.rename(tmp, key);
    await client.set(`${key}:loaded_at`, new Date().toISOString());
    return entries.length;
}

/** Per-pod cached lookups into `instruments:<broker>`. */
export function createInstrumentLookup(getRedisClient, { cacheMs = 6 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
    const cache = new Map();
    return async function lookup(broker, field) {
        const key = `${broker}|${field}`;
        const hit = cache.get(key);
        if (hit && hit.until > now()) return hit.value;
        const client = await getRedisClient();
        const raw = await client.hGet(instrumentsKey(broker), field);
        const value = raw ? JSON.parse(raw) : null;
        if (value) cache.set(key, { value, until: now() + cacheMs });
        return value;
    };
}
