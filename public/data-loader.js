// Fetches Store Health's datasets from the Worker's /api/data/* routes (backed by R2)
// and only then loads script.js, so every existing
// `typeof STORE_HEALTH_DATA_DENIMS !== 'undefined'` check still sees fully-populated
// data the moment it runs.
//
// P11: the two legacy payloads are gone. They were ~6.5 MB fetched on EVERY page load,
// blocking Store Health behind data that only the retired Allocation Intelligence and
// Store Mapping pages ever read. Per-run data now lives on /v2/, one payload at a time,
// fetched when a tab asks for it.
(function () {
    function loadScript(src) {
        return new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.onload = resolve;
            s.onerror = () => reject(new Error('Failed to load ' + src));
            document.body.appendChild(s);
        });
    }

    async function boot() {
        try {
            const get = (u) => fetch(u, { cache: 'no-store' }).then((r) => {
                if (!r.ok) throw new Error(u + ' HTTP ' + r.status);
                return r.json();
            });
            const [denims, trousers] = await Promise.all([get('/api/data/denims'), get('/api/data/trousers')]);
            window.STORE_HEALTH_DATA_DENIMS = denims;
            window.STORE_HEALTH_DATA_TROUSERS = trousers;
        } catch (err) {
            console.error('Dashboard data fetch failed — app scripts will still load, but with no data.', err);
        }
        const v = document.currentScript ? new URL(document.currentScript.src).search : '';
        await loadScript('script.js' + v);

        // TELL THE SHELL WE ARE ACTUALLY READY (2026-12-07).
        //
        // The iframe's own `load` event is NOT this moment. It fires when the document
        // and its subresources are done, which here is before the two /api/data fetches
        // above have returned and before script.js has even been requested -- so the
        // category message the shell sends on load arrives at a page with no button
        // handlers bound yet, does nothing, and the tab sits on denims while the chip
        // says Trousers.
        //
        // This fires after script.js has run, which is the first instant a click on the
        // category button means anything. The shell replays the category here.
        // Also a flag the shell can READ: the frame's `load` event can arrive after this
        // message, and the shell must not then go back to "not ready" (2026-12-15).
        window.__snitchReady = true;
        if (window.parent !== window) {
            window.parent.postMessage({ type: 'snitch:ready' }, window.location.origin);
        }
    }

    boot();
})();
