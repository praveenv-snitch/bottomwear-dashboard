// Saving a run's output. (Kanishk, 2026-12-02.)
//
// The ask, in his words: "add the option to save the output of the run allocation by
// clicking a button, in latter phase i want to track that order's movements across all
// stages". So this is phase one of two, and the shape is chosen for phase two.
//
// WHAT "THE OUTPUT" IS, AND IS NOT. The dashboard never receives the engine's own
// operational files -- the WMS workbook and the legacy exports stay in the run's output
// directory on the runner, and `publish_run.py` writes no `exports/` tree. What it does
// have is the published `options` payload: every allocated line at
// store x SKU group x size, which IS the order in all but file format. The CSV below is
// built from that, and the saved record points at the run it came from rather than
// copying it.
//
// TWO ACTIONS, DELIBERATELY NOT ONE:
//
//   Register   POST /api/saved-runs  -> one JSON object in R2, shared, durable, and the
//              thing the later stage tracking hangs off. It records WHICH run was saved
//              and WHEN, plus the headline so a saved list is readable without fetching
//              every run. It copies no allocation rows: the run's payloads are already
//              immutable in R2, and a second copy is a second thing to keep true.
//   Download   a CSV built in the browser from the payload already loaded. It is a file
//              on the operator's disk; it gives the tracking nothing to hang off, which
//              is exactly why registering is the other half.
//
// `stage` is the hook for phase two. It starts at SAVED and the Worker keeps a
// `stage_history`, so a later phase can move a saved order through picked / dispatched /
// received WITHOUT a migration -- the records written today already have the field.
// Nothing in this file interprets a stage beyond SAVED; inventing the ladder now would
// be guessing at a workflow that has not been specified.

import { forEachRow } from '../columnar.js';

/** The one stage a saved order can be in today. Phase two adds the rest. */
export const SAVED_STAGE = 'SAVED';

/** Columns of the saved CSV, in order, and where each comes from.
 *
 * `*_i` columns are dictionary-encoded in the payload, so they are read with
 * `frame.label()`; the rest are plain. Keeping the mapping as data means the header row
 * and the body can never drift apart.
 */
export const CSV_COLUMNS = [
    { header: 'BRANCH_CODE', column: 'BRANCH_CODE' },
    { header: 'STORE_NAME', store: true },
    { header: 'FIT', column: 'FIT', coded: true },
    { header: 'SKU_GROUP', column: 'SKU_GROUP', coded: true },
    { header: 'COLOUR', column: 'NORMALIZED_COLOUR', coded: true },
    { header: 'CANDIDATE_CLASS', column: 'ALLOCATION_STATUS', coded: true },
    { header: 'PASS', column: 'PASS', coded: true },
    { header: 'SIZE_WINDOW', column: 'WINDOW', coded: true },
    { header: 'DEPTH', column: 'EFFECTIVE_DEPTH' },
    { header: 'TOTAL_UNITS', column: 'TOTAL_UNITS' },
    { header: 'UNITS_XS', column: 'UNITS_XS' },
    { header: 'UNITS_S', column: 'UNITS_S' },
    { header: 'UNITS_M', column: 'UNITS_M' },
    { header: 'UNITS_L', column: 'UNITS_L' },
    { header: 'UNITS_XL', column: 'UNITS_XL' },
    { header: 'UNITS_XXL', column: 'UNITS_XXL' },
];

/** RFC 4180 quoting. A SKU group with a comma in it is not hypothetical. */
export function csvCell(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** BRANCH_CODE -> STORE_NAME, from the tier-1 stores payload. {} when it is absent. */
export function storeNameIndex(stores) {
    const out = new Map();
    if (!stores || !stores.has || !stores.has('BRANCH_CODE')) return out;
    const codes = stores.col('BRANCH_CODE');
    const named = stores.has('STORE_NAME');
    forEachRow(stores.all(), stores.rowCount, (i) => {
        out.set(codes[i], named ? stores.label('STORE_NAME', i) : '');
    });
    return out;
}

/**
 * The run's allocated lines as CSV text.
 *
 * Every row of `options` is an allocated option -- the payload carries allocations, not
 * need -- so no filtering is applied here. Filtering would be a second definition of
 * "the order" living in the browser, and the screens above already read this payload as
 * the allocation.
 */
export function allocationCsv(options, stores) {
    const names = storeNameIndex(stores);
    const lines = [CSV_COLUMNS.map((c) => c.header).join(',')];
    if (!options || !options.col) return `${lines[0]}\n`;

    const readers = CSV_COLUMNS.map((spec) => {
        if (spec.store) {
            const codes = options.has('BRANCH_CODE') ? options.col('BRANCH_CODE') : null;
            return (i) => (codes ? names.get(codes[i]) || '' : '');
        }
        if (spec.coded) {
            // `label()` wants the BASE name; the payload stores the codes under `_i`.
            if (!options.has(spec.column)) return () => '';
            return (i) => options.label(spec.column, i);
        }
        if (!options.has(spec.column)) return () => '';
        const arr = options.col(spec.column);
        return (i) => arr[i];
    });

    forEachRow(options.all(), options.rowCount, (i) => {
        lines.push(readers.map((read) => csvCell(read(i))).join(','));
    });
    return `${lines.join('\n')}\n`;
}

/** `jeans_BWV2-...-abc_allocation.csv` -- the run id is the whole provenance. */
export function csvFilename(category, runId) {
    return `${category}_${runId}_allocation.csv`;
}

/**
 * The POST body. The SERVER stamps `saved_at`, `stage` and `stage_history`: a client
 * clock is not evidence of when anything happened, and a stage the browser could choose
 * is a stage the browser could skip.
 *
 * `headline` is denormalised on purpose -- a saved-orders list that has to fetch every
 * run's summary to show its size is a list nobody opens.
 */
export function buildSaveBody({ category, runId, record = null, label = '', note = '', hold = true }) {
    const headline = (record && record.headline) || null;
    return {
        category,
        run_id: runId,
        label: String(label || '').trim().slice(0, 120),
        note: String(note || '').trim().slice(0, 500),
        headline: headline ? {
            need_options: headline.need_options ?? null,
            allocated_options: headline.allocated_options ?? null,
            allocated_units: headline.allocated_units ?? null,
            fill_pct: headline.fill_pct ?? null,
        } : null,
        run_status: (record && record.run_status) || null,
        as_of_ts: (record && record.as_of_ts) || null,
        hold: hold !== false,
    };
}

/** How a save response should read on screen. Pure: status + body in, meaning out. */
export function describeSave(status, json = {}) {
    if (status === 201) {
        const hold = json.record && blockText(json.record.block);
        return { kind: 'saved', record: json.record || null,
                 message: 'Saved. It is in Saved allocations' + (hold ? `. ${hold}.` : '.') };
    }
    if (status === 409) {
        // NOT an error, and not a reason to offer a second save: it is already there.
        // Overwriting would move `saved_at` and, once phase two exists, discard a stage
        // history that is the whole point of having saved it.
        return { kind: 'already', record: json.record || null,
                 message: 'Already saved' + (json.record && json.record.saved_at
                     ? ` on ${String(json.record.saved_at).slice(0, 16).replace('T', ' ')}.`
                     : '.') };
    }
    if (status === 404) {
        return { kind: 'missing',
                 message: 'This run has no published output to save. Runs from before '
                     + '14 Dec 2026 (and RPL runs before then) were never uploaded; re-run it.' };
    }
    if (status === 400) {
        return { kind: 'invalid', reasons: json.errors || ['the request was rejected'],
                 message: 'Not saved - the request has problems:' };
    }
    if (status === 501) {
        return { kind: 'unavailable',
                 message: 'Saving is not configured on the Worker yet.' };
    }
    return { kind: 'failed', message: `Could not save (HTTP ${status}).` };
}

/** POST the record. Network failure is an outcome too, not an exception to swallow. */
export async function saveRun(body, fetchImpl = null) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    let response;
    try {
        response = await doFetch('/api/saved-runs', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    } catch (err) {
        return { kind: 'failed', message: `Network error: ${err.message}` };
    }
    const json = await response.json().catch(() => ({}));
    return describeSave(response.status, json);
}

/** Whether this run is already saved. `null` when the question cannot be answered. */
export async function lookupSavedRun(category, runId, fetchImpl = null) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    try {
        const response = await doFetch(
            `/api/saved-runs/${encodeURIComponent(category)}/${encodeURIComponent(runId)}`);
        // 404 is still handled: an older Worker answered that way, and a deploy lag must
        // not make the button think a saved run is unsaved.
        if (response.status === 404) return { saved: false, record: null };
        if (!response.ok) return null;
        const json = await response.json();
        return { saved: Boolean(json.saved || json.record), record: json.record || null };
    } catch {
        return null;
    }
}

/** Hand the browser a file. Isolated so the tab stays free of DOM-and-timer plumbing. */
export function downloadText(filename, text, doc = null) {
    const target = doc || (typeof document === 'undefined' ? null : document);
    if (!target) return false;
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = target.createElement('a');
    link.href = url;
    link.download = filename;
    target.body.appendChild(link);
    link.click();
    link.remove();
    // Revoked on the next tick: revoking synchronously races the download in Safari.
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return true;
}

// ---------------------------------------------------------------- run files (2026-12-14)
//
// The engine now uploads each run's files to R2 (export_run_files.py), FRESH and RPL,
// PASS or blocked: runs/{cat}/{run}/exports/*. These are the files the old note said
// "stay on the runner". Runs from before 14 Dec have none, and say so.

/** The downloadable files, in the order the buttons appear. */
/** The Unicommerce sale-order upload (engine so_codes.py): SKU x qty x facility, new SO codes. */
export const SO_FILE = { file: 'so_order.csv', label: 'Download SO',
    title: 'Unicommerce sale-order file: one line per store x SKU x facility, with new SO codes not already in B2B.' };

/** so_order.csv + PASS + CANDIDATE_CLASS (export_run_files.py, 2026-12-15). Filter source only. */
export const SO_TAGGED_FILE = 'so_tagged.csv';
export const SO_TAG_COLUMNS = ['PASS', 'CANDIDATE_CLASS'];
export const SO_MIN_QTY = 15;

/** What each pass means, for the filter's legend and tooltips. */
export const PASS_LEGEND = {
    LOOP1_SAME: 'Fresh, loop 1: own-zone warehouse, full curve',
    LOOP1_CROSS: 'Fresh, loop 1: other-zone warehouse',
    LOOP2_GLOBAL: 'Fresh, loop 2: any warehouse',
    DEPTH_FALLBACK_GLOBAL: 'Fresh: filled at one step lower depth',
    RPL_SAME_FULL: 'RPL: own-zone, full need',
    RPL_CROSS_FULL: 'RPL: other-zone, full need',
    RPL_POOLED: 'RPL: pooled across warehouses',
    RPL_FALLBACK_1: 'RPL: first fallback (reduced need)',
    RPL_FALLBACK_2: 'RPL: second fallback (reduced need)',
    PREPACK: 'Prepack code (S1 M2 L2 XL1 pack)',
};

/** RFC 4180 CSV -> array of rows (arrays of strings). Handles quotes, commas, CRLF, BOM. */
export function parseCsv(text) {
    const src = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quoted) {
            if (ch === '"') {
                if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
            } else cell += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',') { row.push(cell); cell = ''; }
        else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && src[i + 1] === '\n') i++;
            row.push(cell); rows.push(row); row = []; cell = '';
        } else cell += ch;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.length > 1 || r[0] !== '');
}

/** Distinct PASS and CANDIDATE_CLASS values with line and unit counts. */
export function soTagSummary(rows) {
    const [head, ...body] = rows;
    const pi = head.indexOf('PASS'), ci = head.indexOf('CANDIDATE_CLASS'), qi = head.indexOf('Quantity');
    const tally = (idx) => {
        const m = new Map();
        for (const r of body) {
            const k = r[idx] || 'UNKNOWN';
            const t = m.get(k) || { value: k, lines: 0, units: 0 };
            t.lines += 1; t.units += Number(r[qi]) || 0;
            m.set(k, t);
        }
        return [...m.values()].sort((a, b) => b.units - a.units);
    };
    return { passes: pi < 0 ? [] : tally(pi), classes: ci < 0 ? [] : tally(ci) };
}

/**
 * Keep only lines whose PASS and CANDIDATE_CLASS are selected; renumber
 * "Sale Order Item Code*" (SO + 1..n) so it stays continuous within each SO; drop SOs
 * now under 15 units (the same rule as the engine); strip the tag columns.
 */
export function filterSo(rows, { passes = null, classes = null } = {}) {
    const [head, ...body] = rows;
    const pi = head.indexOf('PASS'), ci = head.indexOf('CANDIDATE_CLASS');
    const so = head.indexOf('Sales Order Code*'), item = head.indexOf('Sale Order Item Code*');
    const qi = head.indexOf('Quantity');
    const keepP = passes ? new Set(passes) : null, keepC = classes ? new Set(classes) : null;
    let kept = body.filter((r) => (!keepP || keepP.has(r[pi] || 'UNKNOWN'))
                               && (!keepC || keepC.has(r[ci] || 'UNKNOWN')));
    // 15 UNITS, a prepack code counting at its depth (PP6 = 6), as the engine does.
    const sku = head.indexOf('Item SKU Code*');
    const unitsOf = (r) => {
        const m = /^PP(\d+)-/i.exec(String(r[sku] || ''));
        return (Number(r[qi]) || 0) * (m ? Number(m[1]) : 1);
    };
    const totals = new Map();
    for (const r of kept) totals.set(r[so], (totals.get(r[so]) || 0) + unitsOf(r));
    const small = new Set([...totals].filter(([, q]) => q < SO_MIN_QTY).map(([k]) => k));
    const droppedUnits = [...small].reduce((n, k) => n + totals.get(k), 0);
    kept = kept.filter((r) => !small.has(r[so]));
    const seq = new Map();
    const out = kept.map((r) => {
        const n = (seq.get(r[so]) || 0) + 1;
        seq.set(r[so], n);
        const copy = r.slice();
        if (item >= 0) copy[item] = `${r[so]}${n}`;
        return copy;
    });
    const drop = new Set(SO_TAG_COLUMNS.map((c) => head.indexOf(c)).filter((i) => i >= 0));
    const strip = (r) => r.filter((_, i) => !drop.has(i));
    const csv = [strip(head), ...out.map(strip)].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
    return { csv, lines: out.length, units: out.reduce((n, r) => n + unitsOf(r), 0),
             orders: seq.size, droppedOrders: small.size, droppedUnits };
}

export const EXPORT_FILES = [
    { file: 'allocation_detailed.csv', label: 'Detailed allocation CSV',
      title: 'One row per store x option: store, zone, fit, colour, pass, window, depth, units per size, facilities.' },
    { file: 'wms_order.csv', label: 'WMS upload',
      title: 'The WMS order file: store short name, SKU code, qty, SP, warehouse (prepack codes included).' },
    { file: 'wms_mapping.csv', label: 'SKU x facility mapping',
      title: 'Unit-level sourcing: which facility each SKU code ships from, with live inventory before.' },
    { file: 'unfilled.csv', label: 'Unfilled need',
      title: 'Every need slot that was not filled, with its primary reason.' },
];

export function exportUrl(category, runId, file) {
    return `/api/run/${encodeURIComponent(category)}/${encodeURIComponent(runId)}/export/${encodeURIComponent(file)}`;
}

/** Download one run file. Resolves to {ok, message}. */
export async function downloadExport(category, runId, file, fetchImpl = null) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    let response;
    try { response = await doFetch(exportUrl(category, runId, file)); } catch (err) {
        return { ok: false, message: `Network error: ${err.message}` };
    }
    if (response.status === 404) {
        return { ok: false, missing: true,
                 message: file === SO_FILE.file
                     ? 'This run has no SO file. SO files are built by runs from 14 Dec 2026 on; re-run to get one.'
                     : 'This run has no uploaded files (runs before 14 Dec 2026 were not exported).' };
    }
    if (!response.ok) return { ok: false, message: `Download failed (HTTP ${response.status}).` };
    const text = await response.text();
    downloadText(`${category}_${runId}_${file}`, text);
    const rows = Math.max(0, text.split('\n').filter(Boolean).length - 1);
    return { ok: true, message: `${file}: ${rows} row${rows === 1 ? '' : 's'} downloaded.` };
}

/** The run's export manifest, or null. */
export async function fetchManifest(category, runId, fetchImpl = null) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    try {
        const r = await doFetch(exportUrl(category, runId, 'manifest.json'));
        return r.ok ? await r.json() : null;
    } catch { return null; }
}

/** Release a saved run's stock hold. */
export async function releaseSavedRun(category, runId, fetchImpl = null) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    try {
        const r = await doFetch(`/api/saved-runs/${encodeURIComponent(category)}/${encodeURIComponent(runId)}/release`,
            { method: 'POST' });
        const json = await r.json().catch(() => ({}));
        return r.ok ? { ok: true, record: json.record, message: 'Stock released. The next run can use it.' }
                    : { ok: false, message: `Could not release (HTTP ${r.status}).` };
    } catch (err) { return { ok: false, message: `Network error: ${err.message}` }; }
}

/** Delete a saved run (also releases its stock). */
export async function deleteSavedRun(category, runId, fetchImpl = null) {
    const doFetch = fetchImpl || ((...args) => globalThis.fetch(...args));
    try {
        const r = await doFetch(`/api/saved-runs/${encodeURIComponent(category)}/${encodeURIComponent(runId)}`,
            { method: 'DELETE' });
        return r.ok ? { ok: true, message: 'Deleted; its stock hold was released.' }
                    : { ok: false, message: `Could not delete (HTTP ${r.status}).` };
    } catch (err) { return { ok: false, message: `Network error: ${err.message}` }; }
}

/** "Holds 1,234 units until 15 Dec 10:00 IST" / "released" / null. */
export function blockText(block, now = Date.now()) {
    if (!block) return null;
    if (block.released_at) return 'Stock released';
    if (!block.expires_at) return null;
    const exp = Date.parse(block.expires_at);
    if (!(exp > now)) return 'Stock hold expired';
    const ist = new Date(exp + 330 * 60_000).toISOString();
    return `Holding ${Number(block.units || 0).toLocaleString('en-IN')} units until ${ist.slice(0, 10)} ${ist.slice(11, 16)} IST`;
}

export function blockActive(block, now = Date.now()) {
    return Boolean(block && !block.released_at && block.expires_at && Date.parse(block.expires_at) > now);
}
