// Fetches the Snowflake-sourced datasets from the Worker's /api/data/* routes
// (backed by R2) and only then loads script.js / allocation_script.js, so every
// existing `typeof STORE_HEALTH_DATA_DENIMS !== 'undefined'` check in those files
// still sees fully-populated data the moment it runs.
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
            const [denims, trousers, allocDenims, allocTrousers] = await Promise.all([
                fetch('/api/data/denims').then(r => r.json()),
                fetch('/api/data/trousers').then(r => r.json()),
                fetch('/api/data/allocation-denims').then(r => r.json()),
                fetch('/api/data/allocation-trousers').then(r => r.json()),
            ]);
            window.STORE_HEALTH_DATA_DENIMS = denims;
            window.STORE_HEALTH_DATA_TROUSERS = trousers;
            window.ALLOCATION_DATA = window.ALLOCATION_DATA || {};
            window.ALLOCATION_DATA['denims'] = allocDenims;
            window.ALLOCATION_DATA['trousers'] = allocTrousers;
        } catch (err) {
            console.error('Dashboard data fetch failed — app scripts will still load, but with no data.', err);
        }
        const v = document.currentScript ? new URL(document.currentScript.src).search : '';
        await loadScript('script.js' + v);
        await loadScript('allocation_script.js' + v);
    }

    boot();
})();
