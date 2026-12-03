// Boot. Wires hash state -> chrome + router, and resolves the run to show.
//
// NOTHING HERE IS LOADED BY index.html YET. P4 is foundations; P5 is the first phase
// that puts a v2 screen in front of anyone. The dev harness (dev/dev.html) mounts this
// against fixtures so the foundations are verifiable without a deploy.
//
// Boot order matters and is the reason the picker works on a cold page:
//   1. runs_index              (tier 0, one request)
//   2. latest pointer          only if the hash names no run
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

    const cat = state.get('cat') || 'trousers';
    if (!state.get('run')) {
        try {
            const runId = await store.latestRunId(cat);
            state.patch({ cat, run: runId });
        } catch (err) {
            console.error(`no latest pointer for ${cat}`, err);
            state.patch({ cat });
        }
    }

    booting = false;
    await apply();
    return { state, store, chrome, router };
}
