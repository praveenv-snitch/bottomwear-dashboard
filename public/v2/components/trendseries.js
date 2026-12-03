// Trend maths for Tab E. Pure: index rows + summary payloads in, plottable series out.
//
// Separated from `tabs/trends.js` so every rule below is provable in `dev/v2.test.mjs`
// without a DOM or a chart library. The tab draws what this module returns and decides
// nothing itself.
//
// Three rules this module exists to enforce:
//
// 1. **A metric a run did not record is `null`, and the line BREAKS there.** Never 0.
//    A run from an engine that had no depth-fallback pass must not plot as "zero
//    fallbacks" next to runs that genuinely used none -- that reads as an improvement
//    that never happened.
// 2. **Sparse-means-zero is a separate, narrower claim** and is only made where the
//    engine's own config proves the feature was on. See `depthFallback`.
// 3. **Scope distorts different metrics differently.** 17 of 21 archived runs are
//    scoped; a blanket "scoped" warning on every chart would be noise and would be
//    ignored. Each metric declares which kinds of narrowing actually distort IT.

/** Scope kinds, as promote_run.run_scope emits them. */
export const SCOPE_KINDS = ['assortment', 'store', 'supply'];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function sumValues(obj, key) {
    if (!obj || typeof obj !== 'object') return null;
    const values = Object.values(obj);
    if (!values.length) return null;
    let total = 0;
    let sawOne = false;
    for (const row of values) {
        const v = num(row && row[key]);
        if (v === null) continue;
        total += v;
        sawOne = true;
    }
    return sawOne ? total : null;
}

/** Top fit's share of total unfilled, in %. The shape of a shortfall, not its size. */
function shortfallConcentration(summary) {
    const byFit = summary && summary.by_fit;
    if (!byFit || typeof byFit !== 'object') return null;
    let total = 0;
    let top = 0;
    for (const fit of Object.values(byFit)) {
        const unfilled = num(fit && fit.unfilled);
        if (unfilled === null) continue;
        total += unfilled;
        if (unfilled > top) top = unfilled;
    }
    // No shortfall is not 100% concentrated, and it is not 0% either. It is undefined,
    // and an undefined point must break the line rather than plot at an extreme.
    if (total <= 0) return null;
    return Math.round((top / total) * 1000) / 10;
}

/** Depth-fallback allocations. Absent is 0 only when the config proves the pass was on. */
function depthFallback(summary, record) {
    const byPass = summary && summary.by_pass;
    if (!byPass || typeof byPass !== 'object') return null;
    const direct = num(byPass.DEPTH_FALLBACK_GLOBAL);
    if (direct !== null) return direct;
    const config = (record && record.config) || {};
    // `by_pass` is sparse: a pass that placed nothing emits no key. That reads as 0 ONLY
    // if the pass existed at all, which the run's own config is the evidence for. A run
    // whose config never knew the flag gets null -- we do not know, so we do not claim.
    if (typeof config.enable_depth_fallback !== 'boolean') return null;
    return config.enable_depth_fallback ? 0 : null;
}

function colourWithin(summary) {
    // STORE grain: the guardrail targets the post-allocation STORE mix. The company row
    // reads 100% on runs whose store mix is 78.6% -- reporting it would say the opposite
    // of the truth.
    const guardrail = summary && summary.colour_guardrail;
    const store = guardrail && guardrail.store;
    return store ? num(store.within_pct) : null;
}

/**
 * The metric picker. `distortedBy` is the honest part: which kinds of scope make THIS
 * number incomparable across runs. Empty means scope does not distort it.
 */
export const METRICS = [
    {
        key: 'fill_pct', label: 'Fill rate', unit: '%', kind: 'rate',
        // A store subset is still a ratio over the stores it covers, so `store` is absent
        // here. A one-fit run's fill rate is that fit's, and a supply-capped run's fill
        // rate measures the cap.
        distortedBy: ['assortment', 'supply'],
        get: (s) => num(s && s.headline && s.headline.fill_pct),
    },
    {
        key: 'unfilled_options', label: 'Unfilled options', unit: 'opt', kind: 'count',
        distortedBy: ['assortment', 'store', 'supply'],
        get: (s) => num(s && s.headline && s.headline.unfilled_options),
    },
    {
        key: 'shortfall_concentration', label: 'Shortfall concentration', unit: '%', kind: 'rate',
        // One fit in scope makes this trivially 100%.
        distortedBy: ['assortment', 'supply'],
        get: shortfallConcentration,
    },
    {
        key: 'stores_nothing', label: 'Stores receiving nothing', unit: 'stores', kind: 'count',
        distortedBy: ['assortment', 'store', 'supply'],
        get: (s) => num(s && s.metrics && s.metrics.FULFILMENT_COMPLETELY_UNFULFILLED_STORES),
    },
    {
        key: 'depth_fallback', label: 'Depth-fallback options', unit: 'opt', kind: 'count',
        distortedBy: ['assortment', 'store', 'supply'],
        get: depthFallback,
    },
    {
        key: 'blocked_units', label: 'WMS-blocked units', unit: 'u', kind: 'count',
        distortedBy: ['assortment', 'store', 'supply'],
        get: (s) => sumValues(s && s.by_facility, 'blocked'),
    },
    {
        key: 'gates_failed', label: 'Gates failed', unit: '', kind: 'count',
        // Gates are per-run checks of the run's own integrity. A narrower run does not
        // mechanically fail more or fewer of them, so no caveat is warranted and none is
        // shown -- which is what keeps the warning meaningful on the metrics that need it.
        distortedBy: [],
        get: (s, record) => num(record && record.gates && record.gates.failed),
    },
    {
        key: 'colour_within', label: 'Colour within range (store mix)', unit: '%', kind: 'rate',
        distortedBy: ['assortment', 'supply'],
        get: colourWithin,
    },
];

export const METRICS_BY_KEY = new Map(METRICS.map((m) => [m.key, m]));

export function scopeKinds(record) {
    const scope = record && record.scope;
    return scope && scope.scoped && Array.isArray(scope.kinds) ? scope.kinds : [];
}

/** Runs oldest-first. The x axis is categorical, so order is the only thing that matters. */
export function orderRuns(records) {
    return [...(records || [])].sort((a, b) => String(a.as_of_ts).localeCompare(String(b.as_of_ts)));
}

/**
 * One metric across runs.
 * `points[i].value === null` means not recorded -- the caller must break the line there.
 */
export function buildSeries(records, summaries, metricKey) {
    const metric = METRICS_BY_KEY.get(metricKey);
    if (!metric) throw new RangeError(`no metric ${metricKey}`);
    const ordered = orderRuns(records);
    const points = ordered.map((record) => {
        const summary = summaries instanceof Map ? summaries.get(record.run_id) : null;
        const kinds = scopeKinds(record);
        return {
            runId: record.run_id,
            label: String(record.as_of_ts || '').slice(0, 16).replace('T', ' '),
            value: summary || metric.key === 'gates_failed' ? metric.get(summary, record) : null,
            scoped: kinds.length > 0,
            kinds,
            // Drawn as a band, not hidden: the evidence is published and correct.
            blocked: record.run_status !== 'PASS',
            gateFailed: Boolean(record.gates && record.gates.failed),
            // Only this metric's own distortions count towards its warning.
            distorted: kinds.some((k) => metric.distortedBy.includes(k)),
        };
    });
    return { metric, points };
}

/** The sentence under the chart, or '' when nothing about this metric is distorted. */
export function scopeCaveat(metricKey, records) {
    const metric = METRICS_BY_KEY.get(metricKey);
    if (!metric || !metric.distortedBy.length) return '';
    const hit = new Set();
    let affected = 0;
    for (const record of records || []) {
        const kinds = scopeKinds(record).filter((k) => metric.distortedBy.includes(k));
        if (!kinds.length) continue;
        affected += 1;
        for (const k of kinds) hit.add(k);
    }
    if (!affected) return '';
    const why = {
        store: 'cover a subset of stores',
        assortment: 'cover a subset of the assortment',
        supply: 'were restricted to some facilities or warehouses',
    };
    const reasons = SCOPE_KINDS.filter((k) => hit.has(k)).map((k) => why[k]);
    const total = (records || []).length;
    return `${affected} of ${total} runs ${reasons.join(' or ')}. `
        + `${metric.label} is not comparable across them — the marked points answer a narrower question.`;
}

/**
 * Fit × run fill rate, rows sorted by variance descending.
 * A fit at 100% every run is not news; a fit that swings is.
 */
export function fitHeatmap(records, summaries) {
    const ordered = orderRuns(records);
    const fits = new Set();
    for (const record of ordered) {
        const summary = summaries instanceof Map ? summaries.get(record.run_id) : null;
        for (const fit of Object.keys((summary && summary.by_fit) || {})) fits.add(fit);
    }
    const rows = [...fits].map((fit) => {
        const values = ordered.map((record) => {
            const summary = summaries instanceof Map ? summaries.get(record.run_id) : null;
            const entry = summary && summary.by_fit && summary.by_fit[fit];
            // A fit with no need in a run has no fill rate. Null, and the cell is hatched
            // -- white would read as 0%, which is the opposite claim.
            return entry ? num(entry.fill_pct) : null;
        });
        const present = values.filter((v) => v !== null);
        const mean = present.length ? present.reduce((a, b) => a + b, 0) / present.length : null;
        const variance = present.length > 1
            ? present.reduce((a, b) => a + (b - mean) ** 2, 0) / present.length
            : 0;
        return { fit, values, variance, observed: present.length };
    });
    rows.sort((a, b) => (b.variance - a.variance) || a.fit.localeCompare(b.fit));
    return { runs: ordered.map((r) => ({ runId: r.run_id, label: String(r.as_of_ts).slice(0, 10), scoped: scopeKinds(r).length > 0 })), rows };
}

/** First observed fill vs last observed fill, per fit, sorted by |delta|. */
export function shiftTable(records, summaries) {
    const { rows, runs } = fitHeatmap(records, summaries);
    const out = [];
    for (const row of rows) {
        const seen = row.values.map((v, i) => [v, i]).filter(([v]) => v !== null);
        if (seen.length < 2) {
            // One observation is not a shift. Published as null rather than as 0 change.
            out.push({ fit: row.fit, first: seen.length ? seen[0][0] : null, last: null, delta: null, observed: seen.length });
            continue;
        }
        const first = seen[0][0];
        const last = seen[seen.length - 1][0];
        out.push({
            fit: row.fit,
            first,
            last,
            delta: Math.round((last - first) * 10) / 10,
            observed: seen.length,
            firstRun: runs[seen[0][1]] && runs[seen[0][1]].label,
            lastRun: runs[seen[seen.length - 1][1]] && runs[seen[seen.length - 1][1]].label,
        });
    }
    out.sort((a, b) => {
        if (a.delta === null && b.delta === null) return a.fit.localeCompare(b.fit);
        if (a.delta === null) return 1;
        if (b.delta === null) return -1;
        return Math.abs(b.delta) - Math.abs(a.delta) || a.fit.localeCompare(b.fit);
    });
    return out;
}

/**
 * Each lane's share of that run's shortfall, as percentages summing to 100.
 *
 * FIVE lanes, not six. The plan says six; P7a established that STARVATION is an OVERLAY
 * on a lane, not a lane of its own, and `by_lane` carries five keys on all 21 archived
 * runs. Adding a sixth band would double-count the slots it overlays.
 */
export function reasonDrift(records, summaries) {
    const ordered = orderRuns(records);
    const lanes = new Set();
    for (const record of ordered) {
        const summary = summaries instanceof Map ? summaries.get(record.run_id) : null;
        for (const lane of Object.keys((summary && summary.by_lane) || {})) lanes.add(lane);
    }
    const laneList = [...lanes].sort();
    const runs = [];
    for (const record of ordered) {
        const summary = summaries instanceof Map ? summaries.get(record.run_id) : null;
        const byLane = (summary && summary.by_lane) || null;
        const total = byLane ? Object.values(byLane).reduce((a, b) => a + (num(b) || 0), 0) : 0;
        runs.push({
            runId: record.run_id,
            label: String(record.as_of_ts || '').slice(0, 10),
            scoped: scopeKinds(record).length > 0,
            // A run with no shortfall has no composition to show. Null across every lane
            // keeps the band empty instead of inventing an even split.
            shares: laneList.map((lane) => (byLane && total > 0
                ? Math.round(((num(byLane[lane]) || 0) / total) * 1000) / 10
                : null)),
            total: byLane ? total : null,
        });
    }
    return { lanes: laneList, runs };
}
