import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { defineStrategy, indicators, SDK_VERSION } from '../index.js';
import { buildSource, checkRegions, defaultRegions, REGION_IDS, lockedSegments } from '../template.js';
import { readFileSync } from 'node:fs';

const close = (a, b) => Math.abs(a - b) < 1e-9;
const hooks = { onInit() {}, onCandleClose() {}, onTick() {}, onOrderUpdate() {} };

describe('SDK runtime', () => {
  it('TC-SDK-001: defineStrategy freezes a full definition and refuses missing hooks', () => {
    const d = defineStrategy({ requirements: { timeframes: ['1m'] }, ...hooks });
    assert.ok(Object.isFrozen(d));
    assert.throws(() => defineStrategy({ requirements: {}, onInit() {} }), /onCandleClose must be a function/);
    assert.throws(() => defineStrategy(null), /needs an object/);
  });

  it('TC-SDK-002: sma, ema, highest and lowest line up with the input', () => {
    const v = [1, 2, 3, 4, 5, 6];
    const s = indicators.sma(v, 3);
    assert.ok(Number.isNaN(s[1]));
    assert.deepEqual(s.slice(2), [2, 3, 4, 5]);
    const e = indicators.ema(v, 3);
    assert.equal(e[2], 2);
    assert.ok(close(e[3], 3) && close(e[5], 5));
    assert.deepEqual(indicators.highest([3, 1, 4, 1, 5], 2).slice(1), [3, 4, 4, 5]);
    assert.deepEqual(indicators.lowest([3, 1, 4, 1, 5], 2).slice(1), [1, 1, 1, 1]);
    assert.throws(() => indicators.sma(v, 0), /period/);
  });

  it('TC-SDK-003: rsi is 100 on a steady rise and atr matches a hand calculation', () => {
    const r = indicators.rsi([1, 2, 3, 4, 5, 6], 3);
    assert.equal(r[3], 100);
    assert.equal(r[5], 100);
    const c = [
      { high: 10, low: 8, close: 9 },
      { high: 11, low: 9, close: 10 },
      { high: 12, low: 9, close: 11 },
    ];
    const a = indicators.atr(c, 2);
    assert.equal(a[1], 2);
    assert.equal(a[2], 2.5);
  });

  it('TC-SDK-004: swing highs and lows find the turning points', () => {
    const highs = [1, 3, 2, 5, 1].map((h) => ({ high: h, low: h - 1 }));
    assert.deepEqual(indicators.swingHighs(highs, 1, 1), [1, 3]);
    assert.deepEqual(indicators.swingLows(highs, 1, 1), [2]);
  });

  it('TC-SDK-005: the type file and the runtime agree on the version and exports', () => {
    const dts = readFileSync(new URL('../index.d.ts', import.meta.url), 'utf8');
    assert.match(dts, new RegExp(`SDK_VERSION: '${SDK_VERSION}'`));
    for (const name of Object.keys(indicators)) assert.match(dts, new RegExp(`\\b${name}\\(`));
    assert.equal(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, SDK_VERSION);
  });
});

describe('template', () => {
  it('TC-SDK-006: buildSource keeps every locked segment and maps region spans exactly', () => {
    const regions = defaultRegions();
    const { source, spans } = buildSource(regions);
    for (const seg of lockedSegments()) assert.ok(source.includes(seg));
    assert.equal(spans.length, REGION_IDS.length);
    for (const span of spans) {
      assert.equal(source.slice(span.start, span.end), regions[span.id]);
      assert.equal(source.split('\n')[span.startLine - 1].length >= 0, true);
    }
    const tick = spans.find((s) => s.id === 'onTick');
    assert.equal(source.split('\n')[tick.startLine - 1], regions.onTick);
  });

  it('TC-SDK-007: checkRegions normalises line endings and refuses bad shapes', () => {
    assert.equal(checkRegions({ onInit: 'a\r\nb\r\n' }).regions.onInit, 'a\nb');
    assert.equal(checkRegions({}).regions.helpers, '');
    assert.match(checkRegions({ locked: 'x' }).error, /unknown regions: locked/);
    assert.match(checkRegions({ onInit: 5 }).error, /must be a string/);
    assert.match(checkRegions({ onInit: 'a\u0000' }).error, /NUL/);
    assert.match(checkRegions([]).error, /must be an object/);
  });
});
