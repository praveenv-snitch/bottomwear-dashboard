// Run Configuration logic for Tab D. Pure: payloads in, panels out.
//
// Separated from `tabs/config.js` so every rule here is provable in `dev/v2.test.mjs`
// without a DOM. The tab renders what this module returns.
//
// The screen exists to solve one problem: THREE DIFFERENT EXCLUSION MECHANISMS that look
// identical once they are on screen, and have nothing in common except the word
// "excluded". What distinguishes them is HOW LONG THEY LAST, so that is the row label.
//
//   RUN-SCOPED       config.exclude / config.include   this run only, editable
//   HARDCODED        STORE_EXCLUSION governed rules    engine constant, locked
//   CATEGORY POLICY  inactive FIT_ALLOCATION_STATUS    business hold, locked
//
// The 25-branch incident happened because a run-scoped exclusion was read as policy. The
// reconciler's job is to make that confusion impossible, not to total them up.

/** The include/exclude dimensions the engine accepts. Mirrors RunConfig's allowed dims. */
export const SCOPE_DIMENSIONS = [
    'branch_code', 'cluster', 'cluster_poc', 'store_name',
    'fit', 'sku_group', 'l1_category',
    'facility', 'warehouse',
];

/** Dimensions a published run can resolve a value against, and where from. */
const RESOLVABLE = {
    branch_code: 'stores', cluster: 'stores', cluster_poc: 'stores', store_name: 'stores',
    fit: 'summary', facility: 'summary', warehouse: 'rules',
};

export const PRIORITY_METHODS = [
    {
        key: 'FIT_NEED', label: 'FIT_NEED', default: true,
        help: 'Ranks stores within each fit, on that fit\'s own need. Engine default since 2026-10-05.',
    },
    {
        key: 'TOTAL_NEED', label: 'TOTAL_NEED',
        help: 'One rank per store from need summed across all fits — small-need stores lose contests for scarce stock.',
    },
    {
        key: 'MTD_TARGET', label: 'MTD_TARGET',
        help: 'Ranks stores on month-to-date sales target, ignoring the shape of their need.',
    },
];

/** Settings shown in the editable zone, with the helper text the plan specifies. */
//: Removed 2026-11-26 on Kanishk's instruction:
//:   priority_method   — FIT_NEED for every run; there is nothing to choose.
//:   exclude_sale_stock — off the page. It IS a real RunConfig field (line 684), so it
//:                        is simply not offered rather than not existing; the engine
//:                        keeps its default of False.
//: Settings that are NOT plain per-run booleans, and why. Each is rendered differently
//: so the screen never implies a choice the engine will not honour.
//:
//:   min_15        REAL in the engine (apply_facility_minimum_order, gated on
//:                 spec.minimum_facility_order_units > 0, default 15) but driven by
//:                 CategorySpec, so there is no per-run override yet. Shown ON and
//:                 LOCKED until the RunConfig patch lands.
//:   colour_family MOVED to the policy drawer 2026-11-26 -- it is policy, and the
//:                 settings row is for things you can actually change. It was
//:                 by the trousers V2 decisions of 2026-09-28. Shown as the run's actual
//:                 value, read-only -- it is policy, not a run knob.
//:   luxe_only     REAL and per-run: include.l1_category. Trousers only in practice.
//:                 Carries a warning, because the engine filters the CATALOGUE and NOT
//:                 need, so fill% on a tier-filtered run is not meaningful.
//: EMPTY SINCE 2026-12-02, and kept rather than deleted.
//:
//: It held one entry, `use_prepacks`, shown as a padlock because the prepack swap was
//: not in the engine: it ran afterwards as `run_prepack_swap.py`. Kanishk folded the
//: swap into `bottomwear_v2_engine.py` on 2026-12-01 as `RunConfig.enable_prepack_swap`,
//: so it is a live toggle in RUN_SETTINGS now and the padlock would be a lie.
//:
//: The list stays because the distinction it encodes -- a setting that is STATE rather
//: than a control -- is real and will be needed again; `lockedCell()` in the tab still
//: renders it. An empty array is the honest version of "nothing is locked today".
export const LOCKED_SETTINGS = [];

/** The six approved size windows, in SIZE_WINDOWS order.
 *
 * MIRRORS `bottomwear_v2_engine.SIZE_WINDOWS` and its key spelling
 * (`APPROVED_WINDOW_KEYS = {"-".join(w): w}`). The ORDER is load-bearing and is NOT
 * alphabetical: S-M-L-XL is tried before M-L-XL-XXL before XS-S-M-L, which is Kanishk's
 * decision on curve shape of 2026-09-18. A run picks WHICH windows, never the order --
 * `resolve_allowed_windows` re-sorts any selection back into this order, so the picker
 * showing them in it is the picker telling the truth about what will happen.
 *
 * A key not in this list is rejected by the engine with a ValueError, so the picker
 * offers these and nothing else.
 */
export const SIZE_WINDOW_KEYS = [
    'XS-S-M-L-XL-XXL',
    'XS-S-M-L-XL',
    'S-M-L-XL-XXL',
    'S-M-L-XL',
    'M-L-XL-XXL',
    'XS-S-M-L',
];

//: Which ENGINE a setting applies to. Absent means FRESH only, because every setting
//: that predates RPL was written for the fresh engine and the replenishment engine reads
//: almost none of them: no colour guardrail, no depth fallback, no priority method, and
//: it RAISES on delivery_filter_enabled (bottomwear_rpl_engine.py:422). A setting shown
//: on a run that ignores it is the one thing this page must never do.
export const RPL_MAX_HELD_DEFAULT = 18;

export const RUN_SETTINGS = [
    {
        key: 'enable_colour_guardrail', engines: ['FRESH'], label: 'Colour guardrail', type: 'bool', fallback: true,
        help: 'Sort preference only. Never rejects a candidate.',
    },
    {
        key: 'enable_depth_fallback', engines: ['FRESH'], label: 'Depth fallback', type: 'bool', fallback: true,
        help: 'One step only: 24→18→15→12. Never chained.',
    },
    {
        // Real, and per-run: it becomes include.l1_category, which filters the catalogue.
        key: 'luxe_only', engines: ['FRESH'], label: 'Luxe only', type: 'bool', fallback: false,
        categories: ['trousers'],
        help: 'Allocate only LUXE-tier SKUs. The engine filters the CATALOGUE, not need, '
            + 'so fill % and the unfilled reasons are NOT meaningful on such a run \u2014 '
            + 'read the allocated side.',
    },

    {
        // REAL and per-run on FRESH since 2026-12-01, when Kanishk folded the swap into
        // the engine as `RunConfig.enable_prepack_swap`. It was a padlock in
        // LOCKED_SETTINGS until then, because the swap only existed as a separate script
        // run after the allocation.
        //
        // FRESH ONLY, and that is not an omission: `bottomwear_rpl_engine.py` shares
        // `build_size_curve` and opts out of all three of the 2026-12-01 passes. Offering
        // it on an RPL run would be the one thing this page exists to prevent.
        //
        // It sits immediately before the facility minimum because that is where it runs:
        // the swap happens in `enrich_result`, after WMS mapping and BEFORE the 15-unit
        // floor -- and the floor counts LOOSE units only, so a fully packed line can
        // still lose its loose XS/XXL to it.
        // Labelled "Use prepack" on Kanishk's instruction, 2026-12-03. The engine field
        // keeps its own name (`enable_prepack_swap`); only the screen wording changed.
        key: 'enable_prepack_swap', engines: ['FRESH'], label: 'Use prepack', type: 'bool',
        fallback: false,
        help: 'OFF by default. Topwear rule: a store gets exactly 2 packs (S1 M2 L2 XL1) of a style '
            + '+ 1 loose XS + 1 loose XXL, only when 2 live PP6 codes are in its own-zone warehouse '
            + '(North TAURU, South WH2/WH1) and the master shows the packs; otherwise the loose curve stays. '
            + 'Packs count at 6 units in the 15-unit minimum and the SO. PP4/PP16 codes are not used.',
    },
    {
        // RunConfig.allow_cross_zone, 2026-12-14. Both engines read it. Off (default):
        // a store is served only from its own zone's warehouse. On: own zone first,
        // then the other zone as a fallback.
        key: 'allow_cross_zone', engines: ['FRESH', 'RPL'], label: 'Allow cross zone allocation',
        type: 'bool', fallback: false,
        help: 'OFF by default: each store gets stock from its own zone\'s warehouse only. '
            + 'ON: same zone first, then the other zone when the own zone cannot fill it.',
    },
    {
        // Real and per-run on FRESH since 2026-11-27, when RunConfig gained
        // `minimum_facility_order_units`. It was a padlock here until then because the
        // threshold lived only on CategorySpec, so no run could override it.
        //
        // The engine reads None as "use the category's 15"; the page sends 0 to turn the
        // pass off for one run and omits the key entirely when the box is ticked, so a
        // default run's CONFIG_JSON is unchanged from every run before the field existed.
        key: 'facility_minimum_fresh', label: 'Min 15 per facility', type: 'bool',
        fallback: true, engines: ['FRESH'],
        help: 'Off drops the 15-unit store x facility floor for THIS RUN only. The '
            + 'category keeps its own threshold.',
    },
    {
        // REAL and per-run, and the one place RPL is MORE configurable than fresh:
        // run_rpl.py has --no-facility-minimum, so a replenishment run can drop the
        // 15-unit store x facility floor for one run. Fresh could not until 2026-11-27;
        // it now has the same control through RunConfig, so both engines agree.
        key: 'facility_minimum', label: 'Min 15 per facility', type: 'bool', fallback: true,
        engines: ['RPL'],
        help: 'ON since 2026-11-02. Off reproduces RPL behaviour from 10-26.',
        rpl: true,
    },
    {
        // RunConfig.facility_minimum_mode, 2026-12-15. Both engines. TOPUP adds at most
        // +1 unit per size line from live stock (never piles onto one size); an order that
        // still cannot reach 15 is trimmed. REMOVE drops every under-15 order outright.
        key: 'facility_minimum_mode', engines: ['FRESH', 'RPL'], label: 'If order < 15',
        type: 'select', fallback: 'TOPUP',
        options: [{ value: 'TOPUP', label: 'Top up' }, { value: 'REMOVE', label: 'Remove' }],
        disabledWhen: (s) => s.facility_minimum_fresh === false || s.facility_minimum === false,
        dimReason: 'needs Min 15',
        help: 'A store x facility order under 15 units. Top up: +1 per size from live stock, '
            + 'max one extra unit per size; trimmed if 15 still cannot be reached. '
            + 'Remove: the order is dropped.',
    },
    {
        key: 'max_held', label: 'Max held', type: 'text', fallback: String(RPL_MAX_HELD_DEFAULT),
        engines: ['RPL'], placeholder: String(RPL_MAX_HELD_DEFAULT),
        help: 'Upper bar on INVENTORY + JIT_QTY. A store already holding more than this '
            + 'is not topped up. "none" removes the bar.',
        rpl: true,
    },
    // The RPL eligibility rules (engine 2026-12-23), all ON by default. Each travels in the
    // `rpl` block; switching one off sends null, so the run record says it was off.
    {
        key: 'pareto_on', label: 'Pareto (L30)', type: 'bool', fallback: true, engines: ['RPL'],
        help: 'Only styles in the store\'s top % of the category by last-30-day units sold are '
            + 'topped up. The style that crosses the line is included.',
        rpl: true,
    },
    {
        key: 'pareto_pct', label: 'Top %', type: 'text', fallback: '50', engines: ['RPL'], placeholder: '50',
        disabledWhen: (s) => s.pareto_on === false, dimReason: 'needs Pareto',
        help: 'Cumulative share of the store\'s category L30 units, 1-100.',
        rpl: true,
    },
    {
        key: 'need_days', label: 'Need days', type: 'select', fallback: '7', engines: ['RPL'],
        options: [{ value: '7', label: '7 days' }, { value: '15', label: '15 days' },
                  { value: '30', label: '30 days' }, { value: 'OFF', label: 'Off' }],
        help: 'Each size is filled to max(its share of this many days of L30 sales, its depth-ratio units) '
            + 'less what the store holds, then the 3/6 size cap and the depth cap. Never below the ratio.',
        rpl: true,
    },
    {
        key: 'require_full_size', label: 'Full size after replen', type: 'bool', fallback: true,
        engines: ['RPL'],
        help: 'Store stock + JIT + replen must have >= 3 of S/M/L/XL and >= 4 sizes, '
            + 'otherwise the style is not sent at all.',
        rpl: true,
    },
    //: `excluded_windows` was a free-text RPL-only field here until 2026-12-02. It is now
    //: the "Size windows" picker in "What this run covers", because on 2026-12-01 FRESH
    //: gained the same concept (`RunConfig.included_windows`) and two controls for one
    //: idea is how an operator sets one and forgets the other. The picker collects the
    //: windows to KEEP; `buildDispatchBody` turns that into FRESH's allowlist or RPL's
    //: denylist, so neither engine sees a vocabulary it does not take.
    {
        // Last of the toggles, with its dependent Run day field beside it (asked for
        // 2026-11-27). The two read as one control, so they end the row together.
        key: 'delivery_filter_enabled', engines: ['FRESH'], label: 'Delivery filter', type: 'bool', fallback: false,
        help: 'When off, run_day is ignored by the engine.',
    },
    {
        // Dimmed when the delivery filter is off: never a live-looking control the engine
        // ignores. `disabledWhen` is read by the tab, not applied here.
        key: 'run_day', engines: ['FRESH'], label: 'Run day', type: 'text', fallback: null,
        help: 'Only has an effect while the delivery filter is on.',
        disabledWhen: (config) => !config.delivery_filter_enabled,
    },
];

function filterBlock(config, side) {
    const block = (config && config[side]) || {};
    const out = {};
    for (const dim of SCOPE_DIMENSIONS) {
        const values = block[dim];
        if (Array.isArray(values) && values.length) out[dim] = values;
    }
    return out;
}

/**
 * The three exclusion lanes, each with its own lifetime and affordance.
 * Never summed into one total — the whole point is that they are not the same thing.
 */
export function exclusionLanes(config, rules) {
    const runScoped = filterBlock(config, 'exclude');
    const runIncludes = filterBlock(config, 'include');

    const hardcoded = (rules || []).filter((r) => r.RULE_TYPE === 'STORE_EXCLUSION');
    const policyFits = (rules || []).filter(
        (r) => r.RULE_TYPE === 'FIT_ALLOCATION_STATUS' && r.ACTIVE_FLAG === false);

    return [
        {
            id: 'run_scoped',
            label: 'RUN-SCOPED',
            lifetime: 'this run only',
            locked: false,
            // An INCLUDE is a narrowing too, and the 25-branch incident was an include in
            // everything but name. Counted here so the strip cannot be dodged by using
            // the other box.
            items: [
                ...Object.entries(runScoped).map(([dim, v]) => ({ dim, count: v.length, side: 'exclude' })),
                ...Object.entries(runIncludes).map(([dim, v]) => ({ dim, count: v.length, side: 'include' })),
            ],
        },
        {
            id: 'hardcoded',
            label: 'HARDCODED',
            lifetime: 'engine constant',
            locked: true,
            items: hardcoded.length
                ? [{ dim: 'branch_code', count: hardcoded.length, side: 'exclude',
                     values: hardcoded.map((r) => r.RULE_KEY),
                     reason: hardcoded[0].RULE_VALUE }]
                : [],
        },
        {
            id: 'category_policy',
            label: 'CATEGORY POLICY',
            lifetime: 'business hold',
            locked: true,
            items: policyFits.length
                ? [{ dim: 'fit', count: policyFits.length, side: 'exclude',
                     values: policyFits.map((r) => r.RULE_KEY),
                     reason: policyFits[0].RULE_VALUE }]
                : [],
            // `excluded_sku_prefixes` belongs in this lane and the engine does not publish
            // it: `build_governed_rules` emits no rule for it. Named as unsourced rather
            // than hardcoded into the dashboard, where a governed constant would drift
            // silently from the engine. See the P8 write-up.
            unsourced: ['excluded_sku_prefixes'],
        },
    ];
}

/** True when the run narrowed anything itself — what raises the amber carry-over strip. */
export function hasRunScopedNarrowing(config) {
    const lanes = exclusionLanes(config, []);
    return lanes[0].items.length > 0;
}

/** "3 run-scoped narrowings — 25 branch codes, 1 fit. This run only; not policy." */
export function carryOverWarning(config) {
    const items = exclusionLanes(config, [])[0].items;
    if (!items.length) return '';
    const parts = items.map((i) => `${i.count} ${i.dim.replace(/_/g, ' ')}${i.count === 1 ? '' : 's'}`);
    return `⚠ ${items.length} run-scoped narrowing${items.length === 1 ? '' : 's'} active — `
        + `${parts.join(', ')}. This run only. Discarded after the run; not policy.`;
}

// The DIFF is not the FORM. It compares two runs that already happened, so it must
// report every setting those runs recorded -- including ones this UI no longer offers.
// Deriving it from RUN_SETTINGS meant removing a control silently stopped the pre-flight
// reporting that field, which is how a carried-over priority_method would go unseen.
const SETTING_KEYS = [
    'category', 'input_mode',
    'delivery_filter_enabled', 'enable_colour_guardrail', 'enable_depth_fallback',
    'run_day',
    // No longer offered as controls, still compared:
    'priority_method', 'exclude_sale_stock', 'allow_cross_zone', 'facility_minimum_mode',
];

/** Pre-flight diff: what this config changes against the comparison run's. */
export function configDiff(current, previous) {
    const rows = [];
    for (const key of SETTING_KEYS) {
        const a = previous ? previous[key] : undefined;
        const b = current ? current[key] : undefined;
        if (a === undefined && b === undefined) continue;
        if (JSON.stringify(a) !== JSON.stringify(b)) rows.push({ key, from: a ?? null, to: b ?? null });
    }
    for (const side of ['include', 'exclude']) {
        const a = filterBlock(previous, side);
        const b = filterBlock(current, side);
        for (const dim of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const from = a[dim] ? a[dim].length : 0;
            const to = b[dim] ? b[dim].length : 0;
            if (from !== to) rows.push({ key: `${side}.${dim}`, from, to, isFilter: true });
        }
    }
    rows.sort((x, y) => x.key.localeCompare(y.key));
    return rows;
}

/**
 * Resolve one filter value against what the SELECTED RUN saw.
 *
 * Three outcomes, and the third is the one that matters: a dimension this tier cannot
 * resolve returns `unresolvable`, NEVER `no such value`. Reporting "no such value" for a
 * dimension we simply did not load would be the 2026-10-05 abort in reverse — telling an
 * operator their correct SKU group is a typo.
 */
export function resolveValue(dimension, value, dimensions) {
    const source = RESOLVABLE[dimension];
    if (!source) {
        return { state: 'unresolvable', detail: `${dimension} is not resolvable from a published run` };
    }
    const known = (dimensions && dimensions[dimension]) || null;
    if (!known) {
        return { state: 'unresolvable', detail: `${dimension} values were not loaded` };
    }
    const needle = String(value).trim();
    if (!needle) return { state: 'empty', detail: 'blank' };
    const hit = known.find((k) => String(k).toLowerCase() === needle.toLowerCase());
    if (hit === undefined) {
        return { state: 'unknown', detail: 'no such value in the comparison run' };
    }
    return { state: 'known', detail: 'present in the comparison run', value: hit };
}

/** The dimension vocabularies a published run can offer, for the resolution preview. */
export function dimensionsFromRun({ stores, summary, rules }) {
    const out = {};
    if (stores) {
        if (stores.branch_code) out.branch_code = stores.branch_code;
        if (stores.store_name) out.store_name = stores.store_name;
        if (stores.cluster) out.cluster = stores.cluster.filter(Boolean);
        if (stores.cluster_poc) out.cluster_poc = stores.cluster_poc.filter(Boolean);
    }
    if (summary && summary.by_fit) out.fit = Object.keys(summary.by_fit);

    if (rules) {
        const wh = rules.filter((r) => r.RULE_TYPE === 'WAREHOUSE_FACILITY');
        if (wh.length) {
            // FACILITIES COME FROM THE GOVERNED RULES, NOT FROM summary.by_facility.
            //
            // by_facility is what the run DISPATCHED FROM, not what exists. A narrow run
            // that happened to serve everything out of one building made the picker
            // offer exactly one warehouse -- so you could not select a facility the run
            // had not already used, which is backwards for a control that configures the
            // NEXT run. WAREHOUSE_FACILITY is the engine's own list of what there is.
            out.facility = [...new Set(wh.map((r) => r.RULE_VALUE))].filter(Boolean).sort();
            out.warehouse = [...new Set(wh.map((r) => r.RULE_KEY))].filter(Boolean).sort();
        }
    }
    return out;
}

/**
 * A colour rule publishes as a serialised `{lower, target, upper}`. Rendered as a band,
 * because a planner reads "10% (5–15%)", not a JSON object — and because the band is the
 * whole rule: the guardrail is about staying inside it, not about hitting the target.
 * Anything that does not parse is shown verbatim rather than swallowed.
 */
function colourTarget(raw) {
    let parsed = raw;
    if (typeof raw === 'string') {
        try { parsed = JSON.parse(raw.replace(/'/g, '"')); } catch { return String(raw); }
    }
    if (!parsed || typeof parsed !== 'object') return String(raw);
    const { lower, target, upper } = parsed;
    if ([lower, target, upper].some((v) => typeof v !== 'number')) return String(raw);
    const pct = (v) => `${Math.round(v * 1000) / 10}%`;
    return `${pct(target)}  (${pct(lower)} – ${pct(upper)})`;
}

/** Read-only policy groups for the locked zone, straight from the governed rules. */
export function policyGroups(rules) {
    const by = (type) => (rules || []).filter((r) => r.RULE_TYPE === type);
    const fits = by('FIT_ALLOCATION_STATUS');
    return [
        {
            id: 'fits', title: 'Fit allocation status',
            note: 'A fit on business hold is normalised and audited, but never allocated.',
            rows: fits
                .slice()
                .sort((a, b) => (a.PRIORITY - b.PRIORITY) || String(a.RULE_KEY).localeCompare(String(b.RULE_KEY)))
                .map((r) => ({ key: r.RULE_KEY, value: r.RULE_VALUE, muted: r.ACTIVE_FLAG === false })),
        },
        {
            id: 'status', title: 'Candidate status rank',
            note: 'Lower rank is considered first.',
            rows: by('ALLOCATION_STATUS')
                .slice().sort((a, b) => a.PRIORITY - b.PRIORITY)
                .map((r) => ({ key: r.RULE_KEY, value: `${r.RULE_VALUE} · rank ${r.PRIORITY}` })),
        },
        {
            id: 'colour', title: 'Colour targets',
            note: 'A sort preference, never a hard block. Target share with its allowed band.',
            rows: by('COLOUR_TARGET').map((r) => ({ key: r.RULE_KEY, value: colourTarget(r.RULE_VALUE) })),
        },
        {
            id: 'facility', title: 'Facility priority',
            note: 'Which building serves a zone, and in what order.',
            rows: by('WAREHOUSE_FACILITY')
                .slice().sort((a, b) => String(a.RULE_KEY).localeCompare(String(b.RULE_KEY)) || a.PRIORITY - b.PRIORITY)
                .map((r) => ({ key: `${r.RULE_KEY} ${r.PRIORITY}`, value: r.RULE_VALUE })),
        },
    ].filter((group) => group.rows.length);
}

/** The depth ladder as ordered steps: 24→18→15→12. One step only, never chained. */
export function depthLadder(rules) {
    const steps = (rules || [])
        .filter((r) => r.RULE_TYPE === 'DEPTH_FALLBACK')
        .map((r) => ({ from: Number(r.RULE_KEY), to: Number(r.RULE_VALUE) }))
        .filter((s) => Number.isFinite(s.from) && Number.isFinite(s.to))
        .sort((a, b) => b.from - a.from);
    if (!steps.length) return [];
    const chain = [steps[0].from];
    for (const step of steps) chain.push(step.to);
    return chain;
}
