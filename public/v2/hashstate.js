// Every view is a URL.
//
//   #/diagnostics?cat=jeans&run=BWV2-...&vs=BWV2-...&delta=1&lane=CURVE&fit=BOOTCUT&drill=NORTH/112
//
// The rule, from the plan: anything that changes what is on screen is in the hash;
// scroll position and drawer open/closed are not. Run ids are absolute, never "latest",
// so a link pasted into Slack shows the same numbers tomorrow -- which matters because
// retention is rolling and `latest` will have moved on.

// Store Health. It was the Allocation Run tab while Store Health here was a PLACEHOLDER
// and the working page was the legacy one at / -- defaulting to a skeleton would have
// been worse than defaulting to the wrong tab. Since 2026-12-07 the Store Health tab
// hosts the real page and the shell IS the site, so the default is the first tab again,
// and opening the live link lands where the nav says it should.
export const DEFAULT_TAB = 'store-health';

// TAB ORDER IS THE READING ORDER (Kanishk, 2026-12-07): what the estate looks like, how
// it gets there, then the three views of a run that has already happened.
//
// Two renames came with it, because the old pair was genuinely ambiguous -- "Allocation
// Run" and "Run Configuration" are the same three words rearranged, and nothing in either
// name said which one DOES the allocation:
//
//   config -> "Run Allocation"      a verb. This is where you set one up and start it.
//   run    -> "Allocation Results"  a noun. This is what came out of one that finished.
//
// The ids are untouched on purpose. They are in every saved URL, in the Worker's routes
// and in the R2 key layout; renaming a label is a caption change, renaming an id is a
// migration.
export const TABS = [
    { id: 'store-health', label: 'Store Health' },
    { id: 'trends', label: 'Trends' },
    // Carries the running-allocation dot: a run takes 8-17 minutes and the dot is what
    // makes leaving this tab safe.
    { id: 'config', label: 'Run Allocation', runDot: true },
    { id: 'run', label: 'Allocation Results' },
    { id: 'diagnostics', label: 'Fulfilment Diagnostics' },
    { id: 'dispatch', label: 'Warehouse Dispatch' },
    // A REAL PAGE THAT IS NOT IN THE TAB BAR. It has its own route, so it is linkable,
    // bookmarkable and the back button works -- but it is reached from the button on Run
    // Allocation, not from the bar, because it is where you go AFTER saving rather than
    // one of the six things you came here to look at.
    // In the menu since 2026-12-15 (was reachable only from Run Allocation).
    { id: 'saved', label: 'Saved Allocations' },
];

const TAB_IDS = new Set(TABS.map((t) => t.id));

export function parseHash(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    const [path, query] = raw.split('?');
    const tab = path.replace(/^\/+/, '').split('/')[0];
    const params = {};
    if (query) {
        for (const [k, v] of new URLSearchParams(query)) params[k] = v;
    }
    return { tab: TAB_IDS.has(tab) ? tab : DEFAULT_TAB, params };
}

export function buildHash(tab, params) {
    const search = new URLSearchParams();
    // Sorted, so the same view always produces the same string: two links to one view
    // compare equal, and the echo guard below can rely on string equality.
    for (const key of Object.keys(params).sort()) {
        const value = params[key];
        if (value === null || value === undefined || value === '') continue;
        search.set(key, String(value));
    }
    const query = search.toString();
    return `#/${tab}${query ? `?${query}` : ''}`;
}

/**
 * The single owner of `location.hash`.
 *
 * Writing the hash fires `hashchange`, which would call back into the subscriber that
 * caused the write. Rather than a boolean re-entrancy flag -- which loses a genuine
 * change that arrives mid-write -- this compares the string it last wrote against the
 * string it reads back, so only an exact echo is dropped.
 */
export class HashState {
    constructor(win = window) {
        this.win = win;
        this.listeners = new Set();
        this.lastWritten = null;
        this.current = parseHash(win.location.hash);
        this.onHashChange = () => {
            const next = this.win.location.hash;
            if (next === this.lastWritten) return;
            this.current = parseHash(next);
            this.emit();
        };
        win.addEventListener('hashchange', this.onHashChange);
    }

    get tab() { return this.current.tab; }

    get params() { return { ...this.current.params }; }

    get(key) { return this.current.params[key]; }

    subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit() {
        for (const fn of this.listeners) fn(this.current);
    }

    /** Merge keys into the current view. `undefined` or '' removes a key. */
    patch(changes, { tab = this.current.tab } = {}) {
        const params = { ...this.current.params };
        for (const [k, v] of Object.entries(changes)) {
            if (v === null || v === undefined || v === '') delete params[k];
            else params[k] = String(v);
        }
        this.replace(tab, params);
    }

    replace(tab, params) {
        const next = buildHash(tab, params);
        if (next === this.win.location.hash) return;
        this.lastWritten = next;
        this.win.location.hash = next;
        this.current = parseHash(next);
        this.emit();
    }

    destroy() {
        this.win.removeEventListener('hashchange', this.onHashChange);
        this.listeners.clear();
    }
}
