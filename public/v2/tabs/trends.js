// Tab E — Trends.
//
// The one question: *what should a merchandiser or an exec know about this category
// today?* Not "is the engine getting better" — that was the old tab's question, and it
// answered it with four run-over-run objects that only made sense if you already knew
// what a run was. This tab is about the CATEGORY: what is selling, what is sitting, and
// where the shape of the stock has drifted from the shape of the demand.
//
// Five bands, in reading order:
//   1  Headline     yesterday / L7 / L15 / L30 / MTD, each against its own prior period
//   2  Insights     the ranked panel from insight_engine.py, for the selected scope
//   3  Daily trend  sales and stock on one time axis, with the window picker
//   4  Mix          sales mix vs full-size inventory mix per fit, and the gap between
//   5  Funnel       need → filled → dispatched → landed, FRESH RUNS ONLY
//
// SCOPE DRIVES EVERYTHING. Company / cluster / store is one selector at the top and every
// band below reads the tier it names. That is why the payloads are sharded per cluster
// and per store: picking a store fetches ~39 KB, not the estate.
//
// THE X AXIS IS TIME-SCALED HERE, UNLIKE THE OLD TAB. The old tab plotted RUNS, which are
// irregular events, and a time axis drew their gaps as long flat stretches of nothing
// happening — a statement about the calendar, not the engine. These are DAYS. Every day
// exists, the spacing is the truth, and a gap in the line is a gap in the data that the
// reader needs to see rather than have closed for them.
//
// NULL IS NOT ZERO, AND THE CHART MUST NOT CLOSE OVER IT. Stock is NULL on a day with no
// reading — eight days in this window have a broken upstream snapshot. `connectNulls` is
// false everywhere for exactly that reason: a line drawn straight through 2026-05-07 says
// stock was fine that day. It says nothing of the sort; nobody knows what it was.

import { Frame } from '../columnar.js';
import { MISSING, fmtInt, fmtPct } from '../format.js';

const ECHARTS_URL = '../vendor/echarts.5.5.1.esm.min.js';

// Windows offered by band 3. 'all' is last because it is the least useful default: eleven
// months of daily points on a 900px canvas is a texture, not a trend.
const WINDOWS = [[30, 'L30'], [90, 'L90'], [180, 'L180'], [0, 'All']];

// Band 1's periods. Each is (days, label) and each is compared against the SAME number of
// days immediately before it — never against "the same period last month", which has a
// different number of trading days and makes every comparison an argument about calendars.
const PERIODS = [[1, 'Yesterday'], [7, 'L7'], [15, 'L15'], [30, 'L30']];

const CATEGORIES = ['Jeans', 'Trousers'];

const SERIES_COLOURS = {
    SALES_UNITS: '#4c3fc7',
    FULL_OPTION_UNITS: '#2563eb',
    CLOSE_UNITS: '#94a3b8',
    DISPATCH_UNITS: '#b45309',
};

let host = null;
let echarts = null;
let charts = [];
let meta = null;
let frameCache = new Map();
// `scopeKey` addresses the PAYLOAD (cluster slug, branch code); `scopeName` addresses the
// INSIGHT PANEL, which keys clusters by their display name. They are not the same string
// — "Tamil Nadu" shards as `tamil-nadu` — and conflating them silently emptied band 2 for
// every multi-word cluster. The company panel's key is the literal `(all)`.
let state = {
    scope: 'company', scopeKey: null, scopeName: null, category: 'Jeans',
    window: 30, sort: null, metric: 'SALES_UNITS',
};
const COMPANY_PANEL_KEY = '(all)';

// Human labels for the sort vocabulary the engine actually emits. The LIST comes from the
// data, never from here: hard-coding four sort ids is what made the first build show an
// empty panel on every scope, because the engine's were different words entirely.
const SORT_LABELS = {
    value_at_stake: 'Value at stake',
    units_at_stake: 'Units at stake',
    gap_size: 'Size of the gap',
    support: 'Support (units behind it)',
};
let panels = null;
// `undefined` while the fetch is in flight, `null` if it failed, a Frame when it
// lands. Band 5 renders in all three states and says which one it is in.
let funnel;

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

// ------------------------------------------------------------------ data

/** The URL for the currently selected scope. Sharded scopes carry their key. */
function scopeUrl() {
    if (state.scope === 'company') return '/api/trends/company';
    return `/api/trends/${state.scope}/${encodeURIComponent(state.scopeKey)}`;
}

async function fetchFrame(url) {
    if (frameCache.has(url)) return frameCache.get(url);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
    const frame = new Frame(await res.json());
    frameCache.set(url, frame);
    return frame;
}

async function fetchMeta() {
    if (meta) return meta;
    const res = await fetch('/api/trends/meta');
    if (!res.ok) throw new Error(`trends meta → HTTP ${res.status}`);
    meta = await res.json();
    return meta;
}

/**
 * Rows of the selected scope and category, as plain objects keyed by day.
 *
 * Returns one entry per (day, fit) plus a per-day total. The Frame's bitsets would be the
 * faster path for interactive filtering, but this runs once per scope change over ~6k
 * rows and the shape the charts want is a dense per-day series, so it is walked once.
 */
function rowsFor(frame) {
    const n = frame.rowCount;
    const out = [];
    for (let i = 0; i < n; i += 1) {
        if (frame.label('CATEGORY', i) !== state.category) continue;
        out.push({
            day: frame.label('DAY', i),
            fit: frame.label('FIT_NORM', i),
            sales: frame.col('SALES_UNITS')[i],
            value: frame.col('SALES_VALUE')[i],
            close: frame.col('CLOSE_UNITS')[i],
            full: frame.col('FULL_OPTION_UNITS')[i],
            reading: !!frame.col('HAS_STOCK_READING')[i],
            dispatch: frame.col('DISPATCH_UNITS')[i],
            salesMix: frame.col('SALES_MIX')[i],
            invMix: frame.col('FULL_SIZE_INV_MIX')[i],
        });
    }
    return out;
}

/**
 * Collapse to one row per day.
 *
 * STOCK IS SUMMED ACROSS FITS, WHICH IS LEGITIMATE, AND NEVER ACROSS DAYS, WHICH IS NOT.
 * The day stays the key throughout. A day where no fit had a reading stays null rather
 * than becoming 0 — the same D15 rule the ledgers and the payload builder enforce, held
 * one more time here because this is the last place it could be broken.
 */
function byDay(rows) {
    const map = new Map();
    for (const r of rows) {
        let d = map.get(r.day);
        if (!d) {
            d = { day: r.day, sales: 0, value: 0, dispatch: null,
                close: null, full: null, reading: false };
            map.set(r.day, d);
        }
        d.sales += r.sales || 0;
        d.value += r.value || 0;
        if (r.reading) {
            d.reading = true;
            d.close = (d.close || 0) + (r.close || 0);
            d.full = (d.full || 0) + (r.full || 0);
        }
        if (r.dispatch !== null && r.dispatch !== undefined) {
            d.dispatch = (d.dispatch || 0) + r.dispatch;
        }
    }
    return [...map.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

// ------------------------------------------------------------------ band 1

/** Sum a measure over the last `days` days ending at the series end, and the prior block. */
function periodPair(days, series) {
    const end = series.length;
    const cur = series.slice(Math.max(0, end - days), end);
    const prev = series.slice(Math.max(0, end - days * 2), Math.max(0, end - days));
    const sum = (xs) => xs.reduce((a, r) => a + (r.sales || 0), 0);
    const val = (xs) => xs.reduce((a, r) => a + (r.value || 0), 0);
    return { units: sum(cur), prevUnits: sum(prev), value: val(cur), prevValue: val(prev) };
}

function deltaNode(cur, prev) {
    // A delta against a zero base is not "infinite growth", it is a new thing. Saying
    // "+∞%" or "+100%" would both be inventions; the dash is the truth.
    if (!prev) return el('span', 'trend-delta trend-delta--none', MISSING);
    const pct = ((cur - prev) / prev) * 100;
    const node = el('span',
        `trend-delta trend-delta--${pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'}`,
        `${pct > 0 ? '+' : ''}${fmtPct(pct)}`);
    node.title = `${fmtInt(cur)} vs ${fmtInt(prev)} in the preceding ${'same-length'} period`;
    return node;
}

function renderHeadline(parent, series) {
    const band = el('section', 'trend-band');
    band.appendChild(el('h3', 'trend-band__title', 'Headline'));
    const strip = el('div', 'trend-kpis');

    for (const [days, label] of PERIODS) {
        const p = periodPair(days, series);
        const card = el('div', 'trend-kpi');
        card.appendChild(el('div', 'trend-kpi__label', label));
        card.appendChild(el('div', 'trend-kpi__value', fmtInt(p.units)));
        card.appendChild(el('div', 'trend-kpi__sub', `₹${fmtInt(Math.round(p.value))}`));
        card.appendChild(deltaNode(p.units, p.prevUnits));
        strip.appendChild(card);
    }

    // MTD is the calendar month containing the last day, so it is NOT comparable to the
    // fixed-length periods beside it and gets no delta. A month that is three days old
    // compared against a full prior month is the classic dashboard lie.
    const last = series[series.length - 1];
    if (last) {
        const month = last.day.slice(0, 7);
        const mtd = series.filter((r) => r.day.startsWith(month));
        const card = el('div', 'trend-kpi trend-kpi--mtd');
        card.appendChild(el('div', 'trend-kpi__label', `MTD (${month})`));
        card.appendChild(el('div', 'trend-kpi__value',
            fmtInt(mtd.reduce((a, r) => a + (r.sales || 0), 0))));
        card.appendChild(el('div', 'trend-kpi__sub',
            `${mtd.length} day${mtd.length === 1 ? '' : 's'} · no prior-period delta`));
        strip.appendChild(card);
    }

    band.appendChild(strip);
    parent.appendChild(band);
}

// ------------------------------------------------------------------ band 2

/**
 * The sort vocabulary the panels payload actually carries.
 *
 * `Frame.levels()` returns null for a column the publisher did not dictionary-encode, and
 * a payload built that way is valid — just larger. Walking the column is the fallback, so
 * an encoding choice upstream cannot take the tab down with it.
 */
function sortKeys() {
    if (!panels) return [];
    const levels = panels.levels('SORT_BY');
    if (levels && levels.length) return levels;
    const seen = new Set();
    for (let i = 0; i < panels.rowCount; i += 1) seen.add(panels.label('SORT_BY', i));
    return [...seen];
}

function renderInsights(parent) {
    const band = el('section', 'trend-band');
    const head = el('div', 'trend-band__head');
    head.appendChild(el('h3', 'trend-band__title', 'What to look at'));

    if (panels) {
        const sort = el('select', 'trend-select');
        for (const key of sortKeys()) {
            const opt = el('option', null, SORT_LABELS[key] || key);
            opt.value = key;
            if (key === state.sort) opt.selected = true;
            sort.appendChild(opt);
        }
        sort.addEventListener('change', () => { state.sort = sort.value; render(); });
        head.appendChild(sort);
    }
    band.appendChild(head);

    if (!panels) {
        band.appendChild(el('p', 'trend-note',
            'Insight panel unavailable — /api/trends/panels did not load.'));
        parent.appendChild(band);
        return;
    }

    const key = state.scope === 'company' ? COMPANY_PANEL_KEY
        : String(state.scopeName ?? state.scopeKey);
    const rows = [];
    for (let i = 0; i < panels.rowCount; i += 1) {
        if (panels.label('PANEL_SCOPE', i).toUpperCase() !== state.scope.toUpperCase()) continue;
        if (String(panels.label('PANEL_KEY', i)).toUpperCase() !== key.toUpperCase()) continue;
        if (panels.label('SORT_BY', i) !== state.sort) continue;
        rows.push({
            rule: panels.label('RULE_ID', i),
            scope: panels.label('SCOPE', i),
            scopeKey: panels.label('SCOPE_KEY', i),
            promoted: !!panels.col('PROMOTED')[i],
            category: panels.label('CATEGORY', i),
            fit: panels.label('FIT_NORM', i),
            value: panels.col('VALUE_AT_STAKE_INR')[i],
            evidence: panels.label('EVIDENCE', i),
        });
    }

    if (!rows.length) {
        band.appendChild(el('p', 'trend-note',
            `No insights for this scope and sort. The panel is built per scope; a store `
            + `with no card is a store nothing fired on.`));
        parent.appendChild(band);
        return;
    }

    const list = el('ol', 'trend-insights');
    for (const r of rows) {
        const li = el('li', `trend-insight${r.promoted ? ' trend-insight--promoted' : ''}`);
        const top = el('div', 'trend-insight__head');
        top.appendChild(el('span', 'trend-insight__rule', r.rule.replace(/_/g, ' ')));
        top.appendChild(el('span', 'trend-insight__where',
            `${r.category} ${r.fit}${r.promoted ? ` · ${r.scope.toLowerCase()} ${r.scopeKey}` : ''}`));
        top.appendChild(el('span', 'trend-insight__value', `₹${fmtInt(Math.round(r.value))}`));
        li.appendChild(top);
        // The evidence line is the whole point: a card without its numbers is an opinion.
        li.appendChild(el('p', 'trend-insight__evidence', r.evidence));
        list.appendChild(li);
    }
    band.appendChild(list);
    parent.appendChild(band);
}

// ------------------------------------------------------------------ band 3

function renderDaily(parent, series) {
    const band = el('section', 'trend-band');
    const head = el('div', 'trend-band__head');
    head.appendChild(el('h3', 'trend-band__title', 'Daily sales and stock'));

    const picker = el('div', 'trend-pills');
    for (const [days, label] of WINDOWS) {
        const pill = el('button', `trend-pill${state.window === days ? ' is-active' : ''}`, label);
        pill.type = 'button';
        pill.addEventListener('click', () => { state.window = days; render(); });
        picker.appendChild(pill);
    }
    head.appendChild(picker);
    band.appendChild(head);

    const box = el('div', 'trend-chart');
    box.style.height = '320px';
    band.appendChild(box);

    const gaps = series.filter((r) => !r.reading).length;
    if (gaps) {
        band.appendChild(el('p', 'trend-note',
            `${gaps} day${gaps === 1 ? '' : 's'} in this window had no stock reading. `
            + `The stock line breaks there rather than being drawn through — the value is `
            + `unknown, not zero.`));
    }
    parent.appendChild(band);

    if (!echarts) return;
    const chart = echarts.init(box);
    charts.push(chart);
    chart.setOption({
        animation: false,
        grid: { left: 56, right: 56, top: 24, bottom: 36 },
        tooltip: { trigger: 'axis' },
        legend: { data: ['Sales units', 'Full-size stock'], top: 0, right: 0 },
        xAxis: { type: 'time', axisLabel: { hideOverlap: true } },
        yAxis: [
            { type: 'value', name: 'units sold', splitLine: { lineStyle: { opacity: 0.4 } } },
            { type: 'value', name: 'stock', splitLine: { show: false } },
        ],
        series: [
            {
                name: 'Sales units', type: 'line', smooth: false, symbol: 'none',
                itemStyle: { color: SERIES_COLOURS.SALES_UNITS },
                data: series.map((r) => [r.day, r.sales]),
            },
            {
                name: 'Full-size stock', type: 'line', yAxisIndex: 1, symbol: 'none',
                // NEVER true. See the header: a closed gap is a claim nobody can support.
                connectNulls: false,
                itemStyle: { color: SERIES_COLOURS.FULL_OPTION_UNITS },
                data: series.map((r) => [r.day, r.reading ? r.full : null]),
            },
        ],
    });
}

// ------------------------------------------------------------------ band 4

function renderMix(parent, rows, series) {
    const band = el('section', 'trend-band');
    band.appendChild(el('h3', 'trend-band__title', 'Where the stock shape misses the demand shape'));

    // The mix on the LAST day with a stock reading, against sales over the window. A mix
    // averaged across days would blend two different assortments into one that never
    // existed on any day.
    const lastRead = [...series].reverse().find((r) => r.reading);
    if (!lastRead) {
        band.appendChild(el('p', 'trend-note', 'No stock reading in this window.'));
        parent.appendChild(band);
        return;
    }
    const windowStart = series[0].day;
    const salesByFit = new Map();
    for (const r of rows) {
        if (r.day < windowStart) continue;
        salesByFit.set(r.fit, (salesByFit.get(r.fit) || 0) + (r.sales || 0));
    }
    const totalSales = [...salesByFit.values()].reduce((a, b) => a + b, 0);

    const invByFit = new Map();
    for (const r of rows) {
        if (r.day !== lastRead.day || !r.reading) continue;
        invByFit.set(r.fit, (invByFit.get(r.fit) || 0) + (r.full || 0));
    }
    const totalInv = [...invByFit.values()].reduce((a, b) => a + b, 0);

    const fits = [...new Set([...salesByFit.keys(), ...invByFit.keys()])]
        .filter((f) => f !== 'UNMAPPED')
        .map((fit) => {
            const s = totalSales ? ((salesByFit.get(fit) || 0) / totalSales) * 100 : 0;
            const i = totalInv ? ((invByFit.get(fit) || 0) / totalInv) * 100 : 0;
            return { fit, sales: s, inv: i, gap: s - i };
        })
        .sort((a, b) => b.gap - a.gap);

    const table = el('table', 'trend-table');
    const thead = el('thead');
    const hrow = el('tr');
    for (const h of ['Fit', 'Sales mix', 'Full-size stock mix', 'Gap']) {
        hrow.appendChild(el('th', null, h));
    }
    thead.appendChild(hrow);
    table.appendChild(thead);
    const tbody = el('tbody');
    for (const f of fits) {
        const tr = el('tr');
        tr.appendChild(el('td', 'trend-table__fit', f.fit));
        tr.appendChild(el('td', null, fmtPct(f.sales)));
        tr.appendChild(el('td', null, fmtPct(f.inv)));
        const gap = el('td', `trend-gap trend-gap--${f.gap > 0 ? 'short' : 'long'}`,
            `${f.gap > 0 ? '+' : ''}${fmtPct(f.gap)}`);
        tr.appendChild(gap);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    band.appendChild(table);
    band.appendChild(el('p', 'trend-note',
        `Sales mix over the selected window; stock mix on ${lastRead.day}, the last day `
        + `with a reading. A positive gap is a fit selling more of the mix than it holds. `
        + `Some of that is structural — a fast-turning fit holds less than its share `
        + `because it turns — so read this beside the insight panel, which measures each `
        + `store against its own plan.`));
    parent.appendChild(band);
}

// ------------------------------------------------------------------ band 5

/**
 * The allocation funnel: need -> filled -> dispatched -> landed.
 *
 * FRESH ONLY, AND RUN-DATED, NOT DAY-DATED. Every other band on this page is a daily
 * series over the window picker; this one is keyed by RUN_DATE, because a run is the
 * event that creates the decision. The window picker deliberately does not apply -- a
 * 30-day window would hide most of the published runs and make the fill rate look like a
 * property of the last month rather than of the engine.
 *
 * TWO DIFFERENT UNITS LIVE HERE AND MUST NOT BE ADDED TOGETHER. Need / filled / unfilled
 * count OPTIONS (a store-fit short of its ideal). Allocated / dispatched / landed count
 * UNITS. The table keeps them in separate column groups for that reason.
 */
function renderFunnel(parent) {
    const band = el('section', 'trend-band');
    band.appendChild(el('h3', 'trend-band__title',
        'Allocation funnel \u2014 fresh runs only'));

    if (funnel === undefined) {
        band.appendChild(el('p', 'trend-note', 'Loading the funnel\u2026'));
        parent.appendChild(band);
        return;
    }
    if (funnel === null) {
        band.appendChild(el('p', 'trend-note',
            'Funnel unavailable \u2014 /api/trends/funnel did not load. '
            + 'Run build_trends_payloads.py.'));
        parent.appendChild(band);
        return;
    }

    const fits = new Map();
    const runDates = new Set();
    const t = { need: 0, filled: 0, units: 0, disp: 0, inward: 0 };
    for (let i = 0; i < funnel.rowCount; i += 1) {
        if (funnel.label('CATEGORY', i) !== state.category) continue;
        if (state.scope === 'cluster'
            && funnel.label('CLUSTER_NAME', i) !== state.scopeName) continue;
        if (state.scope === 'store'
            && String(funnel.col('BRANCH_CODE')[i]) !== String(state.scopeKey)) continue;

        runDates.add(funnel.label('RUN_DATE', i));
        const fit = funnel.label('NORMALIZED_FIT', i);
        let f = fits.get(fit);
        if (!f) { f = { fit, need: 0, filled: 0, units: 0, disp: 0, inward: 0 }; fits.set(fit, f); }
        const add = (k, v) => { f[k] += v; t[k] += v; };
        add('need', funnel.col('NEED')[i]);
        add('filled', funnel.col('ALLOCATED')[i]);
        add('units', funnel.col('ALLOCATED_UNITS')[i]);
        add('disp', funnel.col('DISPATCH_UNITS')[i]);
        add('inward', funnel.col('INWARD_UNITS_TODATE')[i]);
    }

    if (!t.need) {
        band.appendChild(el('p', 'trend-note',
            `No published fresh run touched this scope for ${state.category}. `
            + `A store that no published run chose has no funnel, which is itself the `
            + `finding rather than an empty panel.`));
        parent.appendChild(band);
        return;
    }

    const pct = (a, b) => (b ? (a / b) * 100 : null);
    const stages = [
        ['Options needed', fmtInt(t.need), 'short of ideal across the runs'],
        ['Options filled', fmtInt(t.filled), `${fmtPct(pct(t.filled, t.need))} of need`],
        ['Units allocated', fmtInt(t.units), 'on the filled options'],
        ['Units dispatched', fmtInt(t.disp), `${fmtPct(pct(t.disp, t.units))} of allocated`],
        ['Units landed', fmtInt(t.inward), `${fmtPct(pct(t.inward, t.disp))} of dispatched`],
    ];
    const kpis = el('div', 'trend-kpis');
    for (const [label, value, sub] of stages) {
        const card = el('div', 'trend-kpi');
        card.appendChild(el('div', 'trend-kpi__label', label));
        card.appendChild(el('div', 'trend-kpi__value', value));
        card.appendChild(el('div', 'trend-kpi__sub', sub));
        kpis.appendChild(card);
    }
    band.appendChild(kpis);

    // Sorted by the UNFILLED COUNT, not by the fill percentage. A fit that needed three
    // options and got none is 0% filled and commercially irrelevant; the ranking has to
    // put the size of the miss first, and the percentage beside it for reading.
    const rows = [...fits.values()].sort((a, b) => (b.need - b.filled) - (a.need - a.filled));
    const table = el('table', 'trend-table');
    const thead = el('thead');
    const hrow = el('tr');
    for (const h of ['Fit', 'Need', 'Filled', 'Fill %', 'Unfilled',
                     'Units allocated', 'Dispatched %']) {
        hrow.appendChild(el('th', null, h));
    }
    thead.appendChild(hrow);
    table.appendChild(thead);
    const tbody = el('tbody');
    for (const r of rows) {
        const tr = el('tr');
        tr.appendChild(el('td', 'trend-table__fit', r.fit));
        tr.appendChild(el('td', null, fmtInt(r.need)));
        tr.appendChild(el('td', null, fmtInt(r.filled)));
        tr.appendChild(el('td', null, fmtPct(pct(r.filled, r.need))));
        const miss = r.need - r.filled;
        tr.appendChild(el('td', `trend-gap trend-gap--${miss > 0 ? 'short' : 'long'}`,
            fmtInt(miss)));
        tr.appendChild(el('td', null, fmtInt(r.units)));
        tr.appendChild(el('td', null, fmtPct(pct(r.disp, r.units))));
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    band.appendChild(table);

    // This note is NOT decoration. Without it the band reads as the whole dispatch
    // picture, and it is a minority of it.
    band.appendChild(el('p', 'trend-note',
        `${runDates.size} published fresh runs. REPLENISHMENT AND IST ARE NOT HERE \u2014 `
        + `those runs are never published, so there is no left-hand side for them, and `
        + `this band is not a view of everything that shipped. Dispatch is matched to a `
        + `run decision at store \u00d7 SKU within three days of the run; about 70% of `
        + `fresh dispatch units have no published run behind them and sit outside this `
        + `funnel entirely. "Landed" is what the store has booked inward so far, so the `
        + `most recent runs read low simply because the stock is still moving.`));
    parent.appendChild(band);
}

// ------------------------------------------------------------------ chrome

/** The store the selector opens on: the busiest, which the payload names. */
function defaultStore() {
    if (meta && meta.default_store) return String(meta.default_store);
    return ((meta && meta.stores && meta.stores[0]) || {}).branch;
}

/** Set the payload key and the panel key together, so the two can never drift apart. */
function selectScope(key) {
    state.scopeKey = key;
    if (key === null) { state.scopeName = null; return; }
    const cluster = (meta.clusters || []).find((c) => String(c.slug) === String(key));
    const store = (meta.stores || []).find((s) => String(s.branch) === String(key));
    // The panel keys clusters by NAME and stores by BRANCH CODE -- not a symmetry anyone
    // would guess, which is why it is resolved in one place rather than at each use.
    state.scopeName = cluster ? cluster.name : store ? String(store.branch) : String(key);
}

function renderScopeBar(parent) {
    const bar = el('div', 'trend-scopebar');

    const scopeSel = el('select', 'trend-select');
    for (const [key, label] of [['company', 'Company'], ['cluster', 'Cluster'], ['store', 'Store']]) {
        const opt = el('option', null, label);
        opt.value = key;
        if (key === state.scope) opt.selected = true;
        scopeSel.appendChild(opt);
    }
    scopeSel.addEventListener('change', () => {
        state.scope = scopeSel.value;
        selectScope(state.scope === 'company' ? null
            : state.scope === 'cluster' ? (meta.clusters[0] || {}).slug
                : defaultStore());
        render();
    });
    bar.appendChild(scopeSel);

    if (state.scope !== 'company') {
        const keySel = el('select', 'trend-select trend-select--wide');
        const options = state.scope === 'cluster'
            ? meta.clusters.map((c) => [c.slug, c.name])
            : meta.stores.map((s) => [s.branch, s.name]);
        for (const [value, label] of options) {
            const opt = el('option', null, label);
            opt.value = value;
            if (String(value) === String(state.scopeKey)) opt.selected = true;
            keySel.appendChild(opt);
        }
        keySel.addEventListener('change', () => { selectScope(keySel.value); render(); });
        bar.appendChild(keySel);
    }

    const catSel = el('select', 'trend-select');
    for (const c of CATEGORIES) {
        const opt = el('option', null, c);
        opt.value = c;
        if (c === state.category) opt.selected = true;
        catSel.appendChild(opt);
    }
    catSel.addEventListener('change', () => { state.category = catSel.value; render(); });
    bar.appendChild(catSel);

    parent.appendChild(bar);
}

function renderCaveats(parent) {
    if (!meta || !meta.caveats) return;
    const band = el('details', 'trend-caveats');
    band.appendChild(el('summary', null, 'What this data does and does not say'));
    const list = el('ul');
    for (const c of meta.caveats) list.appendChild(el('li', null, c));
    const extra = el('li', null,
        `Window ${meta.window.start} to ${meta.window.end}. Dispatch data starts `
        + `${meta.dispatch_starts}. The funnel band is run-dated, not day-dated, and `
        + `covers published fresh runs only.`);
    list.appendChild(extra);
    band.appendChild(list);
    parent.appendChild(band);
}

// ------------------------------------------------------------------ render

// TWO RENDERS CAN BE IN FLIGHT AT ONCE and the DOM must not show both. `render` awaits
// before it draws -- the scope payload, and on the first pass the funnel, which lands
// later and calls `render` again. When the old shape cleared the host FIRST and appended
// after the await, both passes cleared an empty host and then both appended: one tab, two
// of every band. So the clear now happens AFTER the awaits, and a generation counter
// retires a pass whose data arrived after a newer one started.
let renderGeneration = 0;

async function render() {
    if (!host) return;
    const generation = ++renderGeneration;

    let frame;
    try {
        await fetchMeta();
        if (state.scope !== 'company' && !state.scopeKey) {
            selectScope(state.scope === 'cluster'
                ? (meta.clusters[0] || {}).slug : defaultStore());
        }
        // The default sort is whatever the engine put first, not a guess at its name.
        // Value at stake is the default because it is the ranking the engine itself
        // defends; the others are cuts for someone who already has a question. Falling
        // back to the first key alphabetically — which is what `[0]` alone does — opened
        // the panel on `gap_size`, i.e. on the biggest percentage, which is exactly the
        // ranking the engine's own notes argue against.
        if (!state.sort) {
            const keys = sortKeys();
            state.sort = keys.includes('value_at_stake') ? 'value_at_stake' : keys[0] || null;
        }
        frame = await fetchFrame(scopeUrl());
    } catch (err) {
        if (generation !== renderGeneration || !host) return;
        host.textContent = '';
        host.appendChild(el('p', 'trend-error',
            `Trends data could not be loaded: ${err.message}. `
            + `Run build_trends_payloads.py and check the /api/trends/* routes.`));
        return;
    }
    if (generation !== renderGeneration || !host) return;

    for (const c of charts) c.dispose();
    charts = [];
    host.textContent = '';

    renderScopeBar(host);

    const rows = rowsFor(frame);
    const all = byDay(rows);
    const series = state.window ? all.slice(Math.max(0, all.length - state.window)) : all;

    if (!series.length) {
        host.appendChild(el('p', 'trend-note',
            `No ${state.category} data for this scope in the window.`));
        renderCaveats(host);
        return;
    }

    renderHeadline(host, all);     // periods are fixed-length, never the picked window
    renderInsights(host);
    renderDaily(host, series);
    renderMix(host, rows, series);
    renderFunnel(host);
    renderCaveats(host);
}

// The router's contract is `{ mount, update, unmount }` and it passes a CONTEXT OBJECT,
// not a node: `mount({ ...context, el })`. `unmount` must be real — the ECharts instances
// below hold a canvas and a resize listener, and the router retains the subtree so an
// un-disposed chart would survive every re-entry.
export async function mount({ el: node }) {
    host = node;
    host.className = 'trends-tab';
    host.textContent = '';
    host.appendChild(el('p', 'trend-note', 'Loading trends…'));

    // ECharts is loaded lazily and ONLY here, as it was before: it is the single biggest
    // asset the shell can pull, and no other tab draws a chart.
    if (!echarts) {
        try {
            echarts = await import(ECHARTS_URL);
        } catch (err) {
            echarts = null;          // bands 1, 2 and 4 are DOM and still render
        }
    }
    if (!panels) {
        try {
            panels = new Frame(await (await fetch('/api/trends/panels')).json());
        } catch (err) {
            panels = null;           // band 2 says so rather than disappearing
        }
    }
    // The funnel is 386 KB gzipped -- four times the daily payload -- and it feeds the
    // LAST band on the page. Awaiting it here would hold the whole tab blank for a file
    // nobody has scrolled to yet, so it is started here and the page redraws when it
    // lands. `host === node` is the guard against a redraw into an unmounted tab.
    if (funnel === undefined) {
        fetch('/api/trends/funnel')
            .then((res) => { if (!res.ok) throw new Error(res.status); return res.json(); })
            .then((payload) => { funnel = new Frame(payload); })
            .catch(() => { funnel = null; })
            .then(() => { if (host === node) render(); });
    }
    await render();
}

export function unmount() {
    for (const c of charts) c.dispose();
    charts = [];
    host = null;
}

// This tab's content does not depend on the selected RUN, so a run change is not a reason
// to redraw it. It is re-rendered only when its own scope / category / window change, and
// those call render() directly. Declaring update() and doing nothing would be a lie about
// what the tab listens to; omitting it is the honest signal, and the router checks.

// ---------------------------------------------------------------------------
// BAND 5 IS A MINORITY VIEW AND SAYS SO ON SCREEN.
//
// It is FRESH ONLY: replenishment and IST runs are never published, so `run_funnel.py`
// has no left-hand side for them, and roughly 70% of fresh dispatch units cannot be
// matched to a published run either. The band carries that in its own footnote rather
// than in a comment nobody reads -- without it a 48.9% dispatch rate reads as the
// engine shipping half of what it chose, which is not what the number means.
//
// RETIRED FROM THIS TAB, NOT DELETED: the fit × run heatmap, the shift table and the
// reason-drift chart. They answer "is the engine getting better", which is a Diagnostics
// question, and their maths still lives in ../components/trendseries.js untouched. Moving
// them into Diagnostics is a separate change to diagnostics.js and has not been made.
