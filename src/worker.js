// One Worker, three jobs -- entirely R2-backed, no wrangler/CLI required to deploy:
// paste this file into the Cloudflare dashboard's Worker editor, bind the
// "bottomwear-allocation" R2 bucket as DASHBOARD_DATA (Settings -> Bindings), and add a
// GITHUB_PAT secret (Settings -> Variables and Secrets) once you want the refresh button live.
//
//  1. Serve the static dashboard itself -- HTML/CSS/JS -- from R2 objects under the
//     "site/" prefix (uploaded separately, not part of this script).
//  2. Serve the Snowflake-sourced datasets from R2 as plain JSON, read by
//     public/data-loader.js on page load.
//  3. Relay the "Refresh Data" button's click to a GitHub Actions workflow_dispatch.
//
// Data objects (denims.json etc.) and site objects (site/index.html etc.) are expected to
// already be plain, ready-to-serve files in R2 -- both get there via a local upload script
// (r2_upload.py for data, r2_upload_site.py for the site), not from this Worker.

const DATA_KEYS = {
    denims: 'denims.json',
    trousers: 'trousers.json',
    'allocation-denims': 'allocation-denims.json',
    'allocation-trousers': 'allocation-trousers.json',
};

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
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

        if (url.pathname === '/api/refresh-status') {
            return handleRefreshStatus(env);
        }

        return handleSiteRequest(url, env);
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

async function handleSiteRequest(url, env) {
    let path = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\//, '');
    const key = `site/${path}`;

    const object = await env.DASHBOARD_DATA.get(key);
    if (!object) {
        return new Response('Not found', { status: 404 });
    }

    const dot = path.lastIndexOf('.');
    const ext = dot === -1 ? '' : path.slice(dot);
    const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';

    return new Response(object.body, {
        headers: {
            'content-type': contentType,
            'cache-control': 'public, max-age=300',
        },
    });
}

async function handleRefreshStatus(env) {
    if (!env.GITHUB_PAT) {
        return jsonResponse({ error: 'not_configured' }, 501);
    }

    const ghResponse = await fetch(
        `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${REFRESH_WORKFLOW_FILE}/runs?per_page=1`,
        {
            headers: {
                Authorization: `Bearer ${env.GITHUB_PAT}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'bottomwear-dashboard-worker',
            },
        }
    );

    if (!ghResponse.ok) {
        return jsonResponse({ error: 'github_api_error', status: ghResponse.status }, 502);
    }

    const data = await ghResponse.json();
    const run = data.workflow_runs && data.workflow_runs[0];
    if (!run) {
        return jsonResponse({ status: null });
    }

    // status: queued | in_progress | completed. conclusion (only once completed):
    // success | failure | cancelled | ...
    return jsonResponse({
        status: run.status,
        conclusion: run.conclusion,
        created_at: run.created_at,
        html_url: run.html_url,
    });
}

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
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
