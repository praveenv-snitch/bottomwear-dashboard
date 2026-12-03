// Tab C — Warehouse Dispatch.
//
// The one question: *what ships, from where, and is any of it blocked?* What you see in
// two seconds: blocked units, a number that must be 0.
//
//   1  5 KPI cards        DISPATCH · BLOCKED · RESIDUAL · BY FACILITY · LINES
//   2  Blocked rows       first and expanded when > 0; one satisfied line when 0
//   3  Dispatch matrix    facility > warehouse > fit > SKU, XS-XXL, Dispatch|Residual
//   4  Store pick list    a drawer, loading mapping/{branch} on demand
//
// THE MEASURE IS `DISPATCH_QTY`, NOT `ALLOCATED_QTY`. On a multi-facility split
// `wms_mapping` repeats the parent allocation on every split row, so the obvious column
// double-counts -- 21,623 against a true 21,186 on the 2026-10-07 trousers run. The
// publisher resolves this and `check()` refuses a run whose facility totals disagree
// with the headline, so this tab and the Allocation Run tab cannot drift apart.
//
// This tab replaces Store Mapping, whose "Alert SKUs" KPI was a Tight/Short heuristic.
// The replacement is the engine's own gate, `WMS_100_PERCENT_FEASIBLE`: authoritative
// rather than inferred.

import { MISSING, fmtInt, fmtPct } from '../format.js';
import { Frame, forEachRow, groupTree } from '../columnar.js';
import { compositeValue, kpiCard } from '../components/kpicard.js';
import { skeletonCards, skeletonTable } from '../components/skeleton.js';

const SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
const LEVELS = ['FACILITY', 'WAREHOUSE_LOCATION', 'FIT', 'SKU_GROUP'];
const WMS_GATE = 'WMS_100_PERCENT_FEASIBLE';

let expanded = new Set();
let lastKey = null;

export async function mount({ el }) {
    el.textContent = '';
    for (const id of ['kpis', 'blocked', 'matrix']) {
        const section = document.createElement('section');
        section.className = `run-section disp-${id}`;
        section.dataset.section = id;
        el.appendChild(section);
    }
    el.querySelector('.disp-kpis').appendChild(skeletonCards(5));
    el.querySelector('.disp-matrix').appendChild(skeletonTable(10, 9));
}

export async function update({ el, store, params, state }) {
    const cat = params.cat || 'trousers';
    const run = params.run;
    if (!run) {
        el.querySelector('.disp-kpis').textContent = '';
        const note = document.createElement('p');
        note.className = 'run-empty';
        note.textContent = 'Select a run from the picker above.';
        el.querySelector('.disp-kpis').appendChild(note);
        return;
    }

    const key = `${cat}/${run}`;
    if (key !== lastKey) { expanded = new Set(); lastKey = key; }
    if (params.dispatch_drill) expanded = new Set(params.dispatch_drill.split('~').filter(Boolean));

    let tier1;
    let tier3;
    try {
        tier1 = await store.tier(cat, run, 1);
        // Tier 3 is this tab's own tier -- the matrix is the page, so unlike the fit
        // histograms on Tab A there is nothing to render without it.
        tier3 = await store.tier(cat, run, 3);
    } catch (err) {
        el.querySelector('.disp-kpis').textContent = '';
        const note = document.createElement('p');
        note.className = 'run-empty';
        note.textContent = `Dispatch data could not be loaded: ${err.message}`;
        el.querySelector('.disp-kpis').appendChild(note);
        return;
    }

    const { summary, meta, validation } = tier1;
    const { warehouses, residual, wms_blocked: blocked } = tier3;

    renderKpis(el.querySelector('.disp-kpis'), summary, warehouses, residual);
    renderBlocked(el.querySelector('.disp-blocked'), blocked, validation, summary);
    renderMatrix(el.querySelector('.disp-matrix'), warehouses, residual, params, state, {
        cat, run, store,
    });
}

export function unmount() {
    closePickList();
}

/**
 * The drawer is appended to <body>, not to a tab subtree, because it overlays the whole
 * page. That means no tab's subtree removal takes it away, so whichever tab can open it
 * must also close it on leave -- otherwise a pick list opened from the Allocation Run
 * tab stays pinned over every other tab you then visit.
 */
export function closePickList() {
    const drawer = document.querySelector('.pick-drawer');
    if (drawer) drawer.remove();
}

// ---------------------------------------------------------------- 1. KPIs

function renderKpis(root, summary, warehouses, residual) {
    root.textContent = '';
    const dispatch = warehouses.sum('DISPATCH_QTY', warehouses.all());
    const blockedUnits = warehouses.sum('BLOCKED_QTY', warehouses.all());
    const residualUnits = residual.has('END_QTY')
        ? residual.sum('END_QTY', residual.all()) : null;
    const facilities = Object.entries(summary.by_facility || {})
        .sort((a, b) => b[1].units - a[1].units);

    root.appendChild(kpiCard({
        label: 'DISPATCH',
        value: `${fmtInt(dispatch)} u`,
        sub: `${fmtInt(summary.headline.allocated_options)} options · reconciles to the run`,
    }));

    // Must be 0. Red when it is not -- this is one of red's two reserved uses, because
    // a blocked unit genuinely stops a dispatch.
    root.appendChild(kpiCard({
        label: 'BLOCKED',
        value: `${fmtInt(blockedUnits)} u`,
        sub: blockedUnits > 0
            ? `${WMS_GATE} did not hold`
            : `${WMS_GATE} held`,
        tone: blockedUnits > 0 ? 'bad' : '',
    }));

    root.appendChild(kpiCard({
        label: 'RESIDUAL',
        value: residualUnits === null ? MISSING : `${fmtInt(residualUnits)} u`,
        sub: residualUnits === null ? 'not published for this run'
            : `${fmtInt(residual.rowCount)} SKU × size × warehouse rows left`,
    }));

    root.appendChild(kpiCard({
        label: 'BY FACILITY',
        value: facilities.length
            ? compositeValue(facilities.map(([name, f]) => ({
                n: fmtInt(f.units), label: shortFacility(name),
            })))
            : MISSING,
        sub: facilities.length
            ? `${facilities.length} facilities · ${fmtInt(facilities.reduce((a, [, f]) => a + f.units, 0))} u total`
            : 'no facility rollup published',
    }));

    root.appendChild(kpiCard({
        label: 'LINES',
        value: fmtInt(warehouses.rowCount),
        sub: `facility × warehouse × fit × SKU × size`,
    }));
}

/** `SAPL-NORTH-TAURU` -> `TAURU`. The prefix is on every facility and carries nothing. */
function shortFacility(name) {
    return String(name).replace(/^SAPL-/, '').replace(/^NORTH-/, '');
}

// ---------------------------------------------------------------- 2. blocked

function renderBlocked(root, blocked, validation, summary) {
    root.textContent = '';
    const rows = blocked instanceof Frame ? blocked.rowCount : 0;
    const gate = gateRow(validation, WMS_GATE);

    if (rows === 0) {
        // Collapsed to a single satisfied line. Blocked rows are the only thing here
        // that can stop a dispatch, so they sit above what people came for -- but at
        // zero they should cost one line, not a panel.
        const line = document.createElement('p');
        line.className = 'disp-blocked-ok';
        line.textContent = gate
            ? `✓ No blocked units. ${WMS_GATE}: ${gate}.`
            : '✓ No blocked units.';
        root.appendChild(line);
        return;
    }

    root.appendChild(sectionTitle('Blocked — these will not dispatch'));
    const warn = document.createElement('p');
    warn.className = 'disp-blocked-warn';
    warn.textContent = `${fmtInt(rows)} blocked row(s). `
        + `${WMS_GATE}${gate ? `: ${gate}` : ''}. `
        + 'Operational files for this run should not be dispatched until these are resolved.';
    root.appendChild(warn);

    const table = document.createElement('table');
    table.className = 'disp-blocked-table';
    const columns = ['BRANCH_CODE', 'SKU_GROUP', 'FIT', 'FACILITY', 'WMS_REASON_CODES']
        .filter((c) => blocked.has(c));
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const c of columns) {
        const th = document.createElement('th');
        th.textContent = c.replace(/_/g, ' ');
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    forEachRow(blocked.all(), blocked.rowCount, (i) => {
        const tr = document.createElement('tr');
        for (const c of columns) {
            const td = document.createElement('td');
            td.textContent = blocked.label(c, i) || MISSING;
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    root.appendChild(table);
}

function gateRow(validation, check) {
    if (!(validation instanceof Frame) || !validation.has('CHECK')) return null;
    let status = null;
    forEachRow(validation.all(), validation.rowCount, (i) => {
        if (validation.label('CHECK', i) === check) {
            status = validation.has('STATUS') ? validation.label('STATUS', i) : 'present';
        }
    });
    return status;
}

// ---------------------------------------------------------------- 3. matrix

function renderMatrix(root, warehouses, residual, params, state, ctx) {
    root.textContent = '';
    const view = params.view === 'residual' ? 'residual' : 'dispatch';

    const head = document.createElement('div');
    head.className = 'disp-matrix-head';
    head.appendChild(sectionTitle('Dispatch matrix'));
    head.appendChild(viewToggle(view, state));
    root.appendChild(head);

    if (view === 'residual' && !(residual instanceof Frame)) {
        const note = document.createElement('p');
        note.className = 'run-empty';
        note.textContent = 'Residual was not published for this run.';
        root.appendChild(note);
        return;
    }

    // One table, one measure swap -- replacing the two separate panel sets the old
    // Store Mapping / Allocation Intelligence pages used. Residual has no fit or
    // facility, so that view groups by what it actually carries rather than inventing
    // the levels it lacks.
    const source = view === 'dispatch' ? warehouses : residual;
    const levels = (view === 'dispatch' ? LEVELS : ['WAREHOUSE_LOCATION', 'SKU_GROUP'])
        .filter((c) => source.has(c));
    const measure = view === 'dispatch' ? 'DISPATCH_QTY' : 'END_QTY';

    const sizeTotals = sizeBreakdown(source, levels, measure);
    const tree = groupTree(source, levels, [measure]);

    const wrap = document.createElement('div');
    wrap.className = 'disp-matrix-wrap';
    wrap.appendChild(matrixTable(tree, sizeTotals, measure, view, state, ctx));
    root.appendChild(wrap);
}

/** measure by node path x size, so the six size columns need no second grouping pass. */
function sizeBreakdown(frame, levels, measure) {
    const totals = new Map();
    const values = frame.col(measure);
    forEachRow(frame.all(), frame.rowCount, (i) => {
        const size = frame.has('SIZE') ? frame.label('SIZE', i) : null;
        if (!size) return;
        let path = '';
        for (const column of levels) {
            const value = frame.label(column, i);
            path = path ? `${path}>${value}` : value;
            let row = totals.get(path);
            if (!row) { row = {}; totals.set(path, row); }
            row[size] = (row[size] || 0) + values[i];
        }
        const all = totals.get('ALL') || {};
        all[size] = (all[size] || 0) + values[i];
        totals.set('ALL', all);
    });
    return totals;
}

function viewToggle(current, state) {
    const wrap = document.createElement('div');
    wrap.className = 'disp-view-toggle';
    const label = document.createElement('span');
    label.className = 'run-level-label';
    label.textContent = 'VIEW';
    wrap.appendChild(label);
    for (const [key, text] of [['dispatch', 'Dispatch'], ['residual', 'Residual']]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `run-level-btn${key === current ? ' is-active' : ''}`;
        btn.textContent = text;
        btn.addEventListener('click', () => state.patch({ view: key, dispatch_drill: '' }));
        wrap.appendChild(btn);
    }
    return wrap;
}

function matrixTable(tree, sizeTotals, measure, view, state, ctx) {
    const table = document.createElement('table');
    table.className = 'drill-rail disp-matrix-table';

    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const [label, cls] of [['LEVEL', 'dr-label'], ['UNITS', 'dr-num']]) {
        const th = document.createElement('th');
        th.className = cls;
        th.textContent = label;
        hr.appendChild(th);
    }
    for (const size of SIZES) {
        const th = document.createElement('th');
        th.className = 'dr-num disp-size';
        th.textContent = size;
        hr.appendChild(th);
    }
    const pctTh = document.createElement('th');
    pctTh.className = 'dr-num dr-pct';
    pctTh.textContent = view === 'dispatch' ? 'SHARE' : 'DEPLETION';
    hr.appendChild(pctTh);
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const total = tree[measure] || 0;
    const rows = flatten(tree, expanded);
    for (const node of rows) {
        tbody.appendChild(matrixRow(node, sizeTotals, measure, total, state, ctx));
    }
    table.appendChild(tbody);
    return table;
}

function flatten(root, open) {
    const out = [{ ...root, label: 'ALL FACILITIES', level: 0 }];
    const walk = (node) => {
        for (const child of node.children || []) {
            out.push(child);
            if (open.has(child.key) && child.children) walk(child);
        }
    };
    walk(root);
    return out;
}

function matrixRow(node, sizeTotals, measure, total, state, ctx) {
    const tr = document.createElement('tr');
    tr.className = `dr-row dr-l${Math.min(node.level, 3)}`;

    const labelCell = document.createElement('td');
    labelCell.className = 'dr-label';
    if (node.children && node.children.length && node.level > 0) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'dr-toggle';
        toggle.setAttribute('aria-expanded', String(expanded.has(node.key)));
        toggle.textContent = expanded.has(node.key) ? '−' : '+';
        toggle.addEventListener('click', () => {
            if (expanded.has(node.key)) expanded.delete(node.key);
            else expanded.add(node.key);
            state.patch({ dispatch_drill: [...expanded].join('~') });
        });
        labelCell.appendChild(toggle);
    }
    const text = document.createElement('span');
    text.className = 'dr-label-text';
    text.textContent = node.level === 1 ? shortFacility(node.label) : node.label;
    labelCell.appendChild(text);
    tr.appendChild(labelCell);

    const units = document.createElement('td');
    units.className = 'dr-num';
    units.textContent = fmtInt(node[measure]);
    tr.appendChild(units);

    const sizes = sizeTotals.get(node.level === 0 ? 'ALL' : node.key) || {};
    for (const size of SIZES) {
        const td = document.createElement('td');
        td.className = 'dr-num disp-size';
        const value = sizes[size];
        if (value === undefined) {
            // A size this branch never ships. An em dash, not a zero -- and a fit whose
            // XXL column is an em dash across every facility is the BELLBOTTOM case,
            // visible here without opening Diagnostics.
            td.textContent = MISSING;
            td.classList.add('disp-size-none');
        } else {
            td.textContent = fmtInt(value);
        }
        tr.appendChild(td);
    }

    const pct = document.createElement('td');
    pct.className = 'dr-num dr-pct';
    pct.textContent = total > 0 ? fmtPct((node[measure] / total) * 100) : MISSING;
    tr.appendChild(pct);

    return tr;
}

// ---------------------------------------------------------------- 4. pick list

/**
 * The only surviving piece of Store Mapping, and correctly a lookup rather than a page.
 *
 * `wms_mapping` is most of the 6.5 MB the old dashboard downloaded before it could
 * render anything, and nobody ever wanted all of it at once. Sharded per branch, a
 * drawer costs one ~1 KB fetch and the other 122 stores cost nothing.
 */
export async function openPickList(store, cat, run, branch, storeName) {
    const existing = document.querySelector('.pick-drawer');
    if (existing) existing.remove();

    const drawer = document.createElement('aside');
    drawer.className = 'pick-drawer';
    const head = document.createElement('div');
    head.className = 'pick-drawer-head';
    const title = document.createElement('span');
    title.textContent = `Pick list — ${storeName || branch}`;
    head.appendChild(title);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'pick-drawer-close';
    close.textContent = '×';
    close.addEventListener('click', () => drawer.remove());
    head.appendChild(close);
    drawer.appendChild(head);

    const body = document.createElement('div');
    body.className = 'pick-drawer-body';
    body.appendChild(skeletonTable(8, 5));
    drawer.appendChild(body);
    document.body.appendChild(drawer);

    let shard;
    try {
        shard = await store.mapping(cat, run, branch);
    } catch (err) {
        body.textContent = `Pick list unavailable for branch ${branch}: ${err.message}`;
        return drawer;
    }

    body.textContent = '';
    const columns = ['ITEM_SKUCODE', 'SIZE', 'FACILITY', 'WMS_FEASIBLE_QTY', 'BLOCKED_QTY']
        .filter((c) => shard.has(c));
    const table = document.createElement('table');
    table.className = 'pick-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const c of columns) {
        const th = document.createElement('th');
        th.textContent = c.replace(/_QTY$/, '').replace(/_/g, ' ');
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    let units = 0;
    forEachRow(shard.all(), shard.rowCount, (i) => {
        const tr = document.createElement('tr');
        for (const c of columns) {
            const td = document.createElement('td');
            const numeric = c.endsWith('_QTY');
            td.className = numeric ? 'dr-num' : '';
            td.textContent = numeric
                ? fmtInt(shard.col(c)[i])
                : (c === 'FACILITY' ? shortFacility(shard.label(c, i)) : shard.label(c, i));
            tr.appendChild(td);
        }
        if (shard.has('WMS_FEASIBLE_QTY')) units += shard.col('WMS_FEASIBLE_QTY')[i];
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    body.appendChild(table);

    const foot = document.createElement('div');
    foot.className = 'pick-drawer-foot';
    foot.textContent = `${fmtInt(shard.rowCount)} line(s) · ${fmtInt(units)} units`;
    body.appendChild(foot);
    return drawer;
}

// ---------------------------------------------------------------- helpers

function sectionTitle(text) {
    const h = document.createElement('h3');
    h.className = 'run-section-title';
    h.textContent = text;
    return h;
}
