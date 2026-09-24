// One Worker, three jobs:
//  1. Serve the static dashboard (public/) via the ASSETS binding.
//  2. Serve the Snowflake-sourced datasets from R2 as plain JSON, read by
//     public/data-loader.js on page load.
//  3. Relay the "Refresh Data" button's click to a GitHub Actions
//     workflow_dispatch (wired up once GITHUB_PAT is set as a Worker secret --
//     not active yet, this route is scaffolding for the next step).
//
// Expects R2 objects to be plain JSON (not the "const X = {...};" wrapped
// format server_build.py writes locally) -- the R2 upload step is responsible
// for stripping that wrapper before the PUT.

const DATA_KEYS = {
    denims: 'denims.json',
    trousers: 'trousers.json',
    'allocation-denims': 'allocation-denims.json',
    'allocation-trousers': 'allocation-trousers.json',
};

const GITHUB_REPO = 'Kanishk-snitch/bottomwear-dashboard';
const REFRESH_WORKFLOW_FILE = 'refresh-data.yml';

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (url.pathname.startsWith('/api/data/')) {
            return handleDataRequest(url, env);
        }

        if (url.pathname === '/api/trigger-refresh' && request.method === 'POST') {
            return handleTriggerRefresh(env);
        }

        return env.ASSETS.fetch(request);
    },
};

async function handleDataRequest(url, env) {
    const name = url.pathname.slice('/api/data/'.length);
    const key = DATA_KEYS[name];
    if (!key) {
        return new Response(`Unknown dataset: ${name}`, { status: 404 });
    }

    const object = await env.DASHBOARD_DATA.get(key);
    if (!object) {
        return new Response(`Data not yet generated: ${key}`, { status: 404 });
    }

    return new Response(object.body, {
        headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
        },
    });
}

async function handleTriggerRefresh(env) {
    if (!env.GITHUB_PAT) {
        return new Response('Refresh trigger not configured yet (GITHUB_PAT secret missing).', { status: 501 });
    }

    const ghResponse = await fetch(
        `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${REFRESH_WORKFLOW_FILE}/dispatches`,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${env.GITHUB_PAT}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'bottomwear-dashboard-worker',
            },
            body: JSON.stringify({ ref: 'main' }),
        }
    );

    return new Response(null, { status: ghResponse.status });
}
