// The one 44px global bar:
//
//   nav | category | run picker | vs | delta | gate chip | freshness | export
//
// The run picker is populated from `runs_index` BEFORE any run payload loads, so it works
// on a cold page and a blocked run can be chosen without first fetching it. Blocked runs
// are listed and tagged -- hiding them is how evidence gets lost -- but are never the
// default selection.
//
// Comparison mode replaces values in place rather than adding delta columns. The Part 1
// table is a sticky two-row thead with sticky first columns at 12.5px and is already at
// its width budget; doubling the columns destroys the thing that makes it readable. So
// the mode has to be unmistakable by other means: a 3px left-edge strip, a persistent
// pill with an x, and caret glyphs -- NOT red/green, because direction is not valence
// here. Unfilled falling is good; need falling may not be.

import { TABS } from './hashstate.js';
import { downloadExport } from './components/savedruns.js';
import { MISSING, categoryLabel, fmtPct, fmtTimestamp, isScoped, scopeNote, scopeSummary } from './format.js';

export class Chrome {
    constructor(root, state) {
        this.root = root;
        this.state = state;
        this.index = null;
        this.el = null;
    }

    mount() {
        const bar = document.createElement('header');
        bar.className = 'v2-chrome';

        // A hamburger and a title, the way Store Health does it, instead of a row of six
        // tabs plus a category toggle plus five run controls. The nav was costing a
        // permanent band across the top of every screen to show six words.
        this.menuButton = document.createElement('button');
        this.menuButton.type = 'button';
        this.menuButton.className = 'chrome-menu-btn';
        this.menuButton.setAttribute('aria-label', 'Tabs');
        this.menuButton.setAttribute('aria-expanded', 'false');
        this.menuButton.textContent = '\u2630';
        this.menuButton.addEventListener('click', () => this.toggleMenu());
        bar.appendChild(this.menuButton);

        // The Snitch mark, the same SVG as the topwear site (SnitchAllocEngine
        // web/template.html, `.logo`), on a dark chip so its white stroke reads here too.
        bar.appendChild(buildLogo());

        this.title = document.createElement('h1');
        this.title.className = 'chrome-title';
        bar.appendChild(this.title);

        // Kept as a handle: on Run Configuration the FORM owns the category -- it is a
        // field of the run you are about to fire -- and two controls for one value that
        // disagree on which is authoritative is the worst of both.
        this.categoryToggle = this.buildCategory();
        bar.appendChild(this.categoryToggle);

        // A slot the ACTIVE TAB fills with its own controls. Trends puts its scope
        // selector here: company / cluster / store is that tab's primary control, and a
        // second bar underneath this one to hold a single select is a band of chrome
        // charging rent for one word. Cleared on every tab change, so a tab can never
        // leave its controls behind on another tab.
        this.tabSlot = div('chrome-tabslot');
        bar.appendChild(this.tabSlot);

        // Everything about VIEWING a past run. Hidden on Run Configuration, which is
        // about the NEXT one -- a run picker there invites you to pick a run you are not
        // about to touch.
        const right = document.createElement('div');
        right.className = 'chrome-right chrome-run-controls';
        this.runPicker = this.buildSelect('chrome-run', 'run');
        this.vsPicker = this.buildSelect('chrome-vs', 'vs', '— compare with —');
        right.appendChild(labelled('RUN', this.runPicker));
        right.appendChild(labelled('VS', this.vsPicker));
        right.appendChild(this.buildDeltaToggle());
        this.gateChip = span('chrome-gate');
        this.freshness = span('chrome-freshness');
        right.appendChild(this.gateChip);
        right.appendChild(this.freshness);
        right.appendChild(this.buildExport());
        bar.appendChild(right);
        this.runControls = right;

        // A SECOND tab slot, on the right, beside the run badge. (Kanishk, 2026-12-07:
        // "why separate headers" on Store Health, and "set it near the date badge" for
        // Saved allocations.)
        //
        // `tabSlot` above sits beside the title, which is where a tab's PRIMARY control
        // belongs -- Trends' scope selector is the thing you came to that tab to change.
        // What goes here is the other kind: actions and status that belong with the run
        // badge rather than with the title. Store Health's Export Excel, Refresh Data and
        // run-date badge live here now, which is what lets the embedded page hide its own
        // nav completely instead of showing a second header strip under this one.
        //
        // It is before `runRef`, and the stylesheet drops `runRef`'s own `margin-left:
        // auto` whenever this slot is filled -- two auto margins SPLIT the free space
        // rather than queueing, which would strand this mid-bar.
        this.rightSlot = div('chrome-rightslot');
        bar.appendChild(this.rightSlot);

        // The same run, stated rather than offered for changing.
        this.runRef = span('chrome-runref');
        bar.appendChild(this.runRef);

        this.menu = this.buildNav();
        this.menu.classList.add('chrome-menu');
        this.menu.hidden = true;
        bar.appendChild(this.menu);

        // The Run Configuration tab owns the run state and broadcasts it; the chrome
        // only draws the dot. One source, two renderers -- the alternative is the two
        // disagreeing about whether a run is going.
        this._onRunState = (event) => this.renderRunDot(event.detail);
        document.addEventListener('v2:runstate', this._onRunState);

        this.banner = document.createElement('div');
        this.banner.className = 'v2-banner v2-banner-hidden';

        this.root.prepend(this.banner);
        this.root.prepend(bar);
        this.el = bar;
        return bar;
    }

    /**
     * Put a tab's own control into the bar. The tab owns the node and its listeners;
     * the chrome only gives it a place to sit and clears it on the next tab change.
     */
    setTabControls(node) {
        if (!this.tabSlot) return;
        this.tabSlot.textContent = '';
        if (node) this.tabSlot.appendChild(node);
    }

    /**
     * The same, for the right-hand slot beside the run badge.
     *
     * Re-settable with the node already in place: the slot is cleared on every tab
     * CHANGE, and a tab whose subtree is retained is re-entered through update() rather
     * than mount(), so update() reinstalls. Appending a node that is already the only
     * child is a no-op in the DOM and must stay one here -- clearing and re-appending
     * the same element would tear down nothing but would restart a CSS transition.
     */
    setRightControls(node) {
        if (!this.rightSlot) return;
        if (node && this.rightSlot.firstChild === node && this.rightSlot.childElementCount === 1) {
            return;
        }
        this.rightSlot.textContent = '';
        if (node) this.rightSlot.appendChild(node);
    }

    toggleMenu(force) {
        const open = force !== undefined ? force : this.menu.hidden;
        this.menu.hidden = !open;
        this.menuButton.setAttribute('aria-expanded', String(open));
        if (open && !this._onOutside) {
            this._onOutside = (event) => {
                if (!this.menu.contains(event.target) && event.target !== this.menuButton) {
                    this.toggleMenu(false);
                }
            };
            setTimeout(() => document.addEventListener('click', this._onOutside), 0);
        } else if (!open && this._onOutside) {
            document.removeEventListener('click', this._onOutside);
            this._onOutside = null;
        }
    }

    /**
     * The chrome is not the same on every tab.
     *
     * Five of the six screens READ a published run, so the run picker is their primary
     * control. Run Configuration WRITES the next one, where a picker for choosing which
     * past run to look at is at best noise and at worst an invitation to think the run
     * you picked is the one you are about to fire. It is hidden there, and the run the
     * page is reading its vocabularies from is stated in the corner instead.
     */
    applyMode(tab, record) {
        const configuring = tab === 'config';
        // TRENDS DOES NOT READ A RUN. It is a series over DAYS -- the same chart whichever
        // run you last looked at -- so a run picker, a comparison picker and a delta
        // toggle in its bar are three controls that change nothing on screen. Offering a
        // control that does nothing is worse than not offering it: people conclude the
        // page is broken rather than that the control is irrelevant.
        //
        // STORE HEALTH DOES NOT READ A RUN EITHER, for the same reason by a different
        // route: it shows what the estate holds TODAY, from /api/data/*, with no run id
        // anywhere in its data path. It only started mattering on 2026-12-07, when the
        // tab stopped being a stub and began hosting the real page.
        const readsRun = tabReadsRun(tab);
        this.el.classList.toggle('is-configuring', configuring);
        if (this.runControls) this.runControls.hidden = !readsRun;
        const label = (TABS.find((t) => t.id === tab) || {}).label || 'Allocation';
        // The title is the tab's own label, always. It used to say 'Run configuration'
        // on the config tab regardless, which now contradicts the nav button beside it.
        this.title.textContent = label;
        // The category is a field of the form on this tab; the chrome toggle would be a
        // second control for the same value, and the two would race.
        //
        // Saved Allocations hides it for the opposite reason: that page lists BOTH books
        // on purpose ("what have we saved" is a question about the estate), so a chip
        // claiming to narrow it would be a control with nothing to do.
        if (this.categoryToggle) this.categoryToggle.hidden = configuring || tab === 'saved';
        if (this._slotTab !== tab) {
            // Cleared on the tab CHANGE, not on every render: a tab must never find
            // another tab's controls still sitting in the bar, and must not have its own
            // wiped out from under it four times a minute while a run is polling.
            if (this.tabSlot) this.tabSlot.textContent = '';
            if (this.rightSlot) this.rightSlot.textContent = '';
            this._slotTab = tab;
        }
        if (this.runRef) {
            this.runRef.hidden = !configuring;
            // 2026-12-14: this used to show the selected run's as_of_ts -- which is the
            // last PASS fresh run, so a blocked or RPL run never moved it and the badge
            // sat on 2026-11-19 for weeks. It now reads latest_any.json: the newest run
            // of any kind, i.e. how fresh the data behind the last run actually is.
            const cat = this.state.get('cat') || 'trousers';
            const any = this._latestAny && this._latestAny[cat];
            if (configuring && !(this._latestAny && cat in this._latestAny)) {
                (this._latestAny = this._latestAny || {})[cat] = null; // one fetch, not one per paint
                this.refreshDataAsOf(cat);
            }
            const ts = String((any && any.as_of_ts) || (record && record.as_of_ts) || '');
            this.runRef.textContent = configuring && ts
                ? `Data as of ${ts.slice(0, 10)} ${ts.slice(11, 16)}`
                : '';
            this.runRef.title = ts
                ? (any ? `Newest run: ${any.run_id} (${any.allocation_type || 'FRESH'}, ${any.run_status}). `
                    + 'Every run extracts live from Snowflake, so this is when its data was read.'
                    : 'The published run these settings and vocabularies were read from.')
                : '';
        }
    }

    buildNav() {
        const nav = document.createElement('nav');
        nav.className = 'chrome-nav';
        this.navButtons = new Map();
        for (const tab of TABS) {
            // A hidden tab is a real route without a button: Saved Allocations is
            // reached from Run Allocation, not from the bar. It still has to exist in
            // TABS so the router knows it and the title bar can name it.
            if (tab.hidden) continue;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chrome-tab';
            btn.dataset.tab = tab.id;
            btn.textContent = tab.label;
            btn.addEventListener('click', () => {
                this.state.patch({}, { tab: tab.id });
                if (this.menu) this.toggleMenu(false);
            });
            // An allocation takes 8-17 minutes. The dot is what makes leaving this tab
            // safe: without it the only way to know the job is alive is to stay put.
            if (tab.runDot) {
                this.runDot = span('chrome-run-dot');
                this.runDot.hidden = true;
                this.runDot.title = 'an allocation is running';
                btn.appendChild(this.runDot);
            }
            nav.appendChild(btn);
            this.navButtons.set(tab.id, btn);
        }
        return nav;
    }

    buildCategory() {
        const wrap = div('chrome-category');
        this.catButtons = new Map();
        for (const key of ['jeans', 'trousers']) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'chrome-cat';
            btn.dataset.cat = key;
            btn.textContent = categoryLabel(key);
            // Switching category invalidates the selected run and the comparison: a run
            // id belongs to exactly one category, and carrying it across would request a
            // key that does not exist.
            btn.addEventListener('click', () => this.state.patch({ cat: key, run: '', vs: '', delta: '' }));
            wrap.appendChild(btn);
            this.catButtons.set(key, btn);
        }
        return wrap;
    }

    buildSelect(className, param, placeholder = null) {
        const select = document.createElement('select');
        select.className = className;
        select.addEventListener('change', () => this.state.patch({ [param]: select.value }));
        select.dataset.placeholder = placeholder || '';
        return select;
    }

    buildDeltaToggle() {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chrome-delta';
        btn.textContent = 'Δ';
        btn.title = 'Comparison mode: replace values with the change against the vs run';
        btn.addEventListener('click', () => {
            const on = this.state.get('delta') === '1';
            this.state.patch({ delta: on ? '' : '1' });
        });
        this.deltaButton = btn;
        return btn;
    }

    /** Re-read runs/{cat}/latest_any.json (no-store) and repaint the badge. */
    async refreshDataAsOf(cat) {
        if (!this._latestAny) this._latestAny = {};
        try {
            const res = await fetch(`/api/runs/${encodeURIComponent(cat)}/latest-any`, { cache: 'no-store' });
            this._latestAny[cat] = res.ok ? await res.json() : null;
        } catch { this._latestAny[cat] = null; }
        if (this.state.tab === 'config') this.applyMode(this.state.tab, this.currentRecord());
    }

    buildExport() {
        // Wired 2026-12-14: the selected run's detailed allocation CSV, uploaded by the
        // engine's export_run_files.py. Runs from before then have none and say so.
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chrome-export';
        btn.textContent = 'Export';
        btn.title = 'Download the detailed allocation CSV of the selected run';
        btn.addEventListener('click', async () => {
            const cat = this.state.get('cat') || 'trousers';
            const run = this.state.get('run');
            if (!run) return;
            btn.disabled = true;
            const result = await downloadExport(cat, run, 'allocation_detailed.csv');
            btn.disabled = false;
            if (!result.ok) window.alert(result.message);
        });
        return btn;
    }

    setIndex(index) {
        this.index = index;
        this.fillPickers();
    }

    /** Saved allocations (GET /api/saved-runs rows). The pickers list only these. */
    setSaved(rows) {
        this.saved = new Set((rows || []).map((r) => `${r.category}/${r.run_id}`));
        this.savedLabels = new Map((rows || []).map((r) => [`${r.category}/${r.run_id}`, r.label || '']));
        this.fillPickers();
        if (this.runPicker) this.runPicker.value = this.state.get('run') || '';
        if (this.vsPicker) this.vsPicker.value = this.state.get('vs') || '';
    }

    fillPickers() {
        const cat = this.state.get('cat') || 'trousers';
        const selected = this.state.get('run');
        // 2026-12-15: Results, Diagnostics and Dispatch pick from SAVED allocations only.
        // The selected run stays listed even when unsaved (e.g. one that just finished),
        // marked so, rather than silently vanishing from the picker.
        const isSaved = (r) => !this.saved || this.saved.has(`${r.category}/${r.run_id}`);
        const runs = ((this.index && this.index.runs) || [])
            .filter((r) => r.category === cat && (isSaved(r) || r.run_id === selected))
            .sort((a, b) => String(b.as_of_ts).localeCompare(String(a.as_of_ts)));

        for (const [select, placeholder] of [[this.runPicker, null], [this.vsPicker, 'none']]) {
            select.textContent = '';
            if (placeholder) select.appendChild(option('', placeholder));
            if (!runs.length && !placeholder) select.appendChild(option('', 'No saved allocations yet'));
            for (const r of runs) {
                if (placeholder && r.run_id === selected) continue;   // never "compare with itself"
                const label = (this.savedLabels && this.savedLabels.get(`${r.category}/${r.run_id}`)) || '';
                const tag = isSaved(r) ? (label ? ` \u00B7 \u2605 ${label}` : ' \u00B7 \u2605 saved') : ' \u00B7 not saved';
                select.appendChild(option(r.run_id, runLabel(r) + tag));
            }
        }
        this.vsPicker.title = 'Compare with another saved allocation (Allocation Results shows the side-by-side).';
        this.runPicker.title = 'Saved allocations in this category. Save a run on Run Allocation to list it here.';
    }

    /** Reflect the current hash into the bar. Never the other way round. */
    update() {
        const cat = this.state.get('cat') || 'trousers';
        for (const [id, btn] of this.navButtons) btn.classList.toggle('is-active', id === this.state.tab);
        for (const [key, btn] of this.catButtons) btn.classList.toggle('is-active', key === cat);

        this.fillPickers();
        this.runPicker.value = this.state.get('run') || '';
        this.vsPicker.value = this.state.get('vs') || '';

        const delta = this.state.get('delta') === '1' && !!this.state.get('vs');
        this.deltaButton.classList.toggle('is-active', delta);
        this.root.classList.toggle('is-comparing', delta);

        const record = this.currentRecord();
        this.renderGate(record);
        this.freshness.textContent = record ? fmtTimestamp(record.as_of_ts) : MISSING;
        this.renderBanner(record);
        this.applyMode(this.state.tab, record);
    }

    currentRecord() {
        const runId = this.state.get('run');
        const cat = this.state.get('cat') || 'trousers';
        if (!runId || !this.index) return null;
        return this.index.runs.find((r) => r.run_id === runId && r.category === cat) || null;
    }

    renderGate(record) {
        this.gateChip.className = 'chrome-gate';
        if (!record) { this.gateChip.textContent = MISSING; return; }
        const { passed, total, failed } = record.gates;
        const ok = failed === 0 && record.run_status === 'PASS';
        this.gateChip.classList.add(ok ? 'gate-pass' : 'gate-fail');
        this.gateChip.textContent = `${ok ? '●' : '▲'} ${record.run_status} ${passed}/${total}`;
        this.gateChip.title = failed ? `failed: ${record.gates.failed_checks.join(', ')}` : 'all gates passed';
    }

    renderRunDot(state) {
        if (!this.runDot) return;
        const running = Boolean(state && state.active);
        this.runDot.hidden = !running;
        // The phase rides in the tooltip, so hovering answers "how far along?" without
        // navigating back to the tab.
        this.runDot.title = running && state.phase
            ? `allocation running: ${String(state.phase).replace(/_/g, ' ')}`
            : 'an allocation is running';
    }

    renderBanner(record) {
        // Two independent warnings, and a run can carry both: a blocked run says its
        // operational files were withheld, a scoped run says its numbers are a subset.
        // Neither hides data. The published evidence is correct in both cases, and that
        // is the whole reason P0a made a blocked run write a bundle at all.
        const notes = [];
        // Both notes describe the run being VIEWED. On a tab that does not read a run,
        // nothing is being viewed, so they are a warning about something you are not
        // doing -- and a "SCOPED RUN: 18 stores" line above Store Health's 136-store
        // table is worse than noise, because it looks like it is describing the table.
        //
        // Same predicate as the run controls, deliberately: a tab that is not offered a
        // run picker must not be told about the run it is not picking.
        if (!tabReadsRun(this.state.tab)) {
            this.banner.classList.add('v2-banner-hidden');
            this.banner.textContent = '';
            return;
        }
        if (record && record.run_status !== 'PASS') {
            notes.push('Evidence below is published and correct. Operational files were '
                + "withheld and this run is not 'latest'.");
        }
        if (isScoped(record)) notes.push(scopeNote(record));
        this.banner.classList.toggle('v2-banner-hidden', notes.length === 0);
        this.banner.textContent = notes.join('  ·  ');
    }
}

// WHICH TABS ARE ABOUT A RUN. One list, because two copies of it drift: the first time
// they did, a tab had no run picker and still carried a banner describing the run it
// could not pick. Config is excluded because the run is a field of its own form;
// Trends is a series over days; Store Health is today's estate from /api/data/*.
function tabReadsRun(tab) {
    return !NO_RUN_TABS.has(tab);
}

// Config's run is a field of its own form; Trends is a series over days; Store Health is
// today's estate from /api/data/*; Saved Allocations is a list of many runs, not a view
// of one.
const NO_RUN_TABS = new Set(['config', 'trends', 'store-health', 'saved']);

function runLabel(r) {
    const fill = r.headline && r.headline.fill_pct !== undefined ? fmtPct(r.headline.fill_pct) : MISSING;
    const need = r.headline ? r.headline.need_options : null;
    const status = r.run_status === 'PASS' ? '● PASS' : `▲ ${r.run_status}`;
    // The option count is the number most likely to be misread across a scoped run and a
    // full one, so the marker rides directly behind it rather than at the head of the row.
    const scope = isScoped(r) ? ` · ◆ SCOPED ${scopeSummary(r)}` : '';
    return `${fmtTimestamp(r.as_of_ts)} · ${categoryLabel(r.category).toUpperCase()} · ${fill} · ${status} · ${need === null ? MISSING : need} opt${scope}`;
}

function buildLogo() {
    const NS = 'http://www.w3.org/2000/svg';
    const logo = span('chrome-logo');
    logo.title = 'Snitch \u00B7 Bottomwear Allocation';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 40 40');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'chrome-logo-mark');
    const g = document.createElementNS(NS, 'g');
    for (const [k, v] of [['fill', 'none'], ['stroke', '#fff'], ['stroke-width', '2.6'], ['stroke-linecap', 'round']]) g.setAttribute(k, v);
    for (const d of ['M29 11.5c-1.6-2.6-4.6-4-8.6-4-5 0-8.4 2.4-8.4 6 0 7.6 17.6 4.8 17.6 13 0 3.8-3.6 6.4-8.9 6.4-4.3 0-7.6-1.6-9.2-4.4',
                     'M15 3.5v33M25 3.5v33', 'M8.5 20h23']) {
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('d', d);
        g.appendChild(p);
    }
    svg.appendChild(g);
    const word = span('chrome-logo-word');
    word.textContent = 'SNITCH';
    const app = span('chrome-logo-app');
    app.textContent = 'Bottomwear';
    logo.append(svg, word, app);
    return logo;
}

function option(value, text) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    return o;
}

function div(className) {
    const el = document.createElement('div');
    el.className = className;
    return el;
}

function span(className) {
    const el = document.createElement('span');
    el.className = className;
    return el;
}

function labelled(label, control) {
    const wrap = div('chrome-field');
    const l = document.createElement('label');
    l.className = 'chrome-field-label';
    l.textContent = label;
    wrap.appendChild(l);
    wrap.appendChild(control);
    return wrap;
}
