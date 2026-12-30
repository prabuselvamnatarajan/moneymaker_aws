import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { istClock, instrumentsDue, endOfDayDue, startMaintenance } from '../maintenance.js';
import { createFakeRedis } from './fakeRedis.js';

const ist = (s) => Date.parse(`${s}+05:30`);

describe('gateway maintenance schedule', () => {
    it('TC-PO-120: IST clock and the daily instrument load window', () => {
        assert.deepEqual(istClock(ist('2026-12-02T08:15:00')), { date: '2026-12-02', time: '08:15', weekday: 3 });
        assert.equal(instrumentsDue(null, ist('2026-12-02T03:00:00')), true, 'missing list loads at once');
        assert.equal(instrumentsDue(new Date(ist('2026-12-01T08:20:00')).toISOString(), ist('2026-12-02T08:00:00')), false, 'not before 08:15');
        assert.equal(instrumentsDue(new Date(ist('2026-12-01T08:20:00')).toISOString(), ist('2026-12-02T08:16:00')), true);
        assert.equal(instrumentsDue(new Date(ist('2026-12-02T07:00:00')).toISOString(), ist('2026-12-02T09:00:00')), true, 'loaded before today\'s window');
        assert.equal(instrumentsDue(new Date(ist('2026-12-02T08:16:00')).toISOString(), ist('2026-12-02T12:00:00')), false);
    });

    it('TC-PO-121: end-of-day runs after 15:45 IST on weekdays only', () => {
        assert.equal(endOfDayDue(ist('2026-12-02T15:44:00')), false);
        assert.equal(endOfDayDue(ist('2026-12-02T15:46:00')), true);
        assert.equal(endOfDayDue(ist('2026-12-05T16:00:00')), false, 'Saturday');
    });

    it('TC-PO-122: only one pod loads instruments and runs end-of-day', async () => {
        const redis = createFakeRedis();
        const loads = [];
        const eods = [];
        const t = ist('2026-12-02T16:00:00');
        const pods = Array.from({ length: 3 }, () => startMaintenance({
            getRedisClient: async () => redis,
            tracker: { tick: async () => 0 },
            reconciler: { sweep: async () => ({}), endOfDay: async (d) => { eods.push(d); return { accounts: [] }; } },
            now: () => t,
            logger: { log() {}, error() {} },
            loadInstrumentsImpl: async (broker) => { loads.push(broker); return 1; },
            trackerIntervalMs: 1e6, sweepIntervalMs: 1e6, scheduleIntervalMs: 1e6,
        }));
        await new Promise((r) => setTimeout(r, 20));
        pods.forEach((p) => p.stop());
        assert.deepEqual(loads.sort(), ['groww', 'zerodha']);
        assert.deepEqual(eods, ['2026-12-02']);
    });
});
