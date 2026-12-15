// Allocation Results: plain-language insights, hover-tooltipped bar charts, and a
// side-by-side compare of two saved allocations (2026-12-15).
//
// Pure builders over the `summary` payload; no fetching. Bars are HTML, not a chart
// library: the width is a CSS custom property (--w), the one inline-geometry exception
// app.css allows, and every bar carries a title= tooltip with the exact numbers.

import { fmtInt, fmtPct } from '../format.js';

export const PASS_LABELS = {
    LOOP1_SAME: 'Own zone', LOOP1_CROSS: 'Other zone', LOOP2_GLOBAL: 'Any warehouse',
    DEPTH_FALLBACK_GLOBAL: 'Lower depth',
};
export const LANE_HELP = {
    CURVE: 'A size in the curve had no stock', SUPPLY: 'Not enough warehouse stock for the option',
    DEPTH: 'Could not reach the required depth', POLICY: 'Excluded by a rule (e.g. already at store)',
    DATA: 'Missing master data',
};

const sum = (values) => values.reduce((n, v) => n + (Number(v) || 0), 0);

/** Short, ranked, plain-language findings. Each: { tone: ok|warn|bad|info, text }. */
export function insightBullets(summary) {
    const out = [];
    if (!summary || !summary.headline) return out;
    const h = summary.headline;
    out.push({ tone: h.fill_pct >= 85 ? 'ok' : h.fill_pct >= 70 ? 'info' : 'warn',
        text: `${fmtPct(h.fill_pct)} of need filled: ${fmtInt(h.allocated_options)} of ${fmtInt(h.need_options)} options, `
            + `${fmtInt(h.allocated_units)} units.` });

    const fits = Object.entries(summary.by_fit || {}).filter(([, f]) => f.need > 0 && f.fill_pct !== null);
    for (const [fit, f] of fits.sort((a, b) => a[1].fill_pct - b[1].fill_pct).slice(0, 2)) {
        if (f.fill_pct >= 70) break;
        const choke = (f.choke_sizes || []).length ? ` \u2014 short on ${f.choke_sizes.join(', ')}` : '';
        out.push({ tone: 'bad', text: `${fit} is the weakest fit at ${fmtPct(f.fill_pct)} (${fmtInt(f.unfilled)} options unfilled)${choke}.` });
    }

    const reasons = Object.entries(summary.by_reason || {}).sort((a, b) => b[1] - a[1]);
    const unfilled = sum(reasons.map(([, n]) => n));
    if (reasons.length && unfilled) {
        const [top, n] = reasons[0];
        out.push({ tone: 'info', text: `${Math.round((100 * n) / unfilled)}% of unfilled options are ${top.replace(/_/g, ' ').toLowerCase()}.` });
    }

    const passes = summary.by_pass || {};
    const total = sum(Object.values(passes));
    if (total) {
        const own = passes.LOOP1_SAME || 0;
        const off = total - own;
        out.push({ tone: off / total > 0.5 ? 'warn' : 'info',
            text: `${Math.round((100 * own) / total)}% of options came from the store's own-zone warehouse; `
                + `${Math.round((100 * off) / total)}% needed cross-zone, global or lower-depth passes.` });
    }

    const fac = Object.entries(summary.by_facility || {}).sort((a, b) => b[1].units - a[1].units);
    const facUnits = sum(fac.map(([, f]) => f.units));
    if (fac.length && facUnits) {
        out.push({ tone: 'info', text: `${fac[0][0]} ships ${Math.round((100 * fac[0][1].units) / facUnits)}% of units `
            + `(${fmtInt(fac[0][1].units)} to ${fmtInt(fac[0][1].stores)} stores).` });
    }
    if (summary.starved_store_count) {
        out.push({ tone: 'warn', text: `${fmtInt(summary.starved_store_count)} stores got nothing at all.` });
    }
    return out;
}

/** [{label, value, title?, tone?}] -> a card of horizontal bars, each with a hover tooltip. */
export function barList(title, entries, { fmt = fmtInt, help = '', max = null } = {}) {
    const box = document.createElement('div');
    box.className = 'ins-card';
    const h = document.createElement('h4');
    h.className = 'ins-title';
    h.textContent = title;
    if (help) h.title = help;
    box.appendChild(h);
    const top = max ?? Math.max(1, ...entries.map((e) => Number(e.value) || 0));
    for (const e of entries) {
        const row = document.createElement('div');
        row.className = 'ins-row';
        row.title = e.title || `${e.label}: ${fmt(e.value)}`;
        const label = document.createElement('span');
        label.className = 'ins-label';
        label.textContent = e.label;
        const track = document.createElement('span');
        track.className = 'ins-track';
        const bar = document.createElement('span');
        bar.className = `ins-bar${e.tone ? ` ins-bar-${e.tone}` : ''}`;
        bar.style.setProperty('--w', `${Math.max(0, Math.min(100, (100 * (Number(e.value) || 0)) / top))}%`);
        track.appendChild(bar);
        const val = document.createElement('span');
        val.className = 'ins-val';
        val.textContent = fmt(e.value);
        row.append(label, track, val);
        box.appendChild(row);
    }
    if (!entries.length) {
        const p = document.createElement('p');
        p.className = 'ins-empty';
        p.textContent = 'Nothing to show for this run.';
        box.appendChild(p);
    }
    return box;
}

/** The chart cards for one run's summary. */
export function insightCharts(summary) {
    const grid = document.createElement('div');
    grid.className = 'ins-grid';
    const passes = summary.by_pass || {};
    const passTotal = sum(Object.values(passes)) || 1;
    grid.appendChild(barList('How options were filled', Object.entries(passes)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => ({ label: PASS_LABELS[k] || k, value: v,
            title: `${k}: ${fmtInt(v)} options (${Math.round((100 * v) / passTotal)}%)` })),
    { help: 'Allocated options by pass. Own zone first, then the fallbacks.' }));

    const zones = Object.entries(summary.by_zone || {}).filter(([k, z]) => k && z.need > 0);
    grid.appendChild(barList('Fill % by zone', zones.map(([k, z]) => ({
        label: k, value: z.fill_pct, tone: z.fill_pct < 70 ? 'warn' : '',
        title: `${k}: ${fmtPct(z.fill_pct)} \u00B7 ${fmtInt(z.allocated)}/${fmtInt(z.need)} options \u00B7 ${fmtInt(z.units)} units \u00B7 ${z.stores} stores` })),
    { fmt: fmtPct, max: 100, help: 'Share of need options filled, per zone.' }));

    const fac = Object.entries(summary.by_facility || {}).sort((a, b) => b[1].units - a[1].units);
    grid.appendChild(barList('Units by warehouse', fac.map(([k, f]) => ({
        label: k.replace('SAPL-', ''), value: f.units,
        title: `${k}: ${fmtInt(f.units)} units \u00B7 ${fmtInt(f.lines)} lines \u00B7 ${f.stores} stores${f.blocked ? ` \u00B7 ${fmtInt(f.blocked)} blocked` : ''}` })),
    { help: 'Where the units ship from.' }));

    const lanes = Object.entries(summary.by_lane || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    grid.appendChild(barList('Why options went unfilled', lanes.map(([k, v]) => ({
        label: k, value: v, tone: 'muted', title: `${k}: ${fmtInt(v)} options \u2014 ${LANE_HELP[k] || ''}` })),
    { help: 'Unfilled options by lane. Hover a bar for what the lane means.' }));

    const fits = Object.entries(summary.by_fit || {}).filter(([, f]) => f.need > 0)
        .sort((a, b) => (a[1].fill_pct ?? 0) - (b[1].fill_pct ?? 0));
    grid.appendChild(barList('Fill % by fit (weakest first)', fits.map(([k, f]) => ({
        label: k, value: f.fill_pct, tone: f.fill_pct < 70 ? 'warn' : '',
        title: `${k}: ${fmtPct(f.fill_pct)} \u00B7 ${fmtInt(f.allocated)}/${fmtInt(f.need)} options`
            + `${(f.choke_sizes || []).length ? ` \u00B7 short sizes ${f.choke_sizes.join(', ')}` : ''}` })),
    { fmt: fmtPct, max: 100, help: 'Share of need filled, per fit.' }));

    const status = summary.by_fulfilment_status || {};
    grid.appendChild(barList('Stores by fulfilment', Object.entries(status).map(([k, v]) => ({
        label: k.replace(/_/g, ' ').toLowerCase(), value: v,
        tone: k === 'COMPLETELY_UNFULFILLED' ? 'bad' : k === 'FULLY_FULFILLED' ? 'ok' : '' })),
    { help: 'How many stores got all, part or none of their need.' }));
    return grid;
}

/** Rows comparing two summaries' headline, pass mix and warehouse units. Pure, for tests. */
export function compareRows(a, b) {
    const ha = (a && a.headline) || {}, hb = (b && b.headline) || {};
    const rows = [
        ['Need options', ha.need_options, hb.need_options, fmtInt],
        ['Allocated options', ha.allocated_options, hb.allocated_options, fmtInt],
        ['Allocated units', ha.allocated_units, hb.allocated_units, fmtInt],
        ['Fill %', ha.fill_pct, hb.fill_pct, fmtPct],
        ['Unfilled options', ha.unfilled_options, hb.unfilled_options, fmtInt],
        ['Stores with nothing', a && a.starved_store_count, b && b.starved_store_count, fmtInt],
    ];
    const pa = (a && a.by_pass) || {}, pb = (b && b.by_pass) || {};
    for (const p of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
        rows.push([`Pass: ${PASS_LABELS[p] || p}`, pa[p] || 0, pb[p] || 0, fmtInt]);
    }
    const fa = (a && a.by_facility) || {}, fb = (b && b.by_facility) || {};
    for (const f of new Set([...Object.keys(fa), ...Object.keys(fb)])) {
        rows.push([`Units from ${f}`, (fa[f] || {}).units || 0, (fb[f] || {}).units || 0, fmtInt]);
    }
    return rows.map(([label, x, y, fmt]) => ({
        label, a: x ?? null, b: y ?? null, fmt,
        delta: (typeof x === 'number' && typeof y === 'number') ? y - x : null,
    }));
}

/** The compare card: A = the selected run, B = the "vs" run. */
export function compareCard(a, b, labelA, labelB) {
    const box = document.createElement('div');
    box.className = 'ins-card ins-compare';
    const h = document.createElement('h4');
    h.className = 'ins-title';
    h.textContent = 'Compare saved allocations';
    h.title = 'Change = VS run minus the selected run. Pick the VS run in the header.';
    box.appendChild(h);
    const table = document.createElement('table');
    table.className = 'ins-table';
    const head = table.createTHead().insertRow();
    for (const t of ['', labelA, labelB, 'Change']) {
        const th = document.createElement('th');
        th.textContent = t;
        head.appendChild(th);
    }
    const body = table.createTBody();
    for (const r of compareRows(a, b)) {
        const tr = body.insertRow();
        tr.insertCell().textContent = r.label;
        tr.insertCell().textContent = r.a === null ? '\u2014' : r.fmt(r.a);
        tr.insertCell().textContent = r.b === null ? '\u2014' : r.fmt(r.b);
        const d = tr.insertCell();
        d.className = 'ins-delta';
        if (r.delta === null) d.textContent = '\u2014';
        else if (r.delta === 0) d.textContent = '0';
        else {
            d.textContent = `${r.delta > 0 ? '\u25B2 +' : '\u25BC '}${r.fmt === fmtPct ? `${r.delta.toFixed(1)} pts` : fmtInt(r.delta)}`;
            d.classList.add(r.delta > 0 ? 'is-up' : 'is-down');
        }
    }
    box.appendChild(table);
    return box;
}
