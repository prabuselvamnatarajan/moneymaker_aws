import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRunnerServer } from '../src/server.js';
import { candle, initEvent, sha, strategyJs } from './helpers.js';

const TOKEN = 'r'.repeat(40);
const DEP = 'a'.repeat(24);
let server;
let base;

before(async () => {
  ({ server } = createRunnerServer({ RUNNER_TOKEN: TOKEN, DEPLOYMENT_ID: DEP, CALLBACK_MS: '50' }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, 'x-deployment-id': DEP, ...headers },
  body: JSON.stringify(body),
});

describe('runner HTTP', () => {
  it('TC-RUN-030: refuses missing config at start', () => {
    assert.throws(() => createRunnerServer({ RUNNER_TOKEN: 'short', DEPLOYMENT_ID: DEP }), /RUNNER_TOKEN/);
    assert.throws(() => createRunnerServer({ RUNNER_TOKEN: TOKEN, DEPLOYMENT_ID: 'x' }), /DEPLOYMENT_ID/);
  });

  it('TC-RUN-031: wrong token or another deployment id is refused (NFR-S6)', async () => {
    assert.equal((await call('/load', {}, { authorization: 'Bearer nope' })).status, 403);
    assert.equal((await call('/load', {}, { 'x-deployment-id': 'b'.repeat(24) })).status, 403);
    assert.equal((await call('/event', {}, { authorization: '' })).status, 403);
  });

  it('TC-RUN-032: load once, then run events; a fatal error ends the runner', async () => {
    assert.equal((await call('/event', { event: { kind: 'tick' } })).status, 409);
    const js = strategyJs({ onCandleClose: "if (event.candle.close === 999) { while (true) {} } ctx.state.n = (ctx.state.n || 0) + 1;" });
    assert.equal((await call('/load', { compiled_js: js, compiled_hash: sha(js) })).status, 200);
    assert.equal((await call('/load', { compiled_js: js, compiled_hash: sha(js) })).status, 409);
    const init = await (await call('/event', { event: initEvent(), state: {} })).json();
    assert.equal(init.error, null);
    const ok = await (await call('/event', { event: { kind: 'candle', seq: 1, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1) }, state: {} })).json();
    assert.equal(ok.state.n, 1);
    const dead = await (await call('/event', { event: { kind: 'candle', seq: 2, ts: 1, view: {}, symbol: 'NIFTY', timeframe: '5m', candle: candle(1, 999) }, state: ok.state })).json();
    assert.equal(dead.fatal, true);
    assert.equal(dead.reason, 'timeout');
    assert.equal((await call('/event', { event: { kind: 'candle' }, state: {} })).status, 410);
    assert.equal((await fetch(`${base}/healthz`)).status, 503);
  });

  it('TC-RUN-033: other paths and methods are 404', async () => {
    assert.equal((await fetch(`${base}/anything`)).status, 404);
    assert.equal((await fetch(`${base}/event`)).status, 404);
  });
});
