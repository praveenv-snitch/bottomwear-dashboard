// The Drill Rail -- one table, one column set, four levels as sibling rows in a single
// <tbody> with indent and a left accent. Never a nested table: Part 1's columns drifted
// out of alignment exactly that way, and the fix was to stop nesting.
//
//   level 0  COMPANY            pinned, non-collapsible, labelled with the active filter
//   level 1  CLUSTER | ZONE | POC   selectable -- a fixed Zone level would spend a whole
//                                  tier on two rows (this run has NORTH and SOUTH)
//   level 2  STORE
//   level 3  STORE x FIT
//
// Two rules that are the reason this component exists at all:
//
// 1. PERCENTAGES ARE RECOMPUTED FROM SUMMED NUMERATORS AND DENOMINATORS, never averaged
//    over children. Averaging store percentages gives a different -- and flattering --
//    number from the true one, and that misleading mean is what the whole design is
//    fighting.
//
// 2. IF A CHILD IS MISSING, THE PARENT IS MISSING. Not a sum over the children that
//    happened to have a value.
//
// Unit grain at store x fit is READ, never derived. `publish_run.py` publishes
// ALLOCATED_UNITS on store_fits for exactly this reason: the obvious browser-side
// derivation is wrong, measured on the P1 trousers run --
//    store_fits  sum(ALLOCATED x DEPTH) = 21,270
//    headline    allocated_units        = 21,186
// because DEPTH is the INTENDED depth and the 27 DEPTH_FALLBACK_GLOBAL options ship at
// less. A run published before that column existed has no unit grain at this level, and
// those rows render an em dash rather than the plausible wrong number.

import { forEachRow } from '../columnar.js';
import { DUAL_GRAIN_HEADER, MISSING, dualGrain, fillPct, fmtInt, fmtPct } from '../format.js';

export const LEVEL1 = {
    cluster: { column: 'CLUSTER', label: 'CLUSTER' },
    zone: { column: 'ZONE', label: 'ZONE' },
    poc: { column: 'CLUSTER_POC', label: 'POC' },
};

const UNITS_UNAVAILABLE = null;

function emptyNode(level, key, label) {
    return {
        level,
        key,
        label,
        need: 0,
        allocated: 0,
        unfilled: 0,
        units: 0,
        unitsKnown: true,
        children: null,
    };
}

function accumulate(node, { need, allocated, unfilled, units }) {
    node.need += need;
    node.allocated += allocated;
    node.unfilled += unfilled;
    if (units === UNITS_UNAVAILABLE) node.unitsKnown = false;
    else node.units += units;
}

function finish(node) {
    if (!node.unitsKnown) node.units = UNITS_UNAVAILABLE;
    node.fillPct = fillPct(node.allocated, node.need);
    node.identityHolds = node.need === node.allocated + node.unfilled;
    return node;
}

/**
 * Build the whole tree from the two tier-1 frames. Pure: no DOM, no fetch.
 *
 * @param {Frame} stores     columns BRANCH_CODE, STORE_NAME, NEED_OPTIONS,
 *                           ALLOCATED_OPTIONS, UNFILLED_OPTIONS, PLANNED_UNITS, and the
 *                           coded CLUSTER_i / ZONE_i / CLUSTER_POC_i
 * @param {Frame} storeFits  columns BRANCH_CODE, NEED, ALLOCATED, UNFILLED, NORMALIZED_FIT_i
 * @param {object} opts
 * @param {'cluster'|'zone'|'poc'} opts.level1
 * @param {Uint32Array} [opts.storeBits] a filter over stores; the company row is labelled with it
 * @param {string} [opts.filterLabel]
 */
export function buildRail(stores, storeFits, { level1 = 'cluster', storeBits = null, filterLabel = '' } = {}) {
    const spec = LEVEL1[level1];
    if (!spec) throw new RangeError(`unknown level 1: ${level1}`);

    const bits = storeBits || stores.all();
    const company = emptyNode(0, 'COMPANY', filterLabel ? `COMPANY (filtered: ${filterLabel})` : 'COMPANY');
    const groups = new Map();
    const storeByBranch = new Map();

    forEachRow(bits, stores.rowCount, (i) => {
        const branch = stores.col('BRANCH_CODE')[i];
        const figures = {
            need: stores.col('NEED_OPTIONS')[i],
            allocated: stores.col('ALLOCATED_OPTIONS')[i],
            unfilled: stores.col('UNFILLED_OPTIONS')[i],
            units: stores.col('PLANNED_UNITS')[i],
        };
        const storeNode = emptyNode(2, branch, stores.col('STORE_NAME')[i]);
        storeNode.branch = branch;
        accumulate(storeNode, figures);
        storeByBranch.set(branch, storeNode);

        const groupKey = stores.label(spec.column, i) || MISSING;
        let group = groups.get(groupKey);
        if (!group) {
            group = emptyNode(1, groupKey, groupKey);
            group.children = [];
            groups.set(groupKey, group);
        }
        group.children.push(storeNode);
        accumulate(group, figures);
        accumulate(company, figures);
    });

    // Level 3 is attached per store. ALLOCATED_UNITS is read when the run published it
    // and is UNITS_UNAVAILABLE when it did not -- never ALLOCATED x DEPTH. The store
    // above keeps its own PLANNED_UNITS either way, so an older run loses the fit-level
    // unit figure without losing the store-level one.
    const fitUnits = storeFits.has('ALLOCATED_UNITS') ? storeFits.col('ALLOCATED_UNITS') : null;
    forEachRow(storeFits.all(), storeFits.rowCount, (i) => {
        const store = storeByBranch.get(storeFits.col('BRANCH_CODE')[i]);
        if (!store) return; // filtered out at store level
        const need = storeFits.col('NEED')[i];
        const allocated = storeFits.col('ALLOCATED')[i];
        const unfilled = storeFits.col('UNFILLED')[i];
        if (need === 0 && allocated === 0 && unfilled === 0) return; // nothing to show
        const fit = emptyNode(3, `${store.key}/${storeFits.label('NORMALIZED_FIT', i)}`,
            storeFits.label('NORMALIZED_FIT', i));
        accumulate(fit, {
            need, allocated, unfilled,
            units: fitUnits ? fitUnits[i] : UNITS_UNAVAILABLE,
        });
        if (!store.children) store.children = [];
        store.children.push(finish(fit));
    });

    for (const store of storeByBranch.values()) finish(store);
    for (const group of groups.values()) {
        group.children.sort((a, b) => b.need - a.need || a.label.localeCompare(b.label));
        finish(group);
    }
    company.children = [...groups.values()].sort((a, b) => b.need - a.need || a.label.localeCompare(b.label));
    finish(company);
    return company;
}

/**
 * Flatten the tree to the rows that are currently visible.
 * `expanded` is a Set of node keys; it comes from and goes back to the URL hash.
 */
export function flattenRail(root, expanded) {
    const out = [];
    const walk = (node) => {
        out.push(node);
        if (node.level > 0 && !expanded.has(node.key)) return;
        for (const child of node.children || []) walk(child);
    };
    walk(root);
    return out;
}

const COLUMNS = [
    { key: 'label', label: 'LEVEL', cls: 'dr-label' },
    { key: 'need', label: 'NEED', cls: 'dr-num' },
    { key: 'grain', label: DUAL_GRAIN_HEADER, cls: 'dr-num dr-grain' },
    { key: 'unfilled', label: 'UNFILLED', cls: 'dr-num' },
    { key: 'fill', label: 'FILL', cls: 'dr-num dr-pct' },
];

/**
 * Extra columns, appended after the fixed five. Each is
 * `{ label, cls, render(node) -> string | Node | null }`; returning null renders the
 * missing em dash rather than an empty cell, so "not applicable at this level" and
 * "nothing here" stay distinguishable. Tabs B and C add their own this way instead of
 * the rail growing a union of every tab's columns.
 */

/**
 * Render the rail into a container.
 *
 * Virtualisation kicks in over 200 rows and reads row height from the `--row-h` custom
 * property rather than measuring an element. That is deliberate and load-bearing:
 * `html { zoom: 0.75 }` is global, so a measured offsetHeight is a scaled number and
 * windowing maths built on it drifts. A declared constant does not.
 */
export function renderRail(container, root, {
    expanded, onToggle, virtualiseOver = 200, extraColumns = [],
} = {}) {
    const rows = flattenRail(root, expanded || new Set());
    container.textContent = '';

    const columns = [...COLUMNS, ...extraColumns];
    const table = document.createElement('table');
    table.className = 'drill-rail';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const col of columns) {
        const th = document.createElement('th');
        th.className = col.cls;
        th.textContent = col.label;
        headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    const rowHeight = readRowHeight(container);
    const windowed = rows.length > virtualiseOver;
    const visible = windowed ? rows.slice(0, virtualiseOver) : rows;

    for (const node of visible) tbody.appendChild(railRow(node, expanded, onToggle, extraColumns));

    if (windowed) {
        // A spacer sized from the declared row height, not from measurement. The scroll
        // handler that fills it belongs to the tab that owns the scroll container; this
        // component only guarantees the geometry is correct without measuring anything.
        const spacer = document.createElement('tr');
        spacer.className = 'dr-spacer';
        const td = document.createElement('td');
        td.colSpan = columns.length;
        td.style.setProperty('--spacer-h', `${(rows.length - visible.length) * rowHeight}px`);
        td.textContent = `${fmtInt(rows.length - visible.length)} more rows`;
        spacer.appendChild(td);
        tbody.appendChild(spacer);
    }

    table.appendChild(tbody);
    container.appendChild(table);
    return { rows, rendered: visible.length, rowHeight };
}

function railRow(node, expanded, onToggle, extraColumns = []) {
    const tr = document.createElement('tr');
    tr.className = `dr-row dr-l${node.level}`;
    tr.dataset.key = node.key;
    if (!node.identityHolds) tr.classList.add('dr-identity-broken');

    const labelCell = document.createElement('td');
    labelCell.className = 'dr-label';
    const hasChildren = node.children && node.children.length > 0;
    if (hasChildren && node.level > 0) {
        const toggle = document.createElement('button');
        toggle.className = 'dr-toggle';
        toggle.type = 'button';
        toggle.setAttribute('aria-expanded', String(expanded.has(node.key)));
        toggle.textContent = expanded.has(node.key) ? '−' : '+';
        toggle.addEventListener('click', () => onToggle && onToggle(node.key));
        labelCell.appendChild(toggle);
    }
    const text = document.createElement('span');
    text.className = 'dr-label-text';
    text.textContent = node.label;
    labelCell.appendChild(text);
    tr.appendChild(labelCell);

    tr.appendChild(numCell(fmtInt(node.need)));
    tr.appendChild(numCell(
        node.need === 0 ? MISSING : dualGrain(node.allocated, node.units, node.need),
        'dr-grain',
    ));
    tr.appendChild(numCell(fmtInt(node.unfilled)));

    const fill = document.createElement('td');
    fill.className = 'dr-num dr-pct';
    if (node.need === 0) {
        fill.textContent = MISSING;
        fill.title = 'ZERO NEED';
        fill.classList.add('dr-zero-need');
    } else {
        fill.textContent = fmtPct(node.fillPct);
    }
    tr.appendChild(fill);

    for (const col of extraColumns) {
        const td = document.createElement('td');
        td.className = col.cls || 'dr-num';
        const content = col.render(node);
        if (content === null || content === undefined) td.textContent = MISSING;
        else if (content instanceof Node) td.appendChild(content);
        else td.textContent = String(content);
        tr.appendChild(td);
    }
    return tr;
}

function numCell(text, extra = '') {
    const td = document.createElement('td');
    td.className = `dr-num ${extra}`.trim();
    td.textContent = text;
    return td;
}

function readRowHeight(container) {
    const DEFAULT_ROW_H = 22;
    if (typeof getComputedStyle !== 'function') return DEFAULT_ROW_H;
    const declared = getComputedStyle(container).getPropertyValue('--row-h').trim();
    const parsed = parseFloat(declared);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ROW_H;
}
