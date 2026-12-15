// Tab A — Allocation Run.
//
// The one question: *what did this run do, and did it hold together?* What you see in
// two seconds: the identity line and the fit fill-rate spread.
//
// Five sections, in the plan's order:
//   1  KPI row, 6 cards          the four legacy cards' questions, re-rendered, + gates
//   2  Reconciliation strip      the Need Bar at company grain. This is the payload.
//   3  Fit Performance           dot strip + table sorted by shortfall share
//   4  Store performance         the Drill Rail, with TOP REASON and a WMS column
//   5  Policy footer             the RunConfig, auto-expanded when `exclude` is non-empty
//
// NOTHING ON THIS SCREEN IS DERIVED FROM A SUBSTITUTED THIRD TERM. `allocation_script.js`
// computed `unfilled = max(0, need - allocated)` and summed only two of the four passes,
// so every depth-fallback allocation was displayed as unfilled. Here need, allocated and
// unfilled are all read from the payload and the identity is asserted on screen.

import { MISSING, checkIdentity, dualGrain, fillPct, fmtInt, fmtPct } from '../format.js';
import { Frame, forEachRow } from '../columnar.js';
import { buildRail, renderRail } from '../components/drillrail.js';
import { dotStrip, sizeHistogram } from '../components/dotstrip.js';
import { compositeValue, kpiCard } from '../components/kpicard.js';
import { needBar } from '../components/needbar.js';
import { skeletonCards, skeletonTable } from '../components/skeleton.js';
import { closePickList, openPickList } from './dispatch.js';
import { compareCard, insightBullets, insightCharts } from '../components/insights.js';

const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const TIER = 1;

let host = null;
let expanded = new Set();
let lastKey = null;

export async function mount({ el }) {
    host = el;
    el.textContent = '';
    for (const id of ['kpis', 'insights', 'compare', 'strip', 'fits', 'stores', 'policy']) {
        const section = document.createElement('section');
        section.className = `run-section run-${id}`;
        section.dataset.section = id;
        el.appendChild(section);
    }
    el.querySelector('.run-kpis').appendChild(skeletonCards(6));
    el.querySelector('.run-stores').appendChild(skeletonTable(10, 5));
}

export async function update({ el, store, params, state }) {
    const cat = params.cat || 'trousers';
    const run = params.run;
    if (!run) {
        renderEmpty(el, 'Select a run from the picker above.');
        return;
    }

    const key = `${cat}/${run}`;
    if (key !== lastKey) {
        expanded = new Set();
        lastKey = key;
    }
    // Expansion state lives in the URL, so a shared link opens on the same rows.
    const drill = params.drill;
    if (drill) expanded = new Set(drill.split('~').filter(Boolean));

    let tier1;
    let options = null;
    try {
        tier1 = await store.tier(cat, run, TIER);
    } catch (err) {
        renderEmpty(el, `This run's core payloads could not be loaded: ${err.message}`);
        return;
    }
    // Tier 3 carries the per-size unit columns the fit histograms need. It is a bigger
    // fetch, so the section degrades to an em dash rather than blocking the rest of the
    // screen -- but it says why in the console. A bare `catch {}` here hid a real bug
    // (a guard reading has('FIT') against a payload publishing FIT_i) behind a column
    // of em dashes that looked exactly like "this run did not publish it".
    try {
        options = await store.payload(cat, run, 'options');
    } catch (err) {
        console.warn(`fit size histograms unavailable: ${err.message}`);
        options = null;
    }

    const { summary, meta, stores, store_fits: storeFits } = tier1;
    renderKpis(el.querySelector('.run-kpis'), summary, meta, store);
    renderInsights(el.querySelector('.run-insights'), summary);
    renderCompare(el.querySelector('.run-compare'), store, cat, run, params.vs, summary);
    renderStrip(el.querySelector('.run-strip'), summary);
    renderFits(el.querySelector('.run-fits'), summary, options);
    renderStores(el.querySelector('.run-stores'), stores, storeFits, state, params,
        { store, cat, run });
    renderPolicy(el.querySelector('.run-policy'), meta);
}

export function unmount() {
    // No chart library instances and no window listeners on this tab -- the rail's
    // toggles live on rows that are discarded with the subtree. The hook stays so the
    // phases that do add them have an obvious place to dispose them.
    //
    // The pick-list drawer IS disposed here: it is appended to <body> so it survives
    // this subtree being hidden, and a pick list opened from this tab would otherwise
    // stay pinned over every tab visited afterwards.
    closePickList();
    host = null;
}

// ---------------------------------------------------------------- 1b. insights + compare

function renderInsights(root, summary) {
    root.textContent = '';
    const head = document.createElement('h3');
    head.className = 'run-section-title';
    head.textContent = 'What this allocation did';
    root.appendChild(head);
    const list = document.createElement('ul');
    list.className = 'ins-bullets';
    for (const b of insightBullets(summary)) {
        const li = document.createElement('li');
        li.className = `ins-bullet ins-${b.tone}`;
        li.textContent = b.text;
        list.appendChild(li);
    }
    root.appendChild(list);
    root.appendChild(insightCharts(summary));
}

async function renderCompare(root, store, cat, run, vs, summary) {
    root.textContent = '';
    if (!vs || vs === run) {
        const p = document.createElement('p');
        p.className = 'ins-hint';
        p.textContent = 'Tip: pick a second saved allocation in VS (top bar) to compare the two side by side.';
        root.appendChild(p);
        return;
    }
    let other;
    try { other = await store.payload(cat, vs, 'summary'); } catch (err) {
        root.textContent = `The VS run's summary could not be loaded: ${err.message}`;
        return;
    }
    root.appendChild(compareCard(summary, other, run.slice(5, 20), vs.slice(5, 20)));
}

// ---------------------------------------------------------------- 1. KPI row

function renderKpis(root, summary, meta, store) {
    root.textContent = '';
    const h = summary.headline;
    const fits = Object.entries(summary.by_fit);

    // Trends come from the runs index, which is already loaded. With fewer than two
    // published runs there is no trend, and the sparkline renders its empty state
    // rather than a flat line implying eleven runs of stability nobody measured.
    const history = trendSeries(store, meta);

    const worst = fits.filter(([, f]) => f.fill_pct !== null)
        .sort((a, b) => a[1].fill_pct - b[1].fill_pct)[0];
    const atFull = fits.filter(([, f]) => f.fill_pct === 100).length;
    const withNeed = fits.filter(([, f]) => f.need > 0).length;
    const topShortfall = fits.filter(([, f]) => f.unfilled > 0)
        .sort((a, b) => b[1].unfilled - a[1].unfilled)[0];

    const status = summary.by_fulfilment_status || {};
    const gates = meta.gates || { passed: 0, total: 0, failed: 0, failed_checks: [] };
    const gatesOk = gates.failed === 0;

    root.appendChild(kpiCard({
        label: 'NEED',
        value: `${fmtInt(h.need_options)} opt`,
        sub: `${fmtInt(h.need_units)} u · avg depth ${h.avg_need_depth ?? MISSING}`,
        trend: history.need,
        trendLabel: 'need options, recent runs',
    }));

    root.appendChild(kpiCard({
        label: 'ALLOCATED',
        value: `${fmtInt(h.allocated_options)} opt`,
        sub: `${fmtInt(h.allocated_units)} u · ${fmtPct(h.fill_pct)} fill `
            + `· avg depth ${h.avg_allocated_depth ?? MISSING}`,
        trend: history.fill,
        trendLabel: 'fill rate, recent runs',
    }));

    root.appendChild(kpiCard({
        label: 'UNFILLED',
        // Read, never derived. See the module header.
        value: `${fmtInt(h.unfilled_options)} opt`,
        sub: topShortfall
            ? `${Math.round(topShortfall[1].unfilled / h.unfilled_options * 100)}% of shortfall in ${topShortfall[0]}`
            : 'no shortfall',
        trend: history.unfilled,
        trendLabel: 'unfilled options, recent runs',
    }));

    root.appendChild(kpiCard({
        label: 'FIT COVERAGE',
        value: `${atFull} / ${withNeed}`,
        sub: worst ? `worst: ${worst[0]} ${fmtPct(worst[1].fill_pct)}` : MISSING,
    }));

    root.appendChild(kpiCard({
        label: 'STORES',
        value: compositeValue([
            { n: status.FULLY_FULFILLED || 0, label: 'full' },
            { n: status.PARTIALLY_FULFILLED || 0, label: 'part' },
            { n: status.COMPLETELY_UNFULFILLED || 0, label: 'none', tone: 'warn' },
        ]),
        sub: `${status.ZERO_NEED || 0} zero-need · ${summary.starved_store_count || 0} starved`,
    }));

    // Card 6 is new and non-negotiable: gate status is a first-class citizen, not a
    // footnote at the bottom of a page nobody scrolls to.
    root.appendChild(kpiCard({
        label: 'GATES',
        value: `${gates.passed} / ${gates.total}`,
        sub: gatesOk ? 'all gates passed' : `FAILED: ${gates.failed_checks.join(', ')}`,
        tone: gatesOk ? '' : 'bad',
        onClick: () => toggleGateDrawer(root, gates),
    }));
}

function trendSeries(store, meta) {
    const empty = { need: null, fill: null, unfilled: null };
    const index = store.index;
    if (!index || !Array.isArray(index.runs)) return empty;
    const category = meta.run && meta.run.SPEC_KEY;
    const runs = index.runs
        .filter((r) => r.category === category && r.headline)
        .sort((a, b) => String(a.as_of_ts).localeCompare(String(b.as_of_ts)))
        .slice(-12);
    if (runs.length < 2) return empty;
    return {
        need: runs.map((r) => r.headline.need_options),
        fill: runs.map((r) => r.headline.fill_pct),
        unfilled: runs.map((r) => r.headline.unfilled_options),
    };
}

function toggleGateDrawer(root, gates) {
    const existing = root.parentElement.querySelector('.gate-drawer');
    if (existing) { existing.remove(); return; }
    const drawer = document.createElement('div');
    drawer.className = 'gate-drawer';
    const title = document.createElement('div');
    title.className = 'gate-drawer-title';
    title.textContent = `${gates.passed} of ${gates.total} gates passed`;
    drawer.appendChild(title);
    const body = document.createElement('div');
    body.className = 'gate-drawer-body';
    body.textContent = gates.failed
        ? `Failed: ${gates.failed_checks.join(', ')}`
        : 'No gate failed on this run. Operational files were written.';
    drawer.appendChild(body);
    root.insertAdjacentElement('afterend', drawer);
}

// ---------------------------------------------------------------- 2. strip

function renderStrip(root, summary) {
    root.textContent = '';
    const h = summary.headline;
    const title = sectionTitle('Reconciliation');
    root.appendChild(title);
    root.appendChild(needBar({
        need: h.need_options,
        allocated: h.allocated_options,
        unfilled: h.unfilled_options,
        byPass: summary.by_pass,
    }));

    // Segment counts inline, so the bar is readable without hovering it.
    const legend = document.createElement('div');
    legend.className = 'run-legend';
    const passes = [
        ['LOOP1_SAME', 'L1 SAME', 'nb-p1'], ['LOOP1_CROSS', 'L1 CROSS', 'nb-p2'],
        ['LOOP2_GLOBAL', 'L2 GLOBAL', 'nb-p3'], ['DEPTH_FALLBACK_GLOBAL', 'DEPTH FALLBACK', 'nb-p4'],
    ];
    for (const [key, label, cls] of passes) {
        legend.appendChild(legendItem(cls, label, summary.by_pass[key] || 0));
    }
    legend.appendChild(legendItem('nb-unfilled', 'UNFILLED', h.unfilled_options));
    root.appendChild(legend);

    if (!checkIdentity(h.need_options, h.allocated_options, h.unfilled_options).holds) {
        const warn = document.createElement('p');
        warn.className = 'run-identity-warning';
        warn.textContent = 'The published identity does not hold for this run. '
            + 'Treat every figure on this page as unreliable and check the gate drawer.';
        root.appendChild(warn);
    }
}

function legendItem(cls, label, value) {
    const item = document.createElement('span');
    item.className = 'run-legend-item';
    const swatch = document.createElement('span');
    swatch.className = `run-legend-swatch ${cls}`;
    item.appendChild(swatch);
    const text = document.createElement('span');
    text.textContent = `${label} ${fmtInt(value)}`;
    item.appendChild(text);
    return item;
}

// ---------------------------------------------------------------- 3. fits

function renderFits(root, summary, options) {
    root.textContent = '';
    root.appendChild(sectionTitle('Fit performance'));

    const fits = Object.entries(summary.by_fit).map(([fit, f]) => ({ fit, ...f }));
    const totalUnfilled = summary.headline.unfilled_options || 0;

    const split = document.createElement('div');
    split.className = 'run-fits-split';

    const left = document.createElement('div');
    left.className = 'run-fits-chart';
    left.appendChild(dotStrip(
        fits.map((f) => ({ fit: f.fit, fillPct: f.fill_pct, need: f.need, unfilled: f.unfilled })),
        summary.headline.fill_pct,
    ));
    split.appendChild(left);

    const right = document.createElement('div');
    right.className = 'run-fits-table';
    right.appendChild(fitTable(fits, totalUnfilled, perFitSizes(options)));
    split.appendChild(right);

    root.appendChild(split);
}

/** Units by size per fit, from the tier-3 options payload. Null when it is not loaded. */
function perFitSizes(options) {
    if (!(options instanceof Frame) || !options.has('FIT')) return null;
    const columns = SIZES.map((s) => `UNITS_${s}`);
    if (!columns.every((c) => options.has(c))) return null;
    const out = new Map();
    const arrays = columns.map((c) => options.col(c));
    forEachRow(options.all(), options.rowCount, (i) => {
        const fit = options.label('FIT', i);
        let row = out.get(fit);
        if (!row) { row = SIZES.map(() => 0); out.set(fit, row); }
        arrays.forEach((arr, s) => { row[s] += arr[i]; });
    });
    return out;
}

function fitTable(fits, totalUnfilled, sizesByFit) {
    const table = document.createElement('table');
    table.className = 'fit-table';

    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    // Sorted by shortfall share descending. The default sort is an editorial statement:
    // the fit costing the most options is the first thing read.
    for (const [label, cls] of [['FIT', 'ft-label'], ['NEED', 'ft-num'],
        ['OPT · UNITS (FILL)', 'ft-num'], ['SHORTFALL', 'ft-num'],
        ['SHARE', 'ft-num'], ['SIZES', 'ft-sizes'], ['', 'ft-bar']]) {
        const th = document.createElement('th');
        th.className = cls;
        th.textContent = label;
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const sorted = [...fits].sort((a, b) => b.unfilled - a.unfilled || a.fit.localeCompare(b.fit));
    for (const f of sorted) {
        const tr = document.createElement('tr');
        tr.className = 'ft-row';
        if (f.structurally_capped) tr.classList.add('ft-capped');

        const name = document.createElement('td');
        name.className = 'ft-label';
        name.textContent = f.fit;
        if (f.choke_sizes && f.choke_sizes.length) {
            const chip = document.createElement('span');
            chip.className = 'ft-choke';
            chip.textContent = `0 ${f.choke_sizes.join('/')}`;
            chip.title = `${f.choke_sizes.join(', ')} at zero nationally for this fit`;
            name.appendChild(chip);
        }
        tr.appendChild(name);

        tr.appendChild(cell('ft-num', fmtInt(f.need)));
        tr.appendChild(cell('ft-num ft-grain',
            f.need === 0 ? MISSING : dualGrain(f.allocated, f.units, f.need)));
        tr.appendChild(cell('ft-num', fmtInt(f.unfilled)));
        tr.appendChild(cell('ft-num ft-share',
            totalUnfilled ? fmtPct(f.unfilled / totalUnfilled * 100, 0) : MISSING));

        const sizes = document.createElement('td');
        sizes.className = 'ft-sizes';
        const counts = sizesByFit && sizesByFit.get(f.fit);
        if (counts) sizes.appendChild(sizeHistogram(SIZES, counts));
        else sizes.textContent = MISSING;
        tr.appendChild(sizes);

        const bar = document.createElement('td');
        bar.className = 'ft-bar';
        bar.appendChild(needBar({
            need: f.need, allocated: f.allocated, unfilled: f.unfilled, showIdentity: false,
        }));
        tr.appendChild(bar);

        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    return table;
}

// ---------------------------------------------------------------- 4. stores

function renderStores(root, stores, storeFits, state, params, ctx) {
    root.textContent = '';
    root.appendChild(sectionTitle('Store performance'));

    const level1 = params.l1 || 'cluster';
    root.appendChild(levelPicker(level1, state));

    const branchBlocked = new Map();
    const branchWms = new Map();
    forEachRow(stores.all(), stores.rowCount, (i) => {
        branchBlocked.set(stores.col('BRANCH_CODE')[i], stores.col('BLOCKED_QTY')[i]);
        branchWms.set(stores.col('BRANCH_CODE')[i], stores.label('WMS_STATUS', i));
    });

    const wrap = document.createElement('div');
    wrap.className = 'run-rail';
    const root_ = buildRail(stores, storeFits, { level1 });
    renderRail(wrap, root_, {
        expanded,
        onToggle: (key) => {
            if (expanded.has(key)) expanded.delete(key);
            else expanded.add(key);
            state.patch({ drill: [...expanded].join('~') });
        },
        extraColumns: [{
            // The pick list is a lookup, not a page -- it opens from any store row on
            // any tab, which is what retiring Store Mapping means in practice.
            label: 'PICK',
            cls: 'dr-pick',
            render: (node) => {
                if (node.level !== 2) return null;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'dr-pick-btn';
                btn.textContent = 'list';
                btn.title = `Pick list for ${node.label}`;
                btn.addEventListener('click', () => {
                    openPickList(ctx.store, ctx.cat, ctx.run, node.branch, node.label);
                });
                return btn;
            },
        }, {
            label: 'WMS',
            cls: 'dr-num dr-wms',
            // Only meaningful at store grain: blocked units are a per-branch WMS fact,
            // and summing them up the tree would invent a company-level "blocked" number
            // that no gate produces. Higher levels say so with an em dash.
            render: (node) => {
                if (node.level !== 2) return null;
                const blocked = branchBlocked.get(node.branch);
                if (blocked === undefined) return null;
                if (blocked > 0) {
                    const span = document.createElement('span');
                    span.className = 'dr-blocked';
                    span.textContent = `${fmtInt(blocked)} blocked`;
                    return span;
                }
                return branchWms.get(node.branch) === 'NO_ALLOCATION' ? 'no alloc' : 'ok';
            },
        }],
    });
    root.appendChild(wrap);
}

function levelPicker(current, state) {
    const wrap = document.createElement('div');
    wrap.className = 'run-level-picker';
    const label = document.createElement('span');
    label.className = 'run-level-label';
    label.textContent = 'LEVEL 1';
    wrap.appendChild(label);
    for (const [key, text] of [['cluster', 'Cluster'], ['zone', 'Zone'], ['poc', 'POC']]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `run-level-btn${key === current ? ' is-active' : ''}`;
        btn.textContent = text;
        btn.addEventListener('click', () => state.patch({ l1: key, drill: '' }));
        wrap.appendChild(btn);
    }
    return wrap;
}

// ---------------------------------------------------------------- 5. policy

function renderPolicy(root, meta) {
    root.textContent = '';
    let config = {};
    try {
        config = JSON.parse((meta.run && meta.run.CONFIG_JSON) || '{}');
    } catch {
        config = {};
    }
    const exclude = config.exclude || {};
    const excluded = Object.entries(exclude)
        .filter(([, v]) => Array.isArray(v) && v.length > 0);
    const excludedCount = excluded.reduce((a, [, v]) => a + v.length, 0);

    const details = document.createElement('details');
    details.className = 'run-policy-drawer';
    // Auto-expanded whenever a run-scoped exclusion is present. The standing worry is an
    // exclusion carried in by accident with nobody noticing -- the 25-branch one-off of
    // 2026-10-01 is the cautionary tale -- so this one never hides itself.
    if (excludedCount > 0) details.open = true;

    const summaryEl = document.createElement('summary');
    summaryEl.className = 'run-policy-summary';
    summaryEl.textContent = excludedCount > 0
        ? `Run configuration — ${excludedCount} run-scoped exclusion(s) active`
        : 'Run configuration';
    if (excludedCount > 0) summaryEl.classList.add('run-policy-alert');
    details.appendChild(summaryEl);

    const body = document.createElement('div');
    body.className = 'run-policy-body';
    const rows = [
        ['Category', config.category],
        ['Priority method', config.priority_method],
        ['Colour guardrail', boolLabel(config.enable_colour_guardrail)],
        ['Depth fallback', boolLabel(config.enable_depth_fallback)],
        // Rendered as an em dash when the filter did not run, never as a store count
        // that implies it did.
        ['Delivery filter', boolLabel(config.delivery_filter_enabled)],
        ['Family policy', meta.run && meta.run.FAMILY_POLICY],
        ['Rule version', meta.run && meta.run.RULE_VERSION],
        ['Engine SHA', meta.run && meta.run.ENGINE_GIT_SHA],
        ['Input mode', meta.run && meta.run.INPUT_MODE],
        ['Entry point', meta.run && meta.run.ENTRY_POINT],
    ];
    for (const [label, value] of rows) body.appendChild(policyRow(label, value));
    for (const [dimension, values] of excluded) {
        body.appendChild(policyRow(`Excluded ${dimension}`, values.join(', '), true));
    }
    details.appendChild(body);
    root.appendChild(details);
}

function boolLabel(value) {
    if (value === true) return 'ON';
    if (value === false) return 'OFF';
    return null;
}

function policyRow(label, value, alert = false) {
    const row = document.createElement('div');
    row.className = `run-policy-row${alert ? ' run-policy-row-alert' : ''}`;
    const l = document.createElement('span');
    l.className = 'run-policy-key';
    l.textContent = label;
    row.appendChild(l);
    const v = document.createElement('span');
    v.className = 'run-policy-value';
    v.textContent = value === null || value === undefined || value === '' ? MISSING : String(value);
    row.appendChild(v);
    return row;
}

// ---------------------------------------------------------------- helpers

function sectionTitle(text) {
    const h = document.createElement('h3');
    h.className = 'run-section-title';
    h.textContent = text;
    return h;
}

function cell(className, text) {
    const td = document.createElement('td');
    td.className = className;
    td.textContent = text;
    return td;
}

function renderEmpty(el, message) {
    for (const section of el.querySelectorAll('.run-section')) section.textContent = '';
    const note = document.createElement('p');
    note.className = 'run-empty';
    note.textContent = message;
    el.querySelector('.run-kpis').appendChild(note);
}
