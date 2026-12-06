import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createZerodhaAdapter, buildKiteOrderFields, resolveKiteInstrument, normalizeKiteOrder } from '../brokers/zerodha.js';
import { createGrowwAdapter, buildGrowwOrderBody, resolveGrowwInstrument, normalizeGrowwOrder } from '../brokers/groww.js';
import { normalizeUpstoxOrder, createUpstoxAdapter } from '../brokers/upstox.js';
import { combineSlices, deriveStatus } from '../brokers/common.js';
import { createBrokerRegistry } from '../brokers/registry.js';
import { createSessionStore } from '../brokers/sessions.js';
import { parseCsvLine, csvRows, instrumentFields, createInstrumentLookup } from '../brokers/instruments.js';
import { INSTRUMENT_SOURCES } from '../brokers/instrumentLoader.js';
import { createFakeRedis } from './fakeRedis.js';

const REF = 'ABCDEFGHIJKLMNOP';
const order = {
    transaction_type: 'BUY', order_type: 'MARKET', quantity: 75, product: 'D', validity: 'DAY', price: 0,
    instrument_token: 'NSE_FO|43919', strategy_details: { symbol: 'RELIANCE' },
};
const table = (entries) => async (broker, field) => entries[`${broker}|${field}`] || null;

describe('Zerodha (Kite Connect v3) adapter', () => {
    const lookup = table({
        'zerodha|tok:NFO:43919': { tradingsymbol: 'NIFTY24DEC24000CE', exchange: 'NFO' },
        'zerodha|sym:NSE:RELIANCE': { tradingsymbol: 'RELIANCE', exchange: 'NSE' },
    });

    it('TC-PO-070: maps derivatives by exchange token and equities by the deployment symbol', async () => {
        assert.deepEqual(await resolveKiteInstrument(order, lookup), { exchange: 'NFO', tradingsymbol: 'NIFTY24DEC24000CE', kind: 'FO' });
        assert.deepEqual(await resolveKiteInstrument({ ...order, instrument_token: 'NSE_EQ|INE002A01018' }, lookup), { exchange: 'NSE', tradingsymbol: 'RELIANCE', kind: 'EQ' });
        await assert.rejects(resolveKiteInstrument({ ...order, instrument_token: 'NSE_FO|1' }, lookup), (e) => e.statusCode === 409);
        await assert.rejects(resolveKiteInstrument({ ...order, instrument_token: 'garbage' }, lookup), (e) => e.statusCode === 409);
    });

    it('TC-PO-071: MARKET orders carry market_protection=-1 and the broker reference as tag', () => {
        const f = buildKiteOrderFields(order, { exchange: 'NFO', tradingsymbol: 'X', kind: 'FO' }, { brokerRef: REF });
        assert.deepEqual(f, {
            tradingsymbol: 'X', exchange: 'NFO', transaction_type: 'BUY', order_type: 'MARKET', quantity: '75',
            product: 'NRML', validity: 'DAY', market_protection: '-1', tag: REF,
        });
        assert.ok(REF.length <= 20, 'Kite tags are at most 20 characters');
    });

    it('TC-PO-072: products map D->CNC/NRML, I->MIS; every order is MARKET with market protection', () => {
        const eq = { exchange: 'NSE', tradingsymbol: 'RELIANCE', kind: 'EQ' };
        assert.equal(buildKiteOrderFields(order, eq).product, 'CNC');
        assert.equal(buildKiteOrderFields({ ...order, product: 'I' }, eq).product, 'MIS');
        assert.throws(() => buildKiteOrderFields({ ...order, product: 'MTF' }, { ...eq, kind: 'FO' }), (e) => e.statusCode === 400);
        const f = buildKiteOrderFields({ ...order, price: 101, trigger_price: 100 }, eq);
        assert.equal('price' in f, false);
        assert.equal('trigger_price' in f, false);
        assert.equal(f.market_protection, '-1');
        for (const order_type of ['LIMIT', 'SL', 'SL-M']) {
            assert.throws(() => buildKiteOrderFields({ ...order, order_type, price: 101, trigger_price: 100 }, eq), (e) => e.statusCode === 400 && /Only MARKET/.test(e.message));
        }
        assert.throws(() => buildKiteOrderFields({ ...order, validity: 'IOC' }, { exchange: 'MCX', tradingsymbol: 'G', kind: 'FO' }), (e) => e.statusCode === 400);
    });

    it('TC-PO-073: Kite statuses normalise; COMPLETE with full fill is FILLED', () => {
        const o = normalizeKiteOrder({ order_id: '1', status: 'COMPLETE', quantity: 75, filled_quantity: 75, average_price: 101.5, tag: REF });
        assert.equal(o.status, 'FILLED');
        assert.equal(o.broker_ref, REF);
        assert.equal(normalizeKiteOrder({ order_id: '1', status: 'CANCELLED', quantity: 75, filled_quantity: 25 }).status, 'CANCELLED');
        assert.equal(normalizeKiteOrder({ order_id: '1', status: 'OPEN', quantity: 75, filled_quantity: 25 }).status, 'PARTIALLY_FILLED');
        assert.equal(normalizeKiteOrder({ order_id: '1', status: 'TRIGGER PENDING', quantity: 75, filled_quantity: 0 }).status, 'OPEN');
    });

    it('TC-PO-074: places with a form body and Kite headers; reads the last history entry', async () => {
        const seen = [];
        const fetchImpl = async (url, init) => {
            seen.push({ url, init });
            if (url.endsWith('/orders/regular')) return { status: 200, json: async () => ({ status: 'success', data: { order_id: '2501' } }) };
            return { status: 200, json: async () => ({ status: 'success', data: [{ order_id: '2501', status: 'OPEN', quantity: 75, filled_quantity: 0 }, { order_id: '2501', status: 'COMPLETE', quantity: 75, filled_quantity: 75, average_price: 10 }] }) };
        };
        const adapter = createZerodhaAdapter({ sessions: {}, lookupInstrument: lookup, fetchImpl });
        const session = { api_key: 'k', access_token: 'a' };
        const res = await adapter.placeOrder(session, { tradingsymbol: 'X', quantity: '75', tag: REF });
        assert.deepEqual(res.broker_order_ids, ['2501']);
        assert.equal(seen[0].init.headers.Authorization, 'token k:a');
        assert.equal(seen[0].init.headers['X-Kite-Version'], '3');
        assert.match(seen[0].init.body, /tag=ABCDEFGHIJKLMNOP/);
        const o = await adapter.getOrder(session, ['2501']);
        assert.equal(o.status, 'FILLED');
        assert.equal(o.average_price, 10);
    });

    it('TC-PO-075: a Kite 4xx is a rejection, a 5xx an unknown outcome', async () => {
        const adapter = (status) => createZerodhaAdapter({ fetchImpl: async () => ({ status, json: async () => ({ status: 'error', error_type: 'InputException', message: 'bad' }) }) });
        await assert.rejects(adapter(400).placeOrder({ api_key: 'k', access_token: 'a' }, {}), (e) => e.brokerOutcome === 'REJECTED' && /InputException/.test(e.message));
        await assert.rejects(adapter(503).placeOrder({ api_key: 'k', access_token: 'a' }, {}), (e) => e.brokerOutcome === 'UNKNOWN');
    });
});

describe('Groww adapter', () => {
    const lookup = table({
        'groww|tok:NSE_FNO:43919': { trading_symbol: 'NIFTY24DEC24000CE' },
        'groww|isin:NSE_CASH:INE002A01018': { trading_symbol: 'RELIANCE' },
    });

    it('TC-PO-076: maps F&O by token and equities by ISIN; refuses MCX', async () => {
        assert.deepEqual(await resolveGrowwInstrument(order, lookup), { exchange: 'NSE', segment: 'FNO', trading_symbol: 'NIFTY24DEC24000CE', kind: 'FO' });
        assert.deepEqual(await resolveGrowwInstrument({ ...order, instrument_token: 'NSE_EQ|INE002A01018' }, lookup), { exchange: 'NSE', segment: 'CASH', trading_symbol: 'RELIANCE', kind: 'EQ' });
        await assert.rejects(resolveGrowwInstrument({ ...order, instrument_token: 'MCX_FO|1' }, lookup), (e) => e.statusCode === 409);
    });

    it('TC-PO-077: the body carries order_reference_id, MARKET only, DAY only, no MTF', () => {
        const ins = { exchange: 'NSE', segment: 'CASH', trading_symbol: 'RELIANCE', kind: 'EQ' };
        const b = buildGrowwOrderBody({ ...order, price: 99, trigger_price: 99 }, ins, { brokerRef: REF });
        assert.equal(b.order_type, 'MARKET');
        assert.equal(b.order_reference_id, REF);
        assert.equal(b.product, 'CNC');
        assert.equal('price' in b, false);
        assert.equal('trigger_price' in b, false);
        assert.throws(() => buildGrowwOrderBody({ ...order, order_type: 'SL-M', trigger_price: 99 }, ins, { brokerRef: REF }), (e) => e.statusCode === 400);
        assert.throws(() => buildGrowwOrderBody({ ...order, validity: 'IOC' }, ins, { brokerRef: REF }), (e) => e.statusCode === 400);
        assert.throws(() => buildGrowwOrderBody({ ...order, product: 'MTF' }, ins, { brokerRef: REF }), (e) => e.statusCode === 400);
        assert.throws(() => buildGrowwOrderBody(order, ins, {}), (e) => e.statusCode === 400);
    });

    it('TC-PO-078: Groww statuses normalise', () => {
        assert.equal(normalizeGrowwOrder({ groww_order_id: 'G1', order_status: 'EXECUTED', quantity: 5, filled_quantity: 5, average_fill_price: 10 }).status, 'FILLED');
        assert.equal(normalizeGrowwOrder({ groww_order_id: 'G1', order_status: 'FAILED', quantity: 5, filled_quantity: 0 }).status, 'REJECTED');
        assert.equal(normalizeGrowwOrder({ groww_order_id: 'G1', order_status: 'ACKED', quantity: 5, filled_quantity: 2 }).status, 'PARTIALLY_FILLED');
        assert.equal(normalizeGrowwOrder({ groww_order_id: 'G1', order_status: 'APPROVED', quantity: 5, filled_quantity: 0 }).status, 'OPEN');
    });

    it('TC-PO-079: a duplicate reference (GA007) is an unknown outcome, never a rejection', async () => {
        const adapter = createGrowwAdapter({ fetchImpl: async () => ({ status: 400, json: async () => ({ status: 'FAILURE', error: { code: 'GA007', message: 'Duplicate order reference id' } }) }) });
        await assert.rejects(adapter.placeOrder({ access_token: 'a' }, { order_reference_id: REF }), (e) => e.brokerOutcome === 'UNKNOWN');
    });

    it('TC-PO-080: finds an order by reference in its segment; a 404 means not placed', async () => {
        const seen = [];
        const fetchImpl = async (url) => {
            seen.push(url);
            if (url.includes('/order/status/reference/')) return { status: 200, json: async () => ({ status: 'SUCCESS', payload: { groww_order_id: 'G9' } }) };
            return { status: 200, json: async () => ({ status: 'SUCCESS', payload: { groww_order_id: 'G9', order_status: 'COMPLETED', quantity: 75, filled_quantity: 75, average_fill_price: 12, order_reference_id: REF } }) };
        };
        const adapter = createGrowwAdapter({ fetchImpl });
        const o = await adapter.findOrderByRef({ access_token: 'a' }, REF, { segment: 'FNO' });
        assert.equal(o.status, 'FILLED');
        assert.deepEqual(o.broker_order_ids, ['G9']);
        assert.ok(seen.every((u) => u.includes('segment=FNO')));
        const missing = createGrowwAdapter({ fetchImpl: async () => ({ status: 404, json: async () => ({ status: 'FAILURE', error: { code: 'GA004' } }) }) });
        assert.equal(await missing.findOrderByRef({ access_token: 'a' }, REF, {}), null);
    });
});

describe('shared adapter pieces', () => {
    it('TC-PO-081: sliced orders combine into one view; partial cancels keep their fills', () => {
        const a = normalizeUpstoxOrder({ order_id: '1', status: 'complete', quantity: 50, filled_quantity: 50, average_price: 10, tag: REF });
        const b = normalizeUpstoxOrder({ order_id: '2', status: 'cancelled', quantity: 25, filled_quantity: 5, average_price: 11, tag: REF });
        const c = combineSlices([a, b]);
        assert.equal(c.status, 'CANCELLED');
        assert.equal(c.quantity, 75);
        assert.equal(c.filled_quantity, 55);
        assert.ok(Math.abs(c.average_price - (500 + 55) / 55) < 1e-9);
        assert.equal(combineSlices([]), null);
        assert.equal(deriveStatus({ terminal: null, quantity: 10, filled: 10 }), 'FILLED');
    });

    it('TC-PO-082: Upstox order book accepts a bare array or { data: [...] }', async () => {
        for (const payload of [[{ order_id: '1', tag: REF, status: 'open', quantity: 1, filled_quantity: 0 }], { status: 'success', data: [{ order_id: '1', tag: REF, status: 'open', quantity: 1, filled_quantity: 0 }] }]) {
            const adapter = createUpstoxAdapter({ fetchImpl: async () => ({ status: 200, json: async () => payload }) });
            const found = await adapter.findOrderByRef({ access_token: 't' }, REF);
            assert.deepEqual(found.broker_order_ids, ['1']);
        }
    });

    it('TC-PO-083: the registry refuses an unknown broker with 409', () => {
        const r = createBrokerRegistry([{ id: 'upstox' }]);
        assert.deepEqual(r.ids(), ['upstox']);
        assert.throws(() => r.get('zerodha'), (e) => e.statusCode === 409);
    });

    it('TC-PO-084: sessions come from Redis, are cached, and expired ones are refused (401)', async () => {
        const redis = createFakeRedis();
        let t = Date.parse('2026-12-02T04:00:00Z');
        const store = createSessionStore(async () => redis, { now: () => t });
        await assert.rejects(store.get('zerodha', 'u1'), (e) => e.statusCode === 401);
        await redis.set('broker_session:zerodha:u1', JSON.stringify({ access_token: 'a', api_key: 'k', expires_at: '2026-12-03T00:30:00Z' }));
        assert.equal((await store.get('zerodha', 'u1')).access_token, 'a');
        redis.data.delete('broker_session:zerodha:u1');
        assert.equal((await store.get('zerodha', 'u1')).access_token, 'a', 'served from the cache');
        store.invalidate('zerodha', 'u1');
        await assert.rejects(store.get('zerodha', 'u1'), (e) => e.statusCode === 401);
        await redis.set('broker_session:zerodha:u1', JSON.stringify({ access_token: 'a', expires_at: '2026-12-02T00:30:00Z' }));
        await assert.rejects(store.get('zerodha', 'u1'), (e) => e.statusCode === 401 && /expired/.test(e.message));
        t += 1;
    });

    it('TC-PO-085: instrument CSVs parse (quoted commas) into lookup fields', async () => {
        assert.deepEqual(parseCsvLine('a,"b, c",d'), ['a', 'b, c', 'd']);
        const kite = 'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange\n'
            + '1,43919,NIFTY24DEC24000CE,"NIFTY",0,2024-12-26,24000,0.05,75,CE,NFO-OPT,NFO\n'
            + '2,2885,RELIANCE,"RELIANCE INDUSTRIES",0,,0,0.05,1,EQ,NSE,NSE\n';
        const { fields, count } = instrumentFields(csvRows(kite), INSTRUMENT_SOURCES.zerodha.toEntry);
        assert.equal(count, 2);
        assert.equal(JSON.parse(fields['tok:NFO:43919']).tradingsymbol, 'NIFTY24DEC24000CE');
        assert.equal(JSON.parse(fields['sym:NSE:RELIANCE']).lot_size, 1);
        const groww = 'exchange,exchange_token,trading_symbol,groww_symbol,name,instrument_type,segment,series,isin,lot_size\n'
            + 'NSE,2885,RELIANCE,NSE-RELIANCE,"Reliance, Ind",EQ,CASH,EQ,INE002A01018,1\n';
        const g = instrumentFields(csvRows(groww), INSTRUMENT_SOURCES.groww.toEntry);
        assert.equal(JSON.parse(g.fields['isin:NSE_CASH:INE002A01018']).trading_symbol, 'RELIANCE');

        const redis = createFakeRedis();
        await redis.hSet('instruments:zerodha', fields);
        const lookup = createInstrumentLookup(async () => redis);
        assert.equal((await lookup('zerodha', 'tok:NFO:43919')).tradingsymbol, 'NIFTY24DEC24000CE');
        assert.equal(await lookup('zerodha', 'tok:NFO:1'), null);
    });
});
