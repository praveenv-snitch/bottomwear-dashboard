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
import {
    EXPORT_FILES, SO_FILE, blockActive, blockText, deleteSavedRun, downloadExport, releaseSavedRun,
} from '../components/savedruns.js';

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
    const units = headline.allocated_units ?? headline.units;
    if (units !== null && units !== undefined) {
        bits.push(`${fmtInt(units)} units`);
    }
    if (headline.stores !== null && headline.stores !== undefined) {
        bits.push(`${fmtInt(headline.stores)} stores`);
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
    const isRpl = row.allocation_type === 'RPL' || String(row.run_id).startsWith('RPL-');
    head.appendChild(el('span', 'sv-chip', isRpl ? 'RPL' : 'FRESH'));
    if (isRpl) title.removeAttribute('href');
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
    // Saved allocations are kept 30 days (Worker retention cron, 2026-12-15).
    const exp = Date.parse(row.saved_at || '') + 30 * 86_400_000;
    if (Number.isFinite(exp)) {
        const days = Math.max(0, Math.ceil((exp - Date.now()) / 86_400_000));
        const item = el('span', `sv-meta-item${days <= 5 ? ' is-warn' : ''}`, `Expires in ${days} day${days === 1 ? '' : 's'}`);
        item.title = 'Saved allocations are deleted 30 days after saving, with their files.';
        meta.appendChild(item);
    }
    if (row.label) meta.appendChild(el('span', 'sv-meta-item sv-meta-run', row.run_id));
    if (row.as_of_ts) {
        meta.appendChild(el('span', 'sv-meta-item', `Run ${fmtTimestamp(row.as_of_ts)}`));
    }
    card.appendChild(meta);

    card.appendChild(el('p', 'sv-row-headline', headlineText(row.headline)));

    const hold = blockText(row.block);
    if (hold) card.appendChild(el('p', `sv-row-hold${blockActive(row.block) ? ' is-active' : ''}`, hold));

    // 2026-12-14: "Allocation Results" / "Warehouse Dispatch" read as two unrelated
    // things. They are the run's results screen and its pick list, and say so now.
    // An RPL run has neither (no browsable payloads), only its files.
    const links = el('div', 'sv-row-links');
    if (!isRpl) {
        const results = el('a', 'sv-row-action', 'View results');
        results.href = title.href;
        results.title = 'Allocation Results: fill, stores, options and unfilled reasons';
        const dispatch = el('a', 'sv-row-action', 'View pick list');
        dispatch.href = `#/dispatch?cat=${encodeURIComponent(cat)}&run=${encodeURIComponent(row.run_id)}`;
        dispatch.title = 'Warehouse Dispatch: what each facility picks for each store';
        links.append(results, dispatch);
    }
    card.appendChild(links);

    const status = el('p', 'sv-row-status');
    const actions = el('div', 'sv-row-links sv-row-buttons');
    const say = (text, ok) => { status.textContent = text; status.className = `sv-row-status${ok ? '' : ' is-warn'}`; };
    for (const spec of [SO_FILE, ...EXPORT_FILES]) {
        const btn = el('button', 'sv-row-btn', spec.file === 'allocation_detailed.csv' ? 'Download CSV' : spec.label);
        btn.type = 'button';
        btn.title = spec.title;
        btn.addEventListener('click', async () => {
            btn.disabled = true;
            const r = await downloadExport(cat, row.run_id, spec.file);
            btn.disabled = false;
            say(r.message, r.ok);
        });
        actions.appendChild(btn);
    }
    if (blockActive(row.block)) {
        const release = el('button', 'sv-row-btn', 'Release stock');
        release.type = 'button';
        release.title = 'Give the held units back so the next run can allocate them.';
        release.addEventListener('click', async () => {
            release.disabled = true;
            const r = await releaseSavedRun(cat, row.run_id);
            say(r.message, r.ok);
            if (r.ok) await load(); else release.disabled = false;
        });
        actions.appendChild(release);
    }
    const del = el('button', 'sv-row-btn sv-row-btn-danger', 'Delete');
    del.type = 'button';
    del.title = 'Remove from Saved allocations and release its stock. An unsaved run is deleted from storage after 3 days.';
    del.addEventListener('click', async () => {
        if (!window.confirm(`Delete saved allocation ${row.label || row.run_id}? Its held stock is released.`)) return;
        del.disabled = true;
        const r = await deleteSavedRun(cat, row.run_id);
        say(r.message, r.ok);
        if (r.ok) document.dispatchEvent(new CustomEvent('v2:saved', { detail: { category: cat, run_id: row.run_id } }));
        if (r.ok) await load(); else del.disabled = false;
    });
    actions.appendChild(del);
    card.appendChild(actions);
    card.appendChild(status);

    return card;
}

function render(rows) {
    host.textContent = '';

    const header = el('header', 'sv-header');
    header.appendChild(el('h2', 'sv-title', 'Saved allocations'));
    header.appendChild(el('p', 'sv-sub',
        'Every run saved from Run Allocation, newest first. Saving holds the run’s stock '
        + 'until 10:00 IST the next day, so later runs do not allocate it again; Release '
        + 'stock gives it back early. View results opens the run’s fill and store figures; '
        + 'View pick list opens what each warehouse picks.'));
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
