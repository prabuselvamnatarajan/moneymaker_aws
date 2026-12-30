// @moneymaker/strategy-sdk runtime. Loaded into the strategy sandbox, so it
// must stay pure: no imports, no I/O, no globals beyond plain ECMAScript.

export const SDK_VERSION = '1.0.0';

const HOOKS = ['onInit', 'onCandleClose', 'onTick', 'onOrderUpdate'];

export function defineStrategy(definition) {
  if (!definition || typeof definition !== 'object') {
    throw new TypeError('defineStrategy needs an object');
  }
  for (const hook of HOOKS) {
    if (typeof definition[hook] !== 'function') {
      throw new TypeError(`defineStrategy: ${hook} must be a function`);
    }
  }
  return Object.freeze({ ...definition });
}

function checkPeriod(period) {
  if (!Number.isInteger(period) || period < 1) {
    throw new RangeError('period must be a whole number of at least 1');
  }
}

function filled(length) {
  return new Array(length).fill(NaN);
}

function sma(values, period) {
  checkPeriod(period);
  const out = filled(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function ema(values, period) {
  checkPeriod(period);
  const out = filled(values.length);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = 0;
  for (let i = 0; i < period; i += 1) prev += values[i];
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i += 1) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

// Wilder's RSI.
function rsi(values, period) {
  checkPeriod(period);
  const out = filled(values.length);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= period;
  loss /= period;
  const value = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[period] = value();
  for (let i = period + 1; i < values.length; i += 1) {
    const d = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = value();
  }
  return out;
}

// Wilder's ATR.
function atr(candles, period) {
  checkPeriod(period);
  const out = filled(candles.length);
  if (candles.length < period) return out;
  const tr = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const pc = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
  });
  let prev = 0;
  for (let i = 0; i < period; i += 1) prev += tr[i];
  prev /= period;
  out[period - 1] = prev;
  for (let i = period; i < candles.length; i += 1) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

function windowed(values, period, pick) {
  checkPeriod(period);
  const out = filled(values.length);
  for (let i = period - 1; i < values.length; i += 1) {
    let best = values[i];
    for (let j = i - period + 1; j < i; j += 1) best = pick(best, values[j]);
    out[i] = best;
  }
  return out;
}

function swings(candles, left, right, field, beats) {
  if (!Number.isInteger(left) || !Number.isInteger(right) || left < 1 || right < 1) {
    throw new RangeError('left and right must be whole numbers of at least 1');
  }
  const out = [];
  for (let i = left; i < candles.length - right; i += 1) {
    const v = candles[i][field];
    let ok = true;
    for (let j = i - left; j <= i + right && ok; j += 1) {
      if (j !== i && !beats(v, candles[j][field])) ok = false;
    }
    if (ok) out.push(i);
  }
  return out;
}

export const indicators = Object.freeze({
  sma,
  ema,
  rsi,
  atr,
  highest: (values, period) => windowed(values, period, Math.max),
  lowest: (values, period) => windowed(values, period, Math.min),
  swingHighs: (candles, left, right) => swings(candles, left, right, 'high', (a, b) => a > b),
  swingLows: (candles, left, right) => swings(candles, left, right, 'low', (a, b) => a < b),
  closes: (candles) => candles.map((c) => c.close),
});
