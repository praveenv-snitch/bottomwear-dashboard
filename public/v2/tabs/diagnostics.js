// Tab B — Fulfilment Diagnostics.  P7a: lanes C/D/E/F, the drill, and colour.
//
// The one question: *why didn't we fill the rest, and whose problem is it?*
//
// The core move: `WINDOW_SIZE_STOCK_SHORTAGE` is 406 of 409 unfilled slots on this run.
// A screen that reports that code has reported nothing. The value of this tab is
// splitting it into a supply gap and a curve gap — and saying who owns each.
//
// P7a BUILDS: the shortfall statement, the diagnosis bar, the owner strip, lane detail
// for DEPTH / POLICY / DATA / STARVATION, the drill, and the colour guardrail section.
// P7b ADDS: the SUPPLY buy list, the CURVE fit x size choke matrix and the window
// ladder — the two lanes that need the engine-side evidence P0e would provide.
//
// ───────────────────────────────────────────────────────────────────────────────
// TWO THINGS THIS TAB MUST NEVER DO, both load-bearing:
//
// 1. PRESENT A DERIVED LANE AS AN ENGINE FACT. Four of the five lanes read straight off
//    `PRIMARY_REASON`. The SUPPLY/CURVE split is DERIVED by publish_run.py from national
//    residual — 406 of 409 slots on this run. Every slot carries LANE_SOURCE, the
//    summary publishes `by_lane_source`, and this tab labels derived counts as derived.
//
// 2. REPORT THE ALLOCATED COLOUR MIX AGAINST TARGET ALONE. The guardrail targets the
//    POST-ALLOCATION STORE MIX, and a miss is a buying signal far more often than an
//    engine fault. Both bullets are always drawn.
// ───────────────────────────────────────────────────────────────────────────────

import { MISSING, fmtInt, fmtPct } from '../format.js';
import { Frame, forEachRow, groupSum } from '../columnar.js';
import { skeletonCards, skeletonTable } from '../components/skeleton.js';

// Glyph AND colour, always together. The six lane hues sit in a deliberately narrow
// lightness band so they carry equal visual weight, which is exactly why lightness alone
// cannot separate them in grayscale and the glyph is mandatory.
export const LANES = {
    SUPPLY: { glyph: '●', owner: 'Buyer', cls: 'lane-supply', reads: "We don't own this. Buy it." },
    CURVE: { glyph: '◆', owner: 'Planner', cls: 'lane-curve', reads: 'We own the stock but not the curve.' },
    DEPTH: { glyph: '▲', owner: 'Planner', cls: 'lane-depth', reads: 'Stock is fragmented below the depth we ship at.' },
    POLICY: { glyph: '■', owner: 'Ops', cls: 'lane-policy', reads: 'We chose not to. Expected.' },
    DATA: { glyph: '✱', owner: 'Engineering', cls: 'lane-data', reads: 'A field is missing. This is a defect.' },
};

const LANE_ORDER = ['SUPPLY', 'CURVE', 'DEPTH', 'POLICY', 'DATA'];

/**
 * STARVATION is lane F in the plan, but it is NOT a sixth slice of the bar, and that is
 * a correctness point rather than a layout one.
 *
 * `summary.by_lane` partitions every unfilled slot across five lanes and sums to
 * `unfilled_options` exactly -- 409 on this run. Starvation is a property of a STORE
 * ("need > 0, allocated = 0, and the fit allocated nationally"), so a starved store's
 * slots are already counted under SUPPLY or CURVE. Adding it as a sixth segment would
 * double-count and break the one identity this tab exists to prove.
 *
 * So it is drawn as an overlay chip beside the bar, labelled as such.
 */
const OVERLAY = {
    STARVATION: { glyph: '◇', owner: 'Planner', cls: 'lane-starvation' },
};

const TIER = 2;

let expanded = new Set();
let lastKey = null;

export async function mount({ el }) {
    el.textContent = '';
    for (const id of ['statement', 'bar', 'lane', 'drill', 'colour']) {
        const section = document.createElement('section');
        section.className = `run-section diag-${id}`;
        section.dataset.section = id;
        el.appendChild(section);
    }
    el.querySelector('.diag-statement').appendChild(skeletonCards(1));
    el.querySelector('.diag-drill').appendChild(skeletonTable(10, 6));
}

export async function update({ el, store, params, state }) {
    const cat = params.cat || 'trousers';
    const run = params.run;
    if (!run) {
        el.querySelector('.diag-statement').textContent = '';
        el.querySelector('.diag-statement').appendChild(note('Select a run from the picker above.'));
        return;
    }
    const key = `${cat}/${run}`;
    if (key !== lastKey) { expanded = new Set(); lastKey = key; }

    let tier1;
    let tier2;
    try {
        tier1 = await store.tier(cat, run, 1);
        tier2 = await store.tier(cat, run, TIER);
    } catch (err) {
        el.querySelector('.diag-statement').textContent = '';
        el.querySelector('.diag-statement').appendChild(
            note(`Diagnostics data could not be loaded: ${err.message}`));
        return;
    }

    const { summary, stores } = tier1;
    const { unfulfilled, diagnosis, colour, flagged } = tier2;
    const lane = params.lane && (LANES[params.lane] || OVERLAY[params.lane]) ? params.lane : null;

    renderStatement(el.querySelector('.diag-statement'), summary, diagnosis);
    renderBar(el.querySelector('.diag-bar'), summary, lane, state);
    renderLaneDetail(el.querySelector('.diag-lane'), lane, {
        summary, unfulfilled, diagnosis, stores, flagged,
    });
    // The overlay is not a slot lane, so it filters the drill by STORE instead. Passing
    // it through the lane filter would match nothing and leave an empty table under a
    // chip that says six stores are starved.
    const starvedBranches = lane === 'STARVATION' ? starvedSet(stores) : null;
    renderDrill(el.querySelector('.diag-drill'), unfulfilled, lane, starvedBranches);
    renderColour(el.querySelector('.diag-colour'), colour, params, state);
}

export function unmount() {}

// ---------------------------------------------------------------- 1. statement

/**
 * One generated sentence. If someone reads only this, they have the answer.
 *
 * Generated from the published numbers, never hand-written per run, and it names the
 * derivation when the dominant lane is a derived one -- a sentence this assertive has
 * to say where it came from.
 */
function renderStatement(root, summary, diagnosis) {
    root.textContent = '';
    const h = summary.headline;
    const lanes = Object.entries(summary.by_lane).filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1]);
    const box = document.createElement('div');
    box.className = 'diag-statement-box';

    if (!h.unfilled_options) {
        box.appendChild(strong('Every needed option was filled.'));
        root.appendChild(box);
        return;
    }

    const [topLane, topCount] = lanes[0];
    const share = Math.round((topCount / h.unfilled_options) * 100);
    const fits = Object.entries(summary.by_fit).filter(([, f]) => f.unfilled > 0)
        .sort((a, b) => b[1].unfilled - a[1].unfilled);

    box.appendChild(strong(`${fmtInt(h.unfilled_options)} options went unfilled.`));
    box.appendChild(text(` ${share}% is a `));
    box.appendChild(laneChip(topLane));
    box.appendChild(text(` — ${LANES[topLane].reads.toLowerCase()}`));

    // The choke size, when the dominant lane is CURVE and the diagnosis names one.
    const chokes = new Set();
    for (const info of Object.values(diagnosis.by_fit || {})) {
        for (const size of info.choke_sizes || []) chokes.add(size);
    }
    if (topLane === 'CURVE' && chokes.size) {
        box.appendChild(text(' The choke size is '));
        box.appendChild(strong([...chokes].join(', ')));
        box.appendChild(text('.'));
    }
    if (fits.length) {
        box.appendChild(text(' '));
        box.appendChild(strong(fits[0][0]));
        box.appendChild(text(` alone accounts for ${fmtInt(fits[0][1].unfilled)} of those options.`));
    }

    const sources = summary.by_lane_source || {};
    if (sources.derived) {
        const caveat = document.createElement('p');
        caveat.className = 'diag-derived-note';
        caveat.textContent = `${fmtInt(sources.derived)} of ${fmtInt(h.unfilled_options)} slots are `
            + 'classified by a derivation over national residual, not by an engine tag. '
            + `${fmtInt(sources.engine || 0)} come straight from PRIMARY_REASON.`;
        box.appendChild(caveat);
    }
    root.appendChild(box);
}

// ---------------------------------------------------------------- 2. bar + owners

function renderBar(root, summary, active, state) {
    root.textContent = '';
    root.appendChild(sectionTitle('Diagnosis'));

    const total = Object.values(summary.by_lane).reduce((a, b) => a + b, 0);
    const bar = document.createElement('div');
    bar.className = 'diag-bar-track';

    for (const name of LANE_ORDER) {
        const count = summary.by_lane[name] || 0;
        if (!count) continue;
        const seg = document.createElement('button');
        seg.type = 'button';
        seg.className = `diag-bar-seg ${LANES[name].cls}${active === name ? ' is-active' : ''}`;
        seg.style.setProperty('--grow', String(count));
        seg.title = `${name}: ${fmtInt(count)} options — ${LANES[name].reads}`;
        seg.addEventListener('click', () => state.patch({ lane: active === name ? '' : name }));
        const label = document.createElement('span');
        label.className = 'diag-bar-label';
        label.textContent = `${LANES[name].glyph} ${name} ${fmtInt(count)}`;
        seg.appendChild(label);
        bar.appendChild(seg);
    }
    root.appendChild(bar);

    // Lane totals must equal unfilled. Asserted on screen, not assumed: if the two ever
    // disagree the classification has lost a slot, and a shortfall nobody owns is the
    // exact failure this tab exists to prevent.
    const identity = document.createElement('div');
    const ok = total === summary.headline.unfilled_options;
    identity.className = `diag-bar-identity${ok ? '' : ' need-bar-broken'}`;
    identity.textContent = `${fmtInt(total)} classified = ${fmtInt(summary.headline.unfilled_options)} unfilled `
        + (ok ? '✓' : '✗ — a slot is in no lane');
    root.appendChild(identity);

    // The executive readout: whose desk this lands on.
    const owners = new Map();
    for (const [name, count] of Object.entries(summary.by_lane)) {
        if (!count || !LANES[name]) continue;
        const owner = LANES[name].owner;
        owners.set(owner, (owners.get(owner) || 0) + count);
    }
    const strip = document.createElement('div');
    strip.className = 'diag-owner-strip';
    for (const [owner, count] of [...owners].sort((a, b) => b[1] - a[1])) {
        const item = document.createElement('span');
        item.className = 'diag-owner';
        item.textContent = `${owner.toUpperCase()} ${Math.round((count / total) * 100)}%`;
        strip.appendChild(item);
    }

    // The overlay, visibly not part of the bar. See OVERLAY.
    const starved = summary.starved_store_count || 0;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `diag-overlay-chip ${OVERLAY.STARVATION.cls}`
        + (active === 'STARVATION' ? ' is-active' : '');
    chip.textContent = `${OVERLAY.STARVATION.glyph} STARVATION ${fmtInt(starved)} stores`;
    chip.title = 'An overlay on the lanes above, not a slice of them — a starved '
        + "store's slots are already counted under their own lane.";
    chip.addEventListener('click', () => state.patch({
        lane: active === 'STARVATION' ? '' : 'STARVATION',
    }));
    strip.appendChild(chip);
    root.appendChild(strip);
}

// ---------------------------------------------------------------- 3. lane detail

function renderLaneDetail(root, lane, data) {
    root.textContent = '';
    if (!lane) {
        root.appendChild(note('Select a lane above for its detail.'));
        return;
    }
    if (lane === 'STARVATION') {
        root.appendChild(sectionTitle(
            `${OVERLAY.STARVATION.glyph} STARVATION — ${OVERLAY.STARVATION.owner} (overlay)`));
        return renderStarvationLane(root, data);
    }

    const count = data.summary.by_lane[lane] || 0;
    root.appendChild(sectionTitle(`${LANES[lane].glyph} ${lane} — ${LANES[lane].owner}`));

    // A lane with no slots says so. On this run DEPTH and DATA are both zero, and an
    // empty panel that says nothing reads as a broken panel.
    if (!count) {
        root.appendChild(note(`No slots in this lane on this run. ${LANES[lane].reads}`));
        return;
    }

    if (lane === 'SUPPLY') return renderSupplyLane(root, data);
    if (lane === 'CURVE') return renderCurveLane(root, data);
    if (lane === 'DEPTH') return renderDepthLane(root, data);
    if (lane === 'POLICY') return renderPolicyLane(root, data);
    if (lane === 'DATA') return renderDataLane(root, data);
    return undefined;
}

/**
 * Rank vs fill rate. The median slope IS the finding: downward says ranking starves
 * small stores, FLAT SAYS IT DOES NOT -- and that is equally valuable, which is why
 * this chart is worth drawing even when it shows nothing.
 *
 * Since FIT_NEED became the default this lane's job changed for the better: it no
 * longer argues that ranking starves small stores, it MEASURES whether FIT_NEED fixed
 * it -- a question nobody could previously answer.
 */
function renderStarvationLane(root, { stores, summary }) {
    const starved = summary.starved_store_count || 0;
    root.appendChild(statPair([
        ['STARVED STORES', fmtInt(starved), 'need > 0, allocated = 0, fit allocated nationally'],
        ['OF IN-SCOPE', fmtInt(summary.metrics.ACTIVE_IN_SCOPE_STORES || 0), 'stores with positive need'],
    ]));

    const points = [];
    forEachRow(stores.all(), stores.rowCount, (i) => {
        const need = stores.col('NEED_OPTIONS')[i];
        if (!need) return; // zero-need has no fill rate; plotting it at 0% would lie
        points.push({
            rank: stores.col('TARGET_RANK')[i],
            fill: (stores.col('ALLOCATED_OPTIONS')[i] / need) * 100,
            starved: !!stores.col('STARVED')[i],
            name: stores.label('STORE_NAME', i),
        });
    });
    root.appendChild(rankScatter(points));

    const method = 'the run’s own priority_method';
    root.appendChild(note(
        `Rank is ${method}. A downward median slope would say small stores lose every `
        + 'contest; a flat one says ranking is not the cause. Zero-fill stores are drawn '
        + 'as hollow rings on the axis.'));
}

function rankScatter(points) {
    const W = 520;
    const H = 150;
    const PAD = { l: 30, r: 10, t: 10, b: 22 };
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'rank-scatter');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Fill rate by priority rank, with a decile median');

    if (!points.length) return svg;
    const maxRank = Math.max(...points.map((p) => p.rank)) || 1;
    const x = (r) => PAD.l + (r / maxRank) * (W - PAD.l - PAD.r);
    const y = (f) => H - PAD.b - (f / 100) * (H - PAD.t - PAD.b);

    for (const tick of [0, 50, 100]) {
        const line = document.createElementNS(svgNS, 'line');
        line.setAttribute('x1', PAD.l); line.setAttribute('x2', W - PAD.r);
        line.setAttribute('y1', y(tick)); line.setAttribute('y2', y(tick));
        line.setAttribute('class', 'rank-grid');
        svg.appendChild(line);
        const label = document.createElementNS(svgNS, 'text');
        label.setAttribute('x', PAD.l - 4); label.setAttribute('y', y(tick) + 3);
        label.setAttribute('class', 'rank-tick');
        label.textContent = `${tick}%`;
        svg.appendChild(label);
    }

    for (const p of points) {
        const dot = document.createElementNS(svgNS, 'circle');
        dot.setAttribute('cx', x(p.rank));
        dot.setAttribute('cy', y(p.fill));
        dot.setAttribute('r', p.fill === 0 ? 3 : 2.2);
        dot.setAttribute('class', p.fill === 0 ? 'rank-dot rank-dot-zero' : 'rank-dot');
        const title = document.createElementNS(svgNS, 'title');
        title.textContent = `${p.name}: rank ${p.rank}, ${p.fill.toFixed(1)}% fill`;
        dot.appendChild(title);
        svg.appendChild(dot);
    }

    // Stepped decile median, which is the line people actually read.
    const sorted = [...points].sort((a, b) => a.rank - b.rank);
    const perBucket = Math.max(1, Math.ceil(sorted.length / 10));
    let d = '';
    for (let i = 0; i < sorted.length; i += perBucket) {
        const bucket = sorted.slice(i, i + perBucket);
        const fills = bucket.map((p) => p.fill).sort((a, b) => a - b);
        const median = fills[Math.floor(fills.length / 2)];
        const x0 = x(bucket[0].rank);
        const x1 = x(bucket[bucket.length - 1].rank);
        d += `${d ? 'L' : 'M'}${x0.toFixed(1)},${y(median).toFixed(1)}L${x1.toFixed(1)},${y(median).toFixed(1)}`;
    }
    const median = document.createElementNS(svgNS, 'path');
    median.setAttribute('d', d);
    median.setAttribute('class', 'rank-median');
    svg.appendChild(median);
    return svg;
}

// ---------------------------------------------------------------- lane A: SUPPLY

/**
 * The buy list. "We don't own this — buy it", with the quantity.
 *
 * `units_required_for_unfilled` is what the unfilled slots actually asked for, from
 * their own requested depth; `total` is the national residual left for that fit. The
 * gap is the buy. A fit with residual ABOVE what was needed is not a buying gap at all
 * and is called out as fragmentation instead -- that distinction is the one P1 got
 * wrong first time round and it would have sent a buyer to purchase stock already held.
 */
function renderSupplyLane(root, { summary, diagnosis }) {
    const fits = Object.entries(diagnosis.by_fit)
        .filter(([name]) => (summary.by_fit[name] || {}).unfilled > 0)
        .map(([name, info]) => ({
            fit: name,
            lane: info.lane,
            required: info.units_required_for_unfilled || 0,
            residual: info.total || 0,
            unfilled: (summary.by_fit[name] || {}).unfilled || 0,
            bySize: info.by_size || {},
        }))
        .filter((f) => f.lane === 'SUPPLY')
        .sort((a, b) => (b.required - b.residual) - (a.required - a.residual));

    if (!fits.length) {
        root.appendChild(note('No fit is in a genuine supply gap on this run.'));
        return;
    }

    const rows = fits.map((f) => {
        const short = Math.max(0, f.required - f.residual);
        return [f.fit, fmtInt(f.unfilled), fmtInt(f.required), fmtInt(f.residual),
            fmtInt(short)];
    });
    root.appendChild(simpleTable(
        ['FIT', 'OPTIONS SHORT', 'UNITS REQUIRED', 'UNITS LEFT', 'UNITS TO BUY'], rows));

    const total = fits.reduce((a, f) => a + Math.max(0, f.required - f.residual), 0);
    const brief = document.createElement('p');
    brief.className = 'diag-brief';
    brief.textContent = `Buying brief: ${fmtInt(total)} units across `
        + `${fits.map((f) => f.fit).join(', ')}. `
        + 'These fits have a complete size curve available — the stock simply is not there.';
    root.appendChild(brief);

    root.appendChild(note(
        'Per-SIZE shortfall is not shown because it is not published. The engine knows '
        + 'it at decision time (candidate_evaluations holds REQUIRED_BY_SIZE), but it is '
        + 'not aggregated out — that is the proposed P0e change. Until then this is a '
        + 'fit-level buy, not a size-level one.'));
}

// ---------------------------------------------------------------- lane B: CURVE

/**
 * The fit x size choke matrix, and the window ladder beneath it.
 *
 * This is the object that turns "BELLBOTTOM is at 10%" into "BELLBOTTOM has zero XXL
 * nationally, so three of the six approved windows are dead and only the shorter ones
 * can ever reach it."
 *
 * ONE ZERO IN A ROW KILLS EVERY WINDOW CONTAINING THAT SIZE. That is why a zero cell
 * gets a red border -- it is one of red's two reserved uses, a structural zero -- and
 * why the viable-window count sits in the same row rather than on another screen.
 */
function renderCurveLane(root, { summary, diagnosis }) {
    const sizes = diagnosis.size_order || ['XS', 'S', 'M', 'L', 'XL', 'XXL'];
    const windows = diagnosis.windows || [];
    const fits = Object.entries(diagnosis.by_fit)
        .map(([name, info]) => ({ fit: name, ...info }))
        .sort((a, b) => (a.viable_window_count || 0) - (b.viable_window_count || 0)
            || a.fit.localeCompare(b.fit));

    const table = document.createElement('table');
    table.className = 'choke-matrix';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    const head = ['FIT', ...sizes, 'VIABLE WINDOWS', ''];
    head.forEach((label, i) => {
        const th = document.createElement('th');
        th.className = i === 0 ? 'cm-fit' : (i <= sizes.length ? 'cm-size' : 'cm-note');
        th.textContent = label;
        hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const f of fits) {
        const tr = document.createElement('tr');
        tr.className = 'cm-row';
        if (f.structurally_capped) tr.classList.add('cm-capped');
        tr.appendChild(cell('cm-fit', f.fit));

        for (const size of sizes) {
            const td = document.createElement('td');
            const value = (f.by_size || {})[size];
            td.className = 'cm-size';
            if (value === undefined) {
                td.textContent = MISSING;
            } else if (value <= 0) {
                // A structural zero. One of these kills every window containing it.
                td.classList.add('cm-zero');
                td.textContent = '0';
                td.title = `${size} is at zero nationally for ${f.fit} — `
                    + `every approved window containing ${size} is dead`;
            } else {
                td.textContent = fmtInt(value);
            }
            tr.appendChild(td);
        }

        const viable = document.createElement('td');
        viable.className = 'cm-note';
        viable.textContent = `${f.viable_window_count} of ${f.window_count}`;
        if (f.viable_window_count < f.window_count) viable.classList.add('cm-reduced');
        tr.appendChild(viable);

        const tag = document.createElement('td');
        tag.className = 'cm-note';
        if (f.structurally_capped) {
            const chip = document.createElement('span');
            chip.className = 'cm-capped-chip';
            chip.textContent = 'STRUCTURALLY CAPPED';
            chip.title = 'No approved window is complete. Only the pooled pass can ever '
                + 'reach this fit, so its fill rate has a ceiling until someone buys the '
                + 'missing size.';
            tag.appendChild(chip);
        }
        tr.appendChild(tag);
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    root.appendChild(table);

    root.appendChild(note(
        'Cells are national residual after the run. A red-bordered zero is a structural '
        + 'zero — it kills every approved window containing that size.'));

    // The ladder, for the fit with the fewest viable windows: the one that needs it.
    const worst = fits.find((f) => f.viable_window_count < f.window_count) || fits[0];
    if (worst && windows.length) root.appendChild(windowLadder(worst, windows));
}

/**
 * The six approved windows as size strips, in the engine's search order, marked alive or
 * dead for one fit. Makes the "complete curve first, pooled may go shorter" rule legible
 * as a picture rather than as a paragraph.
 */
function windowLadder(fit, windows) {
    const wrap = document.createElement('div');
    wrap.className = 'ladder';
    const title = document.createElement('h4');
    title.className = 'ladder-title';
    title.textContent = `Approved windows — ${fit.fit}`;
    wrap.appendChild(title);

    const viableKeys = new Set((fit.viable_windows || []).map((w) => w.join('-')));
    windows.forEach((window, i) => {
        const alive = viableKeys.has(window.join('-'));
        const row = document.createElement('div');
        row.className = `ladder-row${alive ? '' : ' ladder-dead'}`;

        const rank = document.createElement('span');
        rank.className = 'ladder-rank';
        rank.textContent = `${i + 1}`;
        row.appendChild(rank);

        const strip = document.createElement('span');
        strip.className = 'ladder-strip';
        for (const size of window) {
            const chip = document.createElement('span');
            const zero = ((fit.by_size || {})[size] || 0) <= 0;
            chip.className = `ladder-size${zero ? ' ladder-size-zero' : ''}`;
            chip.textContent = size;
            strip.appendChild(chip);
        }
        row.appendChild(strip);

        const verdict = document.createElement('span');
        verdict.className = 'ladder-verdict';
        if (alive) {
            verdict.textContent = 'usable';
        } else {
            const killers = window.filter((s) => ((fit.by_size || {})[s] || 0) <= 0);
            verdict.textContent = `dead — no ${killers.join(', ')}`;
        }
        row.appendChild(verdict);
        wrap.appendChild(row);
    });

    const summary = document.createElement('p');
    summary.className = 'ladder-note';
    summary.textContent = `${fit.viable_window_count} of ${fit.window_count} windows survive. `
        + (fit.structurally_capped
            ? 'None is complete, so only the pooled pass can reach this fit at all.'
            : 'Passes 1 and 2 demand a complete curve, so only the surviving windows '
              + 'are reachable before the pooled pass.');
    wrap.appendChild(summary);
    return wrap;
}

function renderDepthLane(root, { summary, unfulfilled }) {
    const saved = summary.by_pass.DEPTH_FALLBACK_GLOBAL || 0;
    const stillShort = summary.by_lane.DEPTH || 0;
    root.appendChild(statPair([
        ['SAVED BY FALLBACK', fmtInt(saved), 'options the depth-fallback pass rescued'],
        ['STILL SHORT', fmtInt(stillShort), 'options fallback could not reach'],
    ]));
    root.appendChild(note(
        'Fallback is a single step. A 24 that needs 12 cannot get there — the pass '
        + 'lowers depth once, it does not search downward until something fits.'));
}

function renderPolicyLane(root, { unfulfilled }) {
    // Grouped by the engine's own reason code, which is what makes this lane readable:
    // these slots are tagged, not derived.
    const bits = unfulfilled.whereLabel('LANE', 'POLICY');
    const groups = groupSum(unfulfilled, 'PRIMARY_REASON', ['ORIGINAL_DEPTH'], bits);
    const table = simpleTable(['REASON', 'OPTIONS', 'UNITS'],
        [...groups.values()].sort((a, b) => b.rows - a.rows)
            .map((g) => [g.key, fmtInt(g.rows), fmtInt(g.ORIGINAL_DEPTH)]));
    root.appendChild(table);
    root.appendChild(note(
        'Policy is slate, not an alarm colour. These are exclusions the system was told '
        + 'to make; colouring them as warnings trains people to ignore warnings.'));
}

function renderDataLane(root, { flagged }) {
    const rollup = (flagged && flagged.by_code) || {};
    const rows = Object.entries(rollup).sort((a, b) => b[1] - a[1])
        .map(([code, n]) => [code, fmtInt(n)]);
    if (!rows.length) {
        root.appendChild(note('No data defects cost an option on this run.'));
        return;
    }
    root.appendChild(simpleTable(['ISSUE CODE', 'ROWS FLAGGED'], rows));
    root.appendChild(note(
        `${fmtInt((flagged && flagged.total_rows) || 0)} rows carry a data flag on this run. `
        + 'These are flags against source rows, not options lost — the per-option '
        + 'attribution needs a field the engine does not yet emit.'));
}

// ---------------------------------------------------------------- 4. drill

function starvedSet(stores) {
    const out = new Set();
    if (!stores.has('STARVED')) return out;
    forEachRow(stores.all(), stores.rowCount, (i) => {
        if (stores.col('STARVED')[i]) out.add(stores.col('BRANCH_CODE')[i]);
    });
    return out;
}

function renderDrill(root, unfulfilled, lane, branchFilter) {
    root.textContent = '';
    root.appendChild(sectionTitle(lane ? `Where it lands — ${lane}` : 'Where it lands'));

    let bits;
    if (branchFilter) {
        bits = unfulfilled.where('BRANCH_CODE', (v) => branchFilter.has(v));
    } else if (lane) {
        bits = unfulfilled.whereLabel('LANE', lane);
    } else {
        bits = unfulfilled.all();
    }
    const groups = groupSum(unfulfilled, 'BRANCH_CODE', ['ORIGINAL_DEPTH'], bits);
    const rows = [...groups.values()].sort((a, b) => b.rows - a.rows);

    // Store name and the dominant lane per branch, read from the slots themselves.
    const names = new Map();
    const branchLanes = new Map();
    forEachRow(bits, unfulfilled.rowCount, (i) => {
        const branch = unfulfilled.col('BRANCH_CODE')[i];
        names.set(branch, unfulfilled.label('STORE_NAME', i));
        const counts = branchLanes.get(branch) || new Map();
        const l = unfulfilled.label('LANE', i);
        counts.set(l, (counts.get(l) || 0) + 1);
        branchLanes.set(branch, counts);
    });

    const table = document.createElement('table');
    table.className = 'drill-rail diag-drill-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const [label, cls] of [['STORE', 'dr-label'], ['OPTIONS', 'dr-num'],
        ['UNITS', 'dr-num'], ['TOP LANE', 'dr-label'], ['OWNER', 'dr-label'],
        ['TOP CHOKE', 'dr-label']]) {
        const th = document.createElement('th');
        th.className = cls;
        th.textContent = label;
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const g of rows.slice(0, 200)) {
        const counts = branchLanes.get(g.key) || new Map();
        const top = [...counts].sort((a, b) => b[1] - a[1])[0];
        const topLane = top ? top[0] : null;
        const tr = document.createElement('tr');
        tr.className = 'dr-row dr-l2';
        tr.appendChild(cell('dr-label', `${g.key} · ${names.get(g.key) || MISSING}`));
        tr.appendChild(cell('dr-num', fmtInt(g.rows)));
        tr.appendChild(cell('dr-num', fmtInt(g.ORIGINAL_DEPTH)));
        const laneCell = document.createElement('td');
        laneCell.className = 'dr-label';
        if (topLane) laneCell.appendChild(laneChip(topLane));
        else laneCell.textContent = MISSING;
        tr.appendChild(laneCell);
        tr.appendChild(cell('dr-label', topLane && LANES[topLane] ? LANES[topLane].owner : MISSING));
        tr.appendChild(cell('dr-label', chokeFor(unfulfilled, bits, g.key)));
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    root.appendChild(table);

    const foot = document.createElement('p');
    foot.className = 'diag-drill-foot';
    foot.textContent = `${fmtInt(rows.length)} store(s) carry unfilled options`
        + (rows.length > 200 ? ', showing the 200 largest' : '')
        + '. The classification is a lens; PRIMARY_REASON is published on every slot.';
    root.appendChild(foot);
}

function chokeFor(frame, bits, branch) {
    let found = '';
    forEachRow(bits, frame.rowCount, (i) => {
        if (found || frame.col('BRANCH_CODE')[i] !== branch) return;
        const sizes = frame.label('CHOKE_SIZES', i);
        if (sizes) found = sizes;
    });
    return found || MISSING;
}

// ---------------------------------------------------------------- 5. colour

/**
 * Three statuses, and the status is where the owner comes from.
 *
 * Computed here from three published numbers -- the store's post-allocation share, the
 * warehouse's available share, and the band -- so a reader can see both bullets and
 * check the label themselves. That transparency is the point: the alternative is a
 * screen that asserts "engine drift" and gives you nothing to test it against.
 */
export function colourStatus(postPct, availablePct, lower, upper) {
    if (postPct >= lower && postPct <= upper) {
        return { status: 'ON TARGET', owner: null, cls: 'col-ok' };
    }
    const below = postPct < lower;
    if (availablePct === null || availablePct === undefined) {
        return { status: 'OUTSIDE BAND', owner: null, cls: 'col-unknown' };
    }
    const warehouseSameSide = below ? availablePct < lower : availablePct > upper;
    if (warehouseSameSide) {
        return {
            status: 'CAPPED BY WAREHOUSE',
            owner: 'Buyer',
            cls: 'col-capped',
            why: below
                ? 'the warehouse is short of this colour too — a buying imbalance, not an engine failure'
                : 'the warehouse is long on this colour too — a buying imbalance, not an engine failure',
        };
    }
    return {
        status: 'ENGINE DRIFT',
        owner: 'Engineering',
        cls: 'col-drift',
        why: 'stock was available in the right proportion and allocation did not take it',
    };
}

function renderColour(root, colour, params, state) {
    root.textContent = '';
    root.appendChild(sectionTitle('Colour guardrail'));

    // `colour` is a nested payload -- two columnar frames inside an object -- so the
    // fetcher hands it back as plain JSON. Only a payload that is columnar at the top
    // level becomes a Frame automatically, and deep-walking arbitrary payloads looking
    // for something to wrap would be worse than wrapping it here where the shape is
    // known.
    if (!colour || !colour.rollups || !colour.rollups.col) {
        root.appendChild(note('Colour was not published for this run.'));
        return;
    }
    const rollups = colour.rollups instanceof Frame ? colour.rollups : new Frame(colour.rollups);
    const available = colour.available || {};

    // COMPANY grain. Cluster and fit rollups are published and are the obvious next
    // drill, but the executive question is the national one.
    const bits = rollups.whereLabel('ROLLUP_GRAIN', 'COMPANY');
    const rows = [];
    forEachRow(bits, rollups.rowCount, (i) => {
        const name = rollups.label('NORMALIZED_COLOUR', i);
        const avail = available[name] ? available[name].share : null;
        rows.push({
            colour: name,
            post: rollups.col('POST_ALLOCATION_PCT')[i],
            available: avail,
            target: rollups.col('TARGET_PCT')[i],
            lower: rollups.col('LOWER_PCT')[i],
            upper: rollups.col('UPPER_PCT')[i],
            engineStatus: rollups.label('STATUS', i),
            units: rollups.col('ALLOCATED_UNITS')[i],
        });
    });
    rows.sort((a, b) => b.post - a.post);

    const table = document.createElement('table');
    table.className = 'colour-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const [label, cls] of [['COLOUR', 'ct-label'], ['BAND', 'ct-num'],
        ['STORE MIX · WH AVAILABLE', 'ct-chart'], ['UNITS', 'ct-num'],
        ['STATUS', 'ct-label'], ['OWNER', 'ct-label']]) {
        const th = document.createElement('th');
        th.className = cls;
        th.textContent = label;
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const row of rows) {
        const verdict = colourStatus(row.post, row.available, row.lower, row.upper);
        const tr = document.createElement('tr');
        tr.className = `ct-row ${verdict.cls}`;
        tr.appendChild(cell('ct-label', row.colour));
        tr.appendChild(cell('ct-num', `${fmtPct(row.lower * 100, 0)}–${fmtPct(row.upper * 100, 0)}`));

        const chart = document.createElement('td');
        chart.className = 'ct-chart';
        chart.appendChild(bulletPair(row));
        tr.appendChild(chart);

        tr.appendChild(cell('ct-num', fmtInt(row.units)));
        const status = document.createElement('td');
        status.className = 'ct-label ct-status';
        status.textContent = verdict.status;
        if (verdict.why) status.title = verdict.why;
        tr.appendChild(status);
        tr.appendChild(cell('ct-label', verdict.owner || MISSING));
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    root.appendChild(table);

    const capped = rows.filter((r) => colourStatus(r.post, r.available, r.lower, r.upper)
        .status === 'CAPPED BY WAREHOUSE');
    if (capped.length) {
        const buying = document.createElement('p');
        buying.className = 'colour-buying';
        buying.textContent = `${capped.length} colour(s) are capped by what the warehouse holds: `
            + `${capped.map((r) => r.colour).join(', ')}. `
            + 'The guardrail is reporting a buying imbalance here, not an engine failure.';
        root.appendChild(buying);
    }

    const footnote = document.createElement('p');
    footnote.className = 'colour-footnote';
    footnote.textContent = colour.note
        || 'Colour is a sort preference. No candidate is ever rejected for colour.';
    root.appendChild(footnote);
}

/** Two bullets on one axis: the store's post-allocation mix and the warehouse's. */
function bulletPair(row) {
    const W = 180;
    const H = 26;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'bullet');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label',
        `store ${(row.post * 100).toFixed(1)}%, warehouse `
        + `${row.available === null ? 'unknown' : `${(row.available * 100).toFixed(1)}%`}, `
        + `band ${(row.lower * 100).toFixed(0)} to ${(row.upper * 100).toFixed(0)}%`);

    // One shared axis, fixed to the largest value in play so the two bullets are
    // comparable by length and not only by position.
    const max = Math.max(row.upper, row.post, row.available || 0) * 1.15;
    const x = (v) => (v / max) * W;

    const band = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    band.setAttribute('x', x(row.lower));
    band.setAttribute('y', 0);
    band.setAttribute('width', Math.max(1, x(row.upper) - x(row.lower)));
    band.setAttribute('height', H);
    band.setAttribute('class', 'bullet-band');
    svg.appendChild(band);

    const target = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    target.setAttribute('x1', x(row.target));
    target.setAttribute('x2', x(row.target));
    target.setAttribute('y1', 0);
    target.setAttribute('y2', H);
    target.setAttribute('class', 'bullet-target');
    svg.appendChild(target);

    const bars = [
        { value: row.post, cls: 'bullet-store', y: 4, label: 'store' },
        { value: row.available, cls: 'bullet-wh', y: 15, label: 'warehouse' },
    ];
    for (const bar of bars) {
        if (bar.value === null || bar.value === undefined) continue;
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', 0);
        rect.setAttribute('y', bar.y);
        rect.setAttribute('width', Math.max(1, x(bar.value)));
        rect.setAttribute('height', 7);
        rect.setAttribute('class', bar.cls);
        const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
        title.textContent = `${bar.label}: ${(bar.value * 100).toFixed(1)}%`;
        rect.appendChild(title);
        svg.appendChild(rect);
    }
    return svg;
}

// ---------------------------------------------------------------- helpers

function laneChip(name) {
    const chip = document.createElement('span');
    chip.className = `lane-chip ${LANES[name].cls}`;
    chip.textContent = `${LANES[name].glyph} ${name}`;
    return chip;
}

function sectionTitle(t) {
    const h = document.createElement('h3');
    h.className = 'run-section-title';
    h.textContent = t;
    return h;
}

function note(t) {
    const p = document.createElement('p');
    p.className = 'run-empty';
    p.textContent = t;
    return p;
}

function strong(t) {
    const el = document.createElement('strong');
    el.textContent = t;
    return el;
}

function text(t) {
    return document.createTextNode(t);
}

function cell(className, t) {
    const td = document.createElement('td');
    td.className = className;
    td.textContent = t;
    return td;
}

function statPair(items) {
    const wrap = document.createElement('div');
    wrap.className = 'diag-stats';
    for (const [label, value, sub] of items) {
        const box = document.createElement('div');
        box.className = 'diag-stat';
        box.appendChild(el('span', 'diag-stat-label', label));
        box.appendChild(el('span', 'diag-stat-value', value));
        box.appendChild(el('span', 'diag-stat-sub', sub));
        wrap.appendChild(box);
    }
    return wrap;
}

function el(tag, className, t) {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = t;
    return node;
}

function simpleTable(headers, rows) {
    const table = document.createElement('table');
    table.className = 'diag-table';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    for (const h of headers) {
        const th = document.createElement('th');
        th.textContent = h;
        hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const row of rows) {
        const tr = document.createElement('tr');
        row.forEach((v, i) => tr.appendChild(cell(i === 0 ? '' : 'dr-num', v)));
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    return table;
}
