// Boot. Wires hash state -> chrome + router, and resolves the run to show.
//
// NOTHING HERE IS LOADED BY index.html YET. P4 is foundations; P5 is the first phase
// that puts a v2 screen in front of anyone. The dev harness (dev/dev.html) mounts this
// against fixtures so the foundations are verifiable without a deploy.
//
// Boot order matters and is the reason the picker works on a cold page:
//   1. runs_index              (tier 0, one request)
//   2. latest pointer          only if vthe hash names no run
//   3. the tab's own tier      requested by the tab, not by this module
//
// Step 2 is the single uncacheable request in the whole page load. Every request after
// it carries a concrete run id and is immutable for a year.

import { Chrome } from './chrome.js';
import { ApiSource, RunStore } from './fetcher.js';
import { DEFAULT_TAB, HashState } from './hashstate.js';
import { Router } from './router.js';

export async function boot({ root, source = new ApiSource(), win = window } = {}) {
    const state = new HashState(win);
    const store = new RunStore(source);

    const chrome = new Chrome(root, state);
    chrome.mount();

    const host = document.createElement('main');
    host.className = 'v2-main';
    root.appendChild(host);

    const router = new Router(host, { state, store, chrome });

    let booting = true;
    const apply = async () => {
        chrome.update();
        await router.go(state.tab || DEFAULT_TAB);
    };
    state.subscribe(() => { if (!booting) apply(); });

    try {
        chrome.setIndex(await store.loadIndex());
    } catch (err) {
        // A missing index is not a reason to show nothing: the chrome still renders and
        // says so, which is more useful than a blank page with an error in the console.
        console.error('runs_index unavailable', err);
        chrome.setIndex({ schema: 1, runs: [] });
    }

    // Saved allocations: the run pickers list only these (2026-12-15).
    let savedRows = [];
    const loadSaved = async () => {
        try {
            const res = await fetch('/api/saved-runs', { cache: 'no-store' });
            savedRows = res.ok ? ((await res.json()).saved || []) : [];
        } catch { savedRows = []; }
        chrome.setSaved(savedRows);
    };
    await loadSaved();
    document.addEventListener('v2:saved', () => { loadSaved(); });

    const cat = state.get('cat') || 'trousers';
    if (!state.get('run')) {
        // Default: the newest SAVED run that has payloads; else the latest run.
        const indexed = new Set(((store.index && store.index.runs) || [])
            .filter((r) => r.category === cat).map((r) => r.run_id));
        const newestSaved = savedRows.filter((r) => r.category === cat && indexed.has(r.run_id))
            .sort((a, b) => String(b.saved_at).localeCompare(String(a.saved_at)))[0];
        if (newestSaved) {
            state.patch({ cat, run: newestSaved.run_id });
        } else {
            try {
                const runId = await store.latestRunId(cat);
                state.patch({ cat, run: runId });
            } catch (err) {
                console.error(`no latest pointer for ${cat}`, err);
                state.patch({ cat });
            }
        }
    }

    // 2026-12-14: when a run finishes, pick it up without a page reload. The index is
    // re-read (no-store, bypassing its 30 s cache), the header's "data as of" moves, and
    // a published fresh run becomes the selected run.
    let lastDone = null;
    document.addEventListener('v2:runstate', async (event) => {
        const s = event.detail || {};
        if (s.phase !== 'done' || !s.runId || s.runId === lastDone) return;
        lastDone = s.runId;
        const runCat = s.category || state.get('cat') || 'trousers';
        chrome.refreshDataAsOf(runCat);
        try {
            const res = await fetch(store.source.indexUrl(), { cache: 'no-store' });
            if (res.ok) {
                store.index = await res.json();
                chrome.setIndex(store.index);
            }
        } catch (err) { console.error('index reload failed', err); }
        const published = ((store.index && store.index.runs) || [])
            .some((r) => r.run_id === s.runId && r.category === runCat);
        if (published) state.patch({ cat: runCat, run: s.runId });
        else chrome.update();
    });

    booting = false;
    await apply();
    return { state, store, chrome, router };
}
