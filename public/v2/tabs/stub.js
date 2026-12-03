// Placeholder tab modules for P4.
//
// P4 is foundations only: chrome, router, state, fetching, components. Each tab gets its
// real implementation in its own later phase (P5 Allocation Run, P6 Dispatch, P7
// Diagnostics, P8 Config, P10 Trends), and building any of them here would be the second
// phase in a one-phase session.
//
// What these are not is empty. Each one declares the TIER IT NEEDS, which is the
// contract the router and the fetcher were built against -- so the tiering is exercised
// and a tab asking for a payload its tier does not include fails now rather than in
// production. On this phase's tier 0+1 fixture set, the tabs that declare tier 2 or 3
// correctly report the payload as unavailable.

import { skeletonCards, skeletonTable } from '../components/skeleton.js';

export function makeStub({ title, tier, note }) {
    let host = null;

    return {
        tier,

        async mount({ el }) {
            host = el;
            el.textContent = '';
            const h = document.createElement('h2');
            h.className = 'tab-title';
            h.textContent = title;
            el.appendChild(h);

            const status = document.createElement('p');
            status.className = 'tab-stub-note';
            status.textContent = note;
            el.appendChild(status);

            el.appendChild(skeletonCards(6));
            el.appendChild(skeletonTable(8, 5));

            const tierLine = document.createElement('p');
            tierLine.className = 'tab-stub-tier';
            tierLine.dataset.tier = String(tier);
            el.appendChild(tierLine);
            this._tierLine = tierLine;
        },

        async update({ store, params }) {
            if (!this._tierLine) return;
            const cat = params.cat || 'trousers';
            const run = params.run;
            if (!run) {
                this._tierLine.textContent = `tier ${tier} · no run selected`;
                return;
            }
            try {
                await store.tier(cat, run, tier);
                this._tierLine.textContent = `tier ${tier} loaded for ${run}`;
                this._tierLine.classList.remove('tier-unavailable');
            } catch (err) {
                this._tierLine.textContent = `tier ${tier} unavailable: ${err.message}`;
                this._tierLine.classList.add('tier-unavailable');
            }
        },

        unmount() {
            // Nothing to dispose yet. The phases that add ECharts instances and
            // listeners dispose them here -- the hook exists so that is never an
            // afterthought bolted on once the leak is noticed.
            host = null;
        },
    };
}
