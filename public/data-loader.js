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
            const [denims, trousers] = await Promise.all([
                fetch('/api/data/denims').then(r => r.json()),
                fetch('/api/data/trousers').then(r => r.json()),
            ]);
            window.STORE_HEALTH_DATA_DENIMS = denims;
            window.STORE_HEALTH_DATA_TROUSERS = trousers;
        } catch (err) {
            console.error('Dashboard data fetch failed — app scripts will still load, but with no data.', err);
        }
        const v = document.currentScript ? new URL(document.currentScript.src).search : '';
        await loadScript('script.js' + v);
    }

    boot();
})();
