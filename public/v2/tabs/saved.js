// Saved Allocations. (Kanishk, 2026-12-07: "after i save the allocations - where will i
// able to see the saved allocations?")
//
// Until today the answer was nowhere. `POST /api/saved-runs` wrote the record, the
// Worker kept the index, `GET /api/saved-runs` served it -- and no screen read it. The
// Save output button registered an order into a list that had no reader. This file is
// that reader, and it needs no Worker change: the route it calls has existed since
// 2026-12-02.
//
// NOT IN THE TAB BAR, on purpose. It is where you go AFTER saving, reached from the
// button on Run Allocation, not one of the six things you came here to look at. It still
// has a real route (#/saved), so it is linkable, bookmarkable and the back button works.
//
// WHAT A ROW IS. The index row, not the run. Each row carries category, run_id,
// saved_at, stage, label and a denormalised headline -- enough to read the list without
// fetching one payload. Everything deeper lives on Allocation Results, one click away,
// so nothing here re-derives a figure that tab already owns. A saved record is a
// POINTER plus a receipt; this page shows the receipt and links to the run.
//
// NO CATEGORY FILTER FROM THE SHELL. The list is deliberately BOTH categories at once:
// "what have we saved" is a question about the estate, and a saved jeans order does not
// stop existing because the chip says Trousers. The category is a column instead.

import { fmtInt, fmtTimestamp, categoryLabel, MISSING } from '../format.js';

let host = null;
let loaded = false;

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

/** `2026-12-07T09:14:00Z` -> `2026-12-07 09:14`. Tolerates the Worker's Z form. */
function savedAt(value) {
    if (!value) return MISSING;
    return fmtTimestamp(String(value)) || MISSING;
}

/**
 * One row's headline, as text.
 *
 * The record stores whatever the run reported at save time, and an older record may
 * carry nothing at all -- saving predates this page. A missing headline is said, not
 * faked: the figures are on the run's own tab, which the row links to.
 */
function headlineText(headline) {
    if (!headline) return 'No headline was recorded with this save.';
    const bits = [];
    if (headline.allocated_options !== null && headline.allocated_options !== undefined) {
        bits.push(`${fmtInt(headline.allocated_options)} options`);
    }
    if (headline.allocated_units !== null && headline.allocated_units !== undefined) {
        bits.push(`${fmtInt(headline.allocated_units)} units`);
    }
    if (headline.need_options !== null && headline.need_options !== undefined) {
        bits.push(`of ${fmtInt(headline.need_options)} needed`);
    }
    if (headline.fill_pct !== null && headline.fill_pct !== undefined) {
        bits.push(`${Number(headline.fill_pct).toFixed(1)}% fill`);
    }
    return bits.length ? bits.join(' · ') : 'No headline was recorded with this save.';
}

function rowNode(row) {
    const cat = row.category === 'jeans' ? 'jeans' : 'trousers';
    const card = el('article', 'sv-row');

    const head = el('div', 'sv-row-head');
    const title = el('a', 'sv-row-link');
    title.href = `#/run?cat=${encodeURIComponent(cat)}&run=${encodeURIComponent(row.run_id)}`;
    // The LABEL when the operator gave one, the run id when they did not. The run id is
    // always shown below either way -- it is the provenance, and a list of saved orders
    // whose rows cannot be matched back to a run is a list that cannot be audited.
    title.textContent = row.label ? String(row.label) : row.run_id;
    head.appendChild(title);

    head.appendChild(el('span', 'sv-chip sv-chip-cat', categoryLabel(cat)));
    // Stage is SAVED for every record written today. It is shown anyway, because phase
    // two moves it and a column that appears only once there is something to show is a
    // column nobody notices when it changes.
    head.appendChild(el('span', 'sv-chip sv-chip-stage', row.stage || 'SAVED'));
    if (row.run_status && row.run_status !== 'PASS') {
        // A gate-blocked run can be saved -- hard rule 4 withholds the OPERATIONAL files,
        // not the evidence. It must not read as dispatchable in a list of orders.
        head.appendChild(el('span', 'sv-chip sv-chip-warn', row.run_status));
    }
    card.appendChild(head);

    const meta = el('div', 'sv-row-meta');
    meta.appendChild(el('span', 'sv-meta-item', `Saved ${savedAt(row.saved_at)}`));
    if (row.label) meta.appendChild(el('span', 'sv-meta-item sv-meta-run', row.run_id));
    if (row.as_of_ts) {
        meta.appendChild(el('span', 'sv-meta-item', `Run ${fmtTimestamp(row.as_of_ts)}`));
    }
    card.appendChild(meta);

    card.appendChild(el('p', 'sv-row-headline', headlineText(row.headline)));

    const links = el('div', 'sv-row-links');
    const results = el('a', 'sv-row-action');
    results.href = title.href;
    results.textContent = 'Allocation Results';
    links.appendChild(results);
    const dispatch = el('a', 'sv-row-action');
    dispatch.href = `#/dispatch?cat=${encodeURIComponent(cat)}&run=${encodeURIComponent(row.run_id)}`;
    dispatch.textContent = 'Warehouse Dispatch';
    links.appendChild(dispatch);
    card.appendChild(links);

    return card;
}

function render(rows) {
    host.textContent = '';

    const header = el('header', 'sv-header');
    header.appendChild(el('h2', 'sv-title', 'Saved allocations'));
    header.appendChild(el('p', 'sv-sub',
        'Every run registered with Save output on Run Allocation, newest first. A saved '
        + 'record points at its run rather than copying it, so the figures you open are '
        + 'the run’s own published payloads, not a second copy that can drift.'));
    const back = el('a', 'sv-back');
    back.href = '#/config';
    back.textContent = '← Run Allocation';
    header.appendChild(back);
    host.appendChild(header);

    if (!rows.length) {
        host.appendChild(el('p', 'sv-empty',
            'Nothing saved yet. Finish a run on Run Allocation and press Save output; it '
            + 'appears here.'));
        return;
    }

    host.appendChild(el('p', 'sv-count',
        `${fmtInt(rows.length)} saved allocation${rows.length === 1 ? '' : 's'}.`));

    const list = el('div', 'sv-list');
    for (const row of rows) list.appendChild(rowNode(row));
    host.appendChild(list);
}

async function load() {
    host.textContent = '';
    host.appendChild(el('p', 'sv-loading', 'Loading saved allocations…'));
    let response;
    try {
        response = await fetch('/api/saved-runs');
    } catch (err) {
        host.textContent = '';
        host.appendChild(el('p', 'sv-empty', `Could not reach the saved list: ${err.message}`));
        return;
    }
    if (!response.ok) {
        host.textContent = '';
        // 501 is the Worker without a bucket binding, which is a deployment fact and not
        // an empty list. Saying "nothing saved" there would be a lie that costs a search.
        host.appendChild(el('p', 'sv-empty', response.status === 501
            ? 'Saving is not configured on the Worker yet, so there is no list to show.'
            : `Could not load the saved list (HTTP ${response.status}).`));
        return;
    }
    const json = await response.json().catch(() => ({}));
    const rows = Array.isArray(json.saved) ? json.saved : [];
    // The Worker writes the index newest-first; sorting here anyway costs nothing and
    // means a hand-repaired index cannot show up out of order.
    rows.sort((a, b) => String(b.saved_at || '').localeCompare(String(a.saved_at || '')));
    render(rows);
    loaded = true;
}

export async function mount(ctx) {
    host = ctx.el;
    host.className = 'tab-panel sv-root';
    await load();
}

export async function update() {
    // The subtree is retained, so coming back must not re-fetch on every visit -- but it
    // MUST re-fetch after a save, and a save happens on the other tab. Re-entry is the
    // only signal this page gets, so it reloads once per entry and not once per hash
    // change: `loaded` is cleared on unmount.
    if (!loaded) await load();
}

export function unmount() {
    loaded = false;
}
