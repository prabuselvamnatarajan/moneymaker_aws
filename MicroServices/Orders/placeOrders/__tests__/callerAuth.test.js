import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCallerAuth, parseCallerTokens } from '../callerAuth.js';

const TOKEN = 'strategies-token-0123456789';
const auth = createCallerAuth({ tokens: `strategies:${TOKEN},gateway:gateway-token-0123456789` });
const headers = (name, token) => ({ 'x-service-name': name, 'x-service-token': token });

describe('placeorder caller authentication', () => {
    it('TC-SEC-001: a request without a service token is refused with 401', () => {
        assert.deepEqual(auth({}), { ok: false, status: 401, message: 'Unauthorised: a valid service name and token are required' });
    });

    it('TC-SEC-003: a wrong, truncated or other caller\'s token is refused', () => {
        assert.equal(auth(headers('strategies', 'wrong-token-0123456789')).ok, false);
        assert.equal(auth(headers('strategies', TOKEN.slice(0, -1))).ok, false);
        assert.equal(auth(headers('gateway', TOKEN)).ok, false);
        assert.equal(auth(headers('nobody', TOKEN)).ok, false);
    });

    it('TC-SEC-007: a known caller with its own token is accepted', () => {
        assert.deepEqual(auth(headers('strategies', TOKEN)), { ok: true, caller: 'strategies' });
    });

    it('TC-SEC-008: with no callers configured every request is refused (fail closed)', () => {
        const closed = createCallerAuth({ tokens: '' });
        assert.equal(closed(headers('strategies', TOKEN)).status, 503);
    });

    it('TC-SEC-009: short tokens and bad names are rejected at startup', () => {
        assert.throws(() => parseCallerTokens('strategies:short'), /at least 16/);
        assert.throws(() => parseCallerTokens('Bad Name:0123456789abcdefgh'), /invalid caller name/);
        assert.throws(() => parseCallerTokens('0123456789abcdefgh'), /invalid caller name/);
    });
});

describe('placeorder HTTP endpoint refuses unauthenticated calls', () => {
    let server;
    let base;
    before(async () => {
        process.env.PLACEORDER_CALLER_TOKENS = `strategies:${TOKEN}`;
        const { default: app } = await import('../server.js');
        await new Promise((resolve) => { server = app.listen(0, resolve); });
        base = `http://127.0.0.1:${server.address().port}/`;
    });
    after(() => new Promise((resolve) => server.close(resolve)));

    const order = {
        instrument_token: 'NSE_EQ|INE002A01018', price: 100, quantity: 1, transaction_type: 'BUY',
        order_type: 'MARKET', client_order_id: 'dep1_SYM_BUY_1_1',
        strategy_details: { user_id: 'victim', account_id: 'acc', deployment_id: 'dep1', symbol: 'SYM', strategy_mode: 'LIVE' },
    };

    it('TC-SEC-010: POST without headers gets 401 and is not retry-safe', async () => {
        const res = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(order) });
        assert.equal(res.status, 401);
        assert.equal(res.headers.get('x-order-retry-safe'), 'false');
    });

    it('TC-SEC-011: POST with a wrong token gets 401', async () => {
        const res = await fetch(base, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Service-Name': 'strategies', 'X-Service-Token': 'not-the-token-000000' },
            body: JSON.stringify(order),
        });
        assert.equal(res.status, 401);
    });

    it('TC-SEC-039: an authenticated call whose body is not a JSON object gets 400, not a crash', async () => {
        const headers = { 'X-Service-Name': 'strategies', 'X-Service-Token': TOKEN };
        const noBody = await fetch(base, { method: 'POST', headers });
        assert.equal(noBody.status, 400);
        const list = await fetch(base, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '[]' });
        assert.equal(list.status, 400);
        assert.equal(list.headers.get('x-order-retry-safe'), 'false');
    });
});
