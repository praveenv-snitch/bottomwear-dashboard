// One Worker, entirely R2-backed, no wrangler/CLI required to deploy: paste this file into
// the Cloudflare dashboard's Worker editor, bind the "bottomwear-allocation" R2 bucket as
// DASHBOARD_DATA (Settings -> Bindings), and add a GITHUB_PAT secret (Settings -> Variables
// and Secrets) for the refresh and run buttons.
//
// Jobs:
//  1. Serve the static dashboard -- HTML/CSS/JS -- from R2 under the "site/" prefix.
//  2. Serve the Store Health datasets from R2 as plain JSON  (/api/data/*)   [UNCHANGED]
//  3. Serve per-run dashboard payloads written by publish_run.py (/api/runs/*, /api/run/*)
//  4. Relay the Refresh Data and Run Allocation buttons to GitHub Actions.
//
// THE CACHING RULE THAT MAKES THIS WORK: "latest" is never a path segment in a content
// route. The client resolves /api/runs/{cat}/latest (no-store, ~80 bytes) to a concrete
// run id, and every request after that is an immutable URL cacheable forever. One
// uncacheable request per page load; everything else is free. Do NOT add a route like
// /api/run/jeans/latest/summary -- it would poison the immutable tier.

const DATA_KEYS = {
    denims: 'denims.json',
    trousers: 'trousers.json',
    // P11: 'allocation-denims' and 'allocation-trousers' were retired here. They served
    // the ~6.5 MB legacy blob that index.html fetched on every page load; nothing reads
    // it any more. `denims` and `trousers` -- Store Health's own data -- stay forever.
    // The objects are left in R2 deliberately: retiring a route costs nothing and is
    // reversible, deleting the data is neither.
};

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.gz': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

// An allowlist, not a denylist: a new payload must be added here deliberately. Combined
// with the anchored route patterns below (whose run-id class excludes "/"), this is the
// path-traversal guard -- no user-supplied text ever reaches an R2 key unchecked.
const PAYLOADS = new Set([
    'meta', 'summary', 'stores', 'store_fits', 'options', 'unfulfilled', 'colour',
    'validation', 'rules', 'residual', 'warehouses', 'wms_blocked', 'flagged', 'diagnosis',
]);

const CATEGORY = '(jeans|trousers)';
const RUN_ID = '([A-Za-z0-9_.-]{1,80})';

// Words that are NOT run ids, even though they match the run-id character class.
// "latest" is the dangerous one: /api/run/jeans/latest/summary would otherwise be served
// from the immutable tier and keep answering with that run for a year after it stopped
// being latest. Caught by a test; left here as the guard rather than the comment.
const RESERVED_RUN_IDS = new Set(['latest', 'index', '_inflight', 'mapping', 'exports']);

const GITHUB_REPO = 'praveenv-snitch/bottomwear-dashboard';
const REFRESH_WORKFLOW_FILE = 'refresh-data.yml';

// The engine lives in its own private repo, pushed 2026-11-20 (rehaul phase P0.5).
// This was false while that repo did not exist, so /api/trigger-run answered 501 rather
// than pretending to dispatch. The workflow file must exist on `main` in that repo
// before a dispatch can succeed; if it does not, GitHub answers 404 and handleTriggerRun
// surfaces that as 502 rather than silently reporting success.
const ENGINE_REPO = 'praveenv-snitch/bottomwear-engine';
const ALLOCATION_WORKFLOW_FILE = 'allocation-run.yml';
// The RPL simulator's inputs (export_rpl_sim.py), rebuilt every morning and on demand.
const RPL_SIM_WORKFLOW_FILE = 'rpl-sim.yml';
const ENGINE_REPO_READY = true;

const ROUTES = [
    ['GET', /^\/api\/data\/([a-z-]+)$/, handleDataRequest],
    ['GET', /^\/api\/runs\/index$/, handleRunsIndex],
    ['GET', new RegExp(`^/api/runs/${CATEGORY}/latest$`), handleLatestPointer],
    ['GET', new RegExp(`^/api/runs/${CATEGORY}/latest-any$`), handleLatestAnyPointer],
    ['GET', new RegExp(`^/api/blocks/${CATEGORY}$`), handleBlocksList],
    ['GET', new RegExp(`^/api/run/${CATEGORY}/${RUN_ID}/mapping$`), handleMappingShard],
    ['GET', new RegExp(`^/api/run/${CATEGORY}/${RUN_ID}/export/([A-Za-z0-9_. -]{1,80})$`), handleExport],
    ['GET', new RegExp(`^/api/run/${CATEGORY}/${RUN_ID}/([a-z_]{1,24})$`), handleRunPayload],
    ['GET', /^\/api\/trends\/([a-z_]{1,16})(?:\/([A-Za-z0-9_.-]{1,64}))?$/, handleTrends],
    ['GET', /^\/api\/run-progress$/, handleRunProgress],
    ['GET', /^\/api\/run-status$/, handleRunStatus],
    ['GET', /^\/api\/saved-runs$/, handleSavedRunsIndex],
    ['GET', new RegExp(`^/api/saved-runs/${CATEGORY}/${RUN_ID}$`), handleSavedRunGet],
    ['POST', /^\/api\/saved-runs$/, handleSaveRun],
    ['DELETE', new RegExp(`^/api/saved-runs/${CATEGORY}/${RUN_ID}$`), handleDeleteSavedRun],
    ['POST', new RegExp(`^/api/saved-runs/${CATEGORY}/${RUN_ID}/release$`), handleReleaseSavedRun],
    ['POST', /^\/api\/trigger-run$/, handleTriggerRun],
    ['POST', /^\/api\/trigger-refresh$/, handleTriggerRefresh],
    ['GET', /^\/api\/refresh-status$/, handleRefreshStatus],
    ['GET', new RegExp(`^/api/rpl-sim/${CATEGORY}$`), handleRplSim],
    ['POST', /^\/api\/trigger-rpl-sim$/, handleTriggerRplSim],
    ['GET', /^\/api\/rpl-sim-status$/, handleRplSimStatus],
];

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        for (const [method, pattern, handler] of ROUTES) {
            const match = pattern.exec(url.pathname);
            if (match && request.method === method) {
                return handler(match, url, env, request);
            }
        }
        return handleSiteRequest(url, env);
    },

    // Retention (2026-12-15). Add a Cron Trigger in the dashboard (Worker -> Settings ->
    // Triggers -> Cron Triggers), e.g. "17 * * * *" = hourly. Each tick does a bounded
    // amount of work, so a big backlog drains over a few hours instead of hitting limits.
    async scheduled(event, env, ctx) {
        ctx.waitUntil(runRetention(env, Date.now()).then((r) => console.log(JSON.stringify(r))));
    },
};

// ---------------------------------------------------------------- retention
//
//   runs/{cat}/{run_id}/...   NOT saved: deleted 3 days after its newest object.
//                             SAVED: deleted (with its saved record and hold) 30 days
//                             after saved_at.
//   snapshots/...             deleted outright -- the engine no longer writes them.
// The runs that runs/{cat}/latest.json and latest_any.json point to are never deleted.

export const UNSAVED_TTL_DAYS = 3;
export const SAVED_TTL_DAYS = 30;
const DAY_MS = 86_400_000;
const RETENTION_DELETE_BUDGET = 3000;      // keys deleted per tick
const RETENTION_OP_BUDGET = 40;            // R2 list/delete calls per tick

/** Pure: which runs to delete. `runs` = [{category, run_id, newest_ms}], `saved` = index rows. */
export function retentionPlan({ runs, saved, latest, now }) {
    const savedMap = new Map((saved || []).map((r) => [`${r.category}/${r.run_id}`, r]));
    const out = { unsaved: [], expiredSaved: [] };
    for (const run of runs) {
        if (latest && latest[run.category] === run.run_id) continue;
        if (savedMap.has(`${run.category}/${run.run_id}`)) continue;
        if (now - run.newest_ms > UNSAVED_TTL_DAYS * DAY_MS) out.unsaved.push(run);
    }
    for (const row of saved || []) {
        const at = Date.parse(row.saved_at || '');
        if (Number.isFinite(at) && now - at > SAVED_TTL_DAYS * DAY_MS) out.expiredSaved.push(row);
    }
    return out;
}

async function runRetention(env, now) {
    const bucket = env.DASHBOARD_DATA;
    let ops = 0;
    let deleted = 0;
    const report = { snapshots: 0, unsaved_runs: [], expired_saved: [], stopped_early: false };
    const budgetLeft = () => ops < RETENTION_OP_BUDGET && deleted < RETENTION_DELETE_BUDGET;

    async function deletePrefix(prefix) {
        let cursor;
        do {
            if (!budgetLeft()) { report.stopped_early = true; return false; }
            ops += 1;
            const page = await bucket.list({ prefix, cursor, limit: 1000 });
            const keys = (page.objects || []).map((o) => o.key);
            if (keys.length) {
                ops += 1;
                await bucket.delete(keys);
                deleted += keys.length;
            }
            cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        return true;
    }

    const before = deleted;
    await deletePrefix('snapshots/');
    report.snapshots = deleted - before;

    const savedIndex = (await readJson(env, SAVED_INDEX_KEY)) || { saved: [] };
    ops += 1;
    for (const category of ['jeans', 'trousers']) {
        if (!budgetLeft()) break;
        const latestPtr = await readJson(env, `runs/${category}/latest.json`);
        const anyPtr = await readJson(env, `runs/${category}/latest_any.json`);
        const latest = { [category]: latestPtr && latestPtr.run_id };
        const keepAny = anyPtr && anyPtr.run_id;
        ops += 1;
        const top = await bucket.list({ prefix: `runs/${category}/`, delimiter: '/', limit: 1000 });
        const runs = [];
        for (const pfx of top.delimitedPrefixes || []) {
            const runId = pfx.slice(`runs/${category}/`.length, -1);
            if (RESERVED_RUN_IDS.has(runId) || runId === keepAny || !budgetLeft()) continue;
            ops += 1;
            const page = await bucket.list({ prefix: pfx, limit: 1000 });
            const newest = Math.max(0, ...(page.objects || []).map((o) => new Date(o.uploaded).getTime()));
            runs.push({ category, run_id: runId, newest_ms: newest || now });
        }
        const plan = retentionPlan({
            runs, saved: (savedIndex.saved || []).filter((r) => r.category === category), latest, now });
        const gone = new Set();
        for (const run of plan.unsaved) {
            if (await deletePrefix(`runs/${category}/${run.run_id}/`)) {
                report.unsaved_runs.push(`${category}/${run.run_id}`);
                gone.add(run.run_id);
            }
        }
        for (const row of plan.expiredSaved) {
            if (latest[category] === row.run_id) continue;
            if (!(await deletePrefix(`runs/${category}/${row.run_id}/`))) break;
            await bucket.delete([savedRunKey(category, row.run_id), blockKey(category, row.run_id)]);
            ops += 1;
            await updateIndexRow(env, category, row.run_id, null);
            report.expired_saved.push(`${category}/${row.run_id}`);
            gone.add(row.run_id);
        }
        if (gone.size) {
            const idx = await readJson(env, `runs/${category}/index.json`);
            if (idx && Array.isArray(idx.runs)) {
                idx.runs = idx.runs.filter((r) => !gone.has(r.run_id));
                await bucket.put(`runs/${category}/index.json`, JSON.stringify(idx),
                    { httpMetadata: { contentType: 'application/json' } });
            }
        }
    }
    report.deleted_keys = deleted;
    return report;
}

// ---------------------------------------------------------------- R2 helpers

// Objects are stored gzipped. R2 hands back the bytes plus the content-encoding we set at
// upload; if that header is not copied onto the response the browser receives gzip bytes
// labelled application/json and fails to parse them.
function r2Response(object, { contentType = 'application/json; charset=utf-8', cacheControl, request }) {
    const headers = new Headers({ 'content-type': contentType, 'cache-control': cacheControl });
    const encoding = object.httpMetadata && object.httpMetadata.contentEncoding;

    // THE WORKER INFLATES; IT DOES NOT PASS THE GZIP THROUGH (fixed 2026-12-07, the day
    // this first ran against the real edge).
    //
    // It used to set `content-encoding: gzip` and hand back the stored bytes. That is the
    // textbook answer and it does not survive Cloudflare: the edge does its own content
    // negotiation and compression on a Worker response, and what reached the browser was
    // gzip bytes WITHOUT the header. JSON.parse then died on byte one --
    // `Unexpected token ''` followed by a line of mojibake, which reads like corrupt data
    // and is actually a transport problem.
    //
    // Nothing caught it earlier because dev/serve.py gunzips on the way out (see
    // read_json_file), so every local test served plain JSON. The one path that mattered
    // was the one path nothing exercised until the site was live.
    //
    // Inflating here costs a little CPU on payloads of a few hundred KB and nothing else:
    // R2 still stores them gzipped, and the edge still compresses the response on the
    // wire, so the bytes crossing the network are the same size as before.
    let body = object.body;
    let inflated = false;
    if (encoding && encoding.toLowerCase() === 'gzip') {
        body = object.body.pipeThrough(new DecompressionStream('gzip'));
        inflated = true;
        // deliberately NO content-encoding header: the body is plain JSON from here on,
        // and claiming otherwise is the bug this replaced.
    } else if (encoding) {
        headers.set('content-encoding', encoding);
        headers.set('vary', 'accept-encoding');
    }

    // THE ETAG NAMES THE REPRESENTATION, NOT THE OBJECT (fixed 2026-12-07, straight
    // after the inflate above went live).
    //
    // An etag identifies the bytes a client would receive. R2's `httpEtag` identifies
    // the bytes R2 STORES, and the moment the Worker started inflating, those two
    // stopped being the same thing -- while the etag carried on saying they were.
    //
    // That is not a cosmetic distinction. Every browser that loaded the site before the
    // inflate landed holds a cached GZIP body under this etag. `no-cache` makes it
    // revalidate, the etag still matches, this returns 304, and the browser reuses the
    // body it already has -- the broken one. The fix deploys and the page stays broken,
    // per browser, until someone clears a cache. It showed up as /api/trends/panels
    // failing while the rest of the Trends tab worked: one payload's cache entry
    // survived the reload that replaced the others.
    //
    // Suffixing inside the quotes makes an old entry unmatchable, so revalidation
    // returns a full 200 with the inflated body exactly once and the cache self-heals.
    // No client has to be told anything.
    let etag = object.httpEtag;
    if (etag && inflated) {
        etag = /"$/.test(etag) ? `${etag.slice(0, -1)}~inflated"` : `${etag}~inflated`;
    }
    if (etag) {
        headers.set('etag', etag);
        // A reload of a 3 MB options payload should cost nothing once it is in the cache.
        const inm = request && request.headers.get('if-none-match');
        if (inm && inm === etag) {
            return new Response(null, { status: 304, headers });
        }
    }
    return new Response(body, { headers });
}

async function serveKey(env, key, options) {
    const object = await env.DASHBOARD_DATA.get(key);
    if (!object) {
        return jsonResponse({ error: 'not_found', key }, 404);
    }
    return r2Response(object, options);
}

// The daily trends payloads (steps 1-5 of the Trends redesign). These are NOT runs: they
// are a daily time series over the whole estate, so they live under their own `trends/`
// prefix and have their own route rather than being squeezed into `/api/run/...`, whose
// every URL contains a run id.
//
// TIERED, AND THE TIER IS IN THE PATH:
//   /api/trends/meta                 the window, and every caveat the data carries
//   /api/trends/company              ~130 KB, fetched on tab entry
//   /api/trends/cluster/{slug}       ~65 KB, when a cluster is selected
//   /api/trends/store/{branch}       ~39 KB, when a store is selected
//   /api/trends/insights             band 2, the ranked list
//   /api/trends/panels               band 2, the per-scope panels
//
// CACHING IS THE OPPOSITE OF A RUN'S. A run payload is immutable and cached for a year
// because a new run is a new URL. These keys are REWRITTEN IN PLACE by every rebuild, so
// caching them like that would pin a stale day on screen until someone cleared a browser.
// They revalidate instead, and the etag makes an unchanged payload cost one 304.
const TREND_SCOPES = new Set(['meta', 'company', 'cluster', 'store', 'insights', 'panels', 'funnel']);
const TREND_SHARDED = new Set(['cluster', 'store']);

async function handleTrends(match, url, env, request) {
    const [, scope, id] = match;
    if (!TREND_SCOPES.has(scope)) {
        return jsonResponse({ error: 'unknown_trend_scope', scope, known: [...TREND_SCOPES] }, 404);
    }
    // A sharded scope without an id, or an unsharded one with a spurious id, is a client
    // bug. Saying which it is beats a 404 that looks like missing data.
    if (TREND_SHARDED.has(scope) !== Boolean(id)) {
        return jsonResponse({
            error: TREND_SHARDED.has(scope) ? 'shard_id_required' : 'shard_id_not_allowed',
            scope, detail: TREND_SHARDED.has(scope)
                ? `/api/trends/${scope}/{id}` : `/api/trends/${scope}`,
        }, 400);
    }
    const key = id ? `trends/${scope}/${id}.json.gz`
        : `trends/${scope}.${scope === 'meta' ? 'json' : 'json.gz'}`;
    return serveKey(env, key, { cacheControl: 'no-cache', request });
}

// ---------------------------------------------------------------- existing routes
// Behaviour below is deliberately unchanged: Store Health runs on it.

async function handleDataRequest(match, url, env) {
    const key = DATA_KEYS[match[1]];
    if (!key) {
        return new Response(`Unknown dataset: ${match[1]}`, { status: 404 });
    }
    const object = await env.DASHBOARD_DATA.get(key);
    if (!object) {
        return new Response(`Data not yet generated: ${key}`, { status: 404 });
    }
    return new Response(object.body, {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}

async function handleSiteRequest(url, env) {
    // A directory request resolves to its index, so /v2/ works and nobody has to be
    // told to type /v2/index.html. "/" is the same rule with an empty directory name.
    let raw = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;

    // THE V2 SHELL IS THE SITE (2026-12-07). "/" used to serve the legacy page, which
    // linked out to /v2/ -- two documents, two navs, a full page load between them. The
    // shell now answers at the root and hosts Store Health in its own tab, so a reader
    // who opens the live link sees ONE site and never jumps between dashboards.
    //
    // Both of these are rewrites, NOT redirects, so the address bar keeps saying "/" and
    // a bookmarked /v2/ link keeps working without bouncing anyone.
    //
    // The legacy document is still served, at its own path, for two reasons: the shell's
    // Store Health tab frames it, and it stays reachable on its own for a side-by-side
    // comparison against the ported version when that lands. It is the SAME R2 object
    // (site/index.html) either way -- the file is not duplicated, only addressed twice.
    if (raw === '/index.html') {
        raw = '/v2/index.html';
    } else if (raw === '/legacy.html') {
        raw = '/index.html';
    }

    const path = raw.replace(/^\//, '');
    // R2 keys are flat strings, so ".." is not traversal here -- but a key built from
    // unvalidated path text is a habit worth not having, and such a request could only
    // ever 404 anyway. Decode first: "..%2F.." arrives encoded.
    let decoded = path;
    try { decoded = decodeURIComponent(path); } catch (e) { return new Response('Not found', { status: 404 }); }
    if (decoded.includes('..') || decoded.startsWith('/')) {
        return new Response('Not found', { status: 404 });
    }
    const object = await env.DASHBOARD_DATA.get(`site/${path}`);
    if (!object) {
        return new Response('Not found', { status: 404 });
    }
    const dot = path.lastIndexOf('.');
    const ext = dot === -1 ? '' : path.slice(dot);
    return new Response(object.body, {
        headers: {
            'content-type': CONTENT_TYPES[ext] || 'application/octet-stream',
            'cache-control': 'public, max-age=300',
        },
    });
}

// ---------------------------------------------------------------- run payloads

async function handleRunsIndex(match, url, env, request) {
    // Changes only when a run is published, so brief staleness is fine and this absorbs
    // every run-picker open.
    return serveKey(env, 'runs_index.json', {
        cacheControl: 'public, max-age=30, stale-while-revalidate=300', request,
    });
}

async function handleLatestPointer(match, url, env, request) {
    // The one thing that must never be stale: it is how a client discovers the newest run.
    return serveKey(env, `runs/${match[1]}/latest.json`, { cacheControl: 'no-store', request });
}

// 2026-12-14: the newest run of ANY type or status (export_run_files.py writes it). The
// header's "data as of" reads this, so a blocked or RPL run still moves the date -- while
// `latest` keeps meaning "the newest PASS fresh run", the one the tabs open on.
async function handleLatestAnyPointer(match, url, env, request) {
    return serveKey(env, `runs/${match[1]}/latest_any.json`, { cacheControl: 'no-store', request });
}

async function handleRunPayload(match, url, env, request) {
    const [, category, runId, payload] = match;
    if (RESERVED_RUN_IDS.has(runId)) {
        return jsonResponse({ error: 'reserved_run_id', runId,
            detail: 'Resolve /api/runs/{category}/latest to a concrete run id first.' }, 400);
    }
    if (!PAYLOADS.has(payload)) {
        return jsonResponse({ error: 'unknown_payload', payload, known: [...PAYLOADS] }, 404);
    }
    // A published run is immutable by construction and its id is in the path, so a new run
    // is a new URL. Cache it for a year.
    return serveKey(env, `runs/${category}/${runId}/${payload}.json.gz`, {
        cacheControl: 'public, max-age=31536000, immutable', request,
    });
}

async function handleMappingShard(match, url, env, request) {
    const [, category, runId] = match;
    const branch = url.searchParams.get('branch');
    if (branch !== null && !/^[A-Za-z0-9_-]{1,20}$/.test(branch)) {
        return jsonResponse({ error: 'bad_branch' }, 400);
    }
    const key = branch
        ? `runs/${category}/${runId}/mapping/${branch}.json.gz`
        : `runs/${category}/${runId}/mapping/_index.json`;
    return serveKey(env, key, { cacheControl: 'public, max-age=31536000, immutable', request });
}

async function handleExport(match, url, env, request) {
    const [, category, runId, file] = match;
    const object = await env.DASHBOARD_DATA.get(`runs/${category}/${runId}/exports/${file}`);
    if (!object) {
        return jsonResponse({ error: 'not_found', file }, 404);
    }
    const dot = file.lastIndexOf('.');
    return r2Response(object, {
        contentType: CONTENT_TYPES[dot === -1 ? '' : file.slice(dot)] || 'application/octet-stream',
        cacheControl: 'public, max-age=31536000, immutable', request,
    });
}

// ---------------------------------------------------------------- saved runs
//
// Added 2026-12-02 for Kanishk's "save the output of the run allocation", phase one of
// two: phase two tracks a saved order through its stages.
//
// THE FIRST WRITE PATH IN THIS WORKER, so the guards are stated rather than assumed:
//
//  * The site is behind Cloudflare Access, which is the authentication. This route adds
//    no auth of its own and must not be exposed without that gate.
//  * It writes under exactly one prefix, `saved_runs/`, and the key is built from the
//    route's own anchored patterns -- the category class is `(jeans|trousers)` and the
//    run-id class excludes "/". No request text reaches an R2 key unchecked, which is
//    the same guard the read routes rely on.
//  * It writes NOTHING under `runs/`. The published payloads are the evidence a run is
//    reconstructed from and nothing here may touch them.
//  * A second save of the same run is a 409, not an overwrite: overwriting would move
//    `saved_at` and, once stages exist, discard the history that is the point.
//
// Two objects, both small:
//   saved_runs/{category}/{run_id}.json   the record
//   saved_runs/_index.json                every record's summary, newest first
//
// The index is maintained on write rather than rebuilt by listing-and-fetching, because
// a list route that issues one R2 GET per saved run gets slower every time it is used.
// It is derived data: if it is ever lost, the per-run objects are the truth.

const SAVED_INDEX_KEY = 'saved_runs/_index.json';
//: Phase two adds the rest of the ladder here. Today a saved order has one stage, and a
//: field with one value is still worth having: it is what later records are compared to.
const SAVED_STAGE = 'SAVED';
const SAVED_INDEX_MAX = 500;

function savedRunKey(category, runId) {
    return `saved_runs/${category}/${runId}.json`;
}

/** Everything about a save request that is answerable without touching R2. */
export function validateSaveRequest(body) {
    const errors = [];
    const category = String((body && body.category) || '').toLowerCase();
    if (category !== 'jeans' && category !== 'trousers') errors.push('category must be jeans or trousers');

    const runId = String((body && body.run_id) || '');
    if (!runId) errors.push('run_id is required');
    else if (!/^[A-Za-z0-9_.-]{1,80}$/.test(runId)) errors.push('run_id has characters that are not allowed');
    else if (RESERVED_RUN_IDS.has(runId)) errors.push(`run_id ${runId} is reserved, not a run`);

    // Free text the operator typed, so it is bounded rather than trusted. These are the
    // only two fields a client may write; everything else on the record is stamped here.
    if (body && body.label !== undefined && String(body.label).length > 120) {
        errors.push('label must be 120 characters or fewer');
    }
    if (body && body.note !== undefined && String(body.note).length > 500) {
        errors.push('note must be 500 characters or fewer');
    }
    if (body && body.hold !== undefined && typeof body.hold !== 'boolean') {
        errors.push('hold must be a boolean');
    }
    return errors;
}

async function readJson(env, key) {
    const object = await env.DASHBOARD_DATA.get(key);
    if (!object) return null;
    try { return JSON.parse(await object.text()); } catch { return null; }
}

/**
 * "Is this run saved?" -- a QUESTION, so not-saved is a 200 with `saved: false`.
 *
 * It was a 404 for about an hour on 2026-12-02 and that was wrong twice over. The page
 * asks this on every load of the Run Configuration tab, so a 404 put a red line in the
 * console of a screen whose exit criterion is a clean one -- and more importantly, "no
 * record" is the ANSWER here, not a failure to find a document.
 */
async function handleSavedRunGet(match, url, env) {
    const [, category, runId] = match;
    const record = await readJson(env, savedRunKey(category, runId));
    return jsonResponse({ saved: Boolean(record), record: record || null, category, run_id: runId });
}

async function handleSavedRunsIndex(match, url, env) {
    const index = await readJson(env, SAVED_INDEX_KEY);
    // An absent index is an empty list, not an error: nothing has been saved yet.
    return jsonResponse({ saved: (index && index.saved) || [] });
}

async function handleSaveRun(match, url, env, request) {
    if (!env.DASHBOARD_DATA || typeof env.DASHBOARD_DATA.put !== 'function') {
        return jsonResponse({ error: 'not_configured',
            detail: 'The R2 binding is read-only here.' }, 501);
    }
    let body;
    try { body = await request.json(); } catch { return jsonResponse({ error: 'bad_json' }, 400); }

    const errors = validateSaveRequest(body);
    if (errors.length) return jsonResponse({ error: 'invalid', errors }, 400);

    const category = String(body.category).toLowerCase();
    const runId = String(body.run_id);

    // The run must EXIST. A fresh run has `meta`; an RPL run has no browsable payloads,
    // so its exports manifest (export_run_files.py, 2026-12-14) is what proves it ran.
    // Before that, every RPL save was a 404 and nothing could be downloaded.
    const published = await env.DASHBOARD_DATA.head(`runs/${category}/${runId}/meta.json.gz`);
    const manifest = await readJson(env, `runs/${category}/${runId}/exports/manifest.json`);
    if (!published && !manifest) {
        return jsonResponse({ error: 'not_published', category, run_id: runId }, 404);
    }

    const key = savedRunKey(category, runId);
    const existing = await readJson(env, key);
    if (existing) return jsonResponse({ error: 'already_saved', record: existing }, 409);

    const savedAt = new Date().toISOString();
    const record = {
        category,
        run_id: runId,
        saved_at: savedAt,
        // Stamped here, never taken from the client: a stage the browser could choose is
        // a stage the browser could skip.
        stage: SAVED_STAGE,
        stage_history: [{ stage: SAVED_STAGE, at: savedAt }],
        label: String(body.label || '').trim().slice(0, 120),
        note: String(body.note || '').trim().slice(0, 500),
        headline: body.headline || (manifest && manifest.headline) || null,
        run_status: body.run_status || (manifest && manifest.run_status) || null,
        as_of_ts: body.as_of_ts || (manifest && manifest.as_of_ts) || null,
        allocation_type: (manifest && manifest.allocation_type)
            || (runId.startsWith('RPL-') ? 'RPL' : 'FRESH'),
        files: (manifest && Object.keys(manifest.files || {})) || [],
        block: null,
    };

    // Hold the stock (topwear's "inventory blocked" rule). The engine subtracts every
    // active block from the next run's sources, until 10:00 IST the next day -- by then
    // the morning Unicommerce pull has caught up with the dispatch. Release removes it.
    const blockSrc = await readJson(env, `runs/${category}/${runId}/block.json`);
    // ON by default; `hold: false` saves without holding (2026-12-15).
    if (body.hold !== false && blockSrc && Array.isArray(blockSrc.lines) && blockSrc.lines.length) {
        const expiresAt = blockExpiry(new Date());
        await env.DASHBOARD_DATA.put(blockKey(category, runId), JSON.stringify({
            ...blockSrc, run_id: runId, category, saved_at: savedAt, expires_at: expiresAt,
        }), { httpMetadata: { contentType: 'application/json' } });
        record.block = { units: blockSrc.units || 0, expires_at: expiresAt, released_at: null };
    }
    await env.DASHBOARD_DATA.put(key, JSON.stringify(record),
        { httpMetadata: { contentType: 'application/json' } });

    // Index second, and a failure here is NOT reported as a failed save: the record is
    // written and is the truth. Saying "could not save" after it was saved would have
    // the operator click again and get a 409 they cannot explain.
    try {
        const index = (await readJson(env, SAVED_INDEX_KEY)) || { saved: [] };
        const rows = (index.saved || []).filter(
            (r) => !(r.category === category && r.run_id === runId));
        rows.unshift({
            category, run_id: runId, saved_at: savedAt, stage: SAVED_STAGE,
            label: record.label, run_status: record.run_status, as_of_ts: record.as_of_ts,
            headline: record.headline, allocation_type: record.allocation_type,
            files: record.files, block: record.block,
        });
        await env.DASHBOARD_DATA.put(SAVED_INDEX_KEY,
            JSON.stringify({ saved: rows.slice(0, SAVED_INDEX_MAX) }),
            { httpMetadata: { contentType: 'application/json' } });
    } catch (err) {
        return jsonResponse({ record, index_warning: String(err && err.message) }, 201);
    }
    return jsonResponse({ record }, 201);
}

// ---------------------------------------------------------------- stock blocks
//
// saved_runs/blocks/{category}/{run_id}.json -- read by the engine's stock_blocks.py.
// Same prefix guard as the saved records: keys are built only from the anchored route
// patterns.

function blockKey(category, runId) {
    return `saved_runs/blocks/${category}/${runId}.json`;
}

/** 10:00 IST on the next calendar day (IST), as an ISO string in UTC. */
export function blockExpiry(now) {
    const istMs = now.getTime() + 330 * 60_000;
    const ist = new Date(istMs);
    const next = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1, 10, 0, 0);
    return new Date(next - 330 * 60_000).toISOString();
}

async function updateIndexRow(env, category, runId, patch) {
    const index = (await readJson(env, SAVED_INDEX_KEY)) || { saved: [] };
    let rows = index.saved || [];
    rows = patch === null
        ? rows.filter((r) => !(r.category === category && r.run_id === runId))
        : rows.map((r) => (r.category === category && r.run_id === runId ? { ...r, ...patch } : r));
    await env.DASHBOARD_DATA.put(SAVED_INDEX_KEY, JSON.stringify({ saved: rows }),
        { httpMetadata: { contentType: 'application/json' } });
}

async function handleReleaseSavedRun(match, url, env) {
    const [, category, runId] = match;
    const record = await readJson(env, savedRunKey(category, runId));
    if (!record) return jsonResponse({ error: 'not_saved', category, run_id: runId }, 404);
    await env.DASHBOARD_DATA.delete(blockKey(category, runId));
    const block = { ...(record.block || { units: 0, expires_at: null }), released_at: new Date().toISOString() };
    const updated = { ...record, block };
    await env.DASHBOARD_DATA.put(savedRunKey(category, runId), JSON.stringify(updated),
        { httpMetadata: { contentType: 'application/json' } });
    await updateIndexRow(env, category, runId, { block });
    return jsonResponse({ record: updated });
}

async function handleDeleteSavedRun(match, url, env) {
    const [, category, runId] = match;
    // Deleting a save releases its stock too: a hold with no record behind it could
    // never be released from the UI.
    await env.DASHBOARD_DATA.delete(blockKey(category, runId));
    await env.DASHBOARD_DATA.delete(savedRunKey(category, runId));
    await updateIndexRow(env, category, runId, null);
    return jsonResponse({ deleted: true, category, run_id: runId });
}

async function handleBlocksList(match, url, env) {
    const category = match[1];
    const listed = await env.DASHBOARD_DATA.list({ prefix: `saved_runs/blocks/${category}/` });
    const now = Date.now();
    const blocks = [];
    for (const obj of listed.objects || []) {
        const b = await readJson(env, obj.key);
        if (!b) continue;
        const active = Boolean(b.expires_at) && Date.parse(b.expires_at) > now;
        blocks.push({ run_id: b.run_id, units: b.units || 0, expires_at: b.expires_at,
                      saved_at: b.saved_at || null, active });
    }
    return jsonResponse({ category, blocks,
        active_units: blocks.filter((b) => b.active).reduce((n, b) => n + b.units, 0) });
}

// ---------------------------------------------------------------- run trigger

// Mirrors the engine's RunConfig fields that are RUN settings. `exclude_sale_stock` was
// missing: it was added to RunConfig on 2026-10-08 and this allowlist was written against
// the rehaul working copy, which is behind. The Run Configuration tab offers the toggle,
// so without it here a legitimate setting came back as "unknown config key".
// validate_run_request.py reflects this list off the dataclass; this side cannot, so it
// is pinned by a test that reads the engine's own fields.
const RUN_CONFIG_KEYS = new Set([
    'delivery_filter_enabled', 'enable_colour_guardrail', 'enable_depth_fallback',
    'exclude_sale_stock', 'priority_method', 'include', 'exclude',
    // Added to RunConfig 2026-11-27: the per-run facility minimum. null means "use the
    // category's own threshold", 0 disables the pass for this run only.
    'minimum_facility_order_units',
    // Added to RunConfig 2026-12-01 (Kanishk). `included_windows` is the allowlist of
    // approved size windows; `enable_prepack_swap` folds the prepack pass into the fresh
    // engine. `excluded_windows` is a RunConfig field too but the UI never sends it --
    // FRESH gets the allowlist and RPL its own `rpl.excluded_windows` -- so it is
    // allowed here for a hand-crafted dispatch and nothing more.
    'included_windows', 'excluded_windows', 'enable_prepack_swap',
    // The prepack pass's own parameters, added to RunConfig the same day as the switch
    // that turns it on -- but NOT to this list, so the engine grew five settings the
    // dispatch layer silently refused. `enable_prepack_swap: true` with any of them set
    // came back as "unknown config key", which names the symptom and not the cause.
    // This is the second time this exact drift has happened (exclude_sale_stock,
    // 2026-10-08); test_run_dispatch.WorkerContractTests exists because of the first.
    //
    // CAUTION, and it is not fixed by this line: `prepack_used_codes` and
    // `prepack_code_last_used` ARE the no-reuse register, and the engine reads them only
    // from the caller -- `prepack_used_files.txt` is read by run_prepack_swap.py on the
    // operator's machine and by nothing in CI. So a dispatched run that enables the swap
    // without passing them runs with an EMPTY register and can hand out a prepack code
    // that is already on a dispatched workbook. Allowing the keys is what makes passing
    // them possible at all; making CI actually pass them is still outstanding.
    'prepack_cap', 'prepack_facilities', 'prepack_used_codes',
    'prepack_code_last_used', 'prepack_reuse_hours',
    // Added to RunConfig 2026-12-14. Default false: own-zone warehouse only. True: own
    // zone first, then the other zone. Read by both FRESH and RPL.
    'allow_cross_zone',
    // 2026-12-15: under-15 store x facility orders are topped up (TOPUP) or dropped (REMOVE).
    'facility_minimum_mode',
]);
// `bottomwear_v2_engine.APPROVED_WINDOW_KEYS`. The engine raises a ValueError on an
// unknown key, which would otherwise surface minutes into a run; and on a selection that
// leaves nothing, which this file checks for the same reason.
const APPROVED_WINDOWS = new Set([
    'XS-S-M-L-XL-XXL', 'XS-S-M-L-XL', 'S-M-L-XL-XXL', 'S-M-L-XL', 'M-L-XL-XXL', 'XS-S-M-L',
]);
const SELECTOR_DIMS = new Set([
    'branch_code', 'store_name', 'cluster', 'cluster_poc', 'fit', 'sku_group',
    'warehouse', 'facility', 'l1_category',
]);
const PRIORITY_METHODS = new Set(['FIT_NEED', 'TOTAL_NEED', 'MTD_TARGET']);
const ALLOCATION_TYPES = new Set(['FRESH', 'RPL']);
const RPL_KEYS = new Set(['max_held', 'excluded_windows', 'facility_minimum',
                          'pareto_pct', 'need_days', 'require_full_size']);
// The RPL eligibility rules (engine 2026-12-23). null switches a rule off for the run.
const RPL_NEED_DAYS_MAX = 60;
// RunConfig fields the replenishment engine never reads. Refused rather than forwarded:
// a run whose record claims a setting the engine ignored cannot be reproduced from its
// own metadata. `delivery_filter_enabled` is worse still -- the engine RAISES on it.
// `enable_prepack_swap` joined them on 2026-12-01: the replenishment engine shares
// build_size_curve and opts out of all three of that day's passes, so a record claiming
// it ran the prepack swap on an RPL run would be unreproducible from its own metadata.
const RPL_IGNORED = ['enable_colour_guardrail', 'enable_depth_fallback', 'priority_method',
                     'enable_prepack_swap'];

/** Approved-window checking, shared by the FRESH allowlist and the RPL denylist. */
function windowErrors(values, label) {
    if (!Array.isArray(values)) return [`${label} must be an array`];
    const bad = values.filter((w) => !APPROVED_WINDOWS.has(String(w).trim().toUpperCase()));
    if (bad.length) {
        return [`${label} has windows that are not approved: ${bad.join(', ')} `
            + `(approved: ${[...APPROVED_WINDOWS].join(', ')})`];
    }
    return [];
}

// Validate here, before any GitHub call, so a typo costs 100ms rather than failing 14
// minutes into a run. The engine's own config gate aborts a run whose selector matches
// nothing -- that has really happened -- so the cheap check is worth having twice.
// Exported for the test file only. Cloudflare reads `export default`; extra named exports
// are ignored by the runtime and do not affect the paste-deploy.
export function validateRunRequest(body) {
    const errors = [];
    const category = String(body.category || '').toLowerCase();
    if (category !== 'jeans' && category !== 'trousers') errors.push('category must be jeans or trousers');

    const mode = String(body.input_mode || 'SNAPSHOT').toUpperCase();
    if (mode !== 'SNAPSHOT' && mode !== 'SNOWFLAKE') {
        errors.push('input_mode must be SNAPSHOT or SNOWFLAKE (SYNTHETIC is test-only)');
    }
    if (mode === 'SNAPSHOT' && !body.snapshot_hash) errors.push('snapshot_hash required in SNAPSHOT mode');

    if (body.run_day && !/^\d{4}-\d{2}-\d{2}$/.test(String(body.run_day))) {
        errors.push('run_day must be YYYY-MM-DD');
    }

    const config = body.config || {};
    for (const key of Object.keys(config)) {
        if (!RUN_CONFIG_KEYS.has(key)) errors.push(`unknown config key: ${key}`);
    }
    if ('facility_minimum_mode' in config
        && !['TOPUP', 'REMOVE'].includes(String(config.facility_minimum_mode).toUpperCase())) {
        errors.push('facility_minimum_mode must be TOPUP or REMOVE');
    }

    const allocationType = String(body.allocation_type || 'FRESH').toUpperCase();
    if (allocationType === 'IST') {
        errors.push('allocation_type IST is not dispatchable yet: inter-store transfer '
            + 'runs through run_ist.py, which takes a different request');
    } else if (!ALLOCATION_TYPES.has(allocationType)) {
        errors.push(`allocation_type must be one of ${[...ALLOCATION_TYPES].join(', ')}`);
    } else if (allocationType === 'RPL') {
        if (config.delivery_filter_enabled) {
            errors.push('delivery_filter_enabled is not supported on an RPL run');
        }
        for (const key of RPL_IGNORED) {
            if (key in config) errors.push(`${key} has no effect on an RPL run`);
        }
        const rpl = body.rpl;
        if (rpl !== undefined) {
            if (typeof rpl !== 'object' || rpl === null || Array.isArray(rpl)) {
                errors.push('rpl must be an object');
            } else {
                for (const key of Object.keys(rpl)) {
                    if (!RPL_KEYS.has(key)) errors.push(`unknown rpl key: ${key}`);
                }
                if ('facility_minimum' in rpl && typeof rpl.facility_minimum !== 'boolean') {
                    errors.push('rpl.facility_minimum must be a boolean');
                }
                if ('excluded_windows' in rpl) {
                    errors.push(...windowErrors(rpl.excluded_windows, 'rpl.excluded_windows'));
                    // Excluding all six leaves the pass with nothing to try. The engine
                    // raises on it; saying so here costs 100ms instead of a dispatch.
                    if (Array.isArray(rpl.excluded_windows)
                        && rpl.excluded_windows.length >= APPROVED_WINDOWS.size) {
                        errors.push('rpl.excluded_windows leaves no approved window');
                    }
                }
                if ('pareto_pct' in rpl && rpl.pareto_pct !== null
                    && !(typeof rpl.pareto_pct === 'number' && rpl.pareto_pct > 0 && rpl.pareto_pct <= 100)) {
                    errors.push('rpl.pareto_pct must be a number in (0, 100], or null');
                }
                if ('need_days' in rpl && rpl.need_days !== null
                    && !(Number.isInteger(rpl.need_days) && rpl.need_days >= 1 && rpl.need_days <= RPL_NEED_DAYS_MAX)) {
                    errors.push(`rpl.need_days must be a whole number 1-${RPL_NEED_DAYS_MAX}, or null`);
                }
                if ('require_full_size' in rpl && typeof rpl.require_full_size !== 'boolean') {
                    errors.push('rpl.require_full_size must be a boolean');
                }
                const held = rpl.max_held;
                if (held !== undefined && held !== null && String(held).toLowerCase() !== 'none'
                    && !(Number.isInteger(Number(held)) && Number(held) >= 0)) {
                    errors.push("rpl.max_held must be a whole number >= 0, null, or 'none'");
                }
            }
        }
    }
    for (const key of ['delivery_filter_enabled', 'enable_colour_guardrail', 'enable_depth_fallback',
                       'exclude_sale_stock', 'enable_prepack_swap', 'allow_cross_zone']) {
        if (key in config && typeof config[key] !== 'boolean') errors.push(`${key} must be a boolean`);
    }
    // The window selection, checked against the engine's own approved set. An empty
    // `included_windows` is allowed and means "all six" -- the UI omits the key instead,
    // but a hand-crafted dispatch may spell it out.
    if ('included_windows' in config) {
        errors.push(...windowErrors(config.included_windows, 'included_windows'));
    }
    if ('excluded_windows' in config) {
        errors.push(...windowErrors(config.excluded_windows, 'excluded_windows'));
    }
    if (Array.isArray(config.included_windows) && Array.isArray(config.excluded_windows)) {
        const keep = new Set(config.included_windows.map((w) => String(w).trim().toUpperCase()));
        for (const w of config.excluded_windows) keep.delete(String(w).trim().toUpperCase());
        if (config.included_windows.length && !keep.size) {
            errors.push('included_windows and excluded_windows together leave no approved window');
        }
    } else if (Array.isArray(config.excluded_windows)
               && config.excluded_windows.length >= APPROVED_WINDOWS.size) {
        errors.push('excluded_windows leaves no approved window');
    }
    // null is meaningful here -- it is "use the category's value" -- so it is allowed
    // through, while a non-integer or negative is not. 0 is valid: it turns the pass off.
    const minUnits = config.minimum_facility_order_units;
    if (minUnits !== undefined && minUnits !== null
        && !(Number.isInteger(minUnits) && minUnits >= 0)) {
        errors.push('minimum_facility_order_units must be a whole number >= 0, or null');
    }
    if (config.priority_method && !PRIORITY_METHODS.has(config.priority_method)) {
        errors.push(`priority_method must be one of ${[...PRIORITY_METHODS].join(', ')}`);
    }
    for (const side of ['include', 'exclude']) {
        const selectors = config[side];
        if (selectors === undefined) continue;
        if (typeof selectors !== 'object' || selectors === null || Array.isArray(selectors)) {
            errors.push(`${side} must be an object of dimension -> values`);
            continue;
        }
        for (const [dim, values] of Object.entries(selectors)) {
            if (!SELECTOR_DIMS.has(dim)) errors.push(`${side}: unknown dimension ${dim}`);
            if (!Array.isArray(values)) { errors.push(`${side}.${dim} must be an array`); continue; }
            if (values.length > 500) errors.push(`${side}.${dim} has ${values.length} values (max 500)`);
            for (const value of values) {
                if (!/^[A-Za-z0-9_. -]{1,40}$/.test(String(value))) {
                    errors.push(`${side}.${dim}: bad value ${String(value).slice(0, 20)}`);
                    break;
                }
            }
        }
    }
    if (JSON.stringify(config).length > 8192) errors.push('config is too large (max 8 KB)');
    return { errors, category, mode, config, allocationType };
}

async function handleTriggerRun(match, url, env, request) {
    if (!env.GITHUB_PAT) return jsonResponse({ error: 'not_configured' }, 501);
    if (!ENGINE_REPO_READY) {
        return jsonResponse({
            error: 'engine_repo_not_ready',
            detail: `${ENGINE_REPO} does not exist yet; see rehaul phase P0.5.`,
        }, 501);
    }

    let body;
    try {
        body = await request.json();
    } catch (e) {
        return jsonResponse({ error: 'bad_json' }, 400);
    }

    const { errors, category, mode, config, allocationType } = validateRunRequest(body);
    if (errors.length) return jsonResponse({ error: 'invalid_request', errors }, 400);

    // workflow_dispatch returns 204 with no run id, so the Worker mints a token and the
    // workflow puts it in its run-name. That token is how every later poll finds the run.
    const token = crypto.randomUUID();

    // Scoped to THIS category AND THIS ENGINE, because the workflow's concurrency group
    // is `allocation-run-${category}-${allocation_type}` -- the two guards must agree, or
    // the Worker refuses a run that GitHub would happily have accepted. Since RPL and
    // FRESH write different artefacts they do not contend, and a category-only match
    // here would block a replenishment run behind a fresh one for no reason.
    //
    // The workflow's run-name is `<TYPE> <CATEGORY> - <token>`, which is what makes this
    // matchable. A run dispatched before run-name carried the type reads as neither and
    // is not matched; the workflow's own `concurrency` is still the correctness backstop.
    const inFlightPrefix = `${allocationType.toLowerCase()} ${category}`;
    const inFlight = await findRun(env, ALLOCATION_WORKFLOW_FILE, ENGINE_REPO, (run) =>
        (run.status === 'queued' || run.status === 'in_progress')
        && String(run.display_title || '').toLowerCase().includes(inFlightPrefix));

    // findRun returns undefined on an API ERROR and null when nothing matched -- three
    // outcomes, and they must not collapse. Treating undefined as "nothing in flight"
    // would let a transient GitHub hiccup wave through exactly the second dispatch this
    // guard exists to stop: a second click silently queues, and a third CANCELS the
    // pending one (GitHub keeps at most one pending per concurrency group) with nothing
    // on screen to explain it. Fail closed: the workflow's own `concurrency` is still the
    // correctness backstop, so refusing here costs a retry, not a run.
    if (inFlight === undefined) {
        return jsonResponse({
            error: 'in_flight_check_failed',
            detail: 'could not reach the GitHub API to check for a running allocation; '
                + 'not dispatching, because a second run would queue silently. Try again.',
        }, 503);
    }
    if (inFlight) {
        return jsonResponse({
            error: 'run_in_flight', html_url: inFlight.html_url,
            display_title: inFlight.display_title,
        }, 409);
    }

    const dispatch = await githubFetch(env,
        `https://api.github.com/repos/${ENGINE_REPO}/actions/workflows/${ALLOCATION_WORKFLOW_FILE}/dispatches`,
        {
            method: 'POST',
            body: JSON.stringify({
                ref: 'main',
                inputs: {
                    // UPPERCASE, because the workflow declares `category` as a CHOICE of
                    // [JEANS, TROUSERS] and GitHub validates a choice against its options
                    // -- `jeans` is not `JEANS`, and the whole dispatch comes back 422.
                    //
                    // The 422 was lucky. allocation-run.yml derives its working key with
                    //   CATEGORY_KEY: ${{ inputs.category == 'JEANS' && 'jeans' || 'trousers' }}
                    // so a lowercase `jeans` would not have matched that test and would
                    // have fallen through to 'trousers' -- every jeans run reporting its
                    // progress, and writing its in-flight record, under the wrong
                    // category. GitHub refusing the request is a far better outcome than
                    // the request succeeding quietly against the wrong book.
                    //
                    // Everything else here is already upper-cased by validateRunRequest
                    // (`mode`, `allocationType`); `category` was the one it lower-cased,
                    // because the REST of the Worker -- R2 keys, run ids, the response
                    // below -- is lowercase. The conversion belongs here, at the one
                    // boundary where the other vocabulary starts.
                    category: category.toUpperCase(),
                    input_mode: mode,
                    allocation_type: allocationType,
                    // Empty string, not '{}' -- the workflow reads '' as "no RPL block"
                    // and anything else as JSON, so an empty object would be a block.
                    rpl_json: body.rpl ? JSON.stringify(body.rpl) : '',
                    snapshot_hash: String(body.snapshot_hash || ''),
                    run_day: String(body.run_day || ''),
                    legacy_label: String(body.legacy_label || ''),
                    freshness_verified: body.freshness_verified ? 'true' : 'false',
                    config_json: JSON.stringify(config),
                    client_run_token: token,
                },
            }),
        });

    if (!dispatch.ok) {
        return jsonResponse({ error: 'dispatch_failed', status: dispatch.status }, 502);
    }
    return jsonResponse({ client_run_token: token, category }, 202);
}

async function handleRunProgress(match, url, env, request) {
    // Progress is read from R2, not the GitHub API: free, no rate limit, and it reports
    // real engine phases rather than "in_progress".
    const category = url.searchParams.get('cat');
    const token = url.searchParams.get('token');
    if (!/^(jeans|trousers)$/.test(String(category)) || !/^[A-Za-z0-9-]{1,64}$/.test(String(token))) {
        return jsonResponse({ error: 'bad_request' }, 400);
    }
    const object = await env.DASHBOARD_DATA.get(`runs/${category}/_inflight/${token}.json`);
    if (!object) return jsonResponse({ phase: null }, 404, 'no-store');
    return r2Response(object, { cacheControl: 'no-store', request });
}

// Plan E3: cached in-Worker for 10 s. The progress panel polls every few seconds and
// this route costs a GitHub API call, which is rate-limited where the R2 read is not.
// Per-isolate and therefore best-effort -- which is all a cache needs to be here, since
// a miss just costs one more API call.
const RUN_STATUS_TTL_MS = 10_000;
const runStatusCache = new Map();

export function _resetRunStatusCache() { runStatusCache.clear(); }

async function handleRunStatus(match, url, env) {
    // The authority on failure, and the fallback when the in-flight object never appears
    // because the job died before writing one.
    if (!env.GITHUB_PAT) return jsonResponse({ error: 'not_configured' }, 501);
    const token = url.searchParams.get('token');
    if (!/^[A-Za-z0-9-]{1,64}$/.test(String(token))) return jsonResponse({ error: 'bad_token' }, 400);

    const cached = runStatusCache.get(token);
    if (cached && Date.now() - cached.at < RUN_STATUS_TTL_MS) {
        return jsonResponse(cached.body);
    }

    const run = await findRun(env, ALLOCATION_WORKFLOW_FILE, ENGINE_REPO,
        (r) => String(r.display_title || '').includes(token));
    // An API error is NOT cached and is NOT reported as "no such run": a poller that
    // caches a transient failure shows a wrong terminal state for ten seconds.
    if (run === undefined) return jsonResponse({ error: 'github_api_error' }, 502);
    const body = run
        ? { status: run.status, conclusion: run.conclusion,
            created_at: run.created_at, html_url: run.html_url }
        : { status: null };
    runStatusCache.set(token, { at: Date.now(), body });
    return jsonResponse(body);
}

// ---------------------------------------------------------------- refresh (unchanged)

async function handleTriggerRefresh(match, url, env) {
    if (!env.GITHUB_PAT) {
        return new Response('Refresh trigger not configured yet (GITHUB_PAT secret missing).', { status: 501 });
    }
    const ghResponse = await githubFetch(env,
        `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${REFRESH_WORKFLOW_FILE}/dispatches`,
        { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
    return new Response(null, { status: ghResponse.status });
}

// Rewritten in place by every rebuild, so it revalidates rather than caching.
async function handleRplSim(match, url, env, request) {
    return serveKey(env, `rpl_sim/${match[1]}.json.gz`, { cacheControl: 'no-cache', request });
}

async function handleTriggerRplSim(match, url, env) {
    if (!env.GITHUB_PAT) return jsonResponse({ error: 'not_configured' }, 501);
    const ghResponse = await githubFetch(env,
        `https://api.github.com/repos/${ENGINE_REPO}/actions/workflows/${RPL_SIM_WORKFLOW_FILE}/dispatches`,
        { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
    return new Response(null, { status: ghResponse.status });
}

async function handleRplSimStatus(match, url, env) {
    if (!env.GITHUB_PAT) return jsonResponse({ error: 'not_configured' }, 501);
    const run = await findRun(env, RPL_SIM_WORKFLOW_FILE, ENGINE_REPO, () => true);
    if (run === undefined) return jsonResponse({ error: 'github_api_error' }, 502);
    if (!run) return jsonResponse({ status: null });
    return jsonResponse({ status: run.status, conclusion: run.conclusion,
                          created_at: run.created_at, html_url: run.html_url });
}

async function handleRefreshStatus(match, url, env) {
    if (!env.GITHUB_PAT) return jsonResponse({ error: 'not_configured' }, 501);
    const run = await findRun(env, REFRESH_WORKFLOW_FILE, GITHUB_REPO, () => true);
    if (run === undefined) return jsonResponse({ error: 'github_api_error' }, 502);
    if (!run) return jsonResponse({ status: null });
    return jsonResponse({
        status: run.status, conclusion: run.conclusion,
        created_at: run.created_at, html_url: run.html_url,
    });
}

// ---------------------------------------------------------------- github

function githubFetch(env, url, init = {}) {
    return fetch(url, {
        ...init,
        headers: {
            Authorization: `Bearer ${env.GITHUB_PAT}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'bottomwear-dashboard-worker',
        },
    });
}

// Returns the first matching run, null when none matched, undefined on an API error --
// three outcomes a caller must be able to tell apart.
async function findRun(env, workflowFile, repo, predicate) {
    const response = await githubFetch(env,
        `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/runs?per_page=20`);
    if (!response.ok) return undefined;
    const data = await response.json();
    return (data.workflow_runs || []).find(predicate) || null;
}

function jsonResponse(body, status = 200, cacheControl = 'no-store') {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'cache-control': cacheControl },
    });
}
