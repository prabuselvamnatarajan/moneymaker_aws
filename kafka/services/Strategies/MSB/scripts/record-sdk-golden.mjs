// Records the orders the built-in MSB or msb_pts service places over a fixed
// candle series, for the SDK parity tests (TC-PORT-002/003 in
// BackTest/BackTestApp/src/services/__tests__/builtinSdkStrategies.test.js).
//
// From kafka/services/Strategies/MSB:
//   NODE_ENV=test node --import ./__tests__/register-loader.mjs scripts/record-sdk-golden.mjs msb > golden-msb.json
// From kafka/services/Strategies/msb_pts (copy this file there first):
//   NODE_ENV=test node --import ./__tests__/register-loader.mjs scripts/record-sdk-golden.mjs msb_pts > golden-msb_pts.json
import { store, resetStore } from '../__tests__/mocks/account_utils.js';

const which = process.argv[2] || 'msb';
const mod = await import('../MSB.js');
const Klass = which === 'msb' ? mod.MsbStrategy : mod.MsbPtsStrategy;
if (!Klass) throw new Error(`no strategy class for ${which} in this package`);
process.env.PLACEORDER_API = 'http://localhost/placeorder';
process.env.NODE_ENV = 'test';

let seed = 20261230;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const candles = [];
let price = 1000;
for (let i = 0; i < 400; i++) {
  const open = price;
  const close = Math.round((open + (rnd() - 0.5) * 20) * 100) / 100;
  const high = Math.round((Math.max(open, close) + rnd() * 6) * 100) / 100;
  const low = Math.round((Math.min(open, close) - rnd() * 6) * 100) / 100;
  candles.push({ ts: 1798000000000 + i * 300000, open, high, low, close, volume: 100 });
  price = close;
}

resetStore({ balance: 100000, bought: {} });
const strategy = new Klass();
const details = {
  deployment_id: 'dep-golden', account_id: 'acc-1', instrument_token: 'NIFTY', use_full_amount: false,
  quantity: 1, isTest: true, target_type: 'POINTS', target_pts: 15, sl_pts: 10,
};
let state = null;
const orders = [];
for (let i = 0; i < candles.length; i++) {
  const c = candles[i];
  const before = store.orders.length;
  state = await strategy.executeStrategy(
    state,
    { high: c.high, low: c.low, ltp: c.close, timestamp: new Date(c.ts).toISOString(), isClosed: true },
    'NIFTY',
    { ...details },
  );
  for (const o of store.orders.slice(before)) orders.push({ i, side: o.transaction_type, quantity: o.quantity });
}
console.log(JSON.stringify({ candles, orders }));
