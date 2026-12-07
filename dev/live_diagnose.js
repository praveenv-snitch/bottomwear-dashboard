// Paste into the browser console ON THE LIVE SITE (F12 -> Console), then press Enter.
//
// Read-only. All three probes are GETs; nothing is dispatched, nothing is written.
// The site is behind Cloudflare Access, so this has to run in a browser that is already
// signed in -- which is why it is a snippet for Kanishk and not a script here.
//
// It separates three things that all look like "the button does nothing":
//   1. which Worker is actually at the edge
//   2. whether the Worker can reach the DASHBOARD repo (Refresh Data)
//   3. whether it can reach the ENGINE repo (Run Allocation)
// The PAT can succeed at one and fail at the other, so they are asked separately.
(async () => {
    const line = [];

    // 1. THE WORKER. /api/trends/company is stored gzipped in R2. A Worker with the fix
    //    inflates it and this parses; one without it hands over raw gzip, and the first
    //    character is 0x1f. This is the same byte the Trends tab chokes on.
    try {
        const r = await fetch('/api/trends/company');
        const text = await r.text();
        const looksGzip = text.charCodeAt(0) === 0x1f || !text.trimStart().startsWith('{');
        line.push(looksGzip
            ? '1. WORKER   OLD. The gzip fix is NOT at the edge. Re-paste src/worker.js '
              + 'and press Deploy (Save alone does not deploy).'
            : '1. WORKER   current -- trends JSON parses, so the gzip fix is live.');
    } catch (err) {
        line.push(`1. WORKER   could not be probed: ${err.message}`);
    }

    // 2 + 3. THE PAT, once per repo. Both routes call GitHub with env.GITHUB_PAT and
    //        report what came back, so the status code IS the diagnosis.
    const pat = async (label, url, repo) => {
        let r;
        try { r = await fetch(url); } catch (err) {
            line.push(`${label} could not be probed: ${err.message}`); return;
        }
        const body = await r.text().catch(() => '');
        const say = r.status === 501
            ? 'GITHUB_PAT secret is MISSING on the Worker. Add it in '
              + 'Settings -> Variables and Secrets (type: Secret).'
            : r.status === 502
            ? `PAT present but GitHub refused it for ${repo}. Either the token belongs `
              + 'to the old account, or it lacks repo+workflow scope, or the workflow '
              + 'file is not on main there.'
            : r.ok ? 'OK -- the Worker can reach this repo.'
            : `unexpected HTTP ${r.status}`;
        line.push(`${label} HTTP ${r.status}  ${say}`);
        if (body && !r.ok) line.push(`            ${body.slice(0, 160)}`);
    };

    await pat('2. REFRESH ', '/api/refresh-status',
              'praveenv-snitch/bottomwear-dashboard');
    await pat('3. RUN     ', '/api/run-status?token=probe-only-not-a-real-run',
              'praveenv-snitch/bottomwear-engine');

    console.log(`\n${line.join('\n')}\n`);
})();
