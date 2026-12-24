// Tab D - Run Configuration.
//
// The one question: *what will the next run use, and what changed?*
//
// FOUR BLOCKS, laid out two across rather than stacked. Stacked, the form was 1,290px on
// a 768px screen -- every run meant scrolling past the settings to reach the button that
// uses them, and the "before you run" summary was never on screen at the same time as the
// selectors it was summarising. Two columns put the whole form on one screen, which is
// the point of a form: see every choice, then commit.
//
//   col 1   what this run covers      selectors        this run only
//           run settings              one row          this run only
//   col 2   leave out of this run     exclusions       this run only -- never policy
//           before you run            net + diff       read-only, derived
//           validate and run          the button       the commit
//
// Exclusions sit OPPOSITE the selectors they mirror rather than beneath them, because the
// question they answer -- "of what I just picked, what comes out?" -- is only answerable
// with both in view. `resolveNet()` states the winner; exclude always wins.
//
// Policy and constants live in a side drawer. They are reference, not choices, and 697px
// of reference inline was what pushed the Run button off the screen in the first place.

import { MISSING, fmtInt } from '../format.js';
import { Frame, forEachRow } from '../columnar.js';
import {
    LOCKED_SETTINGS, RUN_SETTINGS, SCOPE_DIMENSIONS, SIZE_WINDOW_KEYS, carryOverWarning,
    configDiff, depthLadder, dimensionsFromRun, exclusionLanes, policyGroups, resolveValue,
} from '../components/runconfig.js';
import { compareRules, simulate } from '../components/rplsim.js';
import { PHASES, Runner, buildDispatchBody, phaseIndex, recallToken, windowSelection }
    from '../components/runner.js';
import { dedupe, parsePasted, pasteList, resolveNet, searchMultiSelect, segmented }
    from '../components/pickers.js';
import {
    EXPORT_FILES, PASS_LEGEND, SO_FILE, SO_TAGGED_FILE, allocationCsv, blockActive, blockText, buildSaveBody,
    csvFilename, downloadExport, downloadText, exportUrl, filterSo, lookupSavedRun, parseCsv, releaseSavedRun,
    saveRun, soTagSummary,
} from '../components/savedruns.js';

const TIER = 2;

let host = null;
let lastKey = null;
// The builder ALWAYS opens empty. Never pre-filled from the last run, no matter what.
// This is the direct answer to the 25-branch incident and is reset on every run change.
//
// `settings` starts from the ENGINE DEFAULTS, not from the selected run, for the same
// reason: a new run must not inherit last run's flags by accident. The selected run's
// values are shown beside each control as a reference, never as the starting point.
let draft = { rules: [], settings: defaultSettings(), scope: defaultScope() };

//: FRESH is the default, per Kanishk. RPL and IST are separate engines with their own
//: entry points; IST in particular takes none of the selectors below, so choosing it
//: swaps the form rather than showing controls it would ignore.
//: Short forms since 2026-12-02, on Kanishk's instruction. "Replenishment" and
//: "Inter-store transfer" spelled out made the segmented control the widest thing in the
//: top row for no gain -- RPL and IST are what he says and what the runbook writes, and
//: the full name is one hover away on the button's own title. The space bought here is
//: what lets the size-window picker into this block without a fourth row.
export const ALLOCATION_TYPES = [
    { value: 'FRESH', label: 'Fresh', short: 'run_allocation.py',
      help: 'Fresh allocation — new options against ideal. run_allocation.py' },
    { value: 'RPL', label: 'RPL', short: 'run_rpl.py',
      help: 'Replenishment — top up what a store already holds. run_rpl.py' },
    { value: 'IST', label: 'IST', short: 'run_ist.py',
      help: 'Inter-store transfer — move stock between stores. run_ist.py' },
];

//: How the operator narrows the store set. "All" is not a filter; the rest are.
export const STORE_MODES = [
    { value: 'all', label: 'All stores' },
    { value: 'cluster', label: 'By cluster', dim: 'cluster' },
    { value: 'cluster_poc', label: 'By POC', dim: 'cluster_poc' },
    { value: 'branch_code', label: 'By branch code', dim: 'branch_code' },
    { value: 'store_name', label: 'By store name', dim: 'store_name' },
    { value: 'paste', label: 'Paste a list', dim: 'branch_code' },
];

function defaultScope() {
    return {
        type: 'FRESH',
        storeMode: 'all',
        stores: [],          // values for whichever dimension storeMode names
        fits: [],            // [] means ALL
        warehouses: [],      // [] means ALL
        skus: [],            // [] means every eligible sku
        //: [] means ALL SIX approved windows, which is what every run did before
        //: RunConfig gained included_windows/excluded_windows on 2026-12-01.
        windows: [],
        excludeStores: [],
        excludeFits: [],
        excludeSkus: [],
    };
}

let runner = null;
let runState = { active: false, phase: null, outcome: null };
let latestRerender = () => {};
//: The index record and governed rules for the selected run, kept so the dispatch
//: section and the confirm dialog can re-render without re-fetching.
let currentRecord = null;
let currentRules = [];
//: The RunStore, kept so the Run output block can fetch the payload the CSV is built
//: from without `update()` having to thread it through every poll-driven re-render.
let currentStore = null;
//: One "is this run already saved?" answer per run, remembered so a re-render on every
//: 4 s poll does not re-ask. `key` is `${category}/${runId}`; a different key means the
//: answer on hand is about a different run and must not be shown.
let savedLookup = { key: null, saved: false, at: null, record: null, pending: false };

//: The Saved allocations link. Held on the module because it lives in the CHROME, which
//: clears its slots on every tab change -- so update() has to put it back, and the node
//: it puts back has to be the same one mount() built.
let savedLink = null;

//: Set by the tab, read by chrome.js for the nav dot, so both render from one source.
export function currentRunState() { return runState; }

/** The RPL-only knobs, read off the same settings draft the row writes into.
 *
 * `max_held` stays a STRING here: the engine accepts a number or the word "none", and
 * coercing "none" to a number would silently become 0 -- which is not "no bar", it is
 * "top up nothing". The Worker and the validator each parse it with that in mind.
 */
function rplBlock() {
    if (engineOf() !== 'RPL') return null;
    const held = String(draft.settings.max_held ?? '').trim();
    // `excluded_windows` is deliberately NOT sent from here any more. The size-window
    // picker in "What this run covers" owns the selection for both engines, and
    // buildDispatchBody derives RPL's denylist from it -- see windowSelection().
    const s = draft.settings;
    const pct = Number(String(s.pareto_pct ?? '').trim());
    return {
        max_held: held === '' ? undefined : held,
        facility_minimum: s.facility_minimum !== false,
        pareto_pct: s.pareto_on === false ? null : (pct > 0 && pct <= 100 ? pct : 50),
        need_days: needDays(s.need_days),
        require_full_size: s.require_full_size !== false,
    };
}

/** Need days from the text box: blank / "off" / 0 -> null (off); else a whole number clamped to 1-60. */
function needDays(raw) {
    const v = String(raw ?? '').trim().toLowerCase();
    if (v === '' || v === 'off' || v === '0') return null;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(Math.max(n, 1), 60) : 7;
}

/** The engine this run will use. The form's own field is authoritative. */
function engineOf() {
    return String((draft.scope && draft.scope.type) || 'FRESH').toUpperCase();
}

/** No `engines` means FRESH only -- every setting predating RPL was written for fresh. */
function appliesToEngine(setting, engine) {
    return (setting.engines || ['FRESH']).includes(engine);
}

function defaultSettings() {
    const settings = {};
    for (const setting of RUN_SETTINGS) {
        if (setting.fallback !== null && setting.fallback !== undefined) {
            settings[setting.key] = setting.fallback;
        }
    }
    return settings;
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

export async function mount({ el: root, chrome }) {
    host = root;
    root.textContent = '';
    root.classList.add('cfg-root');
    // Dispatch LAST, because the page is a form: choose the settings, then run.
    //
    // It was last before too, and that was wrong -- but for a different reason. The
    // policy panel was 697px of reference material sitting inline, which pushed the Run
    // button to 2,351px on a 2,414px page. With policy behind a drawer the form is short
    // enough that the end of it is the right place for the button, and the end of a form
    // is where a submit belongs.
    // Saved allocations goes in the CHROME, beside the run badge (Kanishk, 2026-12-07:
    // "set it near the date badge"). It was a strip of its own at the top of the page,
    // which is a third bar on a page that already has a header and a form.
    //
    // Putting it in the chrome also fixes a quieter problem: renderEmpty() clears every
    // `.cfg-section`, so an in-page link vanished exactly in the state where someone is
    // most likely to want it -- "no published run in this category yet". A way out of a
    // page should not disappear when the page has nothing on it.
    savedLink = el('a', 'cfg-saved-link', 'Saved allocations →');
    savedLink.href = '#/saved';
    savedLink.title = 'Every run registered with Save output, newest first.';

    for (const id of ['zones', 'summary', 'dispatch']) {
        const section = el('section', `cfg-section cfg-${id}`);
        section.dataset.section = id;
        root.appendChild(section);
    }
    root.querySelector('.cfg-zones').appendChild(el('p', 'cfg-loading', 'Loading run configuration...'));
    if (chrome) chrome.setRightControls(savedLink);
}

/** Governed rules as plain objects. A run that published none yields []. */
function readRules(frame) {
    const rows = [];
    if (!(frame instanceof Frame) || !frame.has('RULE_TYPE')) return rows;
    forEachRow(frame.all(), frame.rowCount, (i) => {
        rows.push({
            RULE_TYPE: frame.label('RULE_TYPE', i),
            RULE_KEY: frame.col('RULE_KEY')[i],
            RULE_VALUE: frame.col('RULE_VALUE')[i],
            ACTIVE_FLAG: Boolean(frame.col('ACTIVE_FLAG')[i]),
            PRIORITY: Number(frame.col('PRIORITY')[i]),
        });
    });
    return rows;
}

/** The store-side vocabularies the resolution preview can check a value against. */
function readStoreDims(frame) {
    if (!(frame instanceof Frame) || !frame.has('BRANCH_CODE')) return null;
    const out = { branch_code: [], store_name: [], cluster: [], cluster_poc: [] };
    const pick = (name, i) => (frame.has(name)
        ? (frame.dict[name] ? frame.label(name, i) : frame.col(name)[i])
        : undefined);
    forEachRow(frame.all(), frame.rowCount, (i) => {
        out.branch_code.push(frame.col('BRANCH_CODE')[i]);
        out.store_name.push(pick('STORE_NAME', i));
        out.cluster.push(pick('CLUSTER', i));
        out.cluster_poc.push(pick('CLUSTER_POC', i));
    });
    for (const k of Object.keys(out)) {
        out[k] = [...new Set(out[k].filter((v) => v !== undefined && v !== null && v !== ''))];
    }
    return out;
}

export async function update({ el: root, store, params, state, chrome }) {
    // The router calls mount() ONCE and keeps the subtree; unmount() nulls `host` on every
    // tab exit, and re-entry only calls update(). Without this line, after one visit to
    // another tab (Save output -> "Saved allocations"), every later poll found host null
    // and the run panel never redrew: the next run looked frozen and its Save/Download
    // still pointed at the previous run.
    host = root;
    // The chrome clears its slots on every tab change, so the link is reinstated on
    // re-entry or it is gone the second time anyone opens this tab. Before the early
    // returns below, because the empty state is exactly when it is wanted most.
    if (chrome) chrome.setRightControls(savedLink);
    const cat = params.cat || 'trousers';
    const runId = params.run;
    if (!runId) {
        // Arriving here with no run -- a bookmark, a hash edit, a category switch --
        // used to show an empty page, because only boot resolves `latest`. This tab
        // always has a sensible default: the category's latest run. Resolve it rather
        // than asking the operator to do the shell's job.
        renderEmpty(root, 'Loading the latest run...');
        let latest = '';
        try { latest = await store.latestRunId(cat); } catch { latest = ''; }
        if (latest && state) { state.patch({ run: latest }); return; }
        renderEmpty(root, 'No published run in this category yet.');
        return;
    }

    const key = `${cat}/${runId}`;
    if (key !== lastKey) {
        lastKey = key;
        draft = { rules: [], settings: defaultSettings(), scope: defaultScope() };                       // the carry-over guard, every time
    }

    const index = await store.loadIndex();
    const record = (index.runs || []).find((r) => r.run_id === runId && r.category === cat) || null;
    const config = (record && record.config) || {};

    let summary = null;
    let rules = [];
    let storeDims = null;
    try { summary = await store.payload(cat, runId, 'summary'); } catch { summary = null; }
    try { rules = readRules(await store.payload(cat, runId, 'rules')); } catch { rules = []; }
    try { storeDims = readStoreDims(await store.payload(cat, runId, 'stores')); } catch { storeDims = null; }

    const dimensions = dimensionsFromRun({ stores: storeDims, summary, rules });

    // The comparison run is the one BEFORE this one in the same category: "what changed"
    // only means something against the run it followed.
    const ordered = (index.runs || [])
        .filter((r) => r.category === cat)
        .sort((a, b) => String(a.as_of_ts).localeCompare(String(b.as_of_ts)));
    const position = ordered.findIndex((r) => r.run_id === runId);
    const previous = position > 0 ? ordered[position - 1] : null;

    currentRecord = record;
    currentRules = rules;
    currentStore = store;
    const rerender = () => update({ el: root, store, params, state });

    renderZones(root, config, rules, dimensions, rerender, state, cat, store);
    renderSummary(root, rules, previous);
    latestRerender = rerender;
    renderDispatch(root, rerender);

    // Re-attach to a run still going after a tab switch or a reload. Without this the
    // operator comes back to a screen that looks idle while a 17-minute job is running.
    const remembered = recallToken();
    if (remembered && remembered.category === cat && !runState.active && !runState.phase) {
        ensureRunner(rerender).startPolling(remembered.category, remembered.token);
    }
}

/* ── zone 1 + 3 ───────────────────────────────────────────────────────────── */

function renderZones(root, config, rules, dimensions, rerender, state, cat, store) {
    const section = root.querySelector('.cfg-zones');
    section.textContent = '';
    section.appendChild(selectorZone(dimensions, rerender, state, cat, store));
    // The exclusion lanes are selectors too. They used to sit INSIDE selectorZone, whose
    // early return hid them on IST; promoting them to a block of their own for the
    // two-column layout quietly undid that, and IST showed three lanes it cannot read.
    if (engineOf() !== 'IST') section.appendChild(exclusionBlock(dimensions, rerender));
    section.appendChild(settingsRow(rerender, rules));
    if (engineOf() === 'RPL') section.appendChild(simPanel(cat, rerender));
}

/**
 * Every run setting on one row.
 *
 * They were a two-column definition list, each with two lines of helper text, which made
 * five booleans fill a third of the page. They are five booleans. The explanation moves
 * to the control's tooltip, where it is available without being in the way.
 */
function settingsRow(rerender, rules) {
    const zone = el('section', 'cfg-zone cfg-zone-settings');

    // The Policy button moved up here on 2026-11-27, out of the control row. It is not a
    // setting -- it opens reference material -- and taking it off the row is what buys
    // the horizontal space for every toggle to sit on ONE line.
    const head = el('div', 'cfg-settings-head');
    head.appendChild(el('h3', 'cfg-zone-title', 'Engine settings'));
    const openPolicy = el('button', 'cfg-policy-open');
    openPolicy.type = 'button';
    openPolicy.appendChild(el('span', 'cfg-lock', '\u{1F512}'));
    openPolicy.appendChild(el('span', null, ' Policy'));
    openPolicy.addEventListener('click', () => openPolicyDrawer(rules, currentRecord));
    head.appendChild(openPolicy);
    zone.appendChild(head);

    const row = el('div', 'cfg-settings-row');
    const category = (currentRecord && currentRecord.category) || 'jeans';
    // The ENGINE decides which settings exist at all. The replenishment engine reads
    // neither the colour guardrail nor depth fallback nor the priority method, and it
    // RAISES on the delivery filter -- so on an RPL run those are not dimmed, they are
    // ABSENT, and three RPL-only controls take their place. Showing a control the
    // chosen engine ignores is the failure this page exists to prevent.
    const engine = engineOf();

    // ONE ordered list, so a locked/pending entry can sit between two live controls
    // instead of always trailing them. `before` names the key it should precede; an
    // entry whose anchor is not on this engine falls to the end of the row.
    const live = RUN_SETTINGS.filter((item) => appliesToEngine(item, engine));
    const locks = LOCKED_SETTINGS.filter((item) => appliesToEngine(item, engine));
    const anchored = new Set();
    const ordered = [];
    for (const item of live) {
        for (const lock of locks) {
            const before = Array.isArray(lock.before) ? lock.before : [lock.before];
            if (before.includes(item.key) && !anchored.has(lock)) {
                anchored.add(lock);
                ordered.push(lock);
            }
        }
        ordered.push(item);
    }
    for (const lock of locks) if (!anchored.has(lock)) ordered.push(lock);

    for (const setting of ordered) {
        if (setting.pending || setting.key === 'colour_family') {
            row.appendChild(lockedCell(setting));
            continue;
        }
        // A setting that does not apply to this category is absent, not greyed: luxe is
        // a trousers question and an inert control on the jeans page is just noise.
        if (setting.categories && !setting.categories.includes(category)) continue;
        const disabled = typeof setting.disabledWhen === 'function'
            && setting.disabledWhen(draft.settings);
        const cell = el('div', `cfg-setting-cell${disabled ? ' cfg-disabled' : ''}`);
        cell.title = setting.help;

        if (setting.type === 'bool') {
            const label = el('label', 'cfg-toggle');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = Boolean(draft.settings[setting.key]);
            box.disabled = disabled;
            box.addEventListener('change', () => {
                draft.settings[setting.key] = box.checked;
                rerender();
            });
            label.appendChild(box);
            label.appendChild(el('span', 'cfg-toggle-label', setting.label));
            cell.appendChild(label);
        } else if (setting.type === 'select') {
            cell.appendChild(el('span', 'cfg-field-label', setting.label));
            const select = el('select', 'cfg-input cfg-input-sm');
            for (const opt of setting.options) {
                const o = document.createElement('option');
                o.value = opt.value;
                o.textContent = opt.label;
                select.appendChild(o);
            }
            select.value = draft.settings[setting.key] || setting.fallback;
            select.disabled = disabled;
            select.addEventListener('change', () => {
                draft.settings[setting.key] = select.value;
                rerender();
            });
            cell.appendChild(select);
            if (disabled && setting.dimReason) cell.appendChild(el('span', 'cfg-dim-reason', setting.dimReason));
        } else {
            cell.appendChild(el('span', 'cfg-field-label', setting.label));
            const input = el('input', 'cfg-input cfg-input-sm');
            input.type = 'text';
            input.placeholder = setting.placeholder || 'YYYY-MM-DD';
            input.value = draft.settings[setting.key] || '';
            input.disabled = disabled;
            input.addEventListener('change', () => {
                draft.settings[setting.key] = input.value.trim();
                rerender();
            });
            cell.appendChild(input);
            if (disabled) cell.appendChild(el('span', 'cfg-dim-reason', setting.dimReason || 'needs delivery filter'));
        }
        row.appendChild(cell);
    }
    if (engine === 'IST') {
        // An empty settings box reads as "no settings are on", which is not the same as
        // "this engine takes none".
        row.appendChild(el('span', 'cfg-help',
            'Inter-store transfer takes no run settings: run_ist.py reads its rules from '
            + 'the governed policy only.'));
    }
    zone.appendChild(row);
    return zone;
}

/* ── RPL estimate ─────────────────────────────────────────────────────────── */

// rpl_sim/<cat>.json.gz, written by bottomwear-engine/export_rpl_sim.py every morning and on
// demand. Fetched once per category and kept; the estimate is recomputed from it on every
// change to the form, in the browser, so it is instant.
const simCache = new Map();
const SIM_RETRY_MS = 20000;
const SIM_POLL_MS = 10000;
let simRebuild = null;   // { started, timer, state, cat } while a rebuild is being watched

// A failed or empty fetch is NOT cached for good: it was, and a panel opened before the first
// build said "unavailable" for ever, even after the data landed. It now retries on the next
// render after SIM_RETRY_MS, and a finished rebuild drops the cache and refetches.
function loadSim(cat, rerender, force = false) {
    const hit = simCache.get(cat);
    if (hit && !force && (hit.state !== 'error' || Date.now() - hit.at < SIM_RETRY_MS)) return hit;
    const entry = { state: 'loading', data: hit && hit.data, error: null, at: Date.now() };
    if (entry.data) entry.state = 'ready';   // keep showing the previous data while refetching
    simCache.set(cat, entry);
    fetch(`/api/rpl-sim/${cat}`, { cache: 'no-cache' })
        .then(async (r) => {
            if (!r.ok) throw new Error(r.status === 404 ? 'no estimate data yet' : `HTTP ${r.status}`);
            entry.data = await r.json();
            entry.state = 'ready';
        })
        .catch((err) => {
            entry.at = Date.now();
            if (!entry.data) { entry.state = 'error'; entry.error = err.message; }
        })
        .finally(() => rerender());
    return entry;
}

/** Watch the rebuild workflow; when it succeeds, refetch and re-render on its own. */
function watchRebuild(cat, rerender) {
    if (simRebuild && simRebuild.timer) clearInterval(simRebuild.timer);
    simRebuild = { started: Date.now(), state: 'running', cat, timer: null };
    const tick = async () => {
        let run = null;
        try {
            const r = await fetch('/api/rpl-sim-status', { cache: 'no-store' });
            run = r.ok ? await r.json() : null;
        } catch { run = null; }
        const fresh = run && run.created_at && Date.parse(run.created_at) >= simRebuild.started - 60000;
        if (fresh && run.status === 'completed') {
            clearInterval(simRebuild.timer);
            simRebuild.state = run.conclusion === 'success' ? 'done' : 'failed';
            simRebuild.url = run.html_url;
            if (simRebuild.state === 'done') loadSim(cat, rerender, true);
        }
        rerender();
    };
    simRebuild.timer = setInterval(tick, SIM_POLL_MS);
    tick();
}

function ago(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return '';
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
}

/** The simulator's settings, read off the SAME dispatch body the Run button sends. */
function simSettings() {
    const body = buildDispatchBody({
        category: (currentRecord && currentRecord.category) || 'jeans', snapshotHash: '',
        settings: draft.settings, scope: draft.scope, allocationType: 'RPL', rpl: rplBlock(),
    });
    const rpl = body.rpl || {};
    const held = rpl.max_held;
    return {
        pareto_pct: rpl.pareto_pct ?? null,
        need_days: rpl.need_days ?? null,
        require_full_size: rpl.require_full_size !== false,
        max_held: held === undefined ? 18 : (String(held).toLowerCase() === 'none' ? null : Number(held)),
        excluded_windows: rpl.excluded_windows || [],
        facility_minimum: rpl.facility_minimum !== false,
        facility_minimum_mode: body.config.facility_minimum_mode || 'TOPUP',
        allow_cross_zone: body.config.allow_cross_zone === true,
        exclude_sale_stock: body.config.exclude_sale_stock === true,
        include: body.config.include || {},
        exclude: body.config.exclude || {},
    };
}

let simOpen = false;   // collapsed by default; kept across re-renders until the user closes it

const pct1 = (a, b) => (b ? `${Math.round(a / b * 1000) / 10}%` : '–');

function simTable(head, rows, cls = '') {
    const table = el('table', `cfg-table cfg-sim-table ${cls}`);
    const tr = el('tr');
    head.forEach((h) => tr.appendChild(el('th', null, h)));
    table.appendChild(tr);
    for (const r of rows) {
        const row = el('tr', r.cls || '');
        r.cells.forEach((v) => row.appendChild(el('td', null, v)));
        table.appendChild(row);
    }
    return table;
}

function simBlock(title, ...children) {
    const b = el('div', 'cfg-sim-block');
    b.appendChild(el('div', 'cfg-sim-block-title', title));
    children.forEach((c) => b.appendChild(c));
    return b;
}

function simPanel(cat, rerender) {
    const zone = el('details', 'cfg-zone cfg-zone-sim');
    zone.open = simOpen;
    zone.addEventListener('toggle', () => {
        const was = simOpen;
        simOpen = zone.open;
        if (simOpen && !was) rerender();   // the closed panel only built its header line
    });
    const head = el('summary', 'cfg-sim-summary');
    head.appendChild(el('span', 'cfg-zone-title', 'Simulator'));
    const headline = el('span', 'cfg-sim-headline');
    head.appendChild(headline);
    const watching = simRebuild && simRebuild.cat === cat && simRebuild.state === 'running';
    const refresh = el('button', 'cfg-policy-open', watching
        ? `Rebuilding… ${Math.floor((Date.now() - simRebuild.started) / 1000)}s` : 'Refresh data');
    refresh.type = 'button';
    refresh.disabled = Boolean(watching);
    refresh.title = 'Rebuilds the simulator data from live Snowflake, usually 2-4 minutes (longer when SNITCH_WH '
        + 'is busy). It also rebuilds every 2 hours from 09:00 to 21:00. The numbers update by themselves when done.';
    refresh.addEventListener('click', async (ev) => {
        ev.preventDefault();
        refresh.disabled = true;
        const r = await fetch('/api/trigger-rpl-sim', { method: 'POST' }).catch(() => null);
        if (r && r.status === 204) watchRebuild(cat, rerender);
        else refresh.textContent = 'Could not start';
    });
    head.appendChild(refresh);
    zone.appendChild(head);

    const entry = loadSim(cat, rerender);
    if (entry.state !== 'ready') {
        headline.textContent = entry.state === 'loading' ? 'loading…' : 'no data yet';
        zone.appendChild(el('p', 'cfg-help', entry.state === 'loading' ? 'Loading simulator data…'
            : `Simulator data unavailable: ${entry.error}. It retries by itself; or use Refresh data.`));
        return zone;
    }
    const data = entry.data;
    const settings = simSettings();
    const built = data.built_at || data.as_of;
    const when = built ? new Date(built).toLocaleString('en-IN', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) : 'unknown';
    // Closed: one simulation for the header line. Open: the comparison rows too (6 runs, ~0.5 s).
    if (!zone.open) {
        const r = simulate(data, settings);
        headline.textContent = `${fmtInt(r.stores)} stores · ${fmtInt(r.options)} options · ${fmtInt(r.units)} units`
            + `  ·  data ${built ? ago(built) : 'age unknown'}  ·  click to expand`;
        return zone;
    }
    const rows = compareRules(data, settings);
    const cur = rows[0].result;
    headline.textContent = `${fmtInt(cur.stores)} stores · ${fmtInt(cur.options)} options · ${fmtInt(cur.units)} units`
        + `  ·  data ${built ? ago(built) : 'age unknown'}`;
    zone.appendChild(el('p', 'cfg-outcome cfg-outcome-warn',
        `This is a simulation, not the run. Built from data as of ${when}${built ? ` (${ago(built)})` : ''}; the run `
        + 're-reads live stock and sales, so its numbers may vary. Same engine rules, order, Unicommerce check and '
        + 'Min 15 per building; on test data it was within 1% of the engine.'));
    if (simRebuild && simRebuild.cat === cat && simRebuild.state === 'failed') {
        zone.appendChild(el('p', 'cfg-outcome cfg-outcome-warn', 'The last rebuild failed; showing the previous data.'));
    }
    const unsupported = ['include', 'exclude'].flatMap((side) => Object.keys(settings[side] || {})
        .filter((d) => !['branch_code', 'fit', 'sku_group'].includes(d)).map((d) => `${side} ${d.replace(/_/g, ' ')}`));
    if (unsupported.length) {
        zone.appendChild(el('p', 'cfg-help', `Not applied in the simulator: ${unsupported.join(', ')}. The run applies them.`));
    }

    // 1. Result
    const kpis = el('div', 'cfg-sim-kpis');
    const card = (label, value, sub) => {
        const k = el('div', 'kpi2');
        k.appendChild(el('div', 'kpi2-label', label));
        k.appendChild(el('div', 'kpi2-value', value));
        k.appendChild(el('div', 'kpi2-sub', sub || ''));
        return k;
    };
    kpis.appendChild(card('STORES', fmtInt(cur.stores), `of ${fmtInt(Object.keys(data.stores).length)} in scope`));
    kpis.appendChild(card('OPTIONS', fmtInt(cur.options), 'store × style'));
    kpis.appendChild(card('STYLES', fmtInt(cur.styles), 'distinct'));
    kpis.appendChild(card('UNITS', fmtInt(cur.units), `${fmtInt(cur.candidates)} options in the trigger`));
    kpis.appendChild(card('UNITS / STORE', cur.stores ? fmtInt(Math.round(cur.units / cur.stores)) : '–'));
    kpis.appendChild(card('UNITS / OPTION', cur.options ? (cur.units / cur.options).toFixed(1) : '–'));
    zone.appendChild(simBlock('Result', kpis));

    // 2-3. Size and facility
    const grid = el('div', 'cfg-sim-grid');
    grid.appendChild(simBlock('Units by size', simTable(['Size', 'Units', 'Share'],
        data.sizes.map((s, i) => ({ cells: [s, fmtInt(cur.bySize[i]), pct1(cur.bySize[i], cur.units)] })))));
    const facs = Object.entries(cur.byFacility).sort((a, b) => b[1].units - a[1].units);
    grid.appendChild(simBlock('Units by facility', simTable(['Facility', 'Units', 'Options', 'Stores', 'Share'],
        facs.length ? facs.map(([f, v]) => ({ cells: [f, fmtInt(v.units), fmtInt(v.options), fmtInt(v.stores), pct1(v.units, cur.units)] }))
            : [{ cells: ['–', '0', '0', '0', ''] }])));
    zone.appendChild(grid);

    // 4. Rules
    const ruleLabel = {
        no_pareto: settings.pareto_pct !== null ? `Pareto top ${settings.pareto_pct}%` : 'Pareto (off)',
        no_need: settings.need_days ? `Need ${settings.need_days} days` : 'Need days (off)',
        no_full: settings.require_full_size ? 'Full size after replen' : 'Full size (off)',
        no_min15: settings.facility_minimum ? `Min 15 per facility (${settings.facility_minimum_mode === 'REMOVE' ? 'remove' : 'top up'})` : 'Min 15 (off)',
        none: 'Pareto, need days and full size all off',
    };
    const sign = (d) => (d > 0 ? `−${fmtInt(d)}` : d < 0 ? `+${fmtInt(-d)}` : '0');
    const ruleRows = rows.slice(1).map((row) => {
        const r = row.result;
        return { cls: row.id === 'none' ? 'cfg-sim-total' : '',
                 cells: [ruleLabel[row.id] || row.label, sign(r.options - cur.options), sign(r.units - cur.units),
                         sign(r.stores - cur.stores), `${fmtInt(r.units)} units`] };
    });
    // compareRules 'none' turns off the three eligibility rules; Min 15 is its own row.
    const ruleNote = el('p', 'cfg-help', 'Each row: this run compared with the same run with only that rule off. '
        + '− means the rule removes it, + means the rule adds it (need days can add units above the ratio). '
        + `WMS live-stock check dropped ${fmtInt(cur.wmsDroppedOptions)} options (cannot be switched off). `
        + `Min 15: ${fmtInt(cur.facilityRemovedUnits)} units trimmed, ${fmtInt(cur.facilityToppedUpUnits)} added by top-up.`);
    zone.appendChild(simBlock('What each rule does',
        simTable(['Rule', 'Options', 'Units', 'Stores', 'Run without it'], ruleRows), ruleNote));

    // 5. Estate before replen
    const est = cur.estate;
    if (est) {
        const p = settings.pareto_pct;
        const estRows = [
            { cells: [p !== null ? `In the store's top ${p}% by L30 units` : 'Sold in the last 30 days', fmtInt(est.inTop), pct1(est.inTop, est.options)] },
            { cells: [p !== null ? `Outside the top ${p}%` : '—', fmtInt(est.outTop), pct1(est.outTop, est.options)] },
            { cells: ['No L30 sales', fmtInt(est.noSales), pct1(est.noSales, est.options)] },
            { cls: 'cfg-sim-total', cells: ['Full size (≥3 of S/M/L/XL and ≥4 sizes)', fmtInt(est.full), pct1(est.full, est.options)] },
            { cells: ['Cut size', fmtInt(est.cut), pct1(est.cut, est.options)] },
            { cells: [p !== null ? `Cut and in the top ${p}%` : 'Cut and sold', fmtInt(est.cutInTop), pct1(est.cutInTop, est.cut)] },
        ];
        zone.appendChild(simBlock(`Store estate before replen (${fmtInt(est.options)} store × style with stock, ${fmtInt(est.stores)} stores)`,
            simTable(['', 'Options', 'Share'], estRows)));
    }

    // 6. What happens to the cut options in the trigger
    const o = cur.outcome;
    const trig = cur.candidates;
    zone.appendChild(simBlock(`Cut options in the replen trigger (${fmtInt(trig)}: held 1–${settings.max_held ?? 'any'}, sold at the store, fit need > 0)`,
        simTable(['', 'Options', 'Share'], [
            { cells: ['Could become full size with today\'s warehouse stock (before pareto, if first in queue)', fmtInt(cur.couldFull), pct1(cur.couldFull, trig)] },
            { cls: 'cfg-sim-current', cells: ['Will become full size with these settings', fmtInt(cur.willFull), pct1(cur.willFull, trig)] },
            { cells: ['Replenished', fmtInt(o.sent), pct1(o.sent, trig)] },
            { cells: ['Not sent: outside pareto', fmtInt(o.pareto), pct1(o.pareto, trig)] },
            { cells: ['Not sent: no warehouse stock for a full set', fmtInt(o.no_stock), pct1(o.no_stock, trig)] },
            { cells: ['Not sent: stock taken by a higher-priority store', fmtInt(o.taken), pct1(o.taken, trig)] },
            { cells: ['Not sent: Unicommerce live stock short', fmtInt(o.wms), pct1(o.wms, trig)] },
            { cells: ['Not sent: trimmed by Min 15', fmtInt(o.min15), pct1(o.min15, trig)] },
        ])));

    // 7. Top stores
    const top = [...cur.perStore].sort((a, b) => b[1].units - a[1].units).slice(0, 10);
    if (top.length) {
        zone.appendChild(simBlock('Top 10 stores by units', simTable(['Store', 'Zone', 'Options', 'Units', 'Become full size'],
            top.map(([b, v]) => ({ cells: [`${(data.stores[b] || {}).name || b} (${b})`, (data.stores[b] || {}).zone || '',
                                          fmtInt(v.options), fmtInt(v.units), fmtInt(v.fullGain)] })))));
    }
    return zone;
}

/*
 * A setting that is STATE, not a control.
 *
 * LOCKED and PENDING are not the same state and must not look the same. A padlock says
 * "settled, and not yours to change"; a pending one is something the engine cannot do
 * YET. Reading the second as the first would have an operator believe prepacks were
 * applied to the run -- so a pending entry carries no value text at all: the words
 * "separate step" beside it read as a claim about what this run did.
 */
function lockedCell(locked) {
    const cell = el('div', `cfg-setting-cell ${locked.pending
        ? 'cfg-setting-pending' : 'cfg-setting-locked'}`);
    cell.title = locked.why;
    cell.appendChild(el('span', 'cfg-lock', locked.pending ? '\u25CB' : '\u{1F512}'));
    cell.appendChild(el('span', 'cfg-toggle-label', locked.label));
    const value = locked.key === 'colour_family'
        ? String((currentRecord && currentRecord.family_policy) || 'not published')
        : locked.value;
    if (value) cell.appendChild(el('span', 'cfg-locked-value', value));
    return cell;
}

/* ── what the run covers ──────────────────────────────────────────────────── */

function field(label, help) {
    const row = el('div', 'cfg-field');
    const head = el('div', 'cfg-field-head');
    head.appendChild(el('span', 'cfg-field-label', label));
    if (help) head.appendChild(el('span', 'cfg-help', help));
    row.appendChild(head);
    return row;
}

/**
 * Inter-store transfer: a form for an engine that takes no configuration.
 *
 * CHECKED AGAINST THE ENGINE, not assumed, because the answer was not the expected one:
 *
 *   `run_ist(master, run_id)`  -- bottomwear_ist_engine.py:253. That is the whole
 *   signature. No RunConfig, no spec, no include/exclude, no settings. The category is
 *   not a parameter either: build_universe drops every row whose NEW_CATEGORY is not
 *   JEANS (line 173), so IST is jeans-only by construction.
 *
 * So there is no assortment to narrow and nothing to toggle. The only real run inputs
 * are the DATA SOURCE and the RUN DATE, and this panel collects the second and states
 * the first.
 *
 * WHY THERE IS NO RUN BUTTON HERE, and why adding one would be wrong rather than merely
 * missing:
 *
 *  1. IST's production source is a LIVE Snowflake query (`run_ist.py` default path;
 *     --snapshot is labelled "development only" by its own CLI). Hard rule 1 is
 *     externalbrowser SSO with a Duo approval, which no unattended CI run can answer.
 *     That is phase P9, the one phase of this rehaul that is not done.
 *  2. The fallback -- replaying a frozen snapshot -- is NOT a safe substitute here. IST
 *     emits instructions to MOVE REAL STOCK between real stores. The newest IST snapshot
 *     in this repo is 2026-10-08. A dispatch button would quietly produce transfer
 *     instructions from seven-week-old inventory, which is worse than no button.
 *
 * IST snapshots are also a DIFFERENT STORE from the v2 frozen snapshots: `load_snapshot`
 * hashes `offline_master` alone, while a v2 manifest hashes every table, so pointing IST
 * at a v2 snapshot fails its own integrity check. Verified, not inferred.
 *
 * What the panel does instead is give the operator the exact command, which is how IST
 * is run today.
 */
function istPanel() {
    const wrap = el('div', 'cfg-ist');

    wrap.appendChild(el('p', 'cfg-outcome cfg-outcome-warn',
        'Inter-store transfer takes no run configuration. The engine is run_ist(master, '
        + 'run_id) and nothing else: no fits, no stores, no warehouses, no engine '
        + 'settings. It is jeans only -- the universe drops every non-JEANS row -- so the '
        + 'category above does not apply either. The selectors are hidden rather than '
        + 'shown and ignored.'));

    const dateField = field('Run date', 'labels the run and names the workbook');
    const input = el('input', 'cfg-input cfg-input-sm');
    input.type = 'text';
    input.placeholder = 'YYYY-MM-DD';
    input.value = draft.scope.istRunDate || today();
    input.addEventListener('change', () => {
        draft.scope.istRunDate = input.value.trim();
        renderCommand();
    });
    dateField.appendChild(input);
    wrap.appendChild(dateField);

    const cmdField = field('Run it from the engine folder', 'this is how IST is run today');
    const pre = el('pre', 'cfg-code');
    const copy = el('button', 'cfg-run cfg-copy', 'Copy');
    copy.type = 'button';
    function renderCommand() {
        const date = (draft.scope.istRunDate || today()).trim() || today();
        pre.textContent = `python run_ist.py --run-date ${date}`;
    }
    copy.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(pre.textContent);
            copy.textContent = 'Copied';
            setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
        } catch (e) {
            // Clipboard is permissioned and can simply refuse. Say so rather than
            // leaving a button that looks like it worked.
            copy.textContent = 'Select and copy';
        }
    });
    renderCommand();
    cmdField.appendChild(pre);
    cmdField.appendChild(copy);
    cmdField.appendChild(el('p', 'cfg-help',
        'Queries Snowflake live, one attempt, and answers a Duo push -- which is exactly '
        + 'why it cannot be dispatched from here. Add --freeze-snapshot DIR to keep the '
        + 'source for offline iteration.'));
    wrap.appendChild(cmdField);

    wrap.appendChild(el('p', 'cfg-help',
        'Replaying a snapshot (--snapshot DIR) is development only: IST moves real stock '
        + 'between real stores, and the newest IST snapshot here is 2026-10-08.'));
    return wrap;
}

function today() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * "This is what will actually run" — the answer to: I picked four fits and excluded one
 * of them, so which applies?
 *
 * The engine resolves it `include` then `exclude`, so exclude wins. Saying that in prose
 * would be another grey sentence to read and believe; the resolved list is the answer.
 */
function netLine(include, exclude, vocabulary, noun) {
    const { net, overlap, narrowed } = resolveNet(include, exclude, vocabulary);
    const line = el('p', 'cfg-net');

    if (overlap.length) {
        // Almost always a mistake, so it is stated as a consequence, not a note.
        line.classList.add('cfg-net-clash');
        line.appendChild(el('span', 'cfg-net-count', `${net.length} ${noun} will run`));
        line.appendChild(el('span', null,
            ` — ${overlap.join(', ')} ${overlap.length === 1 ? 'is' : 'are'} in both lists, `
            + 'and exclude wins'));
        return line;
    }
    if (!narrowed && !exclude.length) {
        line.appendChild(el('span', 'cfg-net-count', `all ${vocabulary.length} ${noun}`));
        return line;
    }
    line.appendChild(el('span', 'cfg-net-count', `${net.length} ${noun} will run`));
    if (net.length && net.length <= 8) {
        line.appendChild(el('span', 'cfg-net-list', ` · ${net.join(', ')}`));
    }
    return line;
}


/**
 * What the window selection will actually do, in the chosen engine's own terms.
 *
 * The two engines take opposite vocabularies for one idea -- FRESH an allowlist,
 * RPL a denylist -- and `windowSelection()` converts between them. That conversion is
 * invisible, so this line states the result rather than leaving the operator to trust it.
 */
function windowNote(selected, engine) {
    const { include, exclude } = windowSelection(selected, engine);
    const line = el('p', 'cfg-net');
    if (!include.length) {
        line.appendChild(el('span', 'cfg-net-count', `all ${SIZE_WINDOW_KEYS.length} windows`));
        line.appendChild(el('span', 'cfg-net-list', ' · nothing narrowed'));
        return line;
    }
    line.appendChild(el('span', 'cfg-net-count', `${include.length} window${include.length === 1 ? '' : 's'} will run`));
    line.appendChild(el('span', 'cfg-net-list',
        engine === 'RPL' ? ` · skipping ${exclude.join(', ')}`
            : ` · ${include.join(', ')}`));
    return line;
}

function selectorZone(dimensions, rerender, state, cat, store) {
    const zone = el('section', 'cfg-zone cfg-zone-scope');
    zone.appendChild(el('h3', 'cfg-zone-title', 'What this run covers'));

    // --- category + type, one row ------------------------------------------
    // The category lives HERE now, not only on the chrome toggle. This is one page for
    // both categories: the run you are configuring has a category, and that is a field
    // of the run, not a view you switched to. It writes the same state the chrome reads,
    // so the two can never disagree.
    const topRow = el('div', 'cfg-row cfg-row-2');

    const istOnly = draft.scope.type === 'IST';
    const catField = field('Category', istOnly
        ? 'IST is jeans only -- the engine drops every non-JEANS row'
        : 'which book this run allocates');
    if (istOnly) {
        // Offering a trousers choice the engine discards is the same failure as showing
        // a setting it ignores: the page would be stating something untrue about the run.
        const locked = el('div', 'cfg-setting-cell cfg-setting-locked');
        locked.appendChild(el('span', 'cfg-lock', '\u{1F512}'));
        locked.appendChild(el('span', 'cfg-locked-value', 'Jeans'));
        catField.appendChild(locked);
    } else catField.appendChild(segmented({
        name: 'Category',
        options: [{ value: 'jeans', label: 'Jeans' }, { value: 'trousers', label: 'Trousers' }],
        value: cat,
        onChange: async (value) => {
            if (value === cat) return;
            // Clearing the run and stopping there leaves the page on "Select a run",
            // because only boot resolves `latest`. Switching category here is a field
            // edit, not a navigation, so it resolves the new category's latest itself
            // and lands on a usable page.
            let run = '';
            try { run = await store.latestRunId(value); } catch { run = ''; }
            state.patch({ cat: value, run, vs: '', delta: '' });
        },
    }));
    topRow.appendChild(catField);

    // The chosen engine's entry point moves ONTO the label line, where the word "which
    // engine runs" used to sit saying less. A paragraph under the control cost a line of
    // its own to repeat what the button's tooltip already says in full.
    const chosenType = ALLOCATION_TYPES.find((t) => t.value === draft.scope.type);
    const typeField = field('Allocation type', chosenType ? chosenType.short : 'which engine runs');
    typeField.appendChild(segmented({
        name: 'Allocation type',
        options: ALLOCATION_TYPES,
        value: draft.scope.type,
        onChange: (value) => { draft.scope.type = value; rerender(); },
    }));
    topRow.appendChild(typeField);
    zone.appendChild(topRow);

    if (draft.scope.type === 'IST') {
        zone.appendChild(istPanel());
        return zone;
    }

    // --- stores -------------------------------------------------------------
    const storeField = field('Stores', '');
    storeField.appendChild(segmented({
        name: 'Store selection',
        options: STORE_MODES,
        value: draft.scope.storeMode,
        onChange: (value) => {
            // Switching HOW you pick clears WHAT was picked: those values belong to the
            // previous dimension and mean nothing against the new one.
            draft.scope.storeMode = value;
            draft.scope.stores = [];
            rerender();
        },
    }));
    const mode = STORE_MODES.find((m) => m.value === draft.scope.storeMode);
    if (mode && mode.value === 'paste') {
        storeField.appendChild(pasteList({
            values: draft.scope.stores,
            vocabulary: dimensions.branch_code || null,
            label: 'branch codes',
            placeholder: 'paste branch codes, one per line or comma separated',
            onChange: (values) => { draft.scope.stores = values; rerender(); },
        }));
    } else if (mode && mode.dim) {
        storeField.appendChild(searchMultiSelect({
            vocabulary: dimensions[mode.dim] || [],
            selected: draft.scope.stores,
            emptyLabel: 'All stores',
            placeholder: `search ${mode.label.replace(/^By /, '')}`,
            onChange: (values) => { draft.scope.stores = values; rerender(); },
        }));
    }
    zone.appendChild(storeField);

    // --- fits + warehouses + size windows, three across ---------------------
    // Three short pickers of the same kind: pick from a short governed vocabulary,
    // empty means all. They read together and they fit together.
    const pairRow = el('div', 'cfg-row cfg-row-3');

    const fitField = field('Fits', '');
    fitField.appendChild(searchMultiSelect({
        vocabulary: dimensions.fit || [],
        selected: draft.scope.fits,
        emptyLabel: 'All fits',
        placeholder: 'search fits',
        conflicts: draft.scope.excludeFits,
        onChange: (values) => { draft.scope.fits = values; rerender(); },
    }));
    fitField.appendChild(netLine(draft.scope.fits, draft.scope.excludeFits, dimensions.fit || [], 'fits'));
    pairRow.appendChild(fitField);

    const whField = field('Warehouses', '');
    const whVocab = dimensions.facility || dimensions.warehouse || [];
    whField.appendChild(searchMultiSelect({
        vocabulary: whVocab,
        selected: draft.scope.warehouses,
        emptyLabel: 'All warehouses',
        placeholder: 'search warehouses',
        onChange: (values) => { draft.scope.warehouses = values; rerender(); },
    }));
    whField.appendChild(netLine(draft.scope.warehouses, [], whVocab, 'warehouses'));
    pairRow.appendChild(whField);

    // --- size windows -------------------------------------------------------
    // Third in this row, beside warehouses, because it is the same KIND of question --
    // "which of a short, fixed, governed vocabulary does this run use?" -- and it is
    // picked the same way. Kanishk asked for it here rather than among the engine
    // settings, and that is right: a window is part of what the run COVERS, not a flag
    // that changes how it behaves.
    //
    // Six values, so searchMultiSelect renders no search box: seven chips on one line.
    const winField = field('Size windows', 'tried in this order');
    winField.appendChild(searchMultiSelect({
        vocabulary: SIZE_WINDOW_KEYS,
        selected: draft.scope.windows,
        emptyLabel: 'All 6',
        placeholder: 'search windows',
        onChange: (values) => { draft.scope.windows = values; rerender(); },
    }));
    winField.appendChild(windowNote(draft.scope.windows, engineOf()));
    pairRow.appendChild(winField);
    zone.appendChild(pairRow);

    // --- skus ---------------------------------------------------------------
    // Full width and SHORT. It was a third of the second row with a three-row paste box
    // sized for a list nobody has pasted yet; the window picker needed that slot, and a
    // paste box is the one control that loses nothing by being wide and shallow.
    const skuField = field('SKUs', 'all eligible SKUs unless you paste a list');
    skuField.classList.add('cfg-field-wide', 'cfg-field-flat');
    skuField.appendChild(pasteList({
        values: draft.scope.skus,
        vocabulary: null,
        label: 'sku groups',
        placeholder: 'paste SKU groups to allocate ONLY these',
        onChange: (values) => { draft.scope.skus = values; rerender(); },
    }));
    zone.appendChild(skuField);

    return zone;
}

/** Exclusions, three across, beside the selectors they mirror. */
function exclusionBlock(dimensions, rerender) {
    const wrap = el('section', 'cfg-zone cfg-zone-exclude cfg-exclusions');
    const head = el('div', 'cfg-field-head');
    head.appendChild(el('h4', 'cfg-sub', 'Leave out of this run'));
    head.appendChild(el('span', 'cfg-help', 'this run only — never saved as policy'));
    wrap.appendChild(head);

    const row = el('div', 'cfg-row cfg-row-exclude');

    const storeEx = field('Stores', '');
    storeEx.appendChild(pasteList({
        values: draft.scope.excludeStores,
        vocabulary: dimensions.branch_code || null,
        label: 'excluded branch codes',
        placeholder: 'paste branch codes',
        onChange: (values) => { draft.scope.excludeStores = values; rerender(); },
    }));
    row.appendChild(storeEx);


    // The list Kanishk currently uploads by hand before a run.
    const skuEx = field('SKUs', 'your exclusion list');
    skuEx.appendChild(pasteList({
        values: draft.scope.excludeSkus,
        vocabulary: null,
        label: 'excluded sku groups',
        placeholder: 'paste the SKU exclusion list',
        onChange: (values) => { draft.scope.excludeSkus = values; rerender(); },
    }));
    row.appendChild(skuEx);

    const fitEx = field('Fits', '');
    fitEx.appendChild(searchMultiSelect({
        vocabulary: dimensions.fit || [],
        selected: draft.scope.excludeFits,
        emptyLabel: 'None',
        placeholder: 'search fits',
        conflicts: draft.scope.fits,
        onChange: (values) => { draft.scope.excludeFits = values; rerender(); },
    }));
    row.appendChild(fitEx);

    wrap.appendChild(row);
    return wrap;
}

/* The narrowing builder was removed on 2026-11-26. It was a generic
   side / dimension / value row that predated the selectors above and did the same job
   worse: three dropdowns and a text box to express what "Stores: by cluster" now
   expresses directly. Keeping both meant two ways to set the same thing, which is how
   an operator sets one and forgets the other. `draft.rules` went with it. */

function lockedZoneBody(rules) {
    const zone = el('div', 'cfg-policy-body');

    for (const group of policyGroups(rules)) {
        zone.appendChild(el('h4', 'cfg-sub', group.title));
        zone.appendChild(el('p', 'cfg-zone-note', group.note));
        const table = el('table', 'cfg-table');
        for (const row of group.rows) {
            const tr = el('tr', row.muted ? 'cfg-row-muted' : null);
            tr.appendChild(el('td', 'cfg-key', row.key));
            tr.appendChild(el('td', 'cfg-val-cell', row.value));
            table.appendChild(tr);
        }
        zone.appendChild(table);
    }

    const ladder = depthLadder(rules);
    if (ladder.length) {
        zone.appendChild(el('h4', 'cfg-sub', 'Depth ladder'));
        zone.appendChild(el('p', 'cfg-zone-note', 'One step only. Never chained.'));
        zone.appendChild(el('p', 'cfg-ladder', ladder.join('  →  ')));
    }
    return zone;
}

/* ── the policy drawer ────────────────────────────────────────────────────── */

function openPolicyDrawer(rules, record) {
    const existing = document.querySelector('.cfg-drawer');
    if (existing) existing.remove();

    const scrim = el('div', 'cfg-drawer');
    const panel = el('aside', 'cfg-drawer-panel');

    const head = el('div', 'cfg-drawer-head');
    const title = el('h3', 'cfg-zone-title');
    title.appendChild(el('span', 'cfg-lock', '\u{1F512}'));
    title.appendChild(el('span', null, ' Policy and constants'));
    head.appendChild(title);
    const close = el('button', 'cfg-drawer-close', '\u00d7');
    close.type = 'button';
    close.title = 'close';
    close.addEventListener('click', () => scrim.remove());
    head.appendChild(close);
    panel.appendChild(head);

    panel.appendChild(el('p', 'cfg-zone-note',
        'Policy, not a run setting. Changing these makes past runs irreproducible from '
        + 'their metadata.'));

    // Colour family moved here from the settings row. It is a three-state ladder set per
    // category, so it belongs with the other things you can read but not choose.
    const family = el('div', 'cfg-policy-first');
    family.appendChild(el('h4', 'cfg-sub', 'Colour family rule'));
    family.appendChild(el('p', 'cfg-locked-value',
        String((record && record.family_policy) || 'not published')));
    family.appendChild(el('p', 'cfg-help',
        'OFF, AUDIT or PREFER, per category. Locked by the trousers V2 decisions of '
        + '2026-09-28.'));
    panel.appendChild(family);

    if (!rules.length) {
        panel.appendChild(el('p', 'cfg-empty', 'This run published no governed rules.'));
    } else {
        panel.appendChild(lockedZoneBody(rules));
    }

    scrim.appendChild(panel);
    scrim.addEventListener('click', (event) => { if (event.target === scrim) scrim.remove(); });
    document.addEventListener('keydown', function onEsc(event) {
        if (event.key === 'Escape') { scrim.remove(); document.removeEventListener('keydown', onEsc); }
    });
    document.body.appendChild(scrim);
    close.focus();
}

/* ── what this run will actually do ───────────────────────────────────────── */

/**
 * Replaces two sections Kanishk could not read: "Exclusions, by how long they last" and
 * "Pre-flight — what changed".
 *
 * The first was abstract: three lanes labelled by LIFETIME, which is the right idea and
 * the wrong words. An operator does not think "run-scoped versus engine constant"; they
 * think "what am I leaving out, and did I do that or is it always like this?"
 *
 * The second compared THE SELECTED RUN to the run before it — two things that already
 * happened. On a page for configuring a NEW run, that is a history lesson. It now
 * compares what YOU have set up against the last run, which is the question actually
 * worth asking before you press Run.
 */
function renderSummary(root, rules, previous) {
    const section = root.querySelector('.cfg-summary');
    section.textContent = '';
    section.appendChild(el('h3', 'cfg-zone-title', 'Before you run'));

    const row = el('div', 'cfg-row cfg-row-2');
    row.appendChild(leavingOutPanel(rules));
    row.appendChild(changesPanel(previous));
    section.appendChild(row);
}

/** Plain language: what is left out, and who decided. */
function leavingOutPanel(rules) {
    const panel = el('div', 'cfg-panel');
    panel.appendChild(el('h4', 'cfg-sub', 'What this run leaves out'));

    // IST has no scopes to leave anything out OF. Listing branch-code and fit lanes here
    // would describe narrowing that the engine never applies -- the lanes are real for
    // the other two engines and meaningless for this one.
    if (engineOf() === 'IST') {
        panel.appendChild(el('p', 'cfg-empty',
            'Nothing. IST takes no selectors, so there is no narrowing to report. Its '
            + 'universe is fixed: jeans, in cities with more than one store.'));
        return panel;
    }

    const lanes = exclusionLanes(syntheticConfig(), rules);
    const list = el('ul', 'cfg-leaveout');

    const yours = lanes.find((l) => l.id === 'run_scoped');
    const yourItems = (yours && yours.items) || [];
    const yourRow = el('li', 'cfg-leaveout-row cfg-leaveout-yours');
    if (yourItems.length) {
        yourRow.appendChild(el('span', 'cfg-leaveout-what',
            yourItems.map((i) => `${i.count} ${i.dim.replace(/_/g, ' ')}${i.count === 1 ? '' : 's'}`
                + `${i.side === 'include' ? ' kept' : ' dropped'}`).join(', ')));
        yourRow.appendChild(el('span', 'cfg-leaveout-who',
            'you chose this, for this run only'));
    } else {
        yourRow.appendChild(el('span', 'cfg-leaveout-what', 'Nothing — the whole book'));
        yourRow.appendChild(el('span', 'cfg-leaveout-who', 'you have not narrowed anything'));
    }
    list.appendChild(yourRow);

    for (const lane of lanes) {
        if (lane.id === 'run_scoped' || !lane.items.length) continue;
        const item = lane.items[0];
        const li = el('li', 'cfg-leaveout-row');
        li.appendChild(el('span', 'cfg-leaveout-what',
            `${item.count} ${item.dim.replace(/_/g, ' ')}${item.count === 1 ? '' : 's'} always out`));
        li.appendChild(el('span', 'cfg-leaveout-who', lane.id === 'hardcoded'
            ? 'closed or A+B stores — built into the engine'
            : 'on business hold — policy, not this run'));
        if (item.values) li.title = item.values.join(', ');
        list.appendChild(li);
    }
    panel.appendChild(list);
    return panel;
}

/** What YOUR setup changes against the run that last happened. */
function changesPanel(previous) {
    const panel = el('div', 'cfg-panel');
    panel.appendChild(el('h4', 'cfg-sub', 'Different from the last run'));

    if (!previous) {
        panel.appendChild(el('p', 'cfg-empty', 'No earlier run in this category to compare with.'));
        return panel;
    }
    const when = String(previous.as_of_ts || '').slice(0, 16).replace('T', ' ');

    // The draft, in the same shape a stored config has, so one comparison serves both.
    const body = buildDispatchBody({
        category: (currentRecord && currentRecord.category) || 'jeans',
        snapshotHash: '',
        settings: draft.settings,
        scope: draft.scope,
        allocationType: engineOf(),
        rpl: rplBlock(),
    });
    // `category` is a top-level dispatch input, not a config key, so it has to be put
    // back for the comparison -- otherwise it reads as "changed to nothing".
    const mine = { ...body.config, category: String(body.category || '').toUpperCase() };

    // A key the DRAFT has no opinion on is not a difference. priority_method and
    // exclude_sale_stock are no longer offered as controls, so the run will use the
    // engine's own value -- reporting them as "FIT_NEED -> nothing" says the opposite of
    // what will happen. Filters are exempt: 0 picked genuinely means all.
    const rows = configDiff(mine, previous.config || {})
        .filter((row) => row.isFilter || (row.to !== null && row.to !== undefined));
    if (!rows.length) {
        panel.appendChild(el('p', 'cfg-identical', `Identical to the run of ${when}.`));
        return panel;
    }

    panel.appendChild(el('p', 'cfg-help', `against ${when}`));
    const table = el('table', 'cfg-table cfg-diff');
    for (const row of rows) {
        const tr = el('tr');
        tr.appendChild(el('td', 'cfg-key', row.key.replace(/_/g, ' ').replace('.', ' · ')));
        tr.appendChild(el('td', 'cfg-val-cell', fmtDiff(row.from, row.isFilter)));
        tr.appendChild(el('td', 'cfg-val-cell cfg-to', fmtDiff(row.to, row.isFilter)));
        table.appendChild(tr);
    }
    panel.appendChild(table);
    return panel;
}

function fmtDiff(value, isFilter) {
    if (isFilter) return value === 0 ? 'all' : `${fmtInt(value)} picked`;
    if (value === null || value === undefined || value === '') return MISSING;
    if (typeof value === 'boolean') return value ? 'on' : 'off';
    return String(value);
}

/* ── dispatch ─────────────────────────────────────────────────────────────── */

function ensureRunner(rerender) {
    // The newest rerender, not the one from the first run: that closure holds the run and
    // category the tab was showing back then.
    latestRerender = rerender;
    if (runner) return runner;
    runner = new Runner({
        onUpdate: (state) => {
            runState = state;
            // Re-render only the two things a poll can change, not the whole tab: a
            // full re-render every 4 s would blow away a half-typed value in the builder.
            if (host) renderDispatch(host, latestRerender);
            // Always, even off-tab: the nav dot and app.js (which picks up the finished
            // run) listen for it.
            document.dispatchEvent(new CustomEvent('v2:runstate', { detail: state }));
        },
    });
    return runner;
}

function renderDispatch(root, rerender) {
    const section = root.querySelector('.cfg-dispatch');
    if (!section) return;
    section.textContent = '';
    section.appendChild(el('h3', 'cfg-zone-title', 'Validate and run'));

    const record = currentRecord;
    const snapshotHash = record && record.snapshot_hash;
    const category = (record && record.category) || 'jeans';

    const row = el('div', 'cfg-dispatch-row');
    const runButton = el('button', 'cfg-run cfg-run-primary', 'Run allocation');
    runButton.type = 'button';
    // THE BUTTON NO LONGER BORROWS A SNAPSHOT FROM A PAST RUN (P9, 2026-12-07).
    //
    // It used to be disabled unless the selected run record carried a snapshot_hash,
    // because SNAPSHOT mode was the only thing CI could do -- and the hash it dispatched
    // with was whatever the run you happened to be LOOKING at had used. So the freshest
    // data on the machine was unreachable, and the button silently ran against whatever
    // was lying around. A run now extracts its own data, so there is nothing to borrow.
    //
    // IST is still deliberately not dispatchable, and for an unrelated reason: it moves
    // real stock between real stores through run_ist.py, which takes a different request
    // shape entirely. See istPanel().
    const engine = engineOf();
    const istNotWired = engine === 'IST';
    const blocked = runState.active || istNotWired;
    runButton.textContent = { RPL: 'Run replenishment', IST: 'Run IST' }[engine]
        || 'Run allocation';
    runButton.disabled = blocked;
    if (!istNotWired) {
        runButton.addEventListener('click', () => openConfirm(root, category, snapshotHash, rerender));
    }
    row.appendChild(runButton);
    if (istNotWired) {
        row.appendChild(el('span', 'cfg-dim-reason',
            'IST runs live against Snowflake and needs a Duo approval, which CI cannot '
            + 'answer. The command is above.'));
    }

    if (runState.active) {
        const stop = el('button', 'cfg-run', 'Stop watching');
        stop.type = 'button';
        // Stops the POLLING, not the run. Said plainly on the button's title, because
        // "stop" next to a running job reads as "cancel" otherwise.
        stop.title = 'Stops following the run. The allocation keeps going.';
        stop.addEventListener('click', () => {
            runner.stop();
            runState = { ...runState, active: false };
            renderDispatch(root, rerender);
        });
        row.appendChild(stop);
    }
    section.appendChild(row);

    renderOutcome(section, runState.outcome);
    if (runState.phase || runState.active) renderProgress(section, runState);
    renderOutputs(section, runState,
        { record: currentRecord, store: currentStore, rerender });
}

/**
 * The run's output: open it, download its files, save it (and hold its stock).
 *
 * 2026-12-14. This used to say "Operational files were withheld" on a blocked run and
 * offer no files at all on an RPL run, because the engine's files stayed on the runner.
 * export_run_files.py now uploads them for every run -- FRESH and RPL, PASS or blocked --
 * so every case gets the same download buttons. A blocked run says WHICH gate failed,
 * because that is what decides whether to dispatch from it.
 */
function renderOutputs(section, state, ctx = null) {
    //  1. A run just finished HERE: `state.runId` is set, and this is its output.
    //  2. Nothing has been dispatched in this view: offer the last published run, said
    //     plainly so it is not mistaken for the run the form will fire.
    const justRan = Boolean(state.runId) && state.phase === 'done';
    const record = ctx && ctx.record;
    if (state.active) {
        // A run is in progress. Offering the last published run's buttons here is how a
        // Save or Download "for the new run" silently produced the old one.
        const wait = el('div', 'cfg-outputs');
        wait.appendChild(el('h4', 'cfg-sub', 'Run output'));
        wait.appendChild(el('p', 'cfg-help', 'Save and download appear here when this run finishes.'));
        section.appendChild(wait);
        return;
    }
    const runId = justRan ? state.runId : (record && record.run_id);
    if (!runId) return;
    const cat = justRan ? (state.category || 'jeans') : (record && record.category) || 'jeans';
    const runStatus = justRan ? state.runStatus : (record && record.run_status);
    const isRpl = String(runId).startsWith('RPL-');

    const wrap = el('div', 'cfg-outputs');
    wrap.appendChild(el('h4', 'cfg-sub', justRan ? 'Run output' : 'Last published run'));
    wrap.appendChild(el('p', 'cfg-help', justRan
        ? `${runId}${isRpl ? ' (replenishment)' : ''}`
        : `${runId} — the most recent published run in this category. It is NOT the run `
          + 'the form above will fire; it is here so its output can be saved and downloaded.'));

    const blocked = runStatus && runStatus !== 'PASS';
    if (blocked) {
        const failed = (record && record.run_id === runId && record.gates && record.gates.failed_checks) || [];
        wrap.appendChild(el('p', 'cfg-outcome cfg-outcome-warn',
            `This run finished as ${runStatus}`
            + (failed.length ? ` (failed: ${failed.join(', ')})` : '')
            + '. Its files can still be downloaded and saved; check the failed gate before dispatching.'));
    }

    // RPL runs have no browsable payloads, so there is nothing to open on those tabs.
    if (!isRpl) {
        const links = el('div', 'cfg-output-links');
        const open = document.createElement('a');
        open.className = 'cfg-output-link';
        open.href = '#/run?cat=' + encodeURIComponent(cat) + '&run=' + encodeURIComponent(runId);
        open.textContent = 'View results';
        open.title = 'Allocation Results: fill, stores, options and unfilled reasons for this run';
        const pick = document.createElement('a');
        pick.className = 'cfg-output-link';
        pick.href = '#/dispatch?cat=' + encodeURIComponent(cat) + '&run=' + encodeURIComponent(runId);
        pick.textContent = 'View pick list';
        pick.title = 'Warehouse Dispatch: what each facility picks for each store';
        links.append(open, pick);
        wrap.appendChild(links);
    }

    wrap.appendChild(saveOutputRow(cat, runId, blocked, ctx));
    section.appendChild(wrap);
}

/**
 * Save + download. (Kanishk, 2026-12-02; reworked 2026-12-14.)
 *
 *   Save output     registers the run in Saved allocations AND holds its stock: the next
 *                   run subtracts these units until 10:00 IST tomorrow (topwear's
 *                   "inventory blocked" rule). Release stock gives them back early.
 *   Download ...    the run's uploaded files: detailed allocation, WMS upload, SKU x
 *                   facility mapping, unfilled need.
 */
function saveOutputRow(cat, runId, blocked, ctx) {
    const box = el('div', 'cfg-save');
    const primary = el('div', 'cfg-save-row');
    const secondary = el('div', 'cfg-save-row cfg-save-secondary');
    const status = el('p', 'cfg-save-status');
    const soPanel = el('div', 'cfg-so-filter');
    soPanel.hidden = true;

    const say = (text, tone) => {
        status.textContent = text;
        status.className = `cfg-save-status${tone ? ` cfg-outcome-${tone}` : ''}`;
    };
    const button = (label, cls, title) => {
        const b = el('button', cls, label);
        b.type = 'button';
        b.title = title;
        return b;
    };
    const detailedSpec = EXPORT_FILES.find((f) => f.file === 'allocation_detailed.csv');

    // Primary: the two files an operator actually sends (2026-12-15).
    const csvBtn = button('\u2B07 Download detailed CSV', 'cfg-run cfg-run-primary', detailedSpec.title);
    const soBtn = button('\u2B07 Download SO', 'cfg-run cfg-run-primary', SO_FILE.title);
    const soFilterBtn = button('Filter SO\u2026', 'cfg-run cfg-run-ghost',
        'Choose which passes and candidate classes go into the SO file. Item codes are renumbered so they stay continuous.');

    // Secondary: save + hold, other downloads.
    const saveBtn = button('Save output', 'cfg-run', 'Add to Saved allocations (kept 30 days). Holds the stock if "Hold stock" is ticked.');
    const holdLabel = el('label', 'cfg-toggle cfg-hold');
    holdLabel.title = 'ON by default. The next run subtracts these units until 10:00 IST tomorrow. Release gives them back early.';
    const holdBox = document.createElement('input');
    holdBox.type = 'checkbox';
    holdBox.checked = true;
    holdLabel.append(holdBox, el('span', 'cfg-toggle-label', 'Hold stock'));
    const releaseBtn = button('Release stock', 'cfg-run cfg-run-warn', 'Give the held units back so the next run can allocate them.');
    releaseBtn.hidden = true;

    const menu = document.createElement('details');
    menu.className = 'cfg-menu';
    const summary = document.createElement('summary');
    summary.className = 'cfg-run';
    summary.textContent = 'Other downloads \u25BE';
    summary.title = 'WMS upload, SKU x facility mapping, unfilled need';
    const list = el('div', 'cfg-menu-list');
    menu.append(summary, list);

    const showSaved = (rec) => {
        saveBtn.disabled = true;
        saveBtn.textContent = '\u2713 Saved';
        holdLabel.hidden = true;
        releaseBtn.hidden = !blockActive(rec && rec.block);
        const hold = rec && blockText(rec.block);
        say(`Saved on ${String((rec && rec.saved_at) || '').slice(0, 16).replace('T', ' ')}.`
            + (hold ? ` ${hold}.` : ''), 'ok');
    };

    if (savedLookup.key === `${cat}/${runId}`) {
        if (savedLookup.saved) showSaved(savedLookup.record);
    } else if (ctx && ctx.rerender) {
        savedLookup = { key: `${cat}/${runId}`, saved: false, at: null, record: null, pending: true };
        lookupSavedRun(cat, runId).then((result) => {
            if (!result || savedLookup.key !== `${cat}/${runId}`) return;
            savedLookup = { key: `${cat}/${runId}`, saved: result.saved, record: result.record,
                            at: result.record && result.record.saved_at, pending: false };
            if (result.saved) ctx.rerender();
        });
    }

    saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        say('Saving\u2026');
        const sameRun = ctx && ctx.record && ctx.record.run_id === runId ? ctx.record : null;
        const outcome = await saveRun(buildSaveBody({ category: cat, runId, record: sameRun, hold: holdBox.checked }));
        if (outcome.kind === 'saved' || outcome.kind === 'already') {
            savedLookup = { key: `${cat}/${runId}`, saved: true, record: outcome.record,
                            at: outcome.record && outcome.record.saved_at, pending: false };
            showSaved(outcome.record);
            if (outcome.kind === 'saved') say(outcome.message, 'ok');
            document.dispatchEvent(new CustomEvent('v2:saved', { detail: { category: cat, run_id: runId } }));
        } else {
            saveBtn.disabled = false;
            say(outcome.message + (outcome.reasons ? ` ${outcome.reasons.join('; ')}` : ''), 'warn');
        }
    });

    releaseBtn.addEventListener('click', async () => {
        releaseBtn.disabled = true;
        const result = await releaseSavedRun(cat, runId);
        releaseBtn.disabled = false;
        if (result.ok) {
            savedLookup = { ...savedLookup, record: result.record };
            releaseBtn.hidden = true;
        }
        say(result.message, result.ok ? 'ok' : 'warn');
    });

    const downloadFile = async (btn, spec) => {
        btn.disabled = true;
        say('Downloading\u2026');
        let result = await downloadExport(cat, runId, spec.file);
        // A fresh run from before 14 Dec has no uploaded files, but its options payload
        // is still in R2: build the allocation CSV from that. Never for RPL (no payload).
        if (!result.ok && result.missing && spec.file === 'allocation_detailed.csv'
            && !String(runId).startsWith('RPL-') && ctx && ctx.store) {
            try {
                const options = await ctx.store.payload(cat, runId, 'options');
                let stores = null;
                try { stores = await ctx.store.payload(cat, runId, 'stores'); } catch { stores = null; }
                downloadText(csvFilename(cat, runId), allocationCsv(options, stores));
                result = { ok: true, message: `${options.rowCount} allocated lines downloaded (older run: built from its published payload).` };
            } catch (err) {
                result = { ok: false, message: `${result.message} (${err.message})` };
            }
        }
        say(result.message, result.ok ? 'ok' : 'warn');
        btn.disabled = false;
    };

    csvBtn.addEventListener('click', () => downloadFile(csvBtn, detailedSpec));
    soBtn.addEventListener('click', () => downloadFile(soBtn, SO_FILE));
    for (const spec of EXPORT_FILES) {
        if (spec.file === detailedSpec.file) continue;
        const item = button(spec.label, 'cfg-menu-item', spec.title);
        item.addEventListener('click', () => { menu.open = false; downloadFile(item, spec); });
        list.appendChild(item);
    }

    soFilterBtn.addEventListener('click', async () => {
        if (!soPanel.hidden) { soPanel.hidden = true; return; }
        soPanel.hidden = false;
        soPanel.textContent = 'Loading SO lines\u2026';
        let rows;
        try {
            const r = await fetch(exportUrl(cat, runId, SO_TAGGED_FILE));
            if (!r.ok) throw new Error(r.status === 404
                ? 'this run has no tagged SO file (runs from 15 Dec 2026 on have one) \u2014 re-run to filter'
                : `HTTP ${r.status}`);
            rows = parseCsv(await r.text());
        } catch (err) {
            soPanel.textContent = `Cannot filter: ${err.message}.`;
            return;
        }
        renderSoFilter(soPanel, rows, cat, runId, say);
    });

    const toList = el('a', 'cfg-saved-link cfg-saved-inline', 'Saved allocations \u2192');
    toList.href = '#/saved';

    primary.append(csvBtn, soBtn, soFilterBtn, menu);
    secondary.append(saveBtn, holdLabel, releaseBtn, toList);
    box.append(primary, soPanel, secondary, status);
    return box;
}

/** Pass / class checkboxes, live counts, and the filtered download. */
function renderSoFilter(panel, rows, cat, runId, say) {
    panel.textContent = '';
    const tags = soTagSummary(rows);
    const chosen = { passes: new Set(tags.passes.map((t) => t.value)),
                     classes: new Set(tags.classes.map((t) => t.value)) };
    const count = el('p', 'cfg-help');
    const refresh = () => {
        const r = filterSo(rows, { passes: [...chosen.passes], classes: [...chosen.classes] });
        count.textContent = `${r.orders} SOs \u00B7 ${r.lines} lines \u00B7 ${r.units.toLocaleString('en-IN')} units`
            + (r.droppedOrders ? ` \u00B7 ${r.droppedOrders} SOs fall under 15 units and are left out` : '');
        return r;
    };
    const group = (title, help, items, set, legend) => {
        const g = el('fieldset', 'cfg-so-group');
        const lg = el('legend', null, title);
        lg.title = help;
        g.appendChild(lg);
        for (const t of items) {
            const label = el('label', 'cfg-chip');
            label.title = (legend && legend[t.value]) || t.value;
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.checked = true;
            box.addEventListener('change', () => {
                if (box.checked) set.add(t.value); else set.delete(t.value);
                refresh();
            });
            label.append(box, el('span', null, `${t.value} `), el('span', 'cfg-chip-n', t.units.toLocaleString('en-IN')));
            g.appendChild(label);
        }
        return g;
    };
    panel.appendChild(group('Pass', 'The allocation pass that placed the line. Hover a pass for what it means.',
        tags.passes, chosen.passes, PASS_LEGEND));
    panel.appendChild(group('Candidate class', 'Warehouse ALLOCATION_STATUS of the option (RPL for replenishment, PREPACK for pack codes).',
        tags.classes, chosen.classes, null));
    const go = el('button', 'cfg-run cfg-run-primary', '\u2B07 Download filtered SO');
    go.type = 'button';
    go.title = 'Only the ticked lines. "Sale Order Item Code*" is renumbered 1..n within each SO.';
    go.addEventListener('click', () => {
        const r = refresh();
        if (!r.lines) { say('Nothing selected: no lines to download.', 'warn'); return; }
        downloadText(`${cat}_${runId}_so_order_filtered.csv`, r.csv);
        say(`Filtered SO: ${r.orders} SOs, ${r.lines} lines downloaded.`, 'ok');
    });
    panel.append(count, go);
    refresh();
}


function renderOutcome(section, outcome) {
    if (!outcome) return;
    // Five outcomes, five readings. Flattening them into "something went wrong" is how
    // an operator re-clicks Run on a 409 -- the exact thing the Worker guard prevents.
    const tone = { accepted: 'ok', in_flight: 'warn', invalid: 'warn',
                   retry: 'warn', unavailable: 'warn', failed: 'bad' }[outcome.kind] || 'warn';
    const box = el('p', `cfg-outcome cfg-outcome-${tone}`);
    box.appendChild(el('span', null, outcome.message));
    if (outcome.htmlUrl) {
        const link = document.createElement('a');
        link.href = outcome.htmlUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        link.className = 'cfg-link';
        link.textContent = outcome.title || 'open the running job';
        box.appendChild(link);
    }
    section.appendChild(box);
    if (outcome.reasons && outcome.reasons.length) {
        const list = el('ul', 'cfg-reasons');
        for (const reason of outcome.reasons) list.appendChild(el('li', null, reason));
        section.appendChild(list);
    }
}

const PHASE_LABELS = {
    validating: 'Validate', fetching_snapshot: 'Fetch data', engine: 'Allocate',
    gates: 'Quality gates', publishing: 'Publish',
};

/** The run stepper: numbered steps joined by a bar, ending in a clear Done state. */
function renderProgress(section, state) {
    const wrap = el('div', 'cfg-progress');
    const finished = state.phase === 'done';
    const failed = state.phase === 'failed' || state.phase === 'rejected';
    const at = phaseIndex(state.phase);
    const stepper = el('ol', `cfg-stepper${finished ? ' is-finished' : ''}${failed ? ' is-failed' : ''}`);
    [...PHASES, 'done'].forEach((phase, index) => {
        const isDone = finished || at > index;
        const isCurrent = !finished && at === index;
        // A failure is drawn on the step it stopped at: the last one reached.
        const isFail = failed && index === Math.max(0, at);
        const li = el('li', `cfg-step${isDone ? ' is-done' : ''}${isCurrent && !failed ? ' is-current' : ''}`
            + `${isFail ? ' is-fail' : ''}`);
        li.appendChild(el('span', 'cfg-step-dot', isFail ? '\u2715' : isDone ? '\u2713' : String(index + 1)));
        li.appendChild(el('span', 'cfg-step-label', phase === 'done' ? 'Done' : (PHASE_LABELS[phase] || phase)));
        stepper.appendChild(li);
    });
    wrap.appendChild(stepper);

    const line = el('p', 'cfg-progress-line');
    if (state.phase === 'rejected') {
        line.classList.add('cfg-outcome-warn');
        line.textContent = 'Rejected before the engine ran - nothing was allocated.';
    } else if (state.phase === 'failed') {
        line.classList.add('cfg-outcome-bad');
        line.textContent = state.detail || 'The run failed.';
    } else if (finished) {
        const blockedRun = state.runStatus && state.runStatus !== 'PASS';
        line.classList.add('cfg-complete', blockedRun ? 'cfg-outcome-warn' : 'cfg-outcome-ok');
        line.textContent = blockedRun
            ? `\u26A0 Finished as ${state.runStatus}. Files are below; it will not become the default run.`
            : `\u2714 Allocation complete \u2014 ${state.runId || ''}. Download or save it below.`;
    } else {
        line.textContent = state.detail || 'Following the run\u2026';
    }
    wrap.appendChild(line);

    if (state.reasons && state.reasons.length) {
        const list = el('ul', 'cfg-reasons');
        for (const reason of state.reasons) list.appendChild(el('li', null, reason));
        wrap.appendChild(list);
    }
    if (state.logUrl) {
        const link = document.createElement('a');
        link.href = state.logUrl;
        link.target = '_blank';
        link.rel = 'noopener';
        link.className = 'cfg-link';
        link.textContent = 'open the workflow log';
        wrap.appendChild(link);
    }
    section.appendChild(wrap);
}

/**
 * The mandatory confirm. It restates ALL THREE exclusion lanes, because the whole screen
 * exists to stop them being confused with each other -- and the last moment before a
 * 17-minute run is the one moment the operator is certain to read.
 */
function openConfirm(root, category, snapshotHash, rerender) {
    const existing = document.querySelector('.cfg-modal');
    if (existing) existing.remove();

    const modal = el('div', 'cfg-modal');
    const card = el('div', 'cfg-modal-card');
    const engine = engineOf();
    card.appendChild(el('h3', 'cfg-modal-title', engine === 'RPL'
        ? `Run a ${category.toUpperCase()} replenishment?`
        : `Run a ${category.toUpperCase()} allocation?`));
    if (engine === 'RPL') {
        // Said before the run, not discovered after it: RPL writes no publish bundle,
        // so it will not appear in the run history the other five tabs read.
        card.appendChild(el('p', 'cfg-modal-note',
            'A replenishment run produces the RPL CSVs and the WMS file. It does NOT '
            + 'become a browsable run - the other tabs read fresh allocations only.'));
    }

    // syntheticConfig() now folds in the selector block too, so the confirm restates the
    // WHOLE narrowing -- not just whatever was typed into the builder. A confirm that
    // showed one and hid the other would be worse than none.
    const lanes = exclusionLanes(syntheticConfig(), currentRules);
    const list = el('ul', 'cfg-modal-lanes');
    for (const lane of lanes) {
        const item = el('li', `cfg-modal-lane cfg-lane-${lane.id}`);
        item.appendChild(el('span', 'cfg-lane-label', lane.label));
        item.appendChild(el('span', 'cfg-lane-life', ` ${lane.lifetime}`));
        const summary = lane.items.length
            ? lane.items.map((i) => `${i.count} ${i.dim.replace(/_/g, ' ')}`
                + `${i.count === 1 ? '' : 's'}${i.side === 'include' ? ' (include)' : ''}`).join(', ')
            : 'none';
        item.appendChild(el('span', 'cfg-modal-lane-items', summary));
        list.appendChild(item);
    }
    card.appendChild(list);

    // This paragraph used to read "this is NOT fresh data" and name the borrowed
    // snapshot. Both halves stopped being true in the same change; a confirm dialog that
    // describes the previous design is worse than no confirm at all.
    card.appendChild(el('p', 'cfg-modal-note',
        'Reads live stock and sales from Snowflake when the run starts. The snapshot it '
        + 'extracts is kept, so this exact run can be reproduced later.'));
    card.appendChild(el('p', 'cfg-modal-note',
        'Takes 8-17 minutes. You can leave this tab; the dot on it keeps the state.'));

    const actions = el('div', 'cfg-modal-actions');
    const cancel = el('button', 'cfg-run', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => modal.remove());
    const go = el('button', 'cfg-run cfg-run-primary', 'Yes, run it');
    go.type = 'button';
    go.addEventListener('click', async () => {
        modal.remove();
        const body = buildDispatchBody({
            category,
            // Live, not a replay. buildDispatchBody drops snapshot_hash outside SNAPSHOT
            // mode, and the Worker's validator stops requiring one -- so nothing has to
            // be picked, and nothing can be picked wrong.
            inputMode: 'SNOWFLAKE',
            snapshotHash,
            settings: draft.settings,
            scope: draft.scope,
            allocationType: engineOf(),
            rpl: rplBlock(),
            freshnessVerified: true,
        });
        await ensureRunner(rerender).dispatch(body);
    });
    actions.append(cancel, go);
    card.appendChild(actions);
    modal.appendChild(card);
    // Click-outside closes; a confirm that traps you is its own problem.
    modal.addEventListener('click', (event) => { if (event.target === modal) modal.remove(); });
    document.body.appendChild(modal);
    go.focus();
}

/** The draft's narrowings in the shape exclusionLanes expects. */
function syntheticConfig() {
    const body = buildDispatchBody({
        category: (currentRecord && currentRecord.category) || 'jeans',
        snapshotHash: (currentRecord && currentRecord.snapshot_hash) || '',
        settings: draft.settings,
        scope: draft.scope,
        allocationType: engineOf(),
        rpl: rplBlock(),
    });
    // One builder, so the confirm dialog and the dispatch can never disagree about what
    // the run was narrowed to.
    return { include: body.config.include || {}, exclude: body.config.exclude || {} };
}

function renderEmpty(root, message) {
    for (const section of root.querySelectorAll('.cfg-section')) section.textContent = '';
    root.querySelector('.cfg-zones').appendChild(el('p', 'cfg-empty', message));
}

export function unmount(ctx) {
    if (ctx && ctx.chrome) ctx.chrome.setRightControls(null);
    host = null;
    lastKey = null;
    currentStore = null;
    savedLookup = { key: null, saved: false, at: null, record: null, pending: false };
    draft = { rules: [], settings: defaultSettings(), scope: defaultScope() };
}
