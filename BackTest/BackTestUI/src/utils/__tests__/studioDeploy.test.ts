import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { addSymbol, canAddSymbol, checkDeploy, defaultParams, maxSymbols, paramError, removeSymbol } from '../studioDeploy.ts';

const sym = (n: number) => ({ user_symbol_id: `s${n}`, ticker: `T${n}` });

describe('Studio deploy form', () => {
  it('TC-UI-STR-005: symbols stop at the smaller of the strategy max and the platform limit', () => {
    let picked = [] as ReturnType<typeof addSymbol>;
    for (let i = 1; i <= 7; i += 1) picked = addSymbol(picked, sym(i), { min: 1, max: 10 });
    assert.equal(picked.length, 5);
    assert.equal(canAddSymbol(picked, { min: 1, max: 10 }), false);
    assert.equal(maxSymbols({ min: 1, max: 2 }), 2);
    assert.deepEqual(picked.map((p) => p.tradable), [true, false, false, false, false]);
  });

  it('TC-UI-DEP-001: duplicates are ignored; removing the tradable symbol makes the next one tradable', () => {
    let picked = addSymbol([], sym(1));
    picked = addSymbol(picked, sym(1), { min: 1, max: 3 });
    picked = addSymbol(picked, sym(2), { min: 1, max: 3 });
    assert.equal(picked.length, 2);
    assert.deepEqual(removeSymbol(picked, 's1'), [{ ...sym(2), tradable: true }]);
  });

  it('TC-UI-DEP-002: params default from the version and are checked like the server checks them', () => {
    const specs = { qty: { type: 'integer' as const, default: 1, min: 1, max: 10, label: 'Quantity' }, on: { type: 'boolean' as const, default: true } };
    assert.deepEqual(defaultParams(specs), { qty: 1, on: true });
    assert.equal(paramError(specs.qty, 11), 'At most 10.');
    assert.equal(paramError(specs.qty, 1.5), 'Enter a whole number.');
    assert.equal(paramError(specs.qty, ''), 'Enter a number.');
    assert.equal(paramError({ type: 'enum', default: 'a', values: ['a', 'b'] }, 'c'), 'Choose one of a, b.');
  });

  it('TC-UI-STR-004: LIVE without a completed backtest warns but is not blocked', () => {
    const base = { accountId: 'a1', picked: [{ ...sym(1), tradable: true }], params: {}, specs: {}, required: { min: 1, max: 1 } };
    const live = checkDeploy({ ...base, mode: 'live', hasCompletedBacktest: false });
    assert.deepEqual(live.errors, []);
    assert.equal(live.showNoBacktestWarning, true);
    assert.equal(checkDeploy({ ...base, mode: 'live', hasCompletedBacktest: true }).showNoBacktestWarning, false);
    assert.equal(checkDeploy({ ...base, mode: 'paper', hasCompletedBacktest: false }).showNoBacktestWarning, false);
    assert.deepEqual(checkDeploy({ ...base, mode: 'backtest', hasCompletedBacktest: false }).errors, ['Choose a backtest date.']);
    assert.deepEqual(checkDeploy({ ...base, accountId: '', picked: [], mode: 'paper', hasCompletedBacktest: true }).errors, ['Choose an account.', 'Add a symbol.']);
  });
});
