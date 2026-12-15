// Tab E — Trends.
//
// The one question: *what should a merchandiser or an exec know about this category
// today?* Not "is the engine getting better" — that was the old tab's question, and it
// answered it with four run-over-run objects that only made sense if you already knew
// what a run was. This tab is about the CATEGORY: what is selling, what is sitting, and
// how the two shapes are moving.
//
// Three bands, in reading order:
//   1  Headline   yesterday / L7 / L15 / L30 / MTD, each against its own prior period
//   2  Trend      the series, with a basis toggle (% or units) and a day/week/month grain
//   3  Priorities the ranked panel from insight_engine.py, for the selected scope
//
// SCOPE DRIVES EVERYTHING. Company / cluster / store / fit is one group of selectors in
// the chrome bar and every band below reads what it names. That is why the payloads are
// sharded per cluster and per store: picking a store fetches ~39 KB, not the estate.
//
// ── THE FOUR RULES THIS FILE EXISTS TO HOLD ─────────────────────────────────────────
//
// 1. NULL IS NOT ZERO, AND THE CHART MUST NOT CLOSE OVER IT. Stock is NULL on a day with
//    no reading — eight days in this window have a broken upstream snapshot.
//    `connectNulls` is false everywhere: a line drawn straight through 2026-05-07 says
//    stock was fine that day. It says nothing of the sort; nobody knows what it was.
//
// 2. FLOW SUMS ACROSS DAYS, STOCK DOES NOT. Sales and receipts are flows: a week is the
//    sum of its days. Closing stock, full-size stock and option counts are POINT
//    READINGS: a week is the MEAN of its days, never the sum. Summing a point reading
//    over seven days multiplies it by seven, and the resulting "weekly inventory" chart
//    is the single easiest way to make this page lie. See `bucket()`.
//
// 3. A MIX IS NEVER AVERAGED. Every percentage here is recomputed inside its bucket from
//    the summed numerator over the summed denominator. The mean of seven daily shares is
//    not the weekly share unless every day had identical volume, which no day does.
//
// 4. A METRIC WITH NO DATA IS SHOWN AS UNAVAILABLE, WITH ITS REASON — never silently
//    omitted and never faked. `METRICS[].available()` returns a reason string when the
//    metric cannot be drawn, and the chip renders disabled carrying that reason. Meta
//    mix and the deltas against it are not recorded yet; they say so.
//
// THE X AXIS IS TIME-SCALED. These are DAYS. Every day exists, the spacing is the truth,
// and a gap in the line is a gap in the data that the reader needs to see.

import { Frame } from '../columnar.js';
import { MISSING, fmtInt, fmtPct } from '../format.js';

const ECHARTS_URL = '../vendor/echarts.5.5.1.esm.min.js';

// Windows offered by band 2. 'all' is last because it is the least useful default: eleven
// months of daily points on a 900px canvas is a texture, not a trend.
const WINDOWS = [[30, 'L30'], [90, 'L90'], [180, 'L180'], [0, 'All']];

// Band 1's periods. Each is (days, label) and each is compared against the SAME number of
// days immediately before it — never against "the same period last month", which has a
// different number of trading days and makes every comparison an argument about calendars.
const PERIODS = [[1, 'Yesterday'], [7, 'L7'], [15, 'L15'], [30, 'L30']];

const CATEGORIES = ['Jeans', 'Trousers'];

// The opportunity blend, verbatim from the engine: 7/15/30-day windows at 60/25/15.
// Restated here only because the browser cannot import the engine; if these ever differ
// from bottomwear_v2_engine, the engine is right and this is a bug.
const OPP_WINDOWS = [[7, 0.60], [15, 0.25], [30, 0.15]];

const GRAINS = [
    ['day', 'DoD', 'Day on day'],
    ['week', 'WoW', 'Week on week (weeks start Monday)'],
    ['month', 'MoM', 'Month on month'],
];

/**
 * THE PALETTE. Six hues, each separated from the others in BOTH hue and lightness, so
 * the lines stay distinguishable in greyscale and under every common colour-vision
 * deficiency. The previous build used two blues a few degrees apart for the two mixes,
 * which is the specific complaint this replaces: at 1px on a white ground they were one
 * line that occasionally forked.
 *
 * Indigo is the brand primary and is reserved for SALES, the metric everything else is
 * read against. Slate-black is reserved for DELTA, because a difference is not a
 * category alongside the things it is the difference between.
 */
const INK = {
    indigo: '#4c3fc7',
    teal: '#0d9488',
    lime: '#65a30d',
    amber: '#d97706',
    rose: '#be123c',
    slate: '#334155',
};

/**
 * ───────────────────────── THE METRIC TABLE ─────────────────────────
 * One row per plottable thing. This is the only place a metric is defined; the chips,
 * the series, the axes and the tooltip all read it, so a metric cannot appear in the
 * legend and be missing from the chart.
 *
 *   basis      'pct' or 'abs' — which of the two views it belongs to.
 *   axis       Scale family. Series sharing a family share a y-axis. THREE families is
 *              deliberate: sales/day and stock-on-hand differ by ~50x and option counts
 *              by another ~50x, so forcing them onto one axis draws two of the three as
 *              a flat line on the floor. Each family gets its own labelled axis.
 *   value(b)   Read from a bucket. Returns null when the bucket cannot support it —
 *              null breaks the line, which is rule 1.
 *   available() '' when plottable, otherwise the reason it is not.
 */
function pct(num, den) {
    if (num === null || den === null || !den) return null;
    return Math.round((num / den) * 1000) / 10;
}

const METRICS = [
    // ── percentages ────────────────────────────────────────────────────────────────
    {
        key: 'sales_mix', basis: 'pct', axis: 'pct', colour: INK.indigo,
        label: 'Sales mix', unit: '%',
        help: 'This fit\'s share of category sales units in the bucket.',
        value: (b) => pct(b.fitSales, b.catSales),
        available: () => mixReason(),
    },
    {
        key: 'opp_sales_mix', basis: 'pct', axis: 'pct', colour: INK.rose,
        label: 'Opp sales mix', unit: '%',
        help: 'The 7/15/30-day blend at 60/25/15, the engine\'s own opportunity weighting, '
            + 'evaluated at the end of each bucket.',
        value: (b) => pct(b.oppFit, b.oppCat),
        available: () => mixReason(),
    },
    {
        key: 'inv_mix', basis: 'pct', axis: 'pct', colour: INK.teal,
        label: 'Current inv mix', unit: '%',
        help: 'Share of category stock on hand (closing + JIT), averaged over the days in '
            + 'the bucket that had a reading.',
        value: (b) => pct(b.fitStock, b.catStock),
        available: () => mixReason(),
    },
    {
        key: 'full_inv_mix', basis: 'pct', axis: 'pct', colour: INK.lime,
        label: 'Full-size inv mix', unit: '%',
        help: 'Share of category stock held in FULL-SIZE options only — the stock that is '
            + 'actually sellable as a complete curve.',
        value: (b) => pct(b.fitFull, b.catFull),
        available: () => mixReason(),
    },
    {
        key: 'meta_mix', basis: 'pct', axis: 'pct', colour: INK.amber,
        label: 'Meta mix', unit: '%',
        help: 'The PLANNED share of the category for this fit, from the ideal table, as '
            + 'it stood on each day. Snapshotted daily by extract_ideal_mix.py — the '
            + 'ideal table itself keeps no history, so this line starts on the first day '
            + 'that was recorded and nothing before it can ever be filled in.',
        value: (b) => (b.meta === null ? null : Math.round(b.meta * 10) / 10),
        available: () => metaReason(),
    },
    {
        key: 'delta_pct', basis: 'pct', axis: 'pct', colour: INK.slate,
        label: 'Delta', unit: 'pp',
        help: 'Meta mix minus full-size inventory mix, in percentage points: how far the '
            + 'stock you are holding is from the shape you planned. Positive means you '
            + 'are UNDER-held against plan. Within-category — NOT the Store Health DELTA, '
            + 'which is a share-of-store figure on a different basis.',
        // DERIVED HERE, NOT READ FROM THE PAYLOAD, even though the payload carries a
        // DELTA_PP column. The payload's value is a per-DAY figure; this chart's bucket
        // may be a week or a month, whose full-size mix is recomputed from summed
        // numerator over summed denominator (rule 3). Reading the daily delta and
        // averaging it would disagree with the two lines it sits between, on the same
        // canvas, which is the worst place for an inconsistency to surface.
        value: (b) => {
            if (b.meta === null) return null;
            const held = pct(b.fitFull, b.catFull);
            if (held === null) return null;
            return Math.round((b.meta - held) * 10) / 10;
        },
        available: () => metaReason(),
    },

    // ── absolutes ──────────────────────────────────────────────────────────────────
    {
        key: 'sales_units', basis: 'abs', axis: 'flow', colour: INK.indigo,
        label: 'Sales', unit: 'units',
        help: 'Units sold. A FLOW: the bucket is the sum of its days.',
        value: (b) => b.fitSales,
        available: () => '',
    },
    {
        key: 'inv_units', basis: 'abs', axis: 'stock', colour: INK.teal,
        label: 'Total inventory', unit: 'units',
        help: 'Stock on hand (closing + JIT). A POINT READING: the bucket is the MEAN of '
            + 'its days, never the sum.',
        value: (b) => b.fitStock,
        available: () => '',
    },
    {
        key: 'full_units', basis: 'abs', axis: 'stock', colour: INK.lime,
        label: 'Full-size inventory', unit: 'units',
        help: 'Stock held in full-size options only. Also a point reading, also a mean.',
        value: (b) => b.fitFull,
        available: () => '',
    },
    {
        key: 'options', basis: 'abs', axis: 'count', colour: INK.amber,
        label: 'Full-size options', unit: 'options',
        help: 'Distinct full-size options carried, counted per store and summed across '
            + 'stores — so one style at three stores is three store-options, which is '
            + 'what a depth or replenishment decision actually acts on. A point reading, '
            + 'so the bucket is a mean.',
        value: (b) => b.fitOptions,
        available: () => (hasOptions ? ''
            : 'Not in the current payload. The inventory ledger already produces it '
              + '(full_option_skus); build_trends_payloads.py now carries it, so this '
              + 'turns on after the next payload build.'),
    },
    {
        key: 'delta_units', basis: 'abs', axis: 'stock', colour: INK.slate,
        label: 'Delta', unit: 'units',
        help: 'The same gap in units: how many full-size units this fit is short of (or '
            + 'over) its planned share of the full-size stock actually in the category. '
            + 'Positive means short. Plotted against the stock axis because that is what '
            + 'it is a slice of.',
        value: (b) => {
            if (b.meta === null || b.catFull === null) return null;
            const held = pct(b.fitFull, b.catFull);
            if (held === null) return null;
            return Math.round(((b.meta - held) / 100) * b.catFull);
        },
        available: () => metaReason(),
    },
];

const AXIS_LABEL = { pct: '%', flow: 'units sold', stock: 'stock units', count: 'options' };

// The chips that are on when the tab opens. Three per basis: enough to show a relationship,
// few enough that no two lines have to be told apart by hue alone at a glance.
const DEFAULT_ON = {
    pct: ['sales_mix', 'inv_mix', 'full_inv_mix'],
    abs: ['sales_units', 'inv_units', 'full_units'],
};

let host = null;
let echarts = null;
let charts = [];
let meta = null;
let frameCache = new Map();
let hasOptions = false;
// True once the payload carries META_MIX, i.e. once extract_ideal_mix.py has recorded
// at least one day. The column is always PRESENT (the builder emits it null-filled), so
// presence alone proves nothing -- what is checked is whether any value is non-null in
// the loaded scope. See `hasMeta`.
let hasMeta = false;
// Set once the reader picks a basis, so the adaptive default stops adapting.
let basisChosen = false;
// True once the reader clicks %/No. themselves; after that the default never reasserts.
let basisUserSet = false;

// `scopeKey` addresses the PAYLOAD (cluster slug, branch code); `scopeName` addresses the
// INSIGHT PANEL, which keys clusters by their display name. They are not the same string
// — "Tamil Nadu" shards as `tamil-nadu` — and conflating them silently emptied band 3 for
// every multi-word cluster. The company panel's key is the literal `(all)`.
let state = {
    scope: 'company', scopeKey: null, scopeName: null, category: 'Jeans',
    // null = every fit, i.e. the CATEGORY level. The distinction is not cosmetic: it
    // decides which denominator the mix percentages are allowed to use. See mixReason().
    fit: null,
    window: 30,
    grain: 'day',
    basis: 'pct',
    on: { pct: new Set(DEFAULT_ON.pct), abs: new Set(DEFAULT_ON.abs) },
    sort: null,
    showAllInsights: false,
};
// The fits present in the loaded payload. Read from the frame rather than hard-coded: the
// jeans and trousers taxonomies differ, and BARREL is normalised but held out of the
// engine, so a hard-coded list here would drift from the data.
let fitLevels = [];

/**
 * WHICH DENOMINATOR A MIX USES DEPENDS ON THE LEVEL BEING VIEWED (Kanishk, 2026-12-04).
 *
 *   fit selected -> the fit's share WITHIN ITS CATEGORY. Jeans fits sum to 100%. That is
 *                   what this payload carries and what the chart draws.
 *   all fits     -> the category's share OF THE WHOLE STORE, long tail excluded, which is
 *                   what the Store Health page shows. THAT DENOMINATOR IS NOT IN THESE
 *                   PAYLOADS: the trends ledgers are filtered to Jeans and Trousers, so
 *                   the store's other categories never enter and the total does not exist
 *                   to divide by. daily_store_totals.sql is that denominator; it needs a
 *                   Snowflake run and a payload rebuild before this page can read it.
 *
 * Until then the category level says so. Drawing the within-category figure under a label
 * that means share-of-store would be worse than drawing nothing: it would read 100%.
 */
function mixReason() {
    if (state.fit) return '';
    return 'Pick a fit to see mix. At the category level a mix is the category\'s share of '
        + 'the WHOLE store (the Store Health basis), and that denominator is not in this '
        + 'payload yet — the trends ledgers only extract Jeans and Trousers, so the rest of '
        + 'the store is not there to divide by. daily_store_totals.sql supplies it once it '
        + 'has been run.';
}

/**
 * Why the plan lines cannot be drawn, or '' when they can.
 *
 * TWO SEPARATE REASONS, and they are worth telling apart on screen: the archive may be
 * empty (nobody has run the recorder yet, or it has not reached these days), or a fit may
 * simply not be selected (the plan is a within-category share, so the category level needs
 * the same store-total denominator every other mix does).
 */
function metaReason() {
    if (state.fit && !hasMeta) {
        return 'Not recorded for these days. The ideal table is overwritten in place and '
            + 'keeps no history, so the meta mix only exists from the first day '
            + 'extract_ideal_mix.py recorded onward — earlier days cannot be filled in '
            + 'by anyone. Widen the window once a few days are in.';
    }
    return mixReason();
}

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
// The chrome bar, handed in by the router. The scope controls are mounted INTO it, and
// the category is read FROM it — this tab keeps no category control of its own.
let chrome = null;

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
 * One row per DAY, carrying the selected fit's numbers AND the category's, side by side.
 *
 * THE DENOMINATOR IS BUILT FROM EVERY FIT, NOT FROM THE SELECTED ONE. This is the whole
 * reason the walk is not simply filtered: a share needs its denominator, and filtering the
 * rows to one fit before accumulating would leave every mix dividing the fit by itself and
 * reading a constant 100%. The filter therefore applies to the NUMERATOR only.
 *
 * UNMAPPED is excluded from the denominator (it is not a fit), matching the payload
 * builder's EXCLUDED_FITS. Its units are still real and are reported in trends_meta.json.
 */
function daysFor(frame) {
    const n = frame.rowCount;
    const map = new Map();
    const optCol = hasOptions ? frame.col('FULL_OPTION_SKUS') : null;
    const metaCol = frame.has('META_MIX') ? frame.col('META_MIX') : null;
    const sales = frame.col('SALES_UNITS');
    const value = frame.col('SALES_VALUE');
    const close = frame.col('CLOSE_UNITS');
    const jit = frame.has('JIT_UNITS') ? frame.col('JIT_UNITS') : null;
    const full = frame.col('FULL_OPTION_UNITS');
    const reading = frame.col('HAS_STOCK_READING');

    for (let i = 0; i < n; i += 1) {
        if (frame.label('CATEGORY', i) !== state.category) continue;
        const fit = frame.label('FIT_NORM', i);
        const day = frame.label('DAY', i);

        let d = map.get(day);
        if (!d) {
            d = {
                day,
                catSales: 0, catValue: 0, catStock: null, catFull: null, catOptions: null,
                fitSales: 0, fitValue: 0, fitStock: null, fitFull: null, fitOptions: null,
                // The PLAN, not a measurement: the fit's target share of the category on
                // this day. Null until the ideal archive covers the day, and null at the
                // category level, where a target share of the whole store is a different
                // number that this payload does not carry (see mixReason).
                fitMeta: null,
                reading: false,
            };
            map.set(day, d);
        }

        const mine = !state.fit || fit === state.fit;
        const live = fit !== 'UNMAPPED';
        const has = !!reading[i];
        const stock = (close[i] || 0) + (jit ? (jit[i] || 0) : 0);
        const fullUnits = full[i] || 0;
        const options = optCol ? (optCol[i] || 0) : 0;

        if (live) {
            d.catSales += sales[i] || 0;
            d.catValue += value[i] || 0;
            if (has) {
                d.reading = true;
                d.catStock = (d.catStock || 0) + stock;
                d.catFull = (d.catFull || 0) + fullUnits;
                if (optCol) d.catOptions = (d.catOptions || 0) + options;
            }
        }
        if (mine && live) {
            // Only meaningful with ONE fit selected. Summing plan shares across fits
            // would reach 100% and say nothing; the category-level target is a
            // share-of-store figure this payload does not have.
            if (metaCol && state.fit && metaCol[i] !== null && metaCol[i] !== undefined) {
                d.fitMeta = metaCol[i];
            }
            d.fitSales += sales[i] || 0;
            d.fitValue += value[i] || 0;
            if (has) {
                d.fitStock = (d.fitStock || 0) + stock;
                d.fitFull = (d.fitFull || 0) + fullUnits;
                if (optCol) d.fitOptions = (d.fitOptions || 0) + options;
            }
        }
    }
    return [...map.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

/** The opportunity blend evaluated at index `i` of a daily series. */
function oppAt(days, i, pick) {
    let total = 0;
    for (const [w, weight] of OPP_WINDOWS) {
        let sum = 0;
        for (let j = Math.max(0, i - w + 1); j <= i; j += 1) sum += pick(days[j]) || 0;
        total += sum * weight;
    }
    return total;
}

/** Monday of the week containing `iso`, as YYYY-MM-DD. */
function weekStart(iso) {
    const d = new Date(`${iso}T00:00:00Z`);
    const dow = (d.getUTCDay() + 6) % 7;          // 0 = Monday
    d.setUTCDate(d.getUTCDate() - dow);
    return d.toISOString().slice(0, 10);
}

/** How many days a complete bucket of this grain, starting at `key`, would contain. */
function bucketSpan(grain, key) {
    if (grain === 'day') return 1;
    if (grain === 'week') return 7;
    const [y, m] = key.split('-').map(Number);
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Collapse the daily series into buckets of the selected grain.
 *
 * RULE 2 LIVES HERE. Flow measures (sales, value) are SUMMED over the bucket's days.
 * Point readings (stock, full-size stock, option count) are MEANED over the days that
 * HAD a reading — summing them would multiply a week's inventory by seven. A bucket with
 * no reading on any day keeps null, which breaks the line (rule 1) rather than drawing a
 * zero nobody measured.
 *
 * Opportunity mix is a TRAILING blend, not a bucket aggregate, so it is read from the
 * daily series at the bucket's LAST day — the value an allocator would have seen then.
 */
function bucket(days, grain) {
    const opp = days.map((_, i) => ({
        fit: oppAt(days, i, (d) => d.fitSales),
        cat: oppAt(days, i, (d) => d.catSales),
    }));

    const keyOf = (d) => (grain === 'day' ? d.day
        : grain === 'week' ? weekStart(d.day) : d.day.slice(0, 7));

    const map = new Map();
    days.forEach((d, i) => {
        const key = keyOf(d);
        let b = map.get(key);
        if (!b) {
            b = {
                key,
                first: d.day,
                last: d.day,
                days: 0,
                readings: 0,
                catSales: 0, fitSales: 0, catValue: 0, fitValue: 0,
                _catStock: 0, _fitStock: 0, _catFull: 0, _fitFull: 0,
                _catOpt: 0, _fitOpt: 0,
                _meta: 0, _metaDays: 0,
                oppFit: null, oppCat: null,
            };
            map.set(key, b);
        }
        b.last = d.day;
        b.days += 1;
        b.catSales += d.catSales;
        b.fitSales += d.fitSales;
        b.catValue += d.catValue;
        b.fitValue += d.fitValue;
        if (d.reading) {
            b.readings += 1;
            b._catStock += d.catStock || 0;
            b._fitStock += d.fitStock || 0;
            b._catFull += d.catFull || 0;
            b._fitFull += d.fitFull || 0;
            b._catOpt += d.catOptions || 0;
            b._fitOpt += d.fitOptions || 0;
        }
        // A PLAN IS AVERAGED OVER THE DAYS IT APPLIED TO, not summed and not weighted
        // by volume. It is a target share, so a week in which the plan changed midweek
        // genuinely held two targets, and their mean is the honest single number for
        // that week. Days with no plan are left out of the mean rather than counted as
        // zero -- otherwise the first recorded week would read as a target collapsing
        // from nothing.
        if (d.fitMeta !== null && d.fitMeta !== undefined) {
            b._meta += d.fitMeta;
            b._metaDays += 1;
        }
        // Last writer wins, and the walk is date-ordered, so this ends on the bucket's
        // final day — which is the point the blend is meant to be read at.
        b.oppFit = opp[i].fit;
        b.oppCat = opp[i].cat;
    });

    const out = [...map.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
    for (const b of out) {
        const r = b.readings;
        b.catStock = r ? b._catStock / r : null;
        b.fitStock = r ? b._fitStock / r : null;
        b.catFull = r ? b._catFull / r : null;
        b.fitFull = r ? b._fitFull / r : null;
        b.meta = b._metaDays ? b._meta / b._metaDays : null;
        b.catOptions = r && hasOptions ? b._catOpt / r : null;
        b.fitOptions = r && hasOptions ? b._fitOpt / r : null;
        b.partial = b.days < bucketSpan(grain, b.key);
    }
    return out;
}

/** Grains that this window can actually support. A one-point line is not a trend. */
function grainAvailable(key, days) {
    if (!days.length) return 'No data in this window.';
    const n = bucket(days, key).length;
    if (n < 2) {
        return `Only ${n} ${key}${n === 1 ? '' : 's'} of data in this window — `
            + 'nothing to compare against. Widen the window.';
    }
    return '';
}

// ------------------------------------------------------------------ band 1

/** ISO day `n` calendar days before `iso`. */
function shiftDay(iso, n) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
}

/**
 * Sum a measure over the last `days` CALENDAR days ending at the last day in the data, and
 * the same number of days before that.
 *
 * QC 2026-12-15: this used to slice the last N ARRAY rows. The series only has rows for
 * days that had data, so one missing day made "L7" silently cover eight calendar days and
 * compare against a prior block that was shifted too. Windows are now dates.
 */
function periodPair(days, series) {
    const end = series.length ? series[series.length - 1].day : null;
    if (!end) return { units: 0, prevUnits: 0, value: 0, prevValue: 0, points: [], from: null, to: null, missingDays: 0 };
    const curFrom = shiftDay(end, days - 1);
    const prevFrom = shiftDay(end, 2 * days - 1);
    const cur = series.filter((r) => r.day >= curFrom && r.day <= end);
    const prev = series.filter((r) => r.day >= prevFrom && r.day < curFrom);
    const sum = (xs) => xs.reduce((a, r) => a + (r.fitSales || 0), 0);
    const val = (xs) => xs.reduce((a, r) => a + (r.fitValue || 0), 0);
    return {
        units: sum(cur), prevUnits: sum(prev),
        value: val(cur), prevValue: val(prev),
        points: cur.map((r) => r.fitSales || 0),
        from: curFrom, to: end, missingDays: days - cur.length,
    };
}

/**
 * Stock signals for the headline (2026-12-15): days of cover, full-size share, share of
 * category sales and its week-on-week change. Point readings come from the LAST day
 * that had a stock reading.
 */
function stockSignals(series) {
    const out = [];
    if (!series.length) return out;
    const lastRead = [...series].reverse().find((r) => r.reading && r.fitStock !== null);
    const rate = periodPair(7, series).units / 7;
    if (lastRead) {
        const cover = rate > 0 ? lastRead.fitStock / rate : null;
        out.push({ label: 'Days of cover', value: cover === null ? MISSING : `${Math.round(cover)} d`,
            tone: cover === null ? '' : cover < 14 ? 'warn' : cover > 90 ? 'slow' : 'ok',
            title: `Stock on ${lastRead.day} (${fmtInt(lastRead.fitStock)} units) / L7 average daily sales (${rate.toFixed(1)}). `
                + 'Under 14 days: at risk of selling out. Over 90: slow.' });
        const full = lastRead.fitStock ? (100 * (lastRead.fitFull || 0)) / lastRead.fitStock : null;
        out.push({ label: 'Full-size stock', value: full === null ? MISSING : fmtPct(full),
            tone: full === null ? '' : full < 50 ? 'warn' : 'ok',
            title: `Share of stock (${lastRead.day}) in options with every core size. Low = broken curves on the floor.` });
    }
    if (state.fit) {
        const end = series[series.length - 1].day;
        const share = (a, b) => {
            const xs = series.filter((r) => r.day >= a && r.day <= b);
            const cat = xs.reduce((n, r) => n + (r.catSales || 0), 0);
            return cat ? (100 * xs.reduce((n, r) => n + (r.fitSales || 0), 0)) / cat : null;
        };
        const now = share(shiftDay(end, 6), end);
        const before = share(shiftDay(end, 13), shiftDay(end, 7));
        out.push({ label: 'Share of category', value: now === null ? MISSING : fmtPct(now),
            tone: '', title: `${state.fit}: share of ${state.category} units sold, L7.` });
        if (now !== null && before !== null) {
            const d = now - before;
            out.push({ label: 'Share change (WoW)', value: `${d > 0 ? '\u25B2 +' : d < 0 ? '\u25BC ' : ''}${d.toFixed(1)} pp`,
                tone: d < -1 ? 'warn' : d > 1 ? 'ok' : '',
                title: 'L7 share of category sales against the 7 days before. pp = percentage points.' });
        }
    }
    return out;
}

/**
 * A sparkline as inline SVG, not as a chart instance.
 *
 * Five ECharts instances in the headline strip would each hold a canvas and a resize
 * listener for forty pixels of line. A polyline costs nothing and disposes itself with
 * the DOM. `preserveAspectRatio="none"` lets it stretch to the card.
 */
function sparkline(points, colour) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'trend-spark');
    svg.setAttribute('viewBox', '0 0 100 22');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    if (points.length < 2) return svg;

    const max = Math.max(...points);
    const min = Math.min(...points);
    const span = max - min || 1;
    const step = 100 / (points.length - 1);
    const xy = points.map((v, i) => `${(i * step).toFixed(2)},${(20 - ((v - min) / span) * 18).toFixed(2)}`);

    const area = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
    area.setAttribute('points', `0,22 ${xy.join(' ')} 100,22`);
    area.setAttribute('fill', colour);
    area.setAttribute('opacity', '0.10');
    svg.appendChild(area);

    const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    line.setAttribute('points', xy.join(' '));
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', colour);
    line.setAttribute('stroke-width', '1.4');
    line.setAttribute('vector-effect', 'non-scaling-stroke');
    svg.appendChild(line);
    return svg;
}

function deltaNode(cur, prev, label) {
    // A delta against a zero base is not "infinite growth", it is a new thing. Saying
    // "+∞%" or "+100%" would both be inventions; the dash is the truth.
    if (!prev) {
        const none = el('span', 'trend-chip trend-chip--none', MISSING);
        none.title = 'Nothing in the preceding period to compare against.';
        return none;
    }
    const p = ((cur - prev) / prev) * 100;
    const dir = p > 0 ? 'up' : p < 0 ? 'down' : 'flat';
    const node = el('span', `trend-chip trend-chip--${dir}`,
        `${p > 0 ? '▲' : p < 0 ? '▼' : '='} ${fmtPct(Math.abs(p))}`);
    node.title = `${fmtInt(cur)} vs ${fmtInt(prev)} in the preceding ${label}`;
    return node;
}

function renderHeadline(parent, days) {
    const band = el('section', 'trend-band');
    const head = el('div', 'trend-band__head');
    head.appendChild(el('h3', 'trend-band__title', 'Headline'));
    head.appendChild(el('span', 'trend-band__note',
        state.fit ? `${state.category} · ${state.fit}` : `${state.category} · all fits`));
    band.appendChild(head);

    const strip = el('div', 'trend-kpis');

    for (const [n, label] of PERIODS) {
        const p = periodPair(n, days);
        const card = el('div', 'trend-kpi');
        const top = el('div', 'trend-kpi__top');
        const lab = el('span', 'trend-kpi__label', label);
        lab.title = p.from ? `${p.from} \u2192 ${p.to}${p.missingDays > 0 ? ` (${p.missingDays} day${p.missingDays === 1 ? '' : 's'} with no data)` : ''}` : '';
        top.appendChild(lab);
        top.appendChild(deltaNode(p.units, p.prevUnits, `${n} day${n === 1 ? '' : 's'}`));
        card.appendChild(top);

        const val = el('div', 'trend-kpi__value');
        val.appendChild(el('span', 'trend-kpi__num', fmtInt(p.units)));
        val.appendChild(el('span', 'trend-kpi__unit', 'units'));
        card.appendChild(val);

        card.appendChild(el('div', 'trend-kpi__sub', `₹${fmtInt(Math.round(p.value))}`));
        card.appendChild(sparkline(p.points, INK.indigo));
        strip.appendChild(card);
    }

    // MTD IS THIS CALENDAR MONTH, FROM TODAY'S CLOCK — not the month of the last day in
    // the data. Those differ exactly when the data lags into a new month, and the old
    // version then showed LAST month's completed total under a label saying "MTD", which
    // reads as a catastrophic collapse or a record month depending on the day.
    // On 4 Dec with data to 3 Dec this shows 1–3 Dec, which is what was asked for.
    //
    // It carries no delta: a part-month against a whole one is not a comparison, and
    // against the same part of last month it answers a different question than this strip.
    {
        const now = new Date();
        const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const mtd = days.filter((r) => r.day.startsWith(month));
        const units = mtd.reduce((a, r) => a + (r.fitSales || 0), 0);
        const value = mtd.reduce((a, r) => a + (r.fitValue || 0), 0);

        const card = el('div', 'trend-kpi trend-kpi--mtd');
        const top = el('div', 'trend-kpi__top');
        top.appendChild(el('span', 'trend-kpi__label', 'MTD'));
        const span = el('span', 'trend-kpi__range', mtd.length
            ? `${mtd[0].day.slice(5)} → ${mtd[mtd.length - 1].day.slice(5)}`
            : month);
        span.title = 'Month to date: the 1st of this calendar month up to the last day in '
            + 'the data. No delta — a part month against a whole one is not a comparison.';
        top.appendChild(span);
        card.appendChild(top);

        const val = el('div', 'trend-kpi__value');
        val.appendChild(el('span', 'trend-kpi__num', mtd.length ? fmtInt(units) : MISSING));
        val.appendChild(el('span', 'trend-kpi__unit', 'units'));
        card.appendChild(val);

        card.appendChild(el('div', 'trend-kpi__sub', mtd.length
            ? `₹${fmtInt(Math.round(value))} · ${mtd.length} day${mtd.length === 1 ? '' : 's'}`
            : 'no data yet this month'));
        card.appendChild(sparkline(mtd.map((r) => r.fitSales || 0), INK.teal));
        strip.appendChild(card);
    }

    band.appendChild(strip);

    const signals = stockSignals(days);
    if (signals.length) {
        const row = el('div', 'trend-signals');
        for (const sig of signals) {
            const chip = el('div', `trend-signal${sig.tone ? ` is-${sig.tone}` : ''}`);
            chip.title = sig.title;
            chip.appendChild(el('span', 'trend-signal__label', sig.label));
            chip.appendChild(el('span', 'trend-signal__value', sig.value));
            row.appendChild(chip);
        }
        band.appendChild(row);
    }
    parent.appendChild(band);
}

// ------------------------------------------------------------------ band 2

function pillRow(items, isActive, onPick, extraClass) {
    const row = el('div', `trend-pills${extraClass ? ` ${extraClass}` : ''}`);
    for (const [value, label, title, disabled] of items) {
        const pill = el('button', `trend-pill${isActive(value) ? ' is-active' : ''}`, label);
        pill.type = 'button';
        if (title) pill.title = title;
        if (disabled) {
            pill.disabled = true;
            pill.classList.add('is-disabled');
        } else {
            pill.addEventListener('click', () => onPick(value));
        }
        row.appendChild(pill);
    }
    return row;
}

/**
 * The metric chips.
 *
 * A chip is a legend entry AND the control that turns the line on, which is the point:
 * the old build had a legend that explained colours and a separate idea of which series
 * existed, and the two could disagree. Here a colour swatch that is off is a line that is
 * off. An UNAVAILABLE metric is still drawn, greyed, carrying its reason in the tooltip —
 * so "where is meta mix?" is answered on the page instead of in someone's head.
 */
function metricChips(buckets) {
    const wrap = el('div', 'trend-chips');
    const on = state.on[state.basis];

    for (const m of METRICS.filter((x) => x.basis === state.basis)) {
        const why = m.available(buckets);
        const active = !why && on.has(m.key);
        const chip = el('button', `trend-chip-m${active ? ' is-on' : ''}${why ? ' is-off' : ''}`);
        chip.type = 'button';

        const dot = el('span', 'trend-chip-m__dot');
        dot.style.setProperty('--dot', why ? '#cbd5e1' : m.colour);
        chip.appendChild(dot);
        chip.appendChild(el('span', 'trend-chip-m__label', m.label));
        chip.appendChild(el('span', 'trend-chip-m__unit', m.unit));

        if (why) {
            chip.disabled = true;
            chip.title = `Unavailable — ${why}`;
            chip.appendChild(el('span', 'trend-chip-m__mark', 'ⓘ'));
        } else {
            chip.title = m.help || m.label;
            chip.setAttribute('aria-pressed', String(active));
            chip.addEventListener('click', () => {
                if (on.has(m.key)) on.delete(m.key); else on.add(m.key);
                render();
            });
        }
        wrap.appendChild(chip);
    }
    return wrap;
}

function renderTrend(parent, days) {
    // THE WINDOW IS RESOLVED BEFORE ANYTHING IS DRAWN, and the grain is resolved against
    // the WINDOWED series, not the whole extract. Getting this order wrong is not
    // cosmetic: the first build asked `grainAvailable` about all eleven months, so MoM
    // looked available under an L30 window, the pill lit up when clicked, the chart
    // quietly stepped down to weeks, and the page then showed a MoM pill above a weekly
    // chart. The control said one thing and the canvas another.
    const windowed = state.window ? days.slice(Math.max(0, days.length - state.window)) : days;
    if (grainAvailable(state.grain, windowed)) {
        state.grain = grainAvailable('week', windowed) ? 'day' : 'week';
    }
    const buckets = bucket(windowed, state.grain);

    const band = el('section', 'trend-band');

    const head = el('div', 'trend-band__head');
    head.appendChild(el('h3', 'trend-band__title', 'Trend'));
    head.appendChild(pillRow(
        [['pct', '%', 'Shares and rates — everything on one axis off a zero baseline.'],
         ['abs', 'No.', 'Counts — units and options, each on its own scale.']],
        (v) => state.basis === v,
        (v) => { state.basis = v; basisChosen = true; basisUserSet = true; render(); },
        'trend-pills--basis',
    ));

    const right = el('div', 'trend-band__tools');
    right.appendChild(pillRow(
        GRAINS.map(([key, label, title]) => {
            const why = grainAvailable(key, windowed);
            return [key, label, why ? `${title} — unavailable: ${why}` : title, !!why];
        }),
        (v) => state.grain === v,
        (v) => { state.grain = v; render(); },
    ));
    right.appendChild(pillRow(
        WINDOWS.map(([n, label]) => [n, label, n ? `Last ${n} days` : 'Everything extracted']),
        (v) => state.window === v,
        (v) => { state.window = v; render(); },
    ));
    head.appendChild(right);
    band.appendChild(head);

    band.appendChild(metricChips(buckets));

    const box = el('div', 'trend-chart');
    band.appendChild(box);

    const notes = [];
    const gaps = windowed.filter((r) => !r.reading).length;
    if (gaps) {
        notes.push(`${gaps} day${gaps === 1 ? '' : 's'} in this window had no stock reading. `
            + 'Stock lines break there rather than being drawn through — the value is '
            + 'unknown, not zero.');
    }
    const partial = buckets.filter((b) => b.partial);
    if (partial.length && state.grain !== 'day') {
        notes.push(`${partial.length} ${state.grain}${partial.length === 1 ? '' : 's'} `
            + `(hollow, amber-ringed points) ${partial.length === 1 ? 'is' : 'are'} `
            + 'incomplete — the window or the extract cuts them short. Counts there are '
            + 'genuinely lower for that reason alone; shares are unaffected.');
    }
    for (const n of notes) band.appendChild(el('p', 'trend-note', n));
    parent.appendChild(band);

    if (!echarts) {
        band.appendChild(el('p', 'trend-note',
            'The chart library did not load, so this band is text only. Every number in it '
            + 'is also in the headline and the priorities below.'));
        return;
    }
    drawTrend(box, buckets);
}

function drawTrend(box, buckets) {
    const on = state.on[state.basis];
    const live = METRICS.filter((m) => m.basis === state.basis && !m.available(buckets)
        && on.has(m.key));

    if (!live.length) {
        box.appendChild(el('p', 'trend-note',
            'No metric selected. Pick one above — the greyed ones say why they cannot be '
            + 'drawn yet.'));
        return;
    }

    // One axis per scale FAMILY in play, never one axis for everything: sales units and
    // stock units differ by ~50x and option counts by another ~50x, so a shared axis
    // draws two of the three flat on the floor and invites the reader to conclude
    // nothing is happening to them.
    const families = [...new Set(live.map((m) => m.axis))];
    const rightCount = Math.max(0, families.length - 1);

    const yAxis = families.map((fam, i) => ({
        type: 'value',
        name: AXIS_LABEL[fam],
        nameTextStyle: { color: '#94a3b8', fontSize: 10 },
        position: i === 0 ? 'left' : 'right',
        offset: i <= 1 ? 0 : (i - 1) * 52,
        // ZERO BASELINE, FREE CEILING. Every series here is a share or a count, and a
        // share plotted off a non-zero floor exaggerates its movement -- so min is
        // pinned to 0 and is not negotiable. The CEILING is let go: trousers mixes sit
        // at 27-34%, and a fixed 0-100 axis spent two thirds of the canvas on empty
        // space above them and drew a 7pp gap between sales mix and stock mix as two
        // lines a few pixels apart. The gap IS the point of this chart.
        min: 0,
        axisLabel: { color: '#64748b', fontSize: 10 },
        splitLine: { show: i === 0, lineStyle: { color: '#eef2f7' } },
        axisLine: { show: false },
    }));

    const series = live.map((m) => ({
        name: `${m.label} (${m.unit})`,
        type: 'line',
        yAxisIndex: families.indexOf(m.axis),
        symbol: buckets.length <= 60 ? 'circle' : 'none',
        symbolSize: 4,
        smooth: false,
        // NEVER true. See rule 1: a closed gap is a claim nobody can support.
        connectNulls: false,
        lineStyle: { width: 1.8, color: m.colour },
        itemStyle: { color: m.colour },
        data: buckets.map((b) => {
            const v = m.value(b);
            if (!b.partial || state.grain === 'day') return [b.key, v];
            // An incomplete bucket is a real reading of a short period, not a dip. It is
            // drawn hollow and ringed so the eye discounts it without the number being
            // hidden or silently dropped.
            return {
                value: [b.key, v],
                symbol: 'emptyCircle',
                symbolSize: 8,
                itemStyle: { borderColor: '#b45309', borderWidth: 2, color: '#fff' },
            };
        }),
    }));

    const chart = echarts.init(box);
    charts.push(chart);
    chart.setOption({
        animation: false,
        color: live.map((m) => m.colour),
        // 40px of right margin even with no right-hand axis: the last x label is a full
        // date and ran off the canvas at 24, printing '2026-11-3'.
        grid: { left: 52, right: 40 + rightCount * 52, top: 16, bottom: 28 },
        tooltip: {
            trigger: 'axis',
            confine: true,
            formatter: (ps) => {
                if (!ps.length) return '';
                const key = ps[0].axisValue;
                const b = buckets.find((x) => x.key === key);
                const i = buckets.indexOf(b);
                const head = b && b.partial && state.grain !== 'day'
                    ? `${key} <span class="trend-tip-partial">(incomplete — ${b.days}d)</span>`
                    : key;
                const lines = ps.map((p) => {
                    const m = live[p.seriesIndex];
                    const v = p.value[1];
                    if (v === null || v === undefined) {
                        return `${p.marker}${m.label} <b>${MISSING}</b>`;
                    }
                    // The change against the PREVIOUS bucket is what DoD/WoW/MoM means.
                    // It is in the tooltip rather than as a second set of lines because
                    // ten lines on one canvas is not a comparison, it is a thicket.
                    const prev = i > 0 ? m.value(buckets[i - 1]) : null;
                    let chg = '';
                    if (prev !== null && prev !== undefined) {
                        const d = v - prev;
                        const sign = d > 0 ? '+' : '';
                        chg = m.unit === '%' || m.unit === 'pp'
                            ? ` <span class="trend-tip-chg">(${sign}${d.toFixed(1)}pp)</span>`
                            : ` <span class="trend-tip-chg">(${sign}${fmtInt(Math.round(d))})</span>`;
                    }
                    const shown = m.unit === '%' || m.unit === 'pp'
                        ? `${v.toFixed(1)}${m.unit}` : fmtInt(Math.round(v));
                    return `${p.marker}${m.label} <b>${shown}</b>${chg}`;
                });
                return `${head}<br/>${lines.join('<br/>')}`;
            },
        },
        xAxis: {
            type: 'category',
            boundaryGap: false,
            data: buckets.map((b) => b.key),
            axisLabel: { hideOverlap: true, color: '#64748b', fontSize: 10 },
            axisLine: { lineStyle: { color: '#e2e8f0' } },
            axisTick: { show: false },
        },
        yAxis,
        series,
    });
}

// ------------------------------------------------------------------ band 3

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

const INSIGHT_PREVIEW = 6;

/**
 * The priorities band.
 *
 * WHAT CHANGED AND WHY: the old version printed every card's full evidence sentence, so
 * the band was thirty lines of prose and nobody read past the second. A ranked list's job
 * is to say what to do FIRST, and the only thing the eye needs for that is relative
 * magnitude. So each row now carries a bar scaled to the top item — one glance says
 * whether item 2 is a close second or a rounding error — and the evidence moves behind a
 * disclosure. The numbers did not change; only how much of them shouts at once.
 */
function renderInsights(parent) {
    const band = el('section', 'trend-band');
    const head = el('div', 'trend-band__head');
    head.appendChild(el('h3', 'trend-band__title', 'What to fix first'));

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
        if (panels.label('CATEGORY', i) !== state.category) continue;
        // The fit selector is scope, so it filters here too — a page scoped to BOOTCUT
        // listing a SKINNY action is the page disagreeing with its own header.
        if (state.fit && panels.label('FIT_NORM', i) !== state.fit) continue;
        rows.push({
            rule: panels.label('RULE_ID', i),
            scope: panels.label('SCOPE', i),
            scopeKey: panels.label('SCOPE_KEY', i),
            promoted: !!panels.col('PROMOTED')[i],
            category: panels.label('CATEGORY', i),
            fit: panels.label('FIT_NORM', i),
            value: panels.col('VALUE_AT_STAKE_INR')[i] || 0,
            evidence: panels.label('EVIDENCE', i),
        });
    }

    if (!rows.length) {
        band.appendChild(el('p', 'trend-note',
            'Nothing fired for this scope, category and fit. A scope with no card is a '
            + 'scope no rule triggered on — not a scope with no data.'));
        parent.appendChild(band);
        return;
    }

    const total = rows.reduce((a, r) => a + r.value, 0);
    const top = Math.max(...rows.map((r) => r.value)) || 1;

    const summary = el('div', 'trend-stake');
    summary.appendChild(el('span', 'trend-stake__value', `₹${fmtInt(Math.round(total))}`));
    summary.appendChild(el('span', 'trend-stake__label',
        `at stake across ${rows.length} action${rows.length === 1 ? '' : 's'}`));
    band.appendChild(summary);

    const shown = state.showAllInsights ? rows : rows.slice(0, INSIGHT_PREVIEW);
    const list = el('ol', 'trend-actions');
    shown.forEach((r, i) => {
        const li = el('li', `trend-action${r.promoted ? ' trend-action--promoted' : ''}`);

        li.appendChild(el('span', 'trend-action__rank', String(i + 1)));

        const main = el('div', 'trend-action__main');
        const line = el('div', 'trend-action__line');
        line.appendChild(el('span', 'trend-action__where',
            `${r.category} · ${r.fit}${r.promoted ? ` · ${r.scope.toLowerCase()} ${r.scopeKey}` : ''}`));
        line.appendChild(el('span', 'trend-action__rule', r.rule.replace(/_/g, ' ')));
        line.appendChild(el('span', 'trend-action__value', `₹${fmtInt(Math.round(r.value))}`));
        main.appendChild(line);

        // THE BAR IS THE POINT. Scaled to the top item, so rank 2 at 95% and rank 2 at 4%
        // look as different as they are. A rank number alone hides that completely.
        const track = el('div', 'trend-action__track');
        const fill = el('div', 'trend-action__fill');
        fill.style.setProperty('--grow', `${Math.max(1, (r.value / top) * 100).toFixed(1)}%`);
        if (r.promoted) fill.classList.add('is-promoted');
        track.appendChild(fill);
        main.appendChild(track);

        if (r.evidence) {
            const det = el('details', 'trend-action__why');
            det.appendChild(el('summary', null, 'Why'));
            det.appendChild(el('p', null, r.evidence));
            main.appendChild(det);
        }
        li.appendChild(main);
        list.appendChild(li);
    });
    band.appendChild(list);

    if (rows.length > INSIGHT_PREVIEW) {
        const more = el('button', 'trend-more', state.showAllInsights
            ? `Show top ${INSIGHT_PREVIEW}`
            : `Show all ${rows.length}`);
        more.type = 'button';
        more.addEventListener('click', () => {
            state.showAllInsights = !state.showAllInsights;
            render();
        });
        band.appendChild(more);
    }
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
    // The panel keys clusters by NAME and stores by BRANCH CODE — not a symmetry anyone
    // would guess, which is why it is resolved in one place rather than at each use.
    state.scopeName = cluster ? cluster.name : store ? String(store.branch) : String(key);
}

/**
 * The scope controls, built for the CHROME BAR rather than for a bar of their own.
 *
 * Scope, scope key and fit: three selects that each change every number on the page. They
 * belong beside the title, not in a second strip that pushes the first number down.
 *
 * THE CATEGORY IS NOT HERE. The chrome already owns jeans/trousers for every tab; a second
 * select for the same value is two controls that can disagree, and the one people reach
 * for is whichever they noticed first.
 */
function buildScopeControls() {
    const bar = el('div', 'trend-scope');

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

    // THE FIT SELECTOR IS PART OF SCOPE, not a filter hidden inside a band. Picking a fit
    // changes every number on the page, which is exactly what the other two do.
    const fitSel = el('select', 'trend-select');
    const allOpt = el('option', null, 'All fits');
    allOpt.value = '';
    if (!state.fit) allOpt.selected = true;
    fitSel.appendChild(allOpt);
    for (const f of fitLevels) {
        const opt = el('option', null, f);
        opt.value = f;
        if (f === state.fit) opt.selected = true;
        fitSel.appendChild(opt);
    }
    fitSel.title = 'All fits is the CATEGORY level, where a mix means share of the whole '
        + 'store (the Store Health basis). Picking a fit switches to share-of-category.';
    fitSel.addEventListener('change', () => {
        state.fit = fitSel.value || null;
        state.showAllInsights = false;
        // Changing the fit changes which percentages exist, so the adaptive default gets
        // one more say -- unless the reader has already overridden it themselves.
        if (!basisUserSet) basisChosen = false;
        render();
    });
    bar.appendChild(fitSel);

    return bar;
}

function renderCaveats(parent) {
    if (!meta || !meta.caveats) return;
    const band = el('details', 'trend-caveats');
    band.appendChild(el('summary', null, 'What this data does and does not say'));
    const list = el('ul');
    for (const c of meta.caveats) list.appendChild(el('li', null, c));
    list.appendChild(el('li', null,
        `Window ${meta.window.start} to ${meta.window.end}. Dispatch data starts `
        + `${meta.dispatch_starts}.`));
    list.appendChild(el('li', null,
        'Stock, full-size stock and option counts are point readings: a week or month '
        + 'bucket is the MEAN of its days, never the sum. Sales are a flow and are summed.'));
    list.appendChild(el('li', null,
        'Every percentage is recomputed inside its bucket from summed numerator over '
        + 'summed denominator. No share on this page is an average of shares.'));
    band.appendChild(list);
    parent.appendChild(band);
}

// ------------------------------------------------------------------ render

// TWO RENDERS CAN BE IN FLIGHT AT ONCE and the DOM must not show both. `render` awaits
// before it draws — the scope payload, and the panels. When the old shape cleared the host
// FIRST and appended after the await, both passes cleared an empty host and then both
// appended: one tab, two of every band. So the clear now happens AFTER the awaits, and a
// generation counter retires a pass whose data arrived after a newer one started.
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
            + 'Run build_trends_payloads.py and check the /api/trends/* routes.'));
        return;
    }
    if (generation !== renderGeneration || !host) return;

    // Fits present in THIS payload, minus the ones excluded from every mix. Taken before
    // the controls are built, so the selector can never offer a fit the loaded category
    // does not have — picking BOOTCUT on trousers would empty the page.
    const levels = frame.levels('FIT_NORM') || [];
    fitLevels = levels.filter((f) => f && f !== 'UNMAPPED');
    if (state.fit && !fitLevels.includes(state.fit)) state.fit = null;
    hasOptions = frame.has('FULL_OPTION_SKUS');
    // PRESENCE IS NOT ENOUGH. The builder always emits META_MIX, null-filled, so that
    // "the column is missing" and "the column is empty" cannot be confused by anything
    // downstream. What makes the lines drawable is a non-null value somewhere in the
    // loaded scope, so that is what is tested.
    hasMeta = false;
    if (frame.has('META_MIX')) {
        const col = frame.col('META_MIX');
        for (let i = 0; i < frame.rowCount; i += 1) {
            if (col[i] !== null && col[i] !== undefined && !Number.isNaN(col[i])) {
                hasMeta = true;
                break;
            }
        }
    }

    for (const c of charts) c.dispose();
    charts = [];
    host.textContent = '';

    if (chrome) chrome.setTabControls(buildScopeControls());

    // THE DEFAULT BASIS FOLLOWS WHAT CAN ACTUALLY BE DRAWN. At the category level every
    // percentage is unavailable (no store denominator yet), so opening on '%' there
    // showed six greyed chips and an empty canvas -- which reads as a broken page rather
    // than as a missing input. Counts work at every level, so that is the fallback.
    // Done once per mount, not on every render: after the reader has picked a basis,
    // overriding it would be the page arguing with them.
    if (!basisChosen) {
        state.basis = mixReason() ? 'abs' : 'pct';
        basisChosen = true;
    }

    const days = daysFor(frame);

    if (!days.length) {
        host.appendChild(el('p', 'trend-note',
            `No ${state.category} data for this scope in the window.`));
        renderCaveats(host);
        return;
    }

    // ORDER IS THE ARGUMENT. Numbers first, then the shape they moved in, then what to do
    // about it. The insight panel used to sit second, which put a wall of sentences
    // between the headline and the only chart on the page — so the chart, the thing people
    // came to read, started below the fold.
    renderHeadline(host, days);    // periods are fixed-length, never the picked window
    renderTrend(host, days);
    renderInsights(host);
    renderCaveats(host);
}

// The router's contract is `{ mount, update, unmount }` and it passes a CONTEXT OBJECT,
// not a node: `mount({ ...context, el })`. `unmount` must be real — the ECharts instances
// hold a canvas and a resize listener, and the router retains the subtree, so an
// un-disposed chart would survive every re-entry.

/** The chrome's category key ('jeans') as the payload spells it ('Jeans'). */
function categoryFromParams(params) {
    const key = String((params && params.cat) || 'jeans').toLowerCase();
    return CATEGORIES.find((c) => c.toLowerCase() === key) || CATEGORIES[0];
}

export async function mount({ el: node, chrome: bar, params }) {
    host = node;
    chrome = bar || null;
    state.category = categoryFromParams(params);
    // ADD, NEVER ASSIGN. `el` is the router's own node and it arrives carrying
    // `tab-panel`; assigning className threw that away, so on leaving the tab the
    // router's `tab-hidden` had only the bare `.tab-hidden { display: none }` behind it
    // (specificity 0,1,0) and lost to `.trends-tab { display: flex }` declared later in
    // the same file. The visible symptom was the whole Trends page still sitting under
    // the Allocation Run title after switching tabs. Keeping `tab-panel` lets
    // `.tab-panel.tab-hidden { display: none !important }` do its job.
    host.classList.add('trends-tab');
    host.textContent = '';
    host.appendChild(el('p', 'trend-note', 'Loading trends…'));

    // ECharts is loaded lazily and ONLY here: it is the single biggest asset the shell can
    // pull, and no other tab draws a chart.
    if (!echarts) {
        try {
            echarts = await import(ECHARTS_URL);
        } catch (err) {
            echarts = null;          // bands 1 and 3 are DOM and still render
        }
    }
    if (!panels) {
        try {
            panels = new Frame(await (await fetch('/api/trends/panels')).json());
        } catch (err) {
            panels = null;           // band 3 says so rather than disappearing
        }
    }
    await render();
}

export function unmount() {
    for (const c of charts) c.dispose();
    charts = [];
    // The scope controls live in the chrome, which outlives this tab — leaving them there
    // would put a scope selector on Store Health. The chrome clears the slot on a tab
    // change too; this is the belt to that braces.
    if (chrome) chrome.setTabControls(null);
    chrome = null;
    host = null;
}

/**
 * The router calls this when the view changed without the tab changing.
 *
 * It exists ONLY for the category, which the chrome now owns. A RUN change is still not a
 * reason to redraw — this tab is a series over days and reads no run — so the guard is on
 * the category alone, and a run or comparison change costs nothing. Redrawing on every
 * state change would re-fetch the scope payload each time somebody opened the run picker
 * on another tab and came back.
 */
export async function update({ params }) {
    if (!host) return;
    const next = categoryFromParams(params);
    if (next === state.category) return;
    state.category = next;
    state.showAllInsights = false;
    await render();
}

// ---------------------------------------------------------------------------
// REMOVED FROM THIS TAB, 2026-12-04, on Kanishk's instruction:
//
//   - The ALLOCATION FUNNEL (need -> filled -> dispatched -> landed). It was fresh-only
//     and run-dated while everything else here is daily, and ~70% of fresh dispatch had
//     no published run behind it, so it was never a view of what shipped.
//   - "WHERE THE STOCK SHAPE MISSES THE DEMAND SHAPE" (sales mix vs full-size stock mix
//     per fit). A fast-turning fit holds less than its share BECAUSE it turns, so a
//     positive gap there was as often structural as actionable.
//
// `run_funnel.py` and `trends_funnel.json.gz` still exist and the /api/trends/funnel route
// still serves them; nothing upstream was deleted. Only this page stopped reading them, so
// either can come back without rebuilding anything.
//
// RETIRED FROM THIS TAB, NOT DELETED: the fit × run heatmap, the shift table and the
// reason-drift chart. They answer "is the engine getting better", which is a Diagnostics
// question, and their maths still lives in ../components/trendseries.js untouched. Moving
// them into Diagnostics is a separate change to diagnostics.js and has not been made.
//
// STILL TO COME, and deliberately visible on the page as greyed chips rather than hidden:
// META MIX and the two DELTAS. The meta mix is a monthly target the ideal table overwrites
// in place, so there is no history to plot — it has to be snapshotted daily from now on.
// Until that recorder exists, those chips carry their reason and draw nothing.
