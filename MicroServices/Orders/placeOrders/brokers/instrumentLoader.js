import { csvRows, instrumentFields, storeInstrumentFields, instrumentsKey } from './instruments.js';

/** Daily instrument lists. Kite's dump is generated once a day; Groww's is a static CSV. */
export const INSTRUMENT_SOURCES = Object.freeze({
    zerodha: {
        url: 'https://api.kite.trade/instruments',
        headers: { 'X-Kite-Version': '3' },
        toEntry: (row) => (row.exchange && row.tradingsymbol
            ? {
                exchange: row.exchange,
                exchangeToken: row.exchange_token,
                symbol: row.tradingsymbol,
                value: { tradingsymbol: row.tradingsymbol, exchange: row.exchange, lot_size: Number(row.lot_size) || 1 },
            }
            : null),
    },
    groww: {
        url: 'https://growwapi-assets.groww.in/instruments/instrument.csv',
        headers: {},
        toEntry: (row) => {
            if (!row.exchange || !row.segment || !row.trading_symbol) return null;
            const exchange = `${row.exchange}_${row.segment}`;
            return {
                exchange,
                exchangeToken: row.exchange_token,
                symbol: row.trading_symbol,
                isin: row.isin,
                value: { trading_symbol: row.trading_symbol, exchange: row.exchange, segment: row.segment, lot_size: Number(row.lot_size) || 1 },
            };
        },
    },
});

/** Download one broker's list and swap it into Redis. Returns the instrument count. */
export async function loadInstruments(broker, client, { fetchImpl = fetch, timeoutMs = 60000 } = {}) {
    const source = INSTRUMENT_SOURCES[broker];
    if (!source) throw new Error(`No instrument source for ${broker}`);
    const res = await fetchImpl(source.url, { headers: source.headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`${broker} instrument list download failed: HTTP ${res.status}`);
    const text = await res.text();
    const { fields, count } = instrumentFields(csvRows(text), source.toEntry);
    if (count === 0) throw new Error(`${broker} instrument list was empty; keeping the previous list`);
    await storeInstrumentFields(client, broker, fields);
    return count;
}

export async function instrumentsLoadedAt(client, broker) {
    return client.get(`${instrumentsKey(broker)}:loaded_at`);
}
