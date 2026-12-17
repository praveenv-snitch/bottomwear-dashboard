// P4 foundation tests. Run:  node dev/v2.test.mjs   (from "Bottomwear dashboard/")
//
// Covers the parts that are pure and therefore cheap to prove: the columnar parse and
// bitset algebra, the formatting rules, the hash round-trip, the tiered fetcher's
// caching and its behaviour on a payload it does not have, and the Drill Rail roll-up
// maths. The real fixture run drives most of them -- numbers that came out of the engine
// rather than numbers invented to make an assertion pass.
//
// Not covered here, by design: anything that needs layout. The browser harness
// (dev/dev.html) is where geometry is checked, because a jsdom-shaped answer about a
// page under `html { zoom: 0.75 }` would be a confident wrong one.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Frame, and, forEachRow, groupSum, groupTree, or, popcount } from '../public/v2/columnar.js';
import {
    DUAL_GRAIN_HEADER, MISSING, categoryLabel, checkIdentity, dualGrain,
    fillPct, fmtInt, fmtPct, fmtTimestamp, isScoped, scopeNote, scopeSummary,
} from '../public/v2/format.js';
import { DEFAULT_TAB, HashState, buildHash, parseHash } from '../public/v2/hashstate.js';
import { ApiSource, FixtureSource, PayloadUnavailableError, RunStore, TIERS } from '../public/v2/fetcher.js';
import { buildRail, flattenRail } from '../public/v2/components/drillrail.js';
import { planDots } from '../public/v2/components/dotstrip.js';
import { colourStatus } from '../public/v2/tabs/diagnostics.js';
import {
    METRICS, METRICS_BY_KEY, buildSeries, fitHeatmap, orderRuns, reasonDrift,
    scopeCaveat, shiftTable,
} from '../public/v2/components/trendseries.js';
import {
    LOCKED_SETTINGS, RUN_SETTINGS, SIZE_WINDOW_KEYS, carryOverWarning, configDiff,
    depthLadder, dimensionsFromRun, exclusionLanes, hasRunScopedNarrowing, policyGroups,
    resolveValue,
} from '../public/v2/components/runconfig.js';
import {
    PHASES, buildDispatchBody, describeOutcome, interpretPoll, isTerminal, phaseIndex,
    windowSelection,
} from '../public/v2/components/runner.js';
import {
    CSV_COLUMNS, allocationCsv, buildSaveBody, csvCell, csvFilename, describeSave,
    filterSo, parseCsv, soTagSummary, storeNameIndex,
} from '../public/v2/components/savedruns.js';
import { compareRows, insightBullets } from '../public/v2/components/insights.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, 'fixtures');

const readFixture = (p) => JSON.parse(readFileSync(join(FIXTURES, p), 'utf8'));

const index = readFixture('runs_index.json');
const RECORD = index.runs[0];
const RUN = RECORD.run_id;
const CAT = RECORD.category;
const runPath = (name) => `runs/${CAT}/${RUN}/${name}.json`;

const summary = readFixture(runPath('summary'));
const storesJson = readFixture(runPath('stores'));
const storeFitsJson = readFixture(runPath('store_fits'));

let passed = 0;
let failed = 0;
const only = process.argv[2];

async function test(name, fn) {
    if (only && !name.includes(only)) return;
    try {
        await fn();
        passed += 1;
        console.log(`  ok   ${name}`);
    } catch (err) {
        failed += 1;
        console.error(`  FAIL ${name}\n       ${err.message}`);
    }
}

// ───────────────────────────────────────────────────────── columnar

await test('Frame packs each column to the right type', () => {
    const f = new Frame(storesJson);
    assert.equal(f.rowCount, 140);
    assert.ok(f.col('NEED_OPTIONS') instanceof Int32Array);
    assert.ok(f.col('STARVED') instanceof Uint8Array);
    assert.equal(typeof f.col('BRANCH_CODE')[0], 'string');
    assert.ok(new Frame(storeFitsJson).col('CAT_MIX') instanceof Float64Array);
});

await test('the publisher declares a type for every published column', () => {
    for (const [name, json] of [['stores', storesJson], ['store_fits', storeFitsJson]]) {
        assert.ok(json.types, `${name} has no types block`);
        assert.deepEqual(
            Object.keys(json.col).sort(), Object.keys(json.types).sort(),
            `${name}: col and types disagree`,
        );
    }
});

await test('a declared float beats what the values look like', () => {
    // TARGET_RANK is wholly integral on this run, so a value scan packs it Int32 and a
    // later run with one tied, averaged rank is silently truncated. The dtype knows.
    assert.equal(storesJson.types.TARGET_RANK, 'float');
    const f = new Frame(storesJson);
    assert.ok(f.typesDeclared);
    assert.ok(f.col('TARGET_RANK') instanceof Float64Array);
});

await test('a run published before types existed still parses, losslessly', () => {
    const { types, ...legacy } = storesJson;
    const f = new Frame(legacy);
    assert.equal(f.typesDeclared, false);
    assert.equal(f.sum('NEED_OPTIONS', f.all()), summary.headline.need_options);
    // The fallback scan reads the whole column and promotes at the first fractional
    // value, so it is a guess but never a lossy one.
    const g = new Frame({ col: { RANK: [1, 2, 3, 4.5] }, row_count: 4 });
    assert.ok(g.col('RANK') instanceof Float64Array);
    assert.equal(g.col('RANK')[3], 4.5);
});

await test('a null in a numeric column becomes NaN, not zero', () => {
    const f = new Frame({ col: { MIX: [0.5, null, 0.25] }, row_count: 3 });
    assert.ok(Number.isNaN(f.col('MIX')[1]));
    assert.ok(Number.isNaN(f.sum('MIX', f.all())));
});

await test('Frame rejects a column whose length disagrees with row_count', () => {
    assert.throws(
        () => new Frame({ col: { A: [1, 2] }, row_count: 3 }),
        /row_count is 3/,
    );
});

await test('has() and label() agree about a dictionary-coded column', () => {
    // These two disagreed: has() was literal, label() resolved the alias. A guard
    // reading has('FIT') on the options payload -- which publishes FIT_i -- returned
    // false while label('FIT', i) worked, so the fit size histograms rendered as
    // missing with nothing in the console.
    const f = new Frame(storesJson);
    for (const name of ['CLUSTER', 'ZONE', 'CLUSTER_POC']) {
        assert.ok(f.has(name), `has('${name}')`);
        assert.ok(f.has(`${name}_i`), `has('${name}_i')`);
        assert.equal(typeof f.label(name, 0), 'string');
    }
    assert.ok(f.has('BRANCH_CODE'));          // a plain string column
    assert.equal(f.has('NOT_A_COLUMN'), false);
    assert.equal(f.has('NOT_A_COLUMN_i'), false);
});

await test('label() resolves a dictionary-coded column by its base name', () => {
    const f = new Frame(storesJson);
    const viaBase = f.label('CLUSTER', 0);
    const viaCoded = f.label('CLUSTER_i', 0);
    assert.equal(viaBase, viaCoded);
    assert.ok(f.levels('CLUSTER').includes(viaBase));
});

await test('all() does not set bits past row_count', () => {
    const f = new Frame(storesJson);
    assert.equal(popcount(f.all()), 140);
    const tiny = new Frame({ col: { A: [1, 2, 3] }, row_count: 3 });
    assert.equal(popcount(tiny.all()), 3);
});

await test('whereLabel on a level that does not occur gives an empty set', () => {
    const f = new Frame(storesJson);
    assert.equal(popcount(f.whereLabel('ZONE', 'ATLANTIS')), 0);
});

await test('bitset AND/OR and sum agree with the payload totals', () => {
    const f = new Frame(storesJson);
    const north = f.whereLabel('ZONE', 'NORTH');
    const south = f.whereLabel('ZONE', 'SOUTH');
    assert.equal(popcount(and(north, south)), 0);
    assert.equal(f.sum('NEED_OPTIONS', north), summary.by_zone.NORTH.need);
    assert.equal(f.sum('NEED_OPTIONS', south), summary.by_zone.SOUTH.need);
    assert.equal(
        f.sum('NEED_OPTIONS', or(north, south)),
        summary.by_zone.NORTH.need + summary.by_zone.SOUTH.need,
    );
});

await test('popcount is correct across a word boundary', () => {
    const f = new Frame({ col: { A: Array.from({ length: 70 }, (_, i) => i) }, row_count: 70 });
    assert.equal(popcount(f.where('A', (v) => v >= 30)), 40);
    assert.equal(popcount(f.where('A', (v) => v === 31 || v === 32 || v === 69)), 3);
});

await test('groupSum reproduces every cluster total in the published summary', () => {
    const f = new Frame(storesJson);
    const groups = groupSum(f, 'CLUSTER', ['NEED_OPTIONS', 'ALLOCATED_OPTIONS', 'UNFILLED_OPTIONS', 'PLANNED_UNITS']);
    for (const [name, want] of Object.entries(summary.by_cluster)) {
        const got = groups.get(name || MISSING) || groups.get(name);
        assert.ok(got, `no group for ${JSON.stringify(name)}`);
        assert.equal(got.NEED_OPTIONS, want.need, `${name} need`);
        assert.equal(got.ALLOCATED_OPTIONS, want.allocated, `${name} allocated`);
        assert.equal(got.UNFILLED_OPTIONS, want.unfilled, `${name} unfilled`);
        assert.equal(got.PLANNED_UNITS, want.units, `${name} units`);
    }
});

// ───────────────────────────────────────────────────────── format

await test('zero-need renders as an em dash, never 0% and never 100%', () => {
    assert.equal(fillPct(0, 0), null);
    assert.equal(fmtPct(fillPct(0, 0)), MISSING);
    assert.equal(fillPct(0, 10), 0);
    assert.equal(fmtPct(fillPct(0, 10)), '0.0%');
});

await test('fmtInt renders missing values as an em dash, not zero', () => {
    assert.equal(fmtInt(null), MISSING);
    assert.equal(fmtInt(undefined), MISSING);
    assert.equal(fmtInt(NaN), MISSING);
    assert.equal(fmtInt(0), '0');
});

await test('dual grain always carries both grains and labels them', () => {
    assert.equal(DUAL_GRAIN_HEADER, 'OPT · UNITS (FILL)');
    const cell = dualGrain(912, 19488, 1184);
    assert.match(cell, /912 opt/);
    assert.match(cell, / u \(/);
    assert.match(cell, /\(77\.0%\)/);
});

await test('dual grain shows an em dash for an unavailable unit count', () => {
    const cell = dualGrain(3, null, 4);
    assert.match(cell, new RegExp(`${MISSING} u`));
    assert.match(cell, /\(75\.0%\)/);
});

await test('checkIdentity reports the real headline and flags a broken one', () => {
    const h = summary.headline;
    const ok = checkIdentity(h.need_options, h.allocated_options, h.unfilled_options);
    assert.equal(ok.holds, true);
    assert.match(ok.text, /✓$/);
    const broken = checkIdentity(100, 60, 30);
    assert.equal(broken.holds, false);
    assert.match(broken.text, /✗$/);
});

await test('jeans and denims both read Jeans in the UI', () => {
    assert.equal(categoryLabel('jeans'), 'Jeans');
    assert.equal(categoryLabel('denims'), 'Jeans');
    assert.equal(categoryLabel('trousers'), 'Trousers');
});

await test('timestamps shorten to minute precision', () => {
    assert.equal(fmtTimestamp('2026-10-07T17:46:16.417944+05:30'), '2026-10-07 17:46');
    assert.equal(fmtTimestamp(null), MISSING);
});

// ───────────────────────────────────────────────────────── hash state

await test('a full view round-trips through the hash', () => {
    const params = { cat: 'jeans', run: RUN, vs: 'BWV2-other', delta: '1', lane: 'CURVE', fit: 'BOOTCUT' };
    const hash = buildHash('diagnostics', params);
    const back = parseHash(hash);
    assert.equal(back.tab, 'diagnostics');
    assert.deepEqual(back.params, params);
});

await test('hash keys are emitted in a stable order', () => {
    const a = buildHash('run', { run: 'R', cat: 'jeans' });
    const b = buildHash('run', { cat: 'jeans', run: 'R' });
    assert.equal(a, b);
    assert.equal(a, '#/run?cat=jeans&run=R');
});

await test('an unknown tab falls back rather than rendering nothing', () => {
    assert.equal(parseHash('#/nonsense?cat=jeans').tab, DEFAULT_TAB);
    assert.equal(parseHash('').tab, DEFAULT_TAB);
});

await test('empty values are dropped from the hash, not written as blanks', () => {
    assert.equal(buildHash('run', { cat: 'jeans', vs: '', delta: null }), '#/run?cat=jeans');
});

await test('HashState.patch merges, removes and notifies exactly once', () => {
    const win = fakeWindow('#/run?cat=trousers&run=A');
    const state = new HashState(win);
    let calls = 0;
    state.subscribe(() => { calls += 1; });
    state.patch({ vs: 'B', delta: '1' });
    assert.equal(calls, 1);
    assert.equal(state.get('vs'), 'B');
    state.patch({ vs: '' });
    assert.equal(calls, 2);
    assert.equal(state.get('vs'), undefined);
    assert.equal(state.get('run'), 'A');
});

await test('HashState ignores the hashchange its own write causes', () => {
    const win = fakeWindow('#/run?cat=trousers');
    const state = new HashState(win);
    let calls = 0;
    state.subscribe(() => { calls += 1; });
    state.patch({ run: 'A' });     // one emit from patch itself
    win.fireHashChange();          // the echo the browser would deliver
    assert.equal(calls, 1);
    win.location.hash = '#/trends?cat=jeans';  // a real external change (back button)
    win.fireHashChange();
    assert.equal(calls, 2);
    assert.equal(state.tab, 'trends');
});

// ───────────────────────────────────────────────────────── fetcher

await test('tier 1 is exactly the payloads the fixture set provides', async () => {
    const { store } = fixtureStore();
    const tier1 = await store.tier(CAT, RUN, 1);
    assert.deepEqual(Object.keys(tier1).sort(), [...TIERS[1]].sort());
    assert.ok(tier1.stores instanceof Frame);
    assert.equal(tier1.summary.headline.need_options, summary.headline.need_options);
});

await test('every tier loads and every tabular payload parses', async () => {
    const { store } = fixtureStore();
    for (const level of [1, 2, 3]) {
        const tier = await store.tier(CAT, RUN, level);
        assert.deepEqual(Object.keys(tier).sort(), [...TIERS[level]].sort(), `tier ${level}`);
        for (const [name, value] of Object.entries(tier)) {
            assert.ok(value, `${name} is empty`);
            if (value instanceof Frame) {
                assert.ok(value.rowCount >= 0, `${name} row count`);
                assert.ok(value.typesDeclared, `${name} has no declared types`);
            } else {
                // The nested rollups: summary, meta, diagnosis, colour, flagged.
                assert.equal(typeof value, 'object', `${name} parsed to a scalar`);
                assert.ok(Object.keys(value).length > 0, `${name} is an empty object`);
            }
        }
        assert.equal(store.hasTier(CAT, RUN, level), true);
    }
});

await test('a payload that is genuinely absent is reported, not silently empty', async () => {
    const { store } = fixtureStore();
    // Tier 4 is not in this fixture set -- it is written only with --mapping -- and a
    // run id that does not exist must fail the same way rather than resolving to empty.
    await assert.rejects(
        () => store.payload(CAT, 'BWV2-does-not-exist', 'summary'),
        (err) => err instanceof PayloadUnavailableError && err.status === 404,
    );
});

await test('the diagnosis payload carries the lane split the Diagnostics tab reads', async () => {
    const { store } = fixtureStore();
    const diagnosis = await store.payload(CAT, RUN, 'diagnosis');
    const lanes = Object.values(diagnosis.by_fit).map((f) => f.lane);
    assert.ok(lanes.includes('CURVE') && lanes.includes('SUPPLY'),
        'fixture should still demonstrate both derived lanes');
    const totals = summary.by_lane;
    assert.equal(Object.values(totals).reduce((a, b) => a + b, 0),
        summary.headline.unfilled_options, 'lane totals must equal unfilled');
});

await test('unfulfilled rows sum to the headline and every row carries a lane', async () => {
    const { store } = fixtureStore();
    const unfulfilled = await store.payload(CAT, RUN, 'unfulfilled');
    assert.equal(unfulfilled.rowCount, summary.headline.unfilled_options);
    const lanes = unfulfilled.levels('LANE');
    assert.ok(lanes && lanes.length > 0);
    for (let i = 0; i < unfulfilled.rowCount; i++) {
        assert.ok(unfulfilled.label('LANE', i), `row ${i} has no lane`);
    }
});

await test('options rows equal allocated options and units reconcile', async () => {
    const { store } = fixtureStore();
    const options = await store.payload(CAT, RUN, 'options');
    assert.equal(options.rowCount, summary.headline.allocated_options);
    assert.equal(options.sum('TOTAL_UNITS', options.all()), summary.headline.allocated_units);
    // The column store_fits.ALLOCATED_UNITS is derived from at publish time -- same
    // source, so the two grains must agree.
    const fits = new Frame(storeFitsJson);
    assert.equal(fits.sum('ALLOCATED_UNITS', fits.all()),
        options.sum('TOTAL_UNITS', options.all()));
});

await test('a payload is fetched once and served from cache after that', async () => {
    const { store, calls } = fixtureStore();
    await store.payload(CAT, RUN, 'stores');
    await store.payload(CAT, RUN, 'stores');
    assert.equal(calls.filter((u) => u.endsWith('stores.json')).length, 1);
    assert.equal(store.hasTier(CAT, RUN, 1), false);
    await store.tier(CAT, RUN, 1);
    assert.equal(store.hasTier(CAT, RUN, 1), true);
});

await test('two concurrent requests for one payload make one fetch', async () => {
    const { store, calls } = fixtureStore();
    await Promise.all([
        store.payload(CAT, RUN, 'summary'),
        store.payload(CAT, RUN, 'summary'),
    ]);
    assert.equal(calls.filter((u) => u.endsWith('summary.json')).length, 1);
});

await test('no route the fetcher builds ever contains "latest" as a run id', () => {
    const src = new FixtureSource('fixtures');
    assert.equal(src.latestUrl('jeans'), 'fixtures/runs/jeans/latest.json');
    const payloadUrl = src.payloadUrl('jeans', RUN, 'summary');
    assert.ok(!payloadUrl.includes('latest'));
    const api = new (Object.getPrototypeOf(FixtureSource))();
    assert.equal(api.payloadUrl('jeans', RUN, 'summary'), `/api/run/jeans/${RUN}/summary`);
});

await test('the index record carries enough to fill the picker with no run loaded', () => {
    assert.equal(RECORD.run_status, 'PASS');
    assert.equal(RECORD.gates.failed, 0);
    assert.ok(RECORD.headline.need_options > 0);
    assert.ok(RECORD.as_of_ts);
    assert.ok(RECORD.config);
    assert.ok(RECORD.payload_bytes.summary > 0);
});

// ───────────────────────────────────────────────────────── drill rail

await test('the rail reconciles to the published headline at company grain', () => {
    const root = rail();
    const h = summary.headline;
    assert.equal(root.need, h.need_options);
    assert.equal(root.allocated, h.allocated_options);
    assert.equal(root.unfilled, h.unfilled_options);
    assert.equal(root.units, h.allocated_units);
    assert.equal(root.identityHolds, true);
});

await test('every cluster row reconciles to the published by_cluster figures', () => {
    const root = rail();
    for (const node of root.children) {
        const want = summary.by_cluster[node.key === MISSING ? '' : node.key];
        assert.ok(want, `cluster ${node.key} not in summary`);
        assert.equal(node.need, want.need, `${node.key} need`);
        assert.equal(node.allocated, want.allocated, `${node.key} allocated`);
        assert.equal(node.unfilled, want.unfilled, `${node.key} unfilled`);
        assert.equal(node.units, want.units, `${node.key} units`);
        assert.equal(node.children.length, want.stores, `${node.key} store count`);
    }
});

await test('percentages are recomputed from sums, never averaged over children', () => {
    const root = rail();
    const biggest = root.children.reduce((a, b) => (b.need > a.need ? b : a));
    const mean = biggest.children
        .map((s) => fillPct(s.allocated, s.need))
        .filter((p) => p !== null)
        .reduce((a, b, _, arr) => a + b / arr.length, 0);
    const correct = (biggest.allocated / biggest.need) * 100;
    assert.ok(Math.abs(biggest.fillPct - correct) < 1e-9, 'rail must use the summed ratio');
    // The averaged figure differs -- which is the whole reason this rule exists. If this
    // ever stops differing on this fixture the test has lost its teeth, not gained a pass.
    assert.ok(Math.abs(mean - correct) > 0.5, 'fixture no longer demonstrates the averaging trap');
});

await test('store x fit units are read from the payload and reconcile to the store', () => {
    const root = rail();
    let checked = 0;
    for (const group of root.children) {
        for (const store of group.children) {
            if (!store.children) continue;
            const summed = store.children.reduce((a, f) => a + f.units, 0);
            assert.equal(summed, store.units, `${store.key} units`);
            checked += 1;
        }
    }
    assert.ok(checked > 100, 'expected most stores to carry fit rows');
});

await test('the derivation the published column replaces is still wrong', () => {
    // ALLOCATED x DEPTH is the obvious browser-side derivation and it overstates,
    // because DEPTH is the intended depth and depth-fallback options ship at less. If
    // this ever stops differing, the fixture has lost the case the column exists for.
    const f = new Frame(storeFitsJson);
    const rows = f.rowCount;
    let derived = 0;
    for (let i = 0; i < rows; i++) derived += f.col('ALLOCATED')[i] * f.col('DEPTH')[i];
    assert.equal(f.sum('ALLOCATED_UNITS', f.all()), summary.headline.allocated_units);
    assert.notEqual(derived, summary.headline.allocated_units);
    assert.ok(derived > summary.headline.allocated_units, 'the derivation overstates');
});

await test('a missing child makes the parent missing, not a sum over the present ones', () => {
    // A run published before ALLOCATED_UNITS existed has no unit grain at level 3. Those
    // rows must render an em dash, never ALLOCATED x DEPTH.
    const legacy = structuredClone(storeFitsJson);
    delete legacy.col.ALLOCATED_UNITS;
    delete legacy.types.ALLOCATED_UNITS;
    const root = buildRail(new Frame(storesJson), new Frame(legacy), { level1: 'cluster' });
    const store = root.children[0].children.find((s) => s.children && s.children.length);
    assert.ok(store, 'expected a store with fit rows');
    for (const fit of store.children) assert.equal(fit.units, null);
    // The store keeps its own PLANNED_UNITS: its units come from the stores payload, not
    // from summing children. Nothing is fabricated and nothing is lost.
    assert.equal(typeof store.units, 'number');
    assert.equal(root.units, summary.headline.allocated_units);
});

await test('store x fit option grain still sums to the store', () => {
    const root = rail();
    for (const group of root.children) {
        for (const store of group.children) {
            if (!store.children) continue;
            const need = store.children.reduce((a, f) => a + f.need, 0);
            const alloc = store.children.reduce((a, f) => a + f.allocated, 0);
            assert.equal(need, store.need, `${store.key} need`);
            assert.equal(alloc, store.allocated, `${store.key} allocated`);
        }
    }
});

await test('zero-need nodes carry a null fill rate', () => {
    const root = rail();
    const zero = [];
    for (const g of root.children) for (const s of g.children) if (s.need === 0) zero.push(s);
    assert.ok(zero.length > 0, 'fixture should contain zero-need stores');
    for (const s of zero) assert.equal(s.fillPct, null);
});

await test('level 1 is selectable and each choice reconciles to its own summary block', () => {
    for (const [level1, block] of [['zone', 'by_zone'], ['cluster', 'by_cluster']]) {
        const root = rail(level1);
        for (const node of root.children) {
            const want = summary[block][node.key === MISSING ? '' : node.key];
            assert.ok(want, `${level1} ${node.key} missing from ${block}`);
            assert.equal(node.need, want.need);
        }
    }
});

await test('flatten shows only expanded branches and keeps company pinned', () => {
    const root = rail();
    assert.equal(flattenRail(root, new Set()).length, 1 + root.children.length);
    const first = root.children[0];
    const opened = flattenRail(root, new Set([first.key]));
    assert.equal(opened.length, 1 + root.children.length + first.children.length);
    assert.equal(opened[0].level, 0);
});

await test('an unknown level 1 is refused rather than silently defaulted', () => {
    assert.throws(() => rail('region'), /unknown level 1/);
});

// ───────────────────────────────────────────────────────── diagnostics

await test('lane totals equal unfilled options, with no sixth lane', () => {
    const lanes = summary.by_lane;
    assert.deepEqual(Object.keys(lanes).sort(), ['CURVE', 'DATA', 'DEPTH', 'POLICY', 'SUPPLY']);
    assert.equal(
        Object.values(lanes).reduce((a, b) => a + b, 0),
        summary.headline.unfilled_options,
    );
    // STARVATION is a store overlay, not a slice. If it were ever added to by_lane the
    // identity above would break, because a starved store's slots are already counted.
    assert.equal(lanes.STARVATION, undefined);
    assert.ok(summary.starved_store_count > 0);
});

await test('every unfilled slot carries a lane and a lane source', async () => {
    const { store } = fixtureStore();
    const unfulfilled = await store.payload(CAT, RUN, 'unfulfilled');
    const sources = summary.by_lane_source;
    assert.equal(sources.derived + sources.engine, summary.headline.unfilled_options);
    // The derivation dominates, which is exactly why no screen may call it an engine
    // fact: 406 of 409 on this run.
    assert.ok(sources.derived > sources.engine);
    for (const lane of Object.keys(summary.by_lane)) {
        const n = popcount(unfulfilled.whereLabel('LANE', lane));
        assert.equal(n, summary.by_lane[lane], `slot count for ${lane}`);
    }
});

await test('the approved windows are published so dead ones can be shown', () => {
    const d = readFixture(`runs/${CAT}/${RUN}/diagnosis.json`);
    assert.deepEqual(d.size_order, ['XS', 'S', 'M', 'L', 'XL', 'XXL']);
    assert.equal(d.windows.length, 6);
    // Without the full set a screen can only list survivors, never say which died.
    for (const w of d.windows) assert.ok(w.length >= 4 && w.length <= 6);
});

await test('a size at zero kills exactly the windows containing it', () => {
    const d = readFixture(`runs/${CAT}/${RUN}/diagnosis.json`);
    for (const [fit, info] of Object.entries(d.by_fit)) {
        const dead = d.windows.filter((w) => w.some((s) => (info.by_size[s] || 0) <= 0));
        const alive = d.windows.filter((w) => w.every((s) => (info.by_size[s] || 0) > 0));
        assert.equal(alive.length, info.viable_window_count, `${fit} viable count`);
        assert.equal(dead.length + alive.length, info.window_count, `${fit} total`);
        assert.equal(info.structurally_capped, alive.length === 0, `${fit} capped flag`);
    }
});

await test('BELLBOTTOM is the worked case: XXL at zero, 3 of 6 windows dead', () => {
    const d = readFixture(`runs/${CAT}/${RUN}/diagnosis.json`);
    const b = d.by_fit.BELLBOTTOM;
    assert.equal(b.by_size.XXL, 0);
    assert.deepEqual(b.choke_sizes, ['XXL']);
    assert.equal(b.viable_window_count, 3);
    // Not structurally capped on THIS run: the three windows that exclude XXL survive,
    // so the pooled pass is not the only route. The plan's "0 of 6" example came from a
    // run with more sizes at zero.
    assert.equal(b.structurally_capped, false);
    const dead = d.windows.filter((w) => w.includes('XXL'));
    assert.equal(dead.length, 3, 'exactly the XXL windows die');
});

await test('a fit is a buy only when residual is short of what was required', () => {
    const d = readFixture(`runs/${CAT}/${RUN}/diagnosis.json`);
    // CARROT: 1,199 left against 2,418 required -> a real buying gap.
    assert.equal(d.by_fit.CARROT.lane, 'SUPPLY');
    assert.ok(d.by_fit.CARROT.total < d.by_fit.CARROT.units_required_for_unfilled);
    // LOOSE: 3,703 left against 2,505 required -> fragmentation, NOT a buy. Telling a
    // buyer to purchase more of stock already held is the error this rule exists for.
    assert.equal(d.by_fit.LOOSE.lane, 'CURVE');
    assert.ok(d.by_fit.LOOSE.total > d.by_fit.LOOSE.units_required_for_unfilled);
});

await test('ON TARGET when the store mix sits inside the band', () => {
    const v = colourStatus(0.169, 0.231, 0.15, 0.19);
    assert.equal(v.status, 'ON TARGET');
    assert.equal(v.owner, null);
});

await test('CAPPED BY WAREHOUSE when the warehouse misses on the same side', () => {
    // Beige on the 2026-10-07 trousers run: store 20.0% against a 27-33% band, and the
    // warehouse holds 21.9% -- short of the band too. This is the documented expected
    // case, and reporting it as an engine failure every run is the thing to avoid.
    const below = colourStatus(0.2003, 0.2189, 0.27, 0.33);
    assert.equal(below.status, 'CAPPED BY WAREHOUSE');
    assert.equal(below.owner, 'Buyer');
    // Olive: store 22.5% against 13-17%, warehouse 19.1% -- long on the same side.
    const above = colourStatus(0.2248, 0.1907, 0.13, 0.17);
    assert.equal(above.status, 'CAPPED BY WAREHOUSE');
    assert.equal(above.owner, 'Buyer');
});

await test('ENGINE DRIFT only when the warehouse was inside the band', () => {
    // The rare real failure: the right proportion was available and allocation did not
    // take it. It must stay computable, or CAPPED BY WAREHOUSE becomes an excuse.
    const v = colourStatus(0.05, 0.30, 0.27, 0.33);
    assert.equal(v.status, 'ENGINE DRIFT');
    assert.equal(v.owner, 'Engineering');
});

await test('an unknown warehouse share is not silently read as drift', () => {
    const v = colourStatus(0.05, null, 0.27, 0.33);
    assert.equal(v.status, 'OUTSIDE BAND');
    assert.equal(v.owner, null);
});

await test('the real run resolves Beige, Olive and Blue to CAPPED BY WAREHOUSE', () => {
    const colour = readFixture(`runs/${CAT}/${RUN}/colour.json`);
    const rollups = new Frame(colour.rollups);
    const bits = rollups.whereLabel('ROLLUP_GRAIN', 'COMPANY');
    const verdicts = {};
    forEachRow(bits, rollups.rowCount, (i) => {
        const name = rollups.label('NORMALIZED_COLOUR', i);
        const avail = colour.available[name] ? colour.available[name].share : null;
        verdicts[name] = colourStatus(
            rollups.col('POST_ALLOCATION_PCT')[i], avail,
            rollups.col('LOWER_PCT')[i], rollups.col('UPPER_PCT')[i],
        ).status;
    });
    assert.equal(verdicts.Beige, 'CAPPED BY WAREHOUSE');
    assert.equal(verdicts.Olive, 'CAPPED BY WAREHOUSE');
    assert.equal(verdicts.Blue, 'CAPPED BY WAREHOUSE');
    // And no colour on a passing run is reported as an engine defect.
    assert.equal(Object.values(verdicts).filter((v) => v === 'ENGINE DRIFT').length, 0);
});

await test('the warehouse available mix is published and sums to one', () => {
    const colour = readFixture(`runs/${CAT}/${RUN}/colour.json`);
    assert.ok(colour.available, 'colour.available is required for the two-bullet view');
    const total = Object.values(colour.available).reduce((a, c) => a + c.share, 0);
    assert.ok(Math.abs(total - 1) < 0.001, `shares sum to ${total}`);
    assert.match(colour.note, /never rejected for colour|No candidate is ever rejected/i);
});

// ───────────────────────────────────────────────────────── dispatch

await test('facility units reconcile to the headline', () => {
    const facilities = Object.values(summary.by_facility);
    assert.equal(facilities.length, 3);
    assert.equal(
        facilities.reduce((a, f) => a + f.units, 0),
        summary.headline.allocated_units,
    );
});

await test('the dispatch matrix reconciles to the headline, by facility and by size', async () => {
    const { store } = fixtureStore();
    const wh = await store.payload(CAT, RUN, 'warehouses');
    assert.ok(wh.has('FACILITY'), 'the matrix needs a facility level');
    assert.equal(wh.sum('DISPATCH_QTY', wh.all()), summary.headline.allocated_units);

    for (const [name, want] of Object.entries(summary.by_facility)) {
        const bits = wh.whereLabel('FACILITY', name);
        assert.equal(wh.sum('DISPATCH_QTY', bits), want.units, name);
    }

    let bySize = 0;
    for (const size of wh.levels('SIZE')) {
        bySize += wh.sum('DISPATCH_QTY', wh.whereLabel('SIZE', size));
    }
    assert.equal(bySize, summary.headline.allocated_units);
});

await test('the branch index sums to the headline, not to the double-counted figure', () => {
    // wms_mapping repeats the parent allocation on every facility split row, so an
    // index built on ALLOCATED_QTY reads 21,623 against a true 21,186 -- it overstates
    // every store whose allocation is split. This pins the corrected column.
    const index = readFixture(`runs/${CAT}/${RUN}/mapping/_index.json`);
    assert.equal(index.branches.length, 123);
    assert.equal(
        index.branches.reduce((a, b) => a + b.units, 0),
        summary.headline.allocated_units,
    );
    assert.equal(index.branches.reduce((a, b) => a + b.blocked, 0), 0);
});

await test('a branch shard agrees with that store row, line for line', async () => {
    const { store } = fixtureStore();
    const stores = await store.payload(CAT, RUN, 'stores');
    const index = readFixture(`runs/${CAT}/${RUN}/mapping/_index.json`);

    // Three branches including one the index says is split-heavy, so the check is not
    // only on the easy single-facility case.
    for (const entry of [index.branches[0], index.branches[40], index.branches[100]]) {
        const shard = await store.mapping(CAT, RUN, entry.branch);
        const units = shard.sum('WMS_FEASIBLE_QTY', shard.all());
        assert.equal(units, entry.units, `${entry.branch} vs its index row`);

        let planned = null;
        forEachRowIn(stores, (i) => {
            if (stores.col('BRANCH_CODE')[i] === entry.branch) {
                planned = stores.col('PLANNED_UNITS')[i];
            }
        });
        assert.equal(units, planned, `${entry.branch} vs the stores payload`);
    }
});

await test('the branch index is reachable without naming a branch', async () => {
    // The Worker serves mapping/_index.json when the branch param is ABSENT, and the
    // index is the one file there that is not gzipped -- so it cannot be fetched as a
    // branch called "_index".
    const api = new ApiSource();
    assert.equal(api.mappingUrl('jeans', 'R1'), '/api/run/jeans/R1/mapping');
    assert.equal(api.mappingUrl('jeans', 'R1', '112'), '/api/run/jeans/R1/mapping?branch=112');
    const { store } = fixtureStore();
    const index = await store.mappingIndex(CAT, RUN);
    assert.ok(Array.isArray(index.branches));
});

await test('groupTree rolls totals up from the leaves at every level', async () => {
    const { store } = fixtureStore();
    const wh = await store.payload(CAT, RUN, 'warehouses');
    const tree = groupTree(wh, ['FACILITY', 'WAREHOUSE_LOCATION', 'FIT'], ['DISPATCH_QTY']);
    assert.equal(tree.DISPATCH_QTY, summary.headline.allocated_units);
    const walk = (node) => {
        if (!node.children || !node.children.length) return;
        const summed = node.children.reduce((a, c) => a + c.DISPATCH_QTY, 0);
        assert.equal(summed, node.DISPATCH_QTY, `${node.key || 'root'} vs its children`);
        node.children.forEach(walk);
    };
    walk(tree);
});

await test('groupTree marks only the deepest level as childless', async () => {
    const { store } = fixtureStore();
    const wh = await store.payload(CAT, RUN, 'warehouses');
    const tree = groupTree(wh, ['FACILITY', 'FIT'], ['DISPATCH_QTY']);
    for (const facility of tree.children) {
        assert.ok(Array.isArray(facility.children), 'facility must expand');
        for (const fit of facility.children) {
            assert.equal(fit.children, null, 'the leaf level must not expand');
        }
    }
});

await test('a tree path key contains no character that breaks a URL', async () => {
    const { store } = fixtureStore();
    const wh = await store.payload(CAT, RUN, 'warehouses');
    const tree = groupTree(wh, ['FACILITY', 'WAREHOUSE_LOCATION', 'FIT'], ['DISPATCH_QTY']);
    const keys = [];
    const walk = (n) => { if (n.key) keys.push(n.key); (n.children || []).forEach(walk); };
    walk(tree);
    assert.ok(keys.length > 10);
    for (const k of keys) {
        // NUL round-trips through encodeURIComponent but renders as %00 in a shared
        // link and is stripped by some tooling.
        assert.ok(!k.includes('\u0000'), `NUL in key ${JSON.stringify(k)}`);
        assert.equal(k, decodeURIComponent(encodeURIComponent(k)));
    }
});

// ───────────────────────────────────────────────────────── dot strip

function overlapping(dots) {
    const clashes = [];
    for (let i = 0; i < dots.length; i++) {
        for (let j = i + 1; j < dots.length; j++) {
            const a = dots[i];
            const b = dots[j];
            const d = Math.hypot(a.cx - b.cx, a.offset - b.offset);
            // A dot whose centre falls inside another is buried and unreadable.
            if (d < Math.max(a.r, b.r)) clashes.push([a.fit.fit, b.fit.fit]);
        }
    }
    return clashes;
}

await test('no fit is buried under another, on the real run', () => {
    const fits = Object.entries(summary.by_fit)
        .map(([fit, f]) => ({ fit, fillPct: f.fill_pct, need: f.need, unfilled: f.unfilled }));
    const { dots } = planDots(fits);
    assert.equal(dots.length, 7);
    assert.deepEqual(overlapping(dots), []);
    // Four fits sit at exactly 100% on this run. A three-row cycle buried STRAIGHT's
    // neighbour; this is the case that caught it.
    const atFull = dots.filter((d) => d.fit.fillPct === 100);
    assert.equal(atFull.length, 4);
    assert.equal(new Set(atFull.map((d) => d.offset)).size, 4, 'coincident dots must differ in y');
});

await test('an arbitrary pile-up of coincident fits still separates', () => {
    const fits = Array.from({ length: 9 }, (_, i) => ({
        fit: `F${i}`, fillPct: 100, need: 50 + i * 90, unfilled: 0,
    }));
    const { dots, H, midY } = planDots(fits);
    assert.deepEqual(overlapping(dots), []);
    for (const d of dots) {
        assert.ok(midY + d.offset - d.r >= 0, `${d.fit.fit} above the viewBox`);
        assert.ok(midY + d.offset + d.r <= H, `${d.fit.fit} below the viewBox`);
    }
});

await test('the largest dot sits at the centre of its cluster', () => {
    const fits = [
        { fit: 'BIG', fillPct: 100, need: 900, unfilled: 0 },
        { fit: 'SMALL', fillPct: 100, need: 20, unfilled: 0 },
        { fit: 'MID', fillPct: 100, need: 300, unfilled: 0 },
    ];
    const { dots } = planDots(fits);
    assert.equal(dots.find((d) => d.fit.fit === 'BIG').offset, 0);
});

await test('a zero-need fit is not plotted at all', () => {
    const { dots } = planDots([
        { fit: 'REAL', fillPct: 50, need: 10, unfilled: 5 },
        { fit: 'NONE', fillPct: null, need: 0, unfilled: 0 },
    ]);
    assert.deepEqual(dots.map((d) => d.fit.fit), ['REAL']);
});

await test('dot area, not radius, is proportional to need', () => {
    const { dots } = planDots([
        { fit: 'A', fillPct: 10, need: 100, unfilled: 0 },
        { fit: 'B', fillPct: 90, need: 400, unfilled: 0 },
    ]);
    const a = dots.find((d) => d.fit.fit === 'A').r;
    const b = dots.find((d) => d.fit.fit === 'B').r;
    // 4x the need is 2x the radius, not 4x.
    assert.ok(Math.abs(b / a - 2) < 0.01, `ratio was ${b / a}`);
});

function forEachRowIn(frame, fn) {
    forEachRow(frame.all(), frame.rowCount, fn);
}

// ───────────────────────────────────────────────────────── helpers

function rail(level1 = 'cluster') {
    return buildRail(new Frame(storesJson), new Frame(storeFitsJson), { level1 });
}

function fixtureStore() {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        try {
            const body = readFileSync(join(HERE, url), 'utf8');
            return { ok: true, status: 200, json: async () => JSON.parse(body) };
        } catch {
            return { ok: false, status: 404, json: async () => ({}) };
        }
    };
    return { store: new RunStore(new FixtureSource('fixtures', fetchImpl)), calls };
}

function fakeWindow(hash) {
    const listeners = [];
    return {
        location: { hash },
        addEventListener: (type, fn) => { if (type === 'hashchange') listeners.push(fn); },
        removeEventListener: () => {},
        fireHashChange: () => listeners.forEach((fn) => fn()),
    };
}

// ── run scope warnings ──────────────────────────────────────────────────────
// A scoped run stays in the history and stays readable. What it must never do is sit
// next to a full run with nothing to say it answered a narrower question.

await test('a full run is not flagged and gets no note', () => {
    const r = { scope: { scoped: false, kinds: [], include: {}, exclude: {} } };
    assert.equal(isScoped(r), false);
    assert.equal(scopeSummary(r), '');
    assert.equal(scopeNote(r), '');
});

await test('a record from before the scope field existed is not flagged', () => {
    // Older index rows have no `scope` at all. Absent must read as "not known to be
    // scoped" and stay silent, never as a false warning on every legacy run.
    assert.equal(isScoped({}), false);
    assert.equal(isScoped(null), false);
    assert.equal(scopeNote({}), '');
});

await test('the summary counts and pluralises each dimension', () => {
    const r = { scope: { scoped: true, kinds: ['assortment', 'store'],
                         include: { branch_code: 48, fit: 1, sku_group: 6 }, exclude: {} } };
    assert.equal(scopeSummary(r), '48 stores, 1 fit, 6 sku groups');
});

await test('an exclude filter is labelled as an exclusion, not as a selection', () => {
    const r = { scope: { scoped: true, kinds: ['supply'],
                         include: {}, exclude: { warehouse: 2 } } };
    assert.equal(scopeSummary(r), 'excl. 2 warehouses');
});

await test('the note names every caveat that applies, not just the first', () => {
    const r = { scope: { scoped: true, kinds: ['assortment', 'store'],
                         include: { branch_code: 48, fit: 1, sku_group: 6 }, exclude: {} } };
    const note = scopeNote(r);
    assert.match(note, /^SCOPED RUN: 48 stores, 1 fit, 6 sku groups — /);
    assert.match(note, /fit mix and fit coverage cover only the selected assortment/);
    assert.match(note, /need and allocated totals cover only the selected stores/);
    assert.match(note, /Not comparable with a full run\.$/);
});

await test('a supply scope warns about fill rate, which is the easiest one to misread', () => {
    // A warehouse restriction does not shrink need at all. It shrinks what can serve
    // need, so fill % falls for a reason that is not performance.
    const r = { scope: { scoped: true, kinds: ['supply'],
                         include: { facility: 1 }, exclude: {} } };
    assert.match(scopeNote(r), /fill % is limited by the selected supply, not only by performance/);
});

await test('an unknown dimension still appears rather than vanishing from the summary', () => {
    const r = { scope: { scoped: true, kinds: [], include: { some_new_dim: 3 }, exclude: {} } };
    assert.match(scopeSummary(r), /3 some_new_dim/);
});


// ── Tab E, trend maths ──────────────────────────────────────────────────────
// Every rule here is about NOT fabricating a trend: a metric a run never recorded must
// break the line, not plot as zero, and a scoped run must only carry a warning on the
// metrics its own narrowing actually distorts.

function rec(id, ts, extra = {}) {
    return {
        run_id: id, as_of_ts: ts, category: 'jeans', run_status: 'PASS',
        gates: { passed: 44, failed: 0, total: 44, failed_checks: [] },
        config: { enable_depth_fallback: true },
        scope: { scoped: false, kinds: [], include: {}, exclude: {} },
        ...extra,
    };
}
function scopedRec(id, ts, kinds) {
    return rec(id, ts, { scope: { scoped: true, kinds, include: {}, exclude: {} } });
}
function summ(fillPct, extra = {}) {
    return { headline: { fill_pct: fillPct, unfilled_options: 10 }, ...extra };
}

await test('runs are ordered oldest first regardless of input order', () => {
    const out = orderRuns([rec('c', '2026-11-03'), rec('a', '2026-11-01'), rec('b', '2026-11-02')]);
    assert.deepEqual(out.map((r) => r.run_id), ['a', 'b', 'c']);
});

await test('a metric a run never recorded is null, never zero', () => {
    // The whole reason publish_run writes null: a run from an engine without this field
    // must break the line, not draw a floor that reads as an improvement.
    const records = [rec('a', '2026-11-01'), rec('b', '2026-11-02')];
    const summaries = new Map([['a', summ(50)], ['b', { headline: {} }]]);
    const { points } = buildSeries(records, summaries, 'fill_pct');
    assert.equal(points[0].value, 50);
    assert.equal(points[1].value, null);
});

await test('a run whose summary failed to load is a gap, not a dropped run', () => {
    const records = [rec('a', '2026-11-01'), rec('b', '2026-11-02')];
    const summaries = new Map([['a', summ(50)], ['b', null]]);
    const { points } = buildSeries(records, summaries, 'fill_pct');
    assert.equal(points.length, 2);
    assert.equal(points[1].value, null);
});

await test('depth fallback: absent counts as zero only when the config proves the pass was on', () => {
    const on = rec('a', '2026-11-01', { config: { enable_depth_fallback: true } });
    const unknown = rec('b', '2026-11-02', { config: {} });
    const summaries = new Map([['a', { by_pass: { LOOP1_SAME: 5 } }], ['b', { by_pass: { LOOP1_SAME: 5 } }]]);
    const { points } = buildSeries([on, unknown], summaries, 'depth_fallback');
    assert.equal(points[0].value, 0, 'feature on, pass placed nothing -> a real zero');
    assert.equal(points[1].value, null, 'config never knew the flag -> we do not claim zero');
});

await test('depth fallback reads the real count when the pass is present', () => {
    const summaries = new Map([['a', { by_pass: { DEPTH_FALLBACK_GLOBAL: 7 } }]]);
    const { points } = buildSeries([rec('a', '2026-11-01')], summaries, 'depth_fallback');
    assert.equal(points[0].value, 7);
});

await test('shortfall concentration is the top fit share, and is null when there is no shortfall', () => {
    const summaries = new Map([
        ['a', { by_fit: { STRAIGHT: { unfilled: 75 }, SLIM: { unfilled: 25 } } }],
        ['b', { by_fit: { STRAIGHT: { unfilled: 0 }, SLIM: { unfilled: 0 } } }],
    ]);
    const { points } = buildSeries([rec('a', '2026-11-01'), rec('b', '2026-11-02')],
                                   summaries, 'shortfall_concentration');
    assert.equal(points[0].value, 75);
    // No shortfall is not 100% concentrated and not 0% either.
    assert.equal(points[1].value, null);
});

await test('colour within-range reads the STORE grain, not the flattering company one', () => {
    const summaries = new Map([['a', { colour_guardrail: {
        store: { within_pct: 78.63 }, company: { within_pct: 100 } } }]]);
    const { points } = buildSeries([rec('a', '2026-11-01')], summaries, 'colour_within');
    assert.equal(points[0].value, 78.63);
});

await test('blocked units sum across facilities and are null when nothing was published', () => {
    const summaries = new Map([
        ['a', { by_facility: { WH1: { blocked: 10 }, WH2: { blocked: 5 } } }],
        ['b', { by_facility: {} }],
    ]);
    const { points } = buildSeries([rec('a', '2026-11-01'), rec('b', '2026-11-02')],
                                   summaries, 'blocked_units');
    assert.equal(points[0].value, 15);
    assert.equal(points[1].value, null);
});

await test('a scoped point is marked, and carries its kinds for the tooltip', () => {
    const records = [scopedRec('a', '2026-11-01', ['store'])];
    const { points } = buildSeries(records, new Map([['a', summ(50)]]), 'fill_pct');
    assert.equal(points[0].scoped, true);
    assert.deepEqual(points[0].kinds, ['store']);
});

await test('a point is only marked DISTORTED by a scope kind that affects that metric', () => {
    // A store subset is still a ratio over the stores it covers, so fill rate survives it.
    // The same run's unfilled COUNT does not.
    const records = [scopedRec('a', '2026-11-01', ['store'])];
    const summaries = new Map([['a', summ(50)]]);
    assert.equal(buildSeries(records, summaries, 'fill_pct').points[0].distorted, false);
    assert.equal(buildSeries(records, summaries, 'unfilled_options').points[0].distorted, true);
});

await test('the caveat names how many runs and why, and is silent when nothing is distorted', () => {
    const records = [scopedRec('a', '2026-11-01', ['supply']), rec('b', '2026-11-02')];
    const note = scopeCaveat('fill_pct', records);
    assert.match(note, /^1 of 2 runs were restricted to some facilities or warehouses\./);
    assert.match(note, /not comparable/i);
    assert.equal(scopeCaveat('fill_pct', [rec('b', '2026-11-02')]), '');
});

await test('gates failed carries no scope caveat, which is what keeps the warning meaningful', () => {
    // Gates check a run's own integrity; a narrower run does not mechanically fail more.
    // If every metric warned, nobody would read any of them.
    const records = [scopedRec('a', '2026-11-01', ['store', 'assortment', 'supply'])];
    assert.equal(METRICS_BY_KEY.get('gates_failed').distortedBy.length, 0);
    assert.equal(scopeCaveat('gates_failed', records), '');
});

await test('gates failed is read from the index row, not from the summary', () => {
    const records = [rec('a', '2026-11-01', { gates: { passed: 43, failed: 1, total: 44, failed_checks: ['X'] } })];
    const { points } = buildSeries(records, new Map([['a', null]]), 'gates_failed');
    assert.equal(points[0].value, 1);
    assert.equal(points[0].gateFailed, true);
});

await test('every metric declares a key, label, kind and distortedBy list', () => {
    for (const m of METRICS) {
        assert.ok(m.key && m.label, `${m.key} needs a label`);
        assert.ok(['rate', 'count'].includes(m.kind), `${m.key} kind`);
        assert.ok(Array.isArray(m.distortedBy), `${m.key} distortedBy`);
        assert.equal(typeof m.get, 'function');
    }
});

await test('the heatmap sorts fits by variance, widest swing first', () => {
    const records = [rec('a', '2026-11-01'), rec('b', '2026-11-02')];
    const summaries = new Map([
        ['a', { by_fit: { STEADY: { fill_pct: 80 }, SWINGY: { fill_pct: 10 } } }],
        ['b', { by_fit: { STEADY: { fill_pct: 80 }, SWINGY: { fill_pct: 90 } } }],
    ]);
    const { rows } = fitHeatmap(records, summaries);
    assert.equal(rows[0].fit, 'SWINGY');
    assert.equal(rows[1].variance, 0);
});

await test('a fit with no need in a run is null in the heatmap, not zero', () => {
    const records = [rec('a', '2026-11-01'), rec('b', '2026-11-02')];
    const summaries = new Map([
        ['a', { by_fit: { SLIM: { fill_pct: 50 } } }],
        ['b', { by_fit: {} }],
    ]);
    const { rows } = fitHeatmap(records, summaries);
    assert.deepEqual(rows[0].values, [50, null]);
});

await test('the shift table uses first and last OBSERVED values and sorts by absolute move', () => {
    const records = [rec('a', '2026-11-01'), rec('b', '2026-11-02'), rec('c', '2026-11-03')];
    const summaries = new Map([
        ['a', { by_fit: { BIG: { fill_pct: 10 }, SMALL: { fill_pct: 50 } } }],
        ['b', { by_fit: {} }],
        ['c', { by_fit: { BIG: { fill_pct: 60 }, SMALL: { fill_pct: 55 } } }],
    ]);
    const rows = shiftTable(records, summaries);
    assert.equal(rows[0].fit, 'BIG');
    assert.equal(rows[0].delta, 50);
    assert.equal(rows[1].delta, 5);
});

await test('a fit seen in only one run has no shift rather than a zero delta', () => {
    const records = [rec('a', '2026-11-01'), rec('b', '2026-11-02')];
    const summaries = new Map([
        ['a', { by_fit: { ONCE: { fill_pct: 40 } } }],
        ['b', { by_fit: {} }],
    ]);
    const rows = shiftTable(records, summaries);
    assert.equal(rows[0].delta, null);
    assert.equal(rows[0].observed, 1);
});

await test('reason drift shares sum to 100 per run', () => {
    const records = [rec('a', '2026-11-01')];
    const summaries = new Map([['a', { by_lane: { SUPPLY: 50, CURVE: 30, DEPTH: 20 } }]]);
    const { lanes, runs } = reasonDrift(records, summaries);
    assert.deepEqual(lanes, ['CURVE', 'DEPTH', 'SUPPLY']);
    const total = runs[0].shares.reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(total - 100) < 0.2, `shares sum to ${total}`);
});

await test('a run with no shortfall shows no composition rather than an even split', () => {
    const records = [rec('a', '2026-11-01')];
    const summaries = new Map([['a', { by_lane: { SUPPLY: 0, CURVE: 0 } }]]);
    const { runs } = reasonDrift(records, summaries);
    assert.deepEqual(runs[0].shares, [null, null]);
});

await test('reason drift carries the lanes the runs actually have, not a hardcoded six', () => {
    // The plan says six lanes. P7a established STARVATION is an overlay, not a lane, and
    // by_lane carries five keys on all 21 archived runs. A sixth band would double-count.
    const records = [rec('a', '2026-11-01')];
    const summaries = new Map([['a', { by_lane: {
        SUPPLY: 1, CURVE: 1, DEPTH: 1, POLICY: 1, DATA: 1 } }]]);
    const { lanes } = reasonDrift(records, summaries);
    assert.equal(lanes.length, 5);
    assert.ok(!lanes.includes('STARVATION'));
});


// ── Tab D, run configuration ────────────────────────────────────────────────
// This screen exists because three different exclusion mechanisms look identical once
// they are on screen. Every test here is about keeping them apart, and about never
// telling an operator a correct value is a typo.

const HARDCODED = Array.from({ length: 12 }, (_, i) => ({
    RULE_TYPE: 'STORE_EXCLUSION', RULE_KEY: String(100 + i),
    RULE_VALUE: 'A+B_OR_CLOSED_STORE', ACTIVE_FLAG: true, PRIORITY: 0,
}));
const FIT_RULES = [
    { RULE_TYPE: 'FIT_ALLOCATION_STATUS', RULE_KEY: 'BARREL', RULE_VALUE: 'BUSINESS_HOLD', ACTIVE_FLAG: false, PRIORITY: 2 },
    { RULE_TYPE: 'FIT_ALLOCATION_STATUS', RULE_KEY: 'SLIM', RULE_VALUE: 'ACTIVE', ACTIVE_FLAG: true, PRIORITY: 6 },
];

await test('the three exclusion lanes stay separate and are never one total', () => {
    const config = { exclude: { branch_code: ['1', '2'] }, include: {} };
    const lanes = exclusionLanes(config, [...HARDCODED, ...FIT_RULES]);
    assert.deepEqual(lanes.map((l) => l.id), ['run_scoped', 'hardcoded', 'category_policy']);
    // Lifetime is the label, because lifetime is the only thing that distinguishes them.
    assert.deepEqual(lanes.map((l) => l.lifetime),
        ['this run only', 'engine constant', 'business hold']);
    assert.deepEqual(lanes.map((l) => l.locked), [false, true, true]);
    assert.equal(lanes[1].items[0].count, 12);
    assert.equal(lanes[2].items[0].count, 1);          // BARREL only, SLIM is active
});

await test('an INCLUDE counts as run-scoped narrowing, not just an exclude', () => {
    // The 25-branch incident was an include in everything but name. If only `exclude`
    // raised the warning, the same mistake would go unwarned through the other box.
    const config = { include: { branch_code: Array(25).fill('x') }, exclude: {} };
    assert.equal(hasRunScopedNarrowing(config), true);
    assert.match(carryOverWarning(config), /25 branch codes/);
    assert.match(carryOverWarning(config), /This run only/);
    assert.match(carryOverWarning(config), /not policy/);
});

await test('a run that narrowed nothing raises no carry-over strip', () => {
    const config = { include: { branch_code: [] }, exclude: {} };
    assert.equal(hasRunScopedNarrowing(config), false);
    assert.equal(carryOverWarning(config), '');
});

await test('the category-policy lane names excluded_sku_prefixes as UNSOURCED', () => {
    // The engine holds it on the CategorySpec but build_governed_rules emits no rule for
    // it. Naming it as unpublished is honest; hardcoding "4LCH","4CH" into the dashboard
    // would duplicate a governed constant where it can drift unnoticed.
    const lanes = exclusionLanes({}, FIT_RULES);
    assert.deepEqual(lanes[2].unsourced, ['excluded_sku_prefixes']);
});

await test('the pre-flight diff reports only what actually changed', () => {
    const previous = { priority_method: 'TOTAL_NEED', delivery_filter_enabled: false, exclude: {}, include: {} };
    const current = { priority_method: 'FIT_NEED', delivery_filter_enabled: false, exclude: {}, include: {} };
    const rows = configDiff(current, previous);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0], { key: 'priority_method', from: 'TOTAL_NEED', to: 'FIT_NEED' });
});

await test('an identical config diffs to nothing', () => {
    const cfg = { priority_method: 'FIT_NEED', exclude: { branch_code: ['1'] }, include: {} };
    assert.deepEqual(configDiff(cfg, cfg), []);
});

await test('the diff counts filter VALUES, so a carried-over exclusion is visible', () => {
    const rows = configDiff(
        { exclude: { branch_code: Array(25).fill('x') }, include: {} },
        { exclude: {}, include: {} });
    const row = rows.find((r) => r.key === 'exclude.branch_code');
    assert.deepEqual([row.from, row.to, row.isFilter], [0, 25, true]);
});

await test('a value present in the comparison run resolves as known', () => {
    const dims = { branch_code: ['12', '38'] };
    assert.equal(resolveValue('branch_code', '38', dims).state, 'known');
});

await test('a dimension this tier cannot resolve is UNRESOLVABLE, never "no such value"', () => {
    // The 2026-10-05 abort in reverse: telling an operator their correct SKU group is a
    // typo, because we simply did not load sku_group. sku_group lives in tier 3 and
    // Trends-grade screens do not pull it.
    const out = resolveValue('sku_group', '4JE141-01', { branch_code: ['12'] });
    assert.equal(out.state, 'unresolvable');
    assert.notEqual(out.state, 'unknown');
});

await test('a resolvable dimension whose values were not loaded is also unresolvable', () => {
    assert.equal(resolveValue('branch_code', '38', {}).state, 'unresolvable');
});

await test('a value absent from a loaded dimension is reported as unknown', () => {
    const out = resolveValue('branch_code', '999', { branch_code: ['12', '38'] });
    assert.equal(out.state, 'unknown');
    assert.match(out.detail, /comparison run/);
});

await test('resolution is case-insensitive and ignores surrounding space', () => {
    const dims = { cluster: ['BANGALORE'] };
    assert.equal(resolveValue('cluster', '  bangalore ', dims).state, 'known');
});

await test('run dimensions are gathered from the payloads that actually carry them', () => {
    const dims = dimensionsFromRun({
        stores: { branch_code: ['1'], store_name: ['A'], cluster: ['X', ''], cluster_poc: [] },
        summary: { by_fit: { SLIM: {} }, by_facility: { 'SAPL-WH2': {} } },
        rules: [{ RULE_TYPE: 'WAREHOUSE_FACILITY', RULE_KEY: 'SOUTH', RULE_VALUE: 'SAPL-WH2' }],
    });
    assert.deepEqual(dims.fit, ['SLIM']);
    assert.deepEqual(dims.facility, ['SAPL-WH2']);
    assert.deepEqual(dims.warehouse, ['SOUTH']);
    assert.deepEqual(dims.cluster, ['X']);              // the blank is dropped
});

await test('the warehouse picker offers every facility that EXISTS, not the ones one run used', () => {
    // The bug this pins. `summary.by_facility` is the facilities a run DISPATCHED
    // FROM. The 2026-10-29 run was scoped to the south, so it shipped from SAPL-WH2
    // alone -- and the picker offered exactly one warehouse, making the other two
    // unselectable for the NEXT run. Vocabularies come from the governed rules,
    // which say what exists; summaries say what happened.
    const dims = dimensionsFromRun({
        stores: {},
        summary: { by_fit: { SLIM: {} }, by_facility: { 'SAPL-WH2': { units: 400 } } },
        rules: [
            { RULE_TYPE: 'WAREHOUSE_FACILITY', RULE_KEY: 'NORTH', RULE_VALUE: 'SAPL-NORTH-TAURU' },
            { RULE_TYPE: 'WAREHOUSE_FACILITY', RULE_KEY: 'SOUTH', RULE_VALUE: 'SAPL-WH2' },
            { RULE_TYPE: 'WAREHOUSE_FACILITY', RULE_KEY: 'SOUTH', RULE_VALUE: 'SAPL-WH1' },
        ],
    });
    assert.deepEqual(dims.facility, ['SAPL-NORTH-TAURU', 'SAPL-WH1', 'SAPL-WH2']);
    assert.deepEqual(dims.warehouse, ['NORTH', 'SOUTH']);   // deduped, not one per rule
});

await test('the depth ladder reads as ordered steps, highest first', () => {
    const rules = [
        { RULE_TYPE: 'DEPTH_FALLBACK', RULE_KEY: '15', RULE_VALUE: '12' },
        { RULE_TYPE: 'DEPTH_FALLBACK', RULE_KEY: '24', RULE_VALUE: '18' },
        { RULE_TYPE: 'DEPTH_FALLBACK', RULE_KEY: '18', RULE_VALUE: '15' },
    ];
    assert.deepEqual(depthLadder(rules), [24, 18, 15, 12]);
});

await test('policy groups carry only the groups the run actually published', () => {
    const groups = policyGroups(FIT_RULES);
    assert.deepEqual(groups.map((g) => g.id), ['fits']);
    const barrel = groups[0].rows.find((r) => r.key === 'BARREL');
    assert.equal(barrel.muted, true, 'a held fit is rendered muted, not hidden');
});

await test('a run that published no rules yields no policy groups and an empty ladder', () => {
    assert.deepEqual(policyGroups([]), []);
    assert.deepEqual(depthLadder([]), []);
});

await test('run_day is disabled exactly when the delivery filter is off', () => {
    // Never a live-looking control the engine ignores.
    const runDay = RUN_SETTINGS.find((s) => s.key === 'run_day');
    assert.equal(runDay.disabledWhen({ delivery_filter_enabled: false }), true);
    assert.equal(runDay.disabledWhen({ delivery_filter_enabled: true }), false);
});

await test('every run setting carries helper text', () => {
    for (const setting of RUN_SETTINGS) assert.ok(setting.help, `${setting.key} needs help text`);
});


await test('a colour target renders as a band, not as a JSON blob', () => {
    // A planner reads "10% (5% – 15%)". The band is the whole rule: the guardrail is
    // about staying inside it, not about hitting the target.
    const rows = policyGroups([{
        RULE_TYPE: 'COLOUR_TARGET', RULE_KEY: 'Black',
        RULE_VALUE: '{"lower": 0.05, "target": 0.1, "upper": 0.15}',
    }])[0].rows;
    assert.equal(rows[0].value, '10%  (5% – 15%)');
});

await test('a colour target that does not parse is shown verbatim, never swallowed', () => {
    const rows = policyGroups([{
        RULE_TYPE: 'COLOUR_TARGET', RULE_KEY: 'X', RULE_VALUE: 'not json at all',
    }])[0].rows;
    assert.equal(rows[0].value, 'not json at all');
});

// ── Tab D, dispatch ─────────────────────────────────────────────────────────
// The four dispatch outcomes are genuinely different and must not flatten into
// "something went wrong" -- 409 especially, where treating it as a failure is how an
// operator re-clicks Run and defeats the guard that produced the 409.

await test('the dispatch body separates run settings from dispatch inputs', () => {
    // category and run_day are TOP-LEVEL inputs; the Worker's allowlist rejects them
    // inside config. A mismatch here is a 400 the operator cannot act on: the UI built it.
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'abc',
        settings: { enable_colour_guardrail: false, priority_method: 'TOTAL_NEED',
                    run_day: '2026-11-01' },
    });
    assert.equal(body.category, 'jeans');
    assert.equal(body.run_day, '2026-11-01');
    assert.equal(body.config.run_day, undefined, 'run_day must not be inside config');
    assert.equal(body.config.category, undefined, 'category must not be inside config');
    assert.equal(body.config.enable_colour_guardrail, false);
    assert.equal(body.config.priority_method, 'TOTAL_NEED');
});

await test('a default FRESH run does not send the facility minimum at all', () => {
    // The engine's default is None = "use the category's 15". Omitting the key keeps a
    // default run's CONFIG_JSON identical to every run written before the field existed,
    // and leaves a later change to the category free to apply to a re-run.
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', settings: { facility_minimum_fresh: true },
    });
    assert.ok(!('minimum_facility_order_units' in body.config));
});

await test('switching the facility minimum off sends an explicit 0', () => {
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', settings: { facility_minimum_fresh: false },
    });
    assert.equal(body.config.minimum_facility_order_units, 0);
});

await test('the FRESH facility toggle never leaks onto an RPL run', () => {
    // RPL carries its own facility_minimum in the `rpl` block; two fields for one idea
    // in one request would be ambiguous about which the engine honours.
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', allocationType: 'RPL',
        settings: { facility_minimum_fresh: false }, rpl: { facility_minimum: false },
    });
    assert.ok(!('minimum_facility_order_units' in body.config));
    assert.equal(body.rpl.facility_minimum, false);
});

await test('an RPL run does not send the settings its engine never reads', () => {
    // bottomwear_rpl_engine reads neither the guardrail nor depth fallback nor the
    // priority method, and it RAISES on delivery_filter_enabled (engine line 422).
    // Sending them would produce a run whose CONFIG_JSON records settings that had no
    // effect -- a run that cannot be reproduced from its own metadata.
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', allocationType: 'RPL',
        settings: {
            enable_colour_guardrail: true, enable_depth_fallback: true,
            delivery_filter_enabled: true, priority_method: 'FIT_NEED',
            run_day: '2026-11-26', exclude_sale_stock: true,
        },
    });
    assert.equal(body.allocation_type, 'RPL');
    assert.deepEqual(Object.keys(body.config), ['exclude_sale_stock']);
    assert.ok(!('run_day' in body), 'run_day is meaningless without the delivery filter');
});

await test('a FRESH run is unchanged by the engine field existing', () => {
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h',
        settings: { enable_colour_guardrail: true, delivery_filter_enabled: true, run_day: '2026-11-26' },
    });
    assert.equal(body.allocation_type, 'FRESH', 'FRESH is the default');
    assert.equal(body.config.enable_colour_guardrail, true);
    assert.equal(body.run_day, '2026-11-26');
});

await test('the RPL knobs travel in their own block, not in config_json', () => {
    // config_json is the RunConfig tail and run_allocation.py filters it against
    // RunConfig's own fields -- a max_held smuggled in there is dropped without a word.
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', allocationType: 'RPL', settings: {},
        rpl: { max_held: 'none', excluded_windows: ['M-L-XL-XXL'], facility_minimum: false },
    });
    assert.deepEqual(body.rpl, {
        max_held: 'none', excluded_windows: ['M-L-XL-XXL'], facility_minimum: false,
    });
    assert.ok(!('max_held' in body.config));
});

await test('scope selectors survive the engine switch -- they are include/exclude either way', () => {
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', allocationType: 'RPL', settings: {},
        scope: { storeMode: 'cluster', stores: ['BANGALORE'], fits: ['SLIM'], excludeFits: ['BAGGY'] },
    });
    assert.deepEqual(body.config.include.cluster, ['BANGALORE']);
    assert.deepEqual(body.config.include.fit, ['SLIM']);
    assert.deepEqual(body.config.exclude.fit, ['BAGGY']);
});

await test('an unset run_day is omitted rather than sent as an empty string', () => {
    // '' is a value the validator would try to parse as a date.
    const body = buildDispatchBody({ category: 'jeans', snapshotHash: 'a', settings: { run_day: '' } });
    assert.equal('run_day' in body, false);
});

await test('draft narrowings become include/exclude arrays', () => {
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'a',
        rules: [{ side: 'exclude', dim: 'branch_code', value: '107' },
                { side: 'exclude', dim: 'branch_code', value: '38' },
                { side: 'include', dim: 'fit', value: 'BOOTCUT' }],
    });
    assert.deepEqual(body.config.exclude.branch_code, ['107', '38']);
    assert.deepEqual(body.config.include.fit, ['BOOTCUT']);
});

await test('a snapshot hash is only sent in SNAPSHOT mode', () => {
    assert.equal(buildDispatchBody({ category: 'jeans', snapshotHash: 'h' }).snapshot_hash, 'h');
    assert.equal('snapshot_hash' in buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', inputMode: 'SNOWFLAKE' }), false);
});

await test('202 is accepted and carries the token to poll with', () => {
    const out = describeOutcome(202, { client_run_token: 'tok-1' });
    assert.equal(out.kind, 'accepted');
    assert.equal(out.token, 'tok-1');
});

await test('409 is NOT an error -- it attaches to the running job', () => {
    const out = describeOutcome(409, { html_url: 'https://gh/run/1', display_title: 'alloc JEANS' });
    assert.equal(out.kind, 'in_flight');
    assert.equal(out.htmlUrl, 'https://gh/run/1');
    assert.match(out.message, /already running/i);
    assert.ok(!/error|failed/i.test(out.message), 'a 409 must not read as a failure');
});

await test('400 surfaces the reasons so the operator can fix their own request', () => {
    const out = describeOutcome(400, { errors: ['bad branch', 'bad run_day'] });
    assert.equal(out.kind, 'invalid');
    assert.deepEqual(out.reasons, ['bad branch', 'bad run_day']);
});

await test('503 says nothing was dispatched and retrying is right', () => {
    const out = describeOutcome(503, {});
    assert.equal(out.kind, 'retry');
    assert.match(out.message, /nothing was dispatched|try again/i);
});

await test('502 reports what GitHub said instead of asserting one fixed cause', () => {
    // It used to always blame "allocation-run.yml is not on main". That became a lie the
    // moment the workflow landed (engine e58d967), and the real 422 went unnamed. Each
    // GitHub status has a different fix, so each must read differently.
    const m404 = describeOutcome(502, { status: 404 }).message;
    const m403 = describeOutcome(502, { status: 403 }).message;
    const m422 = describeOutcome(502, { status: 422 }).message;
    assert.match(m404, /allocation-run\.yml|not on main/i);
    assert.match(m403, /Actions is disabled|Actions: write/i);
    assert.match(m422, /rejected its inputs|different set/i);
    assert.equal(new Set([m404, m403, m422]).size, 3, 'each status must read differently');
    for (const [gh, msg] of [[404, m404], [403, m403], [422, m422]]) {
        assert.match(msg, new RegExp(`HTTP ${gh}`), 'the number itself must still be shown');
    }
    // And with nothing to go on it must not invent a cause.
    const bare = describeOutcome(502, {}).message;
    assert.match(bare, /GitHub refused the dispatch/i);
    assert.ok(!/allocation-run\.yml/i.test(bare), 'must not name a cause it was not told');
});

await test('an unknown status still produces a readable failure', () => {
    assert.equal(describeOutcome(418, {}).kind, 'failed');
});

await test('R2 is the authority on phase', () => {
    const out = interpretPoll({ phase: 'engine' }, { status: 'in_progress' });
    assert.equal(out.phase, 'engine');
    assert.equal(out.source, 'r2');
    assert.equal(out.done, false);
});

await test('a completed workflow with no in-flight record is still terminal', () => {
    // The job died before writing one. "Nothing" must not render as "still running".
    const out = interpretPoll(null, { status: 'completed', conclusion: 'failure', html_url: 'u' });
    assert.equal(out.phase, 'failed');
    assert.equal(out.done, true);
    assert.equal(out.source, 'github');
});

await test('a successful workflow with no record reads as done, not failed', () => {
    assert.equal(interpretPoll(null, { status: 'completed', conclusion: 'success' }).phase, 'done');
});

await test('queued with no record reports the workflow state, not a guessed phase', () => {
    const out = interpretPoll(null, { status: 'queued' });
    assert.equal(out.phase, null);
    assert.match(out.detail, /queued/);
    assert.equal(out.done, false);
});

await test('nothing anywhere is "waiting", not done', () => {
    const out = interpretPoll(null, null);
    assert.equal(out.done, false);
    assert.equal(out.phase, null);
});

await test('a rejection carries its reasons through to the panel', () => {
    const out = interpretPoll({ phase: 'rejected', reasons: ['bad branch code'] }, null);
    assert.equal(out.done, true);
    assert.deepEqual(out.reasons, ['bad branch code']);
});

await test('a blocked run is terminal and carries its run_status', () => {
    // E5: published as evidence, never latest. The panel says so using run_status.
    const out = interpretPoll({ phase: 'done', run_status: 'BLOCKED_BY_VALIDATION' }, null);
    assert.equal(out.done, true);
    assert.equal(out.runStatus, 'BLOCKED_BY_VALIDATION');
});

await test('the phase ladder matches the engine reporter', () => {
    assert.deepEqual(PHASES,
        ['validating', 'fetching_snapshot', 'engine', 'gates', 'publishing']);
    assert.equal(phaseIndex('gates'), 3);
    assert.equal(phaseIndex('done'), -1, 'terminal phases are not rungs on the ladder');
    assert.equal(isTerminal('done'), true);
    assert.equal(isTerminal('engine'), false);
});


/* ── 2026-12-02: the prepack toggle, selectable size windows, saved output ── */

await test('the prepack swap is a live FRESH setting, not a padlock', () => {
    // It was in LOCKED_SETTINGS as `use_prepacks` with `pending: true` until the engine
    // gained RunConfig.enable_prepack_swap on 2026-12-01. A padlock would now be a lie.
    assert.deepEqual(LOCKED_SETTINGS, [], 'nothing is locked today');
    const prepack = RUN_SETTINGS.find((s) => s.key === 'enable_prepack_swap');
    assert.ok(prepack, 'enable_prepack_swap is offered');
    assert.equal(prepack.type, 'bool');
    assert.equal(prepack.fallback, false, 'OFF by default, like the engine');
    assert.deepEqual(prepack.engines, ['FRESH'],
        'the replenishment engine opts out of the prepack pass entirely');
});

await test('the old RPL free-text window field is gone', () => {
    // One idea, one control. Two is how an operator sets one and forgets the other.
    assert.equal(RUN_SETTINGS.find((s) => s.key === 'excluded_windows'), undefined);
});

await test('the six size windows mirror the engine, in the engine order', () => {
    // SIZE_WINDOWS' own order, which is Kanishk's decision on curve shape of 2026-09-18
    // and NOT alphabetical. A picker that re-sorted them would misreport the try order.
    assert.deepEqual(SIZE_WINDOW_KEYS, [
        'XS-S-M-L-XL-XXL', 'XS-S-M-L-XL', 'S-M-L-XL-XXL', 'S-M-L-XL', 'M-L-XL-XXL', 'XS-S-M-L',
    ]);
});

await test('selecting every window, or none, narrows nothing', () => {
    // Both must send NOTHING: `included_windows: [all six]` and an absent key behave
    // identically in the engine, but only the absent key says "not narrowed" in
    // CONFIG_JSON, which is what a later reader reconstructs the run from.
    assert.deepEqual(windowSelection([], 'FRESH'), { include: [], exclude: [] });
    assert.deepEqual(windowSelection(SIZE_WINDOW_KEYS, 'FRESH'), { include: [], exclude: [] });
});

await test('a window selection comes back in SIZE_WINDOWS order, with its complement', () => {
    const out = windowSelection(['XS-S-M-L', 'S-M-L-XL'], 'FRESH');
    assert.deepEqual(out.include, ['S-M-L-XL', 'XS-S-M-L'], 'picked order is not kept');
    assert.deepEqual(out.exclude,
        ['XS-S-M-L-XL-XXL', 'XS-S-M-L-XL', 'S-M-L-XL-XXL', 'M-L-XL-XXL']);
});

await test('an unapproved window is dropped, never forwarded', () => {
    // The engine raises a ValueError on one -- minutes into a run.
    const out = windowSelection(['S-M-L-XL', 'L-XL-ONLY'], 'FRESH');
    assert.deepEqual(out.include, ['S-M-L-XL']);
});

await test('FRESH gets the window allowlist in config', () => {
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h',
        scope: { windows: ['S-M-L-XL', 'XS-S-M-L'] },
    });
    assert.deepEqual(body.config.included_windows, ['S-M-L-XL', 'XS-S-M-L']);
    assert.equal(body.rpl, undefined);
});

await test('RPL gets the complement as its denylist, and no allowlist', () => {
    // The two engines take opposite vocabularies for one idea. One control, converted
    // here, so the form never has to know which engine is which.
    const body = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', allocationType: 'RPL',
        scope: { windows: ['S-M-L-XL'] },
        rpl: { facility_minimum: true },
    });
    assert.equal(body.config.included_windows, undefined,
        'included_windows is a RunConfig field the RPL pass never reads');
    assert.deepEqual(body.rpl.excluded_windows,
        ['XS-S-M-L-XL-XXL', 'XS-S-M-L-XL', 'S-M-L-XL-XXL', 'M-L-XL-XXL', 'XS-S-M-L'],
        'every approved window except the one kept, in SIZE_WINDOWS order');
});

await test('the prepack swap is sent only when ON, and never on RPL', () => {
    // Omitted when off, so a default run's CONFIG_JSON is byte-identical to every run
    // written before the field existed -- the facility-minimum precedent.
    const off = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', settings: { enable_prepack_swap: false },
    });
    assert.equal('enable_prepack_swap' in off.config, false);

    const on = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', settings: { enable_prepack_swap: true },
    });
    assert.equal(on.config.enable_prepack_swap, true);

    const rpl = buildDispatchBody({
        category: 'jeans', snapshotHash: 'h', allocationType: 'RPL',
        settings: { enable_prepack_swap: true },
    });
    assert.equal('enable_prepack_swap' in rpl.config, false,
        'the RPL engine opts out of the pass; a record claiming it would be unreproducible');
});

await test('the save body carries the headline and never a stage', () => {
    // The SERVER stamps saved_at and the stage. A stage the browser could choose is a
    // stage the browser could skip.
    const body = buildSaveBody({
        category: 'jeans', runId: 'BWV2-1',
        record: { headline: { need_options: 10, allocated_options: 7, allocated_units: 90, fill_pct: 70 },
                  run_status: 'PASS', as_of_ts: '2026-12-01T10:00:00' },
        label: '  dec 1 drop  ',
    });
    assert.equal(body.run_id, 'BWV2-1');
    assert.equal(body.label, 'dec 1 drop');
    assert.equal(body.headline.allocated_units, 90);
    assert.equal(body.run_status, 'PASS');
    assert.equal('stage' in body, false);
    assert.equal('saved_at' in body, false);
});

await test('a second save reads as "already saved", not as a failure', () => {
    // Re-saving would move saved_at and, once stages exist, discard the history that is
    // the whole point. 409 is the right answer and must not read like an error.
    const out = describeSave(409, { record: { saved_at: '2026-12-02T09:30:00Z' } });
    assert.equal(out.kind, 'already');
    assert.match(out.message, /2026-12-02 09:30/);
    assert.equal(describeSave(404).kind, 'missing');
    assert.equal(describeSave(201, { record: {} }).kind, 'saved');
    assert.equal(describeSave(500).kind, 'failed');
});

await test('a CSV cell quotes commas and doubles quotes', () => {
    assert.equal(csvCell('plain'), 'plain');
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell(0), '0');
});

await test('the allocation CSV is built from the real options payload', () => {
    // The fixture is a real published run, so these are engine numbers rather than
    // numbers invented to make the assertion pass.
    const options = new Frame(readFixture(runPath('options')));
    const stores = new Frame(storesJson);
    const csv = allocationCsv(options, stores);
    const lines = csv.trim().split('\n');
    assert.equal(lines[0], CSV_COLUMNS.map((c) => c.header).join(','));
    assert.equal(lines.length - 1, options.rowCount, 'one line per allocated option');

    // Row 0 against the payload it came from, column by column where it is cheap.
    const cells = lines[1].split(',');
    assert.equal(cells[0], String(options.col('BRANCH_CODE')[0]));
    assert.equal(cells[2], options.label('FIT', 0));
    const total = CSV_COLUMNS.findIndex((c) => c.header === 'TOTAL_UNITS');
    assert.equal(cells[total], String(options.col('TOTAL_UNITS')[0]));
});

await test('the CSV survives a payload with no store names', () => {
    // A column the publisher did not write is an empty cell, never a thrown render.
    const options = new Frame(readFixture(runPath('options')));
    const csv = allocationCsv(options, null);
    // header + one line per row + the trailing newline's empty tail.
    assert.equal(csv.split('\n').length - 2, options.rowCount);
    const name = CSV_COLUMNS.findIndex((c) => c.header === 'STORE_NAME');
    assert.equal(csv.split('\n')[1].split(',')[name], '');
    assert.equal(storeNameIndex(null).size, 0);
});

await test('the CSV filename carries the whole provenance', () => {
    assert.equal(csvFilename('jeans', 'BWV2-20261201-1'), 'jeans_BWV2-20261201-1_allocation.csv');
});

await test('SO filter keeps chosen passes, renumbers item codes, drops SOs under 15, strips tags', async () => {
    const csv = '\uFEFFSales Order Code*,Sale Order Item Code*,Item SKU Code*,Shipping Address Line 1,Quantity,PASS,CANDIDATE_CLASS\r\n'
        + 'AAA74656,AAA746561,S1,"12, MG Road",10,LOOP1_SAME,FRESH\r\n'
        + 'AAA74656,AAA746562,S2,"12, MG Road",4,LOOP2_GLOBAL,FRESH\r\n'
        + 'AAA74656,AAA746563,S3,"12, MG Road",8,LOOP1_SAME,FRESH\r\n'
        + 'BBB74656,BBB746561,S1,x,5,LOOP1_SAME,FRESH\r\n';
    const rows = parseCsv(csv);
    assert.equal(rows[1][3], '12, MG Road');
    assert.deepEqual(soTagSummary(rows).passes.map((t) => t.value).sort(), ['LOOP1_SAME', 'LOOP2_GLOBAL']);
    const r = filterSo(rows, { passes: ['LOOP1_SAME'] });
    assert.equal(r.orders, 1);
    assert.equal(r.droppedOrders, 1);
    const out = parseCsv(r.csv);
    assert.deepEqual(out[0], ['Sales Order Code*', 'Sale Order Item Code*', 'Item SKU Code*', 'Shipping Address Line 1', 'Quantity']);
    assert.deepEqual(out.slice(1).map((x) => x[1]), ['AAA746561', 'AAA746562']);
    assert.equal(r.units, 18);
});

await test('save body holds stock by default and can opt out', async () => {
    assert.equal(buildSaveBody({ category: 'jeans', runId: 'X' }).hold, true);
    assert.equal(buildSaveBody({ category: 'jeans', runId: 'X', hold: false }).hold, false);
});

await test('dispatch sends facility_minimum_mode only when REMOVE', async () => {
    assert.equal(buildDispatchBody({ category: 'jeans', settings: { facility_minimum_mode: 'TOPUP' } }).config.facility_minimum_mode, undefined);
    assert.equal(buildDispatchBody({ category: 'jeans', settings: { facility_minimum_mode: 'REMOVE' } }).config.facility_minimum_mode, 'REMOVE');
    assert.equal(buildDispatchBody({ category: 'jeans', allocationType: 'RPL', settings: { facility_minimum_mode: 'REMOVE' } }).config.facility_minimum_mode, 'REMOVE');
});

await test('insights and compare read the summary payload', async () => {
    const summary = readFixture('runs/trousers/BWV2-20261007-174616-38da1c4d/summary.json');
    const bullets = insightBullets(summary);
    assert.ok(bullets.length >= 4);
    assert.ok(bullets[0].text.includes('76.4%'));
    const other = JSON.parse(JSON.stringify(summary));
    other.headline.allocated_units += 100;
    const rows = compareRows(summary, other);
    assert.equal(rows.find((r) => r.label === 'Allocated units').delta, 100);
    assert.equal(rows.find((r) => r.label === 'Fill %').delta, 0);
});

await test('SO filter counts a prepack code at its depth in the 15-unit rule', async () => {
    const csv = 'Sales Order Code*,Sale Order Item Code*,Item SKU Code*,Quantity,PASS,CANDIDATE_CLASS\r\n'
        + 'AAA1,AAA11,PP6-4JE1-01-001,2,PREPACK,PREPACK\r\n'
        + 'AAA1,AAA12,4JE1-01-28,1,LOOP1_SAME,FRESH\r\n'
        + 'AAA1,AAA13,4JE1-01-38,1,LOOP1_SAME,FRESH\r\n'
        + 'AAA1,AAA14,PP6-4JE1-01-002,1,PREPACK,PREPACK\r\n';
    const r = filterSo(parseCsv(csv), {});
    assert.equal(r.orders, 1, '3 packs (18) + 2 loose = 20 units: kept');
    assert.equal(r.units, 20);
});

console.log(`\n  ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
