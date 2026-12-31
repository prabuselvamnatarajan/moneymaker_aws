import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { retry, healthResponse, backtestCompletedFlag } from '../src/server.js';

const quiet = { error() {} };

describe('gateway startup', () => {
  it('TC-GW-026: a dependency that is not ready is retried with growing waits, and the reason is shown while waiting', async () => {
    const waits = [];
    const status = { waiting: null };
    const seen = [];
    let calls = 0;
    const v = await retry('kafka-subscribe', async () => {
      calls += 1;
      if (calls < 4) throw new Error('TOPIC_AUTHORIZATION_FAILED');
      return 'ok';
    }, { status, log: quiet, baseMs: 100, maxMs: 300, sleep: async (ms) => { waits.push(ms); seen.push(status.waiting); } });
    assert.equal(v, 'ok');
    assert.deepEqual(waits, [100, 200, 300], 'doubles, capped');
    assert.deepEqual(seen[0], { step: 'kafka-subscribe', error: 'TOPIC_AUTHORIZATION_FAILED', attempt: 1 });
    assert.equal(status.waiting, null, 'cleared once it works');
  });

  it('TC-GW-027: not ready until consuming; the waiting step and its error are in the body', () => {
    const r = healthResponse({ stage: 'kafka-subscribe', consuming: false, waiting: { step: 'kafka-subscribe', error: 'x', attempt: 3 } }, 0);
    assert.equal(r.code, 503);
    assert.equal(r.body.stage, 'kafka-subscribe');
    assert.equal(r.body.waiting.error, 'x');
  });

  it('TC-GW-028: a failing reconcile is reported but does not make a consuming gateway unready', () => {
    const r = healthResponse({ stage: 'consuming', consuming: true, waiting: null, reconcileError: 'BackTestApp /deployments answered 401', lastReconcileAt: null }, 2);
    assert.equal(r.code, 200);
    assert.equal(r.body.reconcile_error, 'BackTestApp /deployments answered 401');
    assert.equal(r.body.sessions, 2);
  });

  it('TC-GW-029: the completion flag carries each symbol\'s own final tick', () => {
    const f = backtestCompletedFlag('r1', { lastLtp: 50, lastTickAt: 9, bySymbol: { NIFTY: { lastLtp: 24000, lastTickAt: 8 }, TCS: { lastLtp: 50, lastTickAt: 9 } } });
    assert.deepEqual(f, { completed: true, run_id: 'r1', last_ltp: 50, last_tick_at: 9, last_by_symbol: { NIFTY: { lastLtp: 24000, lastTickAt: 8 }, TCS: { lastLtp: 50, lastTickAt: 9 } } });
  });
});
