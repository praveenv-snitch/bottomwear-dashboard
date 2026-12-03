// Number and cell formatting. Every rule here is one the plan calls non-negotiable, so
// they live in one module and every screen goes through it -- a rule re-implemented per
// tab is a rule that will differ per tab.

/** Never-extracted, never-applicable, never-computable. Never a zero, never an estimate. */
export const MISSING = '—';

export function fmtInt(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return MISSING;
    return Math.round(n).toLocaleString('en-IN');
}

export function fmtPct(p, digits = 1) {
    if (p === null || p === undefined || Number.isNaN(p)) return MISSING;
    return `${p.toFixed(digits)}%`;
}

/**
 * The zero-need rule. `need == 0` is not 0% and not 100% -- there was nothing to fill, so
 * there is no fill rate. Returns null, which every formatter above renders as an em dash.
 */
export function fillPct(allocated, need) {
    if (need === null || need === undefined || Number.isNaN(need)) return null;
    if (need === 0) return null;
    return (allocated / need) * 100;
}

export function fulfilmentLabel(need) {
    return need === 0 ? 'ZERO NEED' : null;
}

/**
 * Dual-grain cell grammar: `912 opt · 19,488 u (77.0%)`.
 *
 * Both grains always present. There is deliberately no options/units toggle anywhere in
 * this dashboard -- a mode switch makes every screenshot and every conversation ambiguous
 * about which grain is on screen, and conflating option grain with unit grain is the
 * specific error the whole design is built to prevent. It costs nine characters.
 *
 * `units === null` renders the unit slot as an em dash rather than omitting it, so a
 * payload that cannot express units (store x fit, where DEPTH is the intended depth and
 * not the shipped one) is visibly missing rather than silently absent.
 */
export function dualGrain(options, units, need) {
    const pct = fillPct(options, need);
    return `${fmtInt(options)} opt · ${units === null ? MISSING : fmtInt(units)} u (${fmtPct(pct)})`;
}

export const DUAL_GRAIN_HEADER = 'OPT · UNITS (FILL)';

/**
 * The reconciliation spine, as a live assertion rather than a claim.
 *
 * `allocation_script.js:696` computes `unfilled = max(0, need - allocated)`, which both
 * fabricates the third term and hides the mismatch it would otherwise expose. Nothing in
 * v2 derives any of the three: all three are read from the payload and checked here.
 */
export function checkIdentity(need, allocated, unfilled) {
    const holds = need === allocated + unfilled;
    return {
        holds,
        need,
        allocated,
        unfilled,
        text: `NEED ${fmtInt(need)} = ${fmtInt(allocated)} ALLOC + ${fmtInt(unfilled)} UNFILLED ${holds ? '✓' : '✗'}`,
    };
}

/** `2026-10-07T17:46:16.417944+05:30` -> `2026-10-07 17:46`. */
export function fmtTimestamp(iso) {
    if (!iso) return MISSING;
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
    return m ? `${m[1]} ${m[2]}` : iso;
}

/**
 * The engine's enum is `jeans`; the Store Health data keys say `denims`. Both names are
 * real and both are load-bearing in their own layer, so the UI picks one and sticks to
 * it: every label a human reads says Jeans.
 */
export function categoryLabel(key) {
    return key === 'jeans' || key === 'denims' ? 'Jeans' : 'Trousers';
}


/* ── run scope ─────────────────────────────────────────────────────────────
 * A scoped run -- one the operator restricted to some stores, some fits or some
 * warehouses -- publishes numbers that are correct but not comparable with a full run.
 * The archive makes this concrete: one jeans run covers 48 stores, one fit and six sku
 * groups and reports 115 need options; another the same week covers 60 stores unfiltered
 * and reports 1,193. Side by side in a picker, with nothing between them, the first
 * reads as a collapse in need. It is not. It is a different question.
 *
 * So every scoped run says so, in the picker and again in a banner, and names what it
 * was narrowed to. `scope` is derived at promotion time by promote_run.run_scope from
 * the config the engine actually ran with -- these functions only phrase it.
 */

const SCOPE_DIMENSION_LABELS = {
    branch_code: ['store', 'stores'],
    cluster: ['cluster', 'clusters'],
    cluster_poc: ['cluster POC', 'cluster POCs'],
    store_name: ['store name', 'store names'],
    fit: ['fit', 'fits'],
    sku_group: ['sku group', 'sku groups'],
    l1_category: ['L1 category', 'L1 categories'],
    facility: ['facility', 'facilities'],
    warehouse: ['warehouse', 'warehouses'],
};

// What each kind of narrowing does to the published numbers. Phrased as what NOT to
// conclude, because that is the actual failure mode.
const SCOPE_KIND_CAVEATS = {
    store: 'need and allocated totals cover only the selected stores',
    assortment: 'need, fit mix and fit coverage cover only the selected assortment',
    supply: 'fill % is limited by the selected supply, not only by performance',
};

export function isScoped(record) {
    return Boolean(record && record.scope && record.scope.scoped);
}

/** "48 stores, 1 fit, 6 sku groups" — or '' when the run was not narrowed. */
export function scopeSummary(record) {
    if (!isScoped(record)) return '';
    const parts = [];
    for (const key of ['include', 'exclude']) {
        const block = record.scope[key] || {};
        for (const dimension of Object.keys(block).sort()) {
            const count = block[dimension];
            const labels = SCOPE_DIMENSION_LABELS[dimension];
            const noun = labels ? labels[count === 1 ? 0 : 1] : dimension;
            parts.push(`${key === 'exclude' ? 'excl. ' : ''}${count} ${noun}`);
        }
    }
    return parts.join(', ');
}

/** The full sentence for the banner, or '' when the run was not narrowed. */
export function scopeNote(record) {
    if (!isScoped(record)) return '';
    const caveats = (record.scope.kinds || [])
        .map((kind) => SCOPE_KIND_CAVEATS[kind])
        .filter(Boolean);
    const tail = caveats.length ? ` — ${caveats.join('; ')}` : '';
    return `SCOPED RUN: ${scopeSummary(record)}${tail}. Not comparable with a full run.`;
}
