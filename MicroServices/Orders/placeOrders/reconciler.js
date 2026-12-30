import { FINAL_STATES, LIVE_ORDER_STATES, istDate } from './liveOrderGate.js';

/**
 * Two checks that keep the ledger and each broker in step.
 *
 * sweep(), every minute: every open order is tracked. An order stuck in
 * SUBMITTING for over a minute (its pod died mid-call) becomes UNKNOWN, so the
 * tracker looks it up by reference instead of it hanging forever.
 *
 * endOfDay(), once after the close: for every broker account that traded today,
 * compare the broker's order book with our records.
 * - our order, broker agrees: fine
 * - our order, filled quantity differs or the broker has no such order: mismatch
 * - broker order without our reference (placed in the broker's own app): flagged, not booked
 * Accounts with a mismatch get new entries frozen. The report is kept in Redis
 * for 7 days at `broker_reconciliation:<date>`.
 */
export const STALE_SUBMITTING_MS = 60000;

export function compareDay(ourRecords, brokerOrders) {
    const byRef = new Map();
    for (const o of brokerOrders) {
        if (!o.broker_ref) continue;
        if (!byRef.has(o.broker_ref)) byRef.set(o.broker_ref, []);
        byRef.get(o.broker_ref).push(o);
    }
    const ours = new Set(ourRecords.map((r) => r.broker_ref));
    const mismatches = [];
    for (const rec of ourRecords) {
        const slices = byRef.get(rec.broker_ref) || [];
        const filled = slices.reduce((s, o) => s + o.filled_quantity, 0);
        if (slices.length === 0) {
            if (rec.state !== LIVE_ORDER_STATES.NOT_PLACED && rec.broker_order_ids && rec.broker_order_ids.length) {
                mismatches.push({ client_order_id: rec.client_order_id, account_id: rec.account_id, problem: 'broker has no order with our reference', ours: rec.state });
            }
            continue;
        }
        if (rec.state === LIVE_ORDER_STATES.NOT_PLACED) {
            mismatches.push({ client_order_id: rec.client_order_id, account_id: rec.account_id, problem: 'broker holds an order we treated as never placed', broker_filled: filled });
        } else if (!FINAL_STATES.has(rec.state)) {
            mismatches.push({ client_order_id: rec.client_order_id, account_id: rec.account_id, problem: `still ${rec.state} after the close`, broker_filled: filled });
        } else if ((rec.filled_quantity || 0) !== filled) {
            mismatches.push({ client_order_id: rec.client_order_id, account_id: rec.account_id, problem: 'filled quantity differs', ours: rec.filled_quantity || 0, broker_filled: filled });
        }
    }
    const external = brokerOrders
        .filter((o) => !o.broker_ref || !ours.has(o.broker_ref))
        .map((o) => ({ broker_order_id: o.broker_order_id, broker_ref: o.broker_ref, status: o.status, filled_quantity: o.filled_quantity }));
    return { mismatches, external };
}

export function createReconciler({ getRedisClient, gate, tracker, registry, freeze, now = () => Date.now(), logger = console }) {
    async function sweep() {
        const ids = await gate.listOpen();
        let requeued = 0;
        for (const id of ids) {
            const rec = await gate.get(id);
            if (!rec) {
                await gate.release(id);
                continue;
            }
            if (FINAL_STATES.has(rec.state)) continue;
            const age = now() - Date.parse(rec.submitted_at || 0);
            if (rec.state === LIVE_ORDER_STATES.SUBMITTING && age > STALE_SUBMITTING_MS) {
                await gate.save(id, { ...rec, state: LIVE_ORDER_STATES.UNKNOWN });
                logger.error(`Order ${id} was left SUBMITTING for ${Math.round(age / 1000)} s; resolving it by broker reference.`);
            } else if (rec.state === LIVE_ORDER_STATES.SUBMITTING) {
                continue;
            }
            if (!(await tracker.isTracked(id))) {
                await tracker.schedule(id, 0);
                requeued++;
            }
        }
        return { open: ids.length, requeued };
    }

    async function endOfDay(date = istDate(now())) {
        const ids = await gate.listDay(date);
        const records = (await Promise.all(ids.map((id) => gate.get(id)))).filter(Boolean);
        const groups = new Map();
        for (const rec of records) {
            const k = `${rec.broker}|${rec.user_id}`;
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(rec);
        }
        const report = { date, generated_at: new Date(now()).toISOString(), accounts: [] };
        for (const [k, recs] of groups) {
            const [broker, userId] = k.split('|');
            const entry = { broker, user_id: userId, orders: recs.length, mismatches: [], external: [], error: null };
            try {
                const adapter = registry.get(broker);
                const session = await adapter.getSession(userId);
                const brokerOrders = await adapter.listOrdersToday(session);
                Object.assign(entry, compareDay(recs, brokerOrders));
            } catch (err) {
                entry.error = err.message || String(err);
            }
            for (const m of entry.mismatches) {
                await freeze.freeze(m.account_id, `end-of-day reconciliation ${date}: ${m.problem} (order ${m.client_order_id})`);
            }
            if (entry.mismatches.length || entry.external.length || entry.error) {
                logger.error(`Reconciliation ${date} ${broker} user ${userId}: ${entry.mismatches.length} mismatch(es), ${entry.external.length} order(s) placed outside the platform${entry.error ? `, error: ${entry.error}` : ''}`);
            }
            report.accounts.push(entry);
        }
        const client = await getRedisClient();
        await client.set(`broker_reconciliation:${date}`, JSON.stringify(report), { EX: 7 * 24 * 60 * 60 });
        return report;
    }

    return { sweep, endOfDay };
}
