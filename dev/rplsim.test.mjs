// The browser RPL simulator against the Python engine, on the same fixture.
//
// dev/fixtures/rpl_sim_fixture.json is export_rpl_sim.build_payload on the engine's RPL test
// fixture (plus two more SKUs); rpl_sim_expected.json is run_replenishment on it for every
// pareto x need-days x full-size x cross-zone x Min-15 combination (72 cases). The simulator
// replays the loop, the WMS mapping and the facility minimum, so totals must match exactly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compareRules, isFullSize, needBySize, needUnits, simulate } from '../public/v2/components/rplsim.js';

const here = new URL('./fixtures/', import.meta.url);
const data = JSON.parse(readFileSync(new URL('rpl_sim_fixture.json', here)));
const cases = JSON.parse(readFileSync(new URL('rpl_sim_expected.json', here)));

test('need units and size split match the engine', () => {
    assert.equal(needUnits(12, 7), 3);
    assert.equal(needUnits(30, 7), 7);
    assert.equal(needUnits(0, 7), 0);
    assert.equal(needUnits(12, null), null);
    assert.deepEqual(needBySize([0, 2, 4, 4, 2, 0], 3), [0, 1, 1, 1, 1, 0]);
});

test('full size is >= 3 of S/M/L/XL and >= 4 sizes', () => {
    assert.equal(isFullSize([0, 1, 1, 1, 0, 1], data), true);
    assert.equal(isFullSize([0, 1, 1, 1, 0, 0], data), false);
    assert.equal(isFullSize([1, 1, 1, 0, 0, 1], data), false);
});

for (const c of cases) {
    const s = c.settings;
    test(`engine parity: pareto ${s.pareto_pct} need ${s.need_days} full ${s.require_full_size} cross ${s.allow_cross_zone} min15 ${s.facility_minimum}`, () => {
        const r = simulate(data, s);
        assert.equal(r.units, c.units);
        assert.equal(r.options, c.options);
        assert.deepEqual(r.bySize, c.by_size);
    });
}

test('pareto and full size only remove units; need days only adds above the ratio', () => {
    const base = { pareto_pct: 50, need_days: 7, require_full_size: true, max_held: 18 };
    const rows = Object.fromEntries(compareRules(data, base).map((r) => [r.id, r.result.units]));
    assert.ok(rows.no_pareto >= rows.current);
    assert.ok(rows.no_full >= rows.current);
    assert.ok(rows.no_need <= rows.current);
});

test('a simulation is fast enough to run on every toggle', () => {
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) simulate(data, { pareto_pct: 50, need_days: 7, require_full_size: true });
    assert.ok(performance.now() - t0 < 2000);
});

test('facility split and outcomes reconcile with the totals', () => {
    for (const c of cases) {
        const r = simulate(data, c.settings);
        const fac = Object.values(r.byFacility).reduce((a, f) => a + f.units, 0);
        assert.equal(fac, r.units, JSON.stringify(c.settings));
        const o = r.outcome;
        assert.equal(o.sent + o.pareto + o.no_stock + o.taken + o.wms + o.min15, r.candidates);
        assert.equal(o.sent, r.options);
        assert.ok(r.willFull <= r.options && r.couldFull <= r.candidates);
    }
});

test('estate counts split every store x style once', () => {
    const e = simulate(data, { pareto_pct: 50, need_days: 7, require_full_size: true }).estate;
    assert.equal(e.inTop + e.outTop + e.noSales, e.options);
    assert.equal(e.full + e.cut, e.options);
    assert.ok(e.options >= data.cand.b.length);
});
