// Lazy render per tab.
//
// Today every one of the three pages renders eagerly at boot against 6.5 MB of data,
// which is why the first paint is slow on a page most people only use one third of.
// Here a tab module is `{ mount, update, unmount }`, imported the first time its tab is
// entered and never before.
//
//   mount(ctx)    build the subtree, attach listeners. Called once.
//   update(ctx)   the view changed (run, category, filters) while this tab is on screen.
//   unmount()     dispose chart instances, detach listeners. The SUBTREE IS RETAINED, so
//                 re-entry is instant -- unmount releases what leaks, not what paints.
//
// unmount must be real: ECharts instances on the Trends tab hold a canvas, a resize
// observer and a RAF loop each, and leaving four of them alive behind a hidden div is
// how a dashboard gets slower the longer it is open.

const MODULES = {
    'store-health': () => import('./tabs/store-health.js'),
    run: () => import('./tabs/run.js'),
    diagnostics: () => import('./tabs/diagnostics.js'),
    dispatch: () => import('./tabs/dispatch.js'),
    trends: () => import('./tabs/trends.js'),
    config: () => import('./tabs/config.js'),
    // Routed but not in the tab bar (see TABS in hashstate.js): reached from the
    // Saved allocations button on Run Allocation.
    saved: () => import('./tabs/saved.js'),
};

export class Router {
    /**
     * @param {HTMLElement} host      the element tab subtrees are appended to
     * @param {object} services       { state, store, chrome } handed to every tab
     * @param {object} [loaders]      override MODULES, for tests
     */
    constructor(host, services, loaders = MODULES) {
        this.host = host;
        this.services = services;
        this.loaders = loaders;
        this.mounted = new Map(); // tab id -> { module, el, live }
        this.activeTab = null;
    }

    context(tab) {
        return {
            ...this.services,
            tab,
            params: this.services.state ? this.services.state.params : {},
        };
    }

    async go(tab) {
        if (!this.loaders[tab]) throw new RangeError(`no tab module for ${tab}`);
        if (this.activeTab === tab) {
            await this.refresh();
            return;
        }
        if (this.activeTab) this.deactivate(this.activeTab);

        let entry = this.mounted.get(tab);
        if (!entry) {
            const module = await this.loaders[tab]();
            const el = document.createElement('section');
            el.className = 'tab-panel';
            el.dataset.tab = tab;
            this.host.appendChild(el);
            entry = { module, el, live: false };
            this.mounted.set(tab, entry);
            await module.mount({ ...this.context(tab), el });
        }
        entry.live = true;
        entry.el.classList.remove('tab-hidden');
        this.activeTab = tab;
        await this.refresh();
    }

    /** The current view changed without the tab changing. */
    async refresh() {
        const entry = this.mounted.get(this.activeTab);
        if (!entry || !entry.module.update) return;
        await entry.module.update({ ...this.context(this.activeTab), el: entry.el });
    }

    deactivate(tab) {
        const entry = this.mounted.get(tab);
        if (!entry) return;
        // The FULL context, as mount() and update() get. It used to be `{ el }` alone,
        // which was fine while unmount only released things a tab owned outright -- but
        // a tab that puts a control in the chrome has to be able to take it back out.
        if (entry.module.unmount) entry.module.unmount({ ...this.context(tab), el: entry.el });
        entry.live = false;
        // Hidden, not removed: rebuilding a 140-row table to go back one tab is a
        // quarter-second of nothing for no benefit.
        entry.el.classList.add('tab-hidden');
    }

    /** Tear everything down -- used by the dev harness and by tests. */
    destroyAll() {
        for (const tab of [...this.mounted.keys()]) {
            this.deactivate(tab);
            const entry = this.mounted.get(tab);
            entry.el.remove();
            this.mounted.delete(tab);
        }
        this.activeTab = null;
    }
}
