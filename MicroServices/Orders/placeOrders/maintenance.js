import { loadInstruments, instrumentsLoadedAt } from './brokers/instrumentLoader.js';
import { istDate } from './liveOrderGate.js';

/**
 * Background work of the order gateway. Every pod runs it; the pieces that
 * must run once take a Redis lock first.
 *
 * - Order tracker tick, every 250 ms (each due order goes to one pod by lease).
 * - Reconciler sweep, every minute (re-queues open orders, resolves stuck ones).
 * - Instrument lists for Zerodha and Groww, daily from 08:15 IST and at startup
 *   if missing (one pod, lock `maint_lock:instruments:<broker>:<date>`).
 * - End-of-day reconciliation at 15:45 IST on weekdays (one pod, once a day).
 */
export const INSTRUMENT_LOAD_AFTER_IST = '08:15';
export const END_OF_DAY_AFTER_IST = '15:45';

/** IST wall clock for `ms`: { date: 'YYYY-MM-DD', time: 'HH:MM', weekday: 0-6 }. */
export function istClock(ms = Date.now()) {
    const d = new Date(ms + 330 * 60 * 1000);
    return { date: istDate(ms), time: d.toISOString().slice(11, 16), weekday: d.getUTCDay() };
}

/** True when the list was loaded before today's load time (or never). */
export function instrumentsDue(loadedAtIso, ms = Date.now()) {
    const now = istClock(ms);
    if (!loadedAtIso) return true;
    const loaded = istClock(Date.parse(loadedAtIso));
    if (now.time < INSTRUMENT_LOAD_AFTER_IST) return false;
    return loaded.date < now.date || (loaded.date === now.date && loaded.time < INSTRUMENT_LOAD_AFTER_IST);
}

export function endOfDayDue(ms = Date.now()) {
    const now = istClock(ms);
    return now.weekday >= 1 && now.weekday <= 5 && now.time >= END_OF_DAY_AFTER_IST;
}

export function startMaintenance({
    getRedisClient, tracker, reconciler, instrumentBrokers = ['zerodha', 'groww'],
    trackerIntervalMs = 250, sweepIntervalMs = 60000, scheduleIntervalMs = 60000,
    now = () => Date.now(), logger = console, loadInstrumentsImpl = loadInstruments,
} = {}) {
    const timers = [];
    let ticking = false;

    async function lock(key, seconds) {
        const client = await getRedisClient();
        return (await client.set(key, String(process.pid), { NX: true, EX: seconds })) === 'OK';
    }

    async function trackerTick() {
        if (ticking) return;
        ticking = true;
        try {
            await tracker.tick();
        } catch (err) {
            logger.error('Order tracker tick failed:', err.message || err);
        } finally {
            ticking = false;
        }
    }

    async function sweep() {
        try {
            await reconciler.sweep();
        } catch (err) {
            logger.error('Order sweep failed:', err.message || err);
        }
    }

    async function scheduled() {
        const client = await getRedisClient().catch(() => null);
        if (!client) return;
        const today = istClock(now()).date;
        for (const broker of instrumentBrokers) {
            try {
                const loadedAt = await instrumentsLoadedAt(client, broker);
                const missing = !loadedAt;
                if (!missing && !instrumentsDue(loadedAt, now())) continue;
                if (!(await lock(`maint_lock:instruments:${broker}:${today}${missing ? ':initial' : ''}`, 600))) continue;
                const count = await loadInstrumentsImpl(broker, client);
                logger.log(`Loaded ${count} ${broker} instruments.`);
            } catch (err) {
                logger.error(`Loading ${broker} instruments failed (orders keep the previous list):`, err.message || err);
            }
        }
        if (endOfDayDue(now())) {
            try {
                if (await lock(`maint_lock:eod:${today}`, 24 * 60 * 60)) {
                    const report = await reconciler.endOfDay(today);
                    logger.log(`End-of-day reconciliation ${today}: ${report.accounts.length} broker account(s) checked.`);
                }
            } catch (err) {
                logger.error('End-of-day reconciliation failed:', err.message || err);
            }
        }
    }

    timers.push(setInterval(trackerTick, trackerIntervalMs));
    timers.push(setInterval(sweep, sweepIntervalMs));
    timers.push(setInterval(scheduled, scheduleIntervalMs));
    scheduled();
    sweep();

    return {
        stop() {
            for (const t of timers) clearInterval(t);
        },
        trackerTick,
        sweep,
        scheduled,
    };
}
