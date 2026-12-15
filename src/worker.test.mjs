// Worker contract tests.  Run:  node src/worker.test.mjs
//
// worker.js must stay ONE paste-deployable file with no imports, so these tests import it
// as a module and drive its fetch() with a fake R2 binding and a fake GitHub. That covers
// everything that can be wrong without a deploy: routing, the cache tiers, the gzip
// passthrough, 304s, the path-traversal guards, and request validation.
//
// What it cannot cover: that R2 actually holds the keys, and that Cloudflare accepts the
// paste. Both are checked after deploy.

import worker, { validateRunRequest, validateSaveRequest, _resetRunStatusCache, retentionPlan } from './worker.js';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); passed++; console.log(`  ok    ${name}`); }
    catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

// --- fakes -----------------------------------------------------------------

function makeEnv(objects = {}, { pat = 'test-pat' } = {}) {
    return {
        GITHUB_PAT: pat,
        DASHBOARD_DATA: {
            async get(key) {
                if (!(key in objects)) return null;
                const o = objects[key];
                // A GZIPPED OBJECT MUST BE REAL GZIP BYTES ON A REAL STREAM.
                // It used to be the string 'gz' with a contentEncoding label, which
                // was enough while the Worker only copied the header across -- and
                // that is exactly why these tests passed while the live site served
                // unreadable bytes. The Worker now inflates, so the fake has to be
                // something an inflate can actually run on.
                const gzipped = o.encoding === 'gzip';
                const text = String(o.body ?? '{}');
                return {
                    body: gzipped
                        ? new Response(gzipSync(Buffer.from(text))).body
                        : text,
                    // Real R2 objects carry text(); the saved-runs routes read with it
                    // rather than streaming a body they are about to JSON.parse anyway.
                    async text() { return text; },
                    httpEtag: o.etag ?? '"etag-' + key + '"',
                    httpMetadata: o.encoding ? { contentEncoding: o.encoding } : {},
                };
            },
        },
    };
}

const get = (path, headers = {}) => new Request(`https://x.test${path}`, { headers });
const post = (path, body) => new Request(`https://x.test${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
});

function fakeGitHub(handler) {
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => handler(String(url), init) ?? real(url, init);
    return () => { globalThis.fetch = real; };
}

// --- the existing routes must not move -------------------------------------

console.log('\nexisting behaviour (Store Health depends on it)');

await test('/api/data/denims serves the same key, no-store', async () => {
    const env = makeEnv({ 'denims.json': { body: '{"a":1}' } });
    const r = await worker.fetch(get('/api/data/denims'), env);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(r.headers.get('content-type'), 'application/json');
    assert.equal(await r.text(), '{"a":1}');
});

await test('an unknown dataset is still a plain-text 404', async () => {
    const r = await worker.fetch(get('/api/data/nope'), makeEnv());
    assert.equal(r.status, 404);
    assert.match(await r.text(), /Unknown dataset/);
});

await test('site requests still serve from site/ with max-age=300', async () => {
    const env = makeEnv({
        'site/index.html': { body: '<legacy>' },
        'site/v2/index.html': { body: '<shell>' },
        'site/styles.css': { body: 'body{}' },
    });
    const root = await worker.fetch(get('/'), env);
    assert.equal(root.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(root.headers.get('cache-control'), 'public, max-age=300');
    const css = await worker.fetch(get('/styles.css'), env);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
});

// THE REWRITE ITSELF, which had no test and so broke the one above silently when it
// landed. `/` serves the SHELL and `/legacy.html` serves the old document -- both
// rewrites, not redirects, so the status is 200 and the address bar does not move.
await test('/ serves the v2 shell and /legacy.html serves the old page', async () => {
    const env = makeEnv({
        'site/index.html': { body: '<legacy>' },
        'site/v2/index.html': { body: '<shell>' },
    });
    const root = await worker.fetch(get('/'), env);
    assert.equal(root.status, 200);
    assert.equal(await root.text(), '<shell>', '/ must serve site/v2/index.html');
    const legacy = await worker.fetch(get('/legacy.html'), env);
    assert.equal(legacy.status, 200);
    assert.equal(await legacy.text(), '<legacy>', '/legacy.html must serve site/index.html');
});

// --- cache tiers -----------------------------------------------------------

console.log('\ncache tiers');

await test('a run payload is immutable for a year', async () => {
    const env = makeEnv({ 'runs/jeans/R1/summary.json.gz': { body: '{"ok":1}', encoding: 'gzip' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/summary'), env);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.deepEqual(await r.json(), { ok: 1 }, 'and it must still be readable JSON');
});

await test('latest is never cached -- it is how a client finds the newest run', async () => {
    const env = makeEnv({ 'runs/trousers/latest.json': { body: '{"run_id":"R2"}' } });
    const r = await worker.fetch(get('/api/runs/trousers/latest'), env);
    assert.equal(r.headers.get('cache-control'), 'no-store');
});

await test('the runs index is briefly cacheable', async () => {
    const env = makeEnv({ 'runs_index.json': { body: '{"runs":[]}' } });
    const r = await worker.fetch(get('/api/runs/index'), env);
    assert.equal(r.headers.get('cache-control'), 'public, max-age=30, stale-while-revalidate=300');
});

await test('no content route accepts "latest" as a run id', async () => {
    // If this ever passes, the immutable tier is poisoned: a cached "latest" payload would
    // be served for a year after it stopped being latest.
    const env = makeEnv({ 'runs/jeans/latest/summary.json.gz': { body: 'gz' } });
    const r = await worker.fetch(get('/api/run/jeans/latest/summary'), env);
    const cc = r.headers.get('cache-control') || '';
    assert.ok(!cc.includes('immutable') || r.status === 404,
        'a run id of "latest" must not be served from the immutable tier');
});

// --- gzip + 304 ------------------------------------------------------------

console.log('\ngzip passthrough and conditional requests');

// THIS TEST USED TO ASSERT THE BUG.
//
// It was called "content-encoding is copied from R2 or the browser gets unreadable
// bytes" and it checked for `content-encoding: gzip` on the response -- the textbook
// answer, and the one that does not survive Cloudflare. The edge does its own content
// negotiation on a Worker response and the header was stripped, so the browser got gzip
// bytes labelled JSON and JSON.parse died on byte one. A green suite said it was fine.
//
// The contract is now the opposite: the WORKER inflates, and claims no encoding.
await test('a gzipped object is INFLATED by the Worker, not passed through', async () => {
    const env = makeEnv({ 'runs/jeans/R1/stores.json.gz': { body: '{"rows":3}', encoding: 'gzip' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/stores'), env);
    assert.equal(r.headers.get('content-encoding'), null,
        'claiming gzip is the bug this replaced: the body is plain JSON from here on');
    assert.deepEqual(await r.json(), { rows: 3 }, 'and it must parse');
});

// THE ETAG NAMES THE REPRESENTATION, NOT THE OBJECT.
//
// The inflate above changed the bytes a client receives while R2's own etag went on
// describing the bytes R2 stores. Every browser holding a pre-fix gzip body revalidated,
// matched, got a 304 and reused the broken body -- the fix deployed and the page stayed
// broken per browser until a cache was cleared. These two tests are that regression.
await test('an inflated response does not reuse the bare R2 etag', async () => {
    const env = makeEnv({ 'runs/jeans/R1/stores.json.gz': { body: '{"rows":3}', encoding: 'gzip', etag: '"abc"' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/stores'), env);
    assert.equal(r.headers.get('etag'), '"abc~inflated"');
});

await test('a cached pre-inflate etag must MISS, so the stale body is replaced', async () => {
    const env = makeEnv({ 'runs/jeans/R1/stores.json.gz': { body: '{"rows":3}', encoding: 'gzip', etag: '"abc"' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/stores', { 'if-none-match': '"abc"' }), env);
    assert.equal(r.status, 200, 'a 304 here would hand the browser back its gzip body');
    assert.deepEqual(await r.json(), { rows: 3 });
    // And the new etag DOES match itself, so the cache settles after exactly one miss.
    const again = await worker.fetch(
        get('/api/run/jeans/R1/stores', { 'if-none-match': '"abc~inflated"' }), env);
    assert.equal(again.status, 304);
});

await test('a matching If-None-Match returns 304 with no body', async () => {
    const env = makeEnv({ 'runs/jeans/R1/options.json.gz': { body: 'gz', etag: '"abc"' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/options', { 'if-none-match': '"abc"' }), env);
    assert.equal(r.status, 304);
    assert.equal(await r.text(), '');
});

await test('a stale If-None-Match still returns the body', async () => {
    const env = makeEnv({ 'runs/jeans/R1/options.json.gz': { body: 'fresh', etag: '"new"' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/options', { 'if-none-match': '"old"' }), env);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'fresh');
});

// --- guards ----------------------------------------------------------------

console.log('\npath and input guards');

await test('an unknown payload name is refused by the allowlist', async () => {
    const env = makeEnv({ 'runs/jeans/R1/secrets.json.gz': { body: 'x' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/secrets'), env);
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error, 'unknown_payload');
});

await test('a traversal attempt never reaches an R2 key', async () => {
    let askedFor = null;
    const env = makeEnv();
    env.DASHBOARD_DATA.get = async (k) => { askedFor = k; return null; };
    await worker.fetch(get('/api/run/jeans/..%2F..%2Fdenims/summary'), env);
    assert.ok(askedFor === null || !askedFor.includes('..'),
        `a key containing ".." was requested: ${askedFor}`);
});

await test('an unknown category does not match a run route', async () => {
    const env = makeEnv({ 'site/api/run/shirts/R1/summary': { body: 'x' } });
    const r = await worker.fetch(get('/api/run/shirts/R1/summary'), env);
    assert.notEqual(r.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});

await test('a malformed branch on a mapping shard is a 400', async () => {
    const r = await worker.fetch(get('/api/run/jeans/R1/mapping?branch=../x'), makeEnv());
    assert.equal(r.status, 400);
});

await test('mapping with no branch serves the shard index', async () => {
    const env = makeEnv({ 'runs/jeans/R1/mapping/_index.json': { body: '{"branches":[]}' } });
    const r = await worker.fetch(get('/api/run/jeans/R1/mapping'), env);
    assert.equal(r.status, 200);
});

// --- run trigger validation ------------------------------------------------

console.log('\ntrigger-run validation (before any GitHub call)');

async function triggerErrors(body) {
    let calledGitHub = false;
    const restore = fakeGitHub(() => { calledGitHub = true; return new Response('{}', { status: 200 }); });
    try {
        const r = await worker.fetch(post('/api/trigger-run', body), makeEnv());
        const json = await r.json().catch(() => ({}));
        return { status: r.status, json, calledGitHub };
    } finally { restore(); }
}

// The engine repo was pushed 2026-11-20 (P0.5) and ENGINE_REPO_READY is now true, so
// validation -- not the repo gate -- is what a bad request meets first. These two tests
// previously asserted 501 from the gate; that was the right assertion for a world where
// the repo did not exist, and the wrong one now.
await test('SYNTHETIC is rejected outright -- it is test-only', async () => {
    const { status, json, calledGitHub } = await triggerErrors(
        { category: 'jeans', input_mode: 'SYNTHETIC', snapshot_hash: 'abc' });
    assert.equal(status, 400);
    assert.equal(json.error, 'invalid_request');
    assert.ok(json.errors.some((e) => e.includes('SYNTHETIC')), json.errors);
    assert.equal(calledGitHub, false, 'a bad request must cost no GitHub call at all');
});

await test('a bad request is refused before any GitHub call, not 14 minutes in', async () => {
    const { status, calledGitHub } = await triggerErrors({ category: 'banana' });
    assert.equal(status, 400);
    assert.equal(calledGitHub, false);
});

await test('trigger-run is 501 without a PAT', async () => {
    const r = await worker.fetch(post('/api/trigger-run', { category: 'jeans' }), makeEnv({}, { pat: null }));
    assert.equal(r.status, 501);
});

const ok = (b) => validateRunRequest(b).errors;

await test('a well-formed request has no errors', () => {
    assert.deepEqual(ok({ category: 'trousers', input_mode: 'SNAPSHOT', snapshot_hash: 'abc',
        config: { priority_method: 'FIT_NEED', enable_colour_guardrail: true,
                  exclude: { branch_code: ['89', '171'] } } }), []);
});

await test('SYNTHETIC is refused -- production rejects synthetic input', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SYNTHETIC' })
        .some((e) => e.includes('SYNTHETIC is test-only')));
});

await test('SNAPSHOT mode without a snapshot hash is refused', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT' })
        .some((e) => e.includes('snapshot_hash required')));
});

await test('SNOWFLAKE mode needs no snapshot hash -- it produces its own', () => {
    // The contract the Run Allocation button now depends on. The run extracts live and
    // the snapshot is its OUTPUT, so there is no hash for the caller to supply and
    // demanding one would reject every live run. Guards against someone "tidying" the
    // SNAPSHOT-only condition in validateRunRequest into an unconditional one.
    assert.deepEqual(ok({ category: 'jeans', input_mode: 'SNOWFLAKE' }), []);
});

await test('an unknown category is refused', () => {
    assert.ok(ok({ category: 'shirts' }).some((e) => e.includes('jeans or trousers')));
});

await test('l1_category is an accepted selector dimension', () => {
    // Added to the engine 2026-10-07; the UI must be able to drive a tier-filtered run.
    assert.deepEqual(ok({ category: 'trousers', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { include: { l1_category: ['LUXE'] } } }), []);
});

await test('an unknown selector dimension is refused', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { exclude: { colour: ['Blue'] } } }).some((e) => e.includes('unknown dimension')));
});

await test('an unknown priority method is refused', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { priority_method: 'VIBES' } }).some((e) => e.includes('priority_method')));
});

await test('a non-boolean flag is refused rather than coerced', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { enable_colour_guardrail: 'yes' } }).some((e) => e.includes('must be a boolean')));
});

await test('more than 500 selector values is refused', () => {
    const many = Array.from({ length: 501 }, (_, i) => String(i));
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { exclude: { branch_code: many } } }).some((e) => e.includes('max 500')));
});

await test('an injection-shaped selector value is refused', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { exclude: { branch_code: ['89; rm -rf /'] } } }).some((e) => e.includes('bad value')));
});

await test('a malformed run_day is refused', () => {
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h', run_day: '07-10-26' })
        .some((e) => e.includes('YYYY-MM-DD')));
});

await test('an oversized config is refused', () => {
    const big = Array.from({ length: 400 }, (_, i) => 'X'.repeat(30) + i);
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'h',
        config: { exclude: { branch_code: big } } }).some((e) => e.includes('too large')));
});
await test('run-progress rejects a bad token before touching R2', async () => {
    let touched = false;
    const env = makeEnv();
    env.DASHBOARD_DATA.get = async () => { touched = true; return null; };
    const r = await worker.fetch(get('/api/run-progress?cat=jeans&token=../../etc'), env);
    assert.equal(r.status, 400);
    assert.equal(touched, false);
});

await test('run-progress returns a null phase when nothing is in flight', async () => {
    const r = await worker.fetch(get('/api/run-progress?cat=jeans&token=abc-123'), makeEnv());
    assert.equal(r.status, 404);
    assert.equal((await r.json()).phase, null);
});

// --- refresh (unchanged) ---------------------------------------------------

console.log('\nrefresh relay');

await test('refresh-status reports a github api error as 502, not as "no runs"', async () => {
    const restore = fakeGitHub(() => new Response('nope', { status: 500 }));
    try {
        const r = await worker.fetch(get('/api/refresh-status'), makeEnv());
        assert.equal(r.status, 502);
    } finally { restore(); }
});

await test('refresh-status surfaces the latest run', async () => {
    const restore = fakeGitHub(() => new Response(JSON.stringify({
        workflow_runs: [{ status: 'completed', conclusion: 'success', created_at: 't', html_url: 'u' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
        const r = await worker.fetch(get('/api/refresh-status'), makeEnv());
        const j = await r.json();
        assert.equal(j.status, 'completed');
        assert.equal(j.conclusion, 'success');
    } finally { restore(); }
});

// --- the in-flight guard, post-P0.5 -----------------------------------------
// Three defects fixed on 2026-11-23, each pinned here. The workflow's `concurrency`
// group is the correctness backstop; this 409 is the UX guard, and a UX guard that
// fails open is not a guard.

console.log('\nin-flight guard');

function githubRuns(runs, { ok: isOk = true } = {}) {
    return fakeGitHub((url, init) => {
        if ((init && init.method) === 'POST') return new Response(null, { status: 204 });
        if (!isOk) return new Response('rate limited', { status: 403 });
        return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
    });
}

const goodBody = {
    category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'abc123',
    config: { priority_method: 'FIT_NEED' },
};

await test('a running allocation in the SAME category is refused with 409 and its link', async () => {
    const restore = githubRuns([{ status: 'in_progress', html_url: 'https://gh/run/1',
                                  display_title: 'FRESH JEANS - tok-1' }]);
    try {
        const r = await worker.fetch(post('/api/trigger-run', goodBody), makeEnv());
        assert.equal(r.status, 409);
        const json = await r.json();
        assert.equal(json.error, 'run_in_flight');
        // The UI attaches to the running job instead of starting a second one.
        assert.equal(json.html_url, 'https://gh/run/1');
    } finally { restore(); }
});

await test('a running allocation in the OTHER category does NOT block this one', async () => {
    // The workflow's concurrency group is per-category. If the Worker refused across
    // categories the two guards would disagree, and a trousers run GitHub would have
    // accepted would be refused with no way to tell why.
    const restore = githubRuns([{ status: 'in_progress', html_url: 'https://gh/run/2',
                                  display_title: 'FRESH TROUSERS - tok-2' }]);
    try {
        const r = await worker.fetch(post('/api/trigger-run', goodBody), makeEnv());
        assert.equal(r.status, 202);
        assert.ok((await r.json()).client_run_token);
    } finally { restore(); }
});

await test('a GitHub API error FAILS CLOSED rather than dispatching blindly', async () => {
    // findRun returns undefined on an API error and null when nothing matched. Collapsing
    // the two let a transient hiccup wave through the second dispatch this guard exists
    // to stop -- and a third click then CANCELS the pending one, silently.
    const restore = githubRuns([], { ok: false });
    try {
        const r = await worker.fetch(post('/api/trigger-run', goodBody), makeEnv());
        assert.equal(r.status, 503);
        assert.equal((await r.json()).error, 'in_flight_check_failed');
    } finally { restore(); }
});

await test('a finished run does not block a new one', async () => {
    const restore = githubRuns([{ status: 'completed', conclusion: 'success',
                                  display_title: 'alloc JEANS - tok-old' }]);
    try {
        const r = await worker.fetch(post('/api/trigger-run', goodBody), makeEnv());
        assert.equal(r.status, 202);
    } finally { restore(); }
});

await test('a clean dispatch returns 202 and the token the workflow will echo', async () => {
    let dispatched = null;
    const restore = fakeGitHub((url, init) => {
        if ((init && init.method) === 'POST') { dispatched = JSON.parse(init.body); return new Response(null, { status: 204 }); }
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    });
    try {
        const r = await worker.fetch(post('/api/trigger-run', goodBody), makeEnv());
        assert.equal(r.status, 202);
        const json = await r.json();
        assert.ok(json.client_run_token, 'the Worker mints the token: dispatch returns 204 with no run id');
        assert.equal(dispatched.inputs.client_run_token, json.client_run_token,
            'the token the caller polls with must be the one the workflow receives');
        // UPPERCASE. allocation-run.yml declares `category` as a choice of
        // [JEANS, TROUSERS] and GitHub validates a choice against its options, so
        // lowercase is a flat 422. This test asserted 'jeans' and so asserted the bug.
        // Worse than the 422: the workflow derives its key with
        //   CATEGORY_KEY: inputs.category == 'JEANS' && 'jeans' || 'trousers'
        // so a lowercase value would have run every jeans dispatch as trousers.
        assert.equal(dispatched.inputs.category, 'JEANS');
        assert.equal(dispatched.inputs.input_mode, 'SNAPSHOT');
        // The Worker's OWN vocabulary stays lowercase -- R2 keys, run ids and this
        // response body -- so the client gets back what it sent.
        assert.equal(json.category, 'jeans');
    } finally { restore(); }
});

await test('exclude_sale_stock is accepted -- it is a real RunConfig field', () => {
    // Added to RunConfig 2026-10-08. The allowlist was written against the rehaul copy,
    // which is behind, so the Run Configuration tab offered a toggle the Worker refused.
    assert.deepEqual(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'a',
        config: { exclude_sale_stock: true } }), []);
    assert.ok(ok({ category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'a',
        config: { exclude_sale_stock: 'yes' } }).length, 'still type-checked');
});

// --- run-status caching ------------------------------------------------------

console.log('\nrun-status cache');

await test('run-status is cached for 10 s so the progress panel does not burn rate limit', async () => {
    _resetRunStatusCache();
    let calls = 0;
    const restore = fakeGitHub(() => {
        calls += 1;
        return new Response(JSON.stringify({ workflow_runs: [
            { status: 'in_progress', conclusion: null, created_at: 'T', html_url: 'u',
              display_title: 'alloc JEANS - tok-cache' }] }), { status: 200 });
    });
    try {
        const first = await worker.fetch(get('/api/run-status?token=tok-cache'), makeEnv());
        const second = await worker.fetch(get('/api/run-status?token=tok-cache'), makeEnv());
        assert.equal(first.status, 200);
        assert.equal((await second.json()).status, 'in_progress');
        assert.equal(calls, 1, 'the second poll must be served from cache');
    } finally { restore(); }
});

await test('an API error is reported as 502 and is NEVER cached', async () => {
    // Caching a transient failure would show a wrong terminal state for ten seconds.
    _resetRunStatusCache();
    let calls = 0;
    const restore = fakeGitHub(() => { calls += 1; return new Response('nope', { status: 500 }); });
    try {
        const r = await worker.fetch(get('/api/run-status?token=tok-err'), makeEnv());
        assert.equal(r.status, 502);
        await worker.fetch(get('/api/run-status?token=tok-err'), makeEnv());
        assert.equal(calls, 2, 'a failure must not be cached');
    } finally { restore(); }
});


// --- P11: the legacy payload is retired ------------------------------------
// Store Health's own data stays forever. The ~6.5 MB allocation blob that index.html
// fetched on EVERY page load does not -- nothing reads it since P11.

console.log('\nP11 legacy payload');

await test('Store Health data still serves -- it stays forever', async () => {
    for (const key of ['denims', 'trousers']) {
        const env = makeEnv({ [`${key}.json`]: { body: '{"a":1}' } });
        const r = await worker.fetch(get(`/api/data/${key}`), env);
        assert.equal(r.status, 200, `${key} must keep working`);
    }
});

await test('the allocation payload routes are gone', async () => {
    // Retiring the ROUTE, not deleting the R2 objects: a route is reversible, data is not.
    for (const key of ['allocation-denims', 'allocation-trousers']) {
        const env = makeEnv({ [`${key}.json`]: { body: '{"a":1}' } });
        const r = await worker.fetch(get(`/api/data/${key}`), env);
        assert.equal(r.status, 404, `${key} must no longer be served`);
    }
});



// -- RPL dispatch -----------------------------------------------------------

const rplBase = { category: 'jeans', input_mode: 'SNAPSHOT', snapshot_hash: 'abc' };

await test('FRESH is the default, so a request written before RPL still means fresh', () => {
    assert.deepEqual(ok({ ...rplBase, config: {} }), []);
    assert.equal(validateRunRequest({ ...rplBase, config: {} }).allocationType, 'FRESH');
});

await test('an RPL request is accepted with its own block', () => {
    assert.deepEqual(ok({ ...rplBase, allocation_type: 'RPL', config: { exclude_sale_stock: false },
        rpl: { max_held: 18, excluded_windows: ['M-L-XL-XXL'], facility_minimum: false } }), []);
});

await test("max_held accepts 'none' -- that is the absence of a bar, not a number", () => {
    assert.deepEqual(ok({ ...rplBase, allocation_type: 'RPL', config: {}, rpl: { max_held: 'none' } }), []);
    assert.ok(ok({ ...rplBase, allocation_type: 'RPL', config: {}, rpl: { max_held: 'lots' } })
        .some((e) => e.includes('max_held')));
});

await test('an RPL run is refused the settings its engine would ignore', () => {
    const errors = ok({ ...rplBase, allocation_type: 'RPL',
        config: { enable_colour_guardrail: true, enable_depth_fallback: true,
                  priority_method: 'FIT_NEED' } });
    for (const key of ['enable_colour_guardrail', 'enable_depth_fallback', 'priority_method']) {
        assert.ok(errors.some((e) => e.includes(key)), key + ' must be refused on RPL');
    }
});

await test('the delivery filter is refused on RPL -- the engine raises on it', () => {
    assert.ok(ok({ ...rplBase, allocation_type: 'RPL', config: { delivery_filter_enabled: true } })
        .some((e) => e.includes('delivery_filter_enabled')));
    assert.deepEqual(ok({ ...rplBase, config: { delivery_filter_enabled: true } }), []);
});

await test('IST says why it cannot be dispatched rather than failing obscurely', () => {
    assert.ok(ok({ ...rplBase, allocation_type: 'IST', config: {} })
        .some((e) => e.includes('run_ist.py')));
});

await test('an unknown engine is refused, never quietly treated as fresh', () => {
    assert.ok(ok({ ...rplBase, allocation_type: 'MAGIC', config: {} })
        .some((e) => e.includes('allocation_type')));
});

await test('unknown rpl keys are refused, like unknown config keys', () => {
    assert.ok(ok({ ...rplBase, allocation_type: 'RPL', config: {}, rpl: { depth: 12 } })
        .some((e) => e.includes('unknown rpl key')));
});

await test('a running FRESH jeans run does NOT block an RPL jeans run', async () => {
    // They write different artefacts and the workflow's concurrency group now carries
    // the engine, so the Worker must not refuse what GitHub would accept.
    const restore = githubRuns([{ status: 'in_progress', html_url: 'https://gh/run/9',
                                  display_title: 'FRESH JEANS - tok-9' }]);
    try {
        const r = await worker.fetch(post('/api/trigger-run',
            { ...rplBase, allocation_type: 'RPL', config: {} }), makeEnv());
        assert.equal(r.status, 202, 'a replenishment run is not blocked by a fresh one');
    } finally { restore(); }
});

await test('a running RPL jeans run DOES block a second RPL jeans run', async () => {
    const restore = githubRuns([{ status: 'in_progress', html_url: 'https://gh/run/8',
                                  display_title: 'RPL JEANS - tok-8' }]);
    try {
        const r = await worker.fetch(post('/api/trigger-run',
            { ...rplBase, allocation_type: 'RPL', config: {} }), makeEnv());
        assert.equal(r.status, 409);
    } finally { restore(); }
});


// -- the per-run facility minimum (RunConfig, 2026-11-27) --------------------

await test('minimum_facility_order_units is accepted -- it is a real RunConfig field', () => {
    assert.deepEqual(ok({ ...rplBase, config: { minimum_facility_order_units: 0 } }), []);
    assert.deepEqual(ok({ ...rplBase, config: { minimum_facility_order_units: 20 } }), []);
});

await test('null is allowed: it MEANS "use the category of the run as-is"', () => {
    assert.deepEqual(ok({ ...rplBase, config: { minimum_facility_order_units: null } }), []);
});

await test('a nonsense facility minimum is refused', () => {
    for (const bad of ['fifteen', -1, 2.5]) {
        assert.ok(ok({ ...rplBase, config: { minimum_facility_order_units: bad } })
            .some((e) => e.includes('minimum_facility_order_units')), `${bad} must be refused`);
    }
});

// -- size windows and the prepack swap (RunConfig, 2026-12-01) ---------------

await test('the window allowlist is accepted, and an unapproved key is not', () => {
    assert.deepEqual(ok({ ...rplBase, allocation_type: 'FRESH',
        config: { included_windows: ['S-M-L-XL', 'XS-S-M-L'] } }), []);
    assert.ok(ok({ ...rplBase, allocation_type: 'FRESH',
        config: { included_windows: ['L-XL-ONLY'] } })
        .some((e) => e.includes('not approved')),
        'the engine raises a ValueError on one, 14 minutes in');
});

await test('a selection that leaves no window is refused before dispatch', () => {
    assert.ok(ok({ ...rplBase, allocation_type: 'FRESH', config: {
        included_windows: ['S-M-L-XL'], excluded_windows: ['S-M-L-XL'],
    } }).some((e) => e.includes('leave no approved window')));
    assert.ok(ok({ ...rplBase, allocation_type: 'RPL', rpl: { excluded_windows: [
        'XS-S-M-L-XL-XXL', 'XS-S-M-L-XL', 'S-M-L-XL-XXL', 'S-M-L-XL', 'M-L-XL-XXL', 'XS-S-M-L',
    ] } }).some((e) => e.includes('leaves no approved window')));
});

await test('rpl.excluded_windows is checked against the approved set too', () => {
    assert.deepEqual(ok({ ...rplBase, allocation_type: 'RPL',
        rpl: { excluded_windows: ['M-L-XL-XXL'] } }), []);
    assert.ok(ok({ ...rplBase, allocation_type: 'RPL',
        rpl: { excluded_windows: ['NOT-A-WINDOW'] } }).some((e) => e.includes('not approved')));
});

await test('enable_prepack_swap is a FRESH boolean and is refused on RPL', () => {
    assert.deepEqual(ok({ ...rplBase, allocation_type: 'FRESH',
        config: { enable_prepack_swap: true } }), []);
    assert.ok(ok({ ...rplBase, allocation_type: 'FRESH',
        config: { enable_prepack_swap: 'yes' } }).some((e) => e.includes('must be a boolean')));
    // The replenishment engine opts out of the pass; a record claiming it ran could not
    // be reproduced from its own metadata.
    assert.ok(ok({ ...rplBase, allocation_type: 'RPL',
        config: { enable_prepack_swap: true } })
        .some((e) => e.includes('enable_prepack_swap has no effect')));
});

// -- saving a run's output (2026-12-02) --------------------------------------

await test('a save request is validated before anything is written', () => {
    assert.deepEqual(validateSaveRequest({ category: 'jeans', run_id: 'BWV2-1' }), []);
    assert.ok(validateSaveRequest({ category: 'shirts', run_id: 'x' })
        .some((e) => e.includes('category')));
    assert.ok(validateSaveRequest({ category: 'jeans', run_id: '' })
        .some((e) => e.includes('run_id is required')));
    // The path-traversal guard, stated as a test rather than trusted to the route regex.
    assert.ok(validateSaveRequest({ category: 'jeans', run_id: '../../site/index.html' })
        .some((e) => e.includes('not allowed')));
    assert.ok(validateSaveRequest({ category: 'jeans', run_id: 'latest' })
        .some((e) => e.includes('reserved')));
    assert.ok(validateSaveRequest({ category: 'jeans', run_id: 'BWV2-1', label: 'x'.repeat(121) })
        .some((e) => e.includes('label')));
});

/** An R2 fake that can be written to, for the save route only. */
function makeWritableEnv(objects = {}) {
    const env = makeEnv(objects);
    env.DASHBOARD_DATA.head = async (key) => (key in objects ? { key } : null);
    env.DASHBOARD_DATA.put = async (key, value) => { objects[key] = { body: value }; };
    env.DASHBOARD_DATA.delete = async (key) => { delete objects[key]; };
    env.DASHBOARD_DATA.list = async ({ prefix }) => ({
        objects: Object.keys(objects).filter((k) => k.startsWith(prefix)).map((key) => ({ key })) });
    env._objects = objects;
    return env;
}

await test('saving an unpublished run is a 404, not a record pointing at nothing', async () => {
    const env = makeWritableEnv({});
    const response = await worker.fetch(
        post('/api/saved-runs', { category: 'jeans', run_id: 'BWV2-nope' }), env);
    assert.equal(response.status, 404);
    assert.equal(Object.keys(env._objects).length, 0, 'nothing was written');
});

await test('a save writes the record and the index, and stamps the stage itself', async () => {
    const env = makeWritableEnv({ 'runs/jeans/BWV2-1/meta.json.gz': { body: '{}' } });
    const response = await worker.fetch(post('/api/saved-runs', {
        category: 'jeans', run_id: 'BWV2-1', label: 'dec 1 drop',
        // A client-chosen stage must be ignored: the server owns the ladder.
        stage: 'DISPATCHED', saved_at: '1999-01-01T00:00:00Z',
    }), env);
    assert.equal(response.status, 201);
    const json = await response.json();
    assert.equal(json.record.stage, 'SAVED');
    assert.notEqual(json.record.saved_at, '1999-01-01T00:00:00Z');
    assert.deepEqual(json.record.stage_history.map((s) => s.stage), ['SAVED']);
    assert.equal(json.record.label, 'dec 1 drop');

    const stored = JSON.parse(env._objects['saved_runs/jeans/BWV2-1.json'].body);
    assert.equal(stored.run_id, 'BWV2-1');
    const index = JSON.parse(env._objects['saved_runs/_index.json'].body);
    assert.equal(index.saved[0].run_id, 'BWV2-1');
});

await test('a second save is a 409 carrying the first record, never an overwrite', async () => {
    const first = JSON.stringify({ run_id: 'BWV2-1', saved_at: '2026-12-02T09:00:00Z', stage: 'SAVED' });
    const env = makeWritableEnv({
        'runs/jeans/BWV2-1/meta.json.gz': { body: '{}' },
        'saved_runs/jeans/BWV2-1.json': { body: first },
    });
    const response = await worker.fetch(
        post('/api/saved-runs', { category: 'jeans', run_id: 'BWV2-1' }), env);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).record.saved_at, '2026-12-02T09:00:00Z');
    assert.equal(env._objects['saved_runs/jeans/BWV2-1.json'].body, first, 'untouched');
});

await test('reading one saved run, and the index when nothing is saved', async () => {
    const env = makeWritableEnv({
        'saved_runs/jeans/BWV2-1.json': { body: JSON.stringify({ run_id: 'BWV2-1' }) },
    });
    const one = await worker.fetch(get('/api/saved-runs/jeans/BWV2-1'), env);
    assert.equal(one.status, 200);
    assert.equal((await one.json()).record.run_id, 'BWV2-1');

    const absent = await worker.fetch(get("/api/saved-runs/jeans/BWV2-9"), env);
    assert.equal(absent.status, 200, "not-saved is an answer, not a 404 in the console");
    assert.equal((await absent.json()).saved, false);

    // An absent index is an empty list: nothing has been saved yet is not an error.
    const index = await worker.fetch(get('/api/saved-runs'), await makeWritableEnv({}));
    assert.deepEqual((await index.json()).saved, []);
});

await test('a read-only R2 binding says so instead of pretending to save', async () => {
    const env = makeEnv({ 'runs/jeans/BWV2-1/meta.json.gz': { body: '{}' } });
    const response = await worker.fetch(
        post('/api/saved-runs', { category: 'jeans', run_id: 'BWV2-1' }), env);
    assert.equal(response.status, 501);
});

console.log('\nRPL saves, stock blocks, release, delete (2026-12-14)');

await test('an RPL run with only an exports manifest can be saved, and its stock is held', async () => {
    const env = makeWritableEnv({
        'runs/jeans/RPL-JEANS-1/exports/manifest.json': { body: JSON.stringify({
            run_id: 'RPL-JEANS-1', allocation_type: 'RPL', run_status: 'PASS',
            as_of_ts: '2026-12-14T12:00:00+05:30', headline: { units: 7 },
            files: { 'allocation_detailed.csv': {} } }) },
        'runs/jeans/RPL-JEANS-1/block.json': { body: JSON.stringify({
            units: 7, lines: [{ ITEM_SKUCODE: 'A-S', FACILITY: 'F1', QTY: 7 }] }) },
    });
    const response = await worker.fetch(post('/api/saved-runs', { category: 'jeans', run_id: 'RPL-JEANS-1' }), env);
    assert.equal(response.status, 201);
    const { record } = await response.json();
    assert.equal(record.allocation_type, 'RPL');
    assert.equal(record.block.units, 7);
    const block = JSON.parse(env._objects['saved_runs/blocks/jeans/RPL-JEANS-1.json'].body);
    assert.equal(block.lines.length, 1);
    assert.ok(Date.parse(block.expires_at) > Date.now());

    const list = await (await worker.fetch(get('/api/blocks/jeans'), env)).json();
    assert.equal(list.active_units, 7);

    const rel = await worker.fetch(post('/api/saved-runs/jeans/RPL-JEANS-1/release', {}), env);
    assert.equal(rel.status, 200);
    assert.ok(!('saved_runs/blocks/jeans/RPL-JEANS-1.json' in env._objects), 'block removed');
    assert.ok((await rel.json()).record.block.released_at);

    const del = await worker.fetch(new Request('https://x.test/api/saved-runs/jeans/RPL-JEANS-1', { method: 'DELETE' }), env);
    assert.equal(del.status, 200);
    assert.ok(!('saved_runs/jeans/RPL-JEANS-1.json' in env._objects));
    const idx = JSON.parse(env._objects['saved_runs/_index.json'].body);
    assert.equal(idx.saved.length, 0);
});

await test('allow_cross_zone is an accepted boolean run setting', async () => {
    const ok = validateRunRequest({ category: 'jeans', input_mode: 'SNOWFLAKE', config: { allow_cross_zone: true } });
    assert.deepEqual(ok.errors, []);
    const bad = validateRunRequest({ category: 'jeans', input_mode: 'SNOWFLAKE', config: { allow_cross_zone: 'yes' } });
    assert.ok(bad.errors.some((e) => e.includes('allow_cross_zone')));
});

await test('latest-any is served no-store', async () => {
    const env = makeEnv({ 'runs/jeans/latest_any.json': { body: '{"run_id":"X"}' } });
    const r = await worker.fetch(get('/api/runs/jeans/latest-any'), env);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
});

await test('facility_minimum_mode accepts TOPUP/REMOVE only', async () => {
    const ok = validateRunRequest({ category: 'jeans', input_mode: 'SNOWFLAKE', config: { facility_minimum_mode: 'REMOVE' } });
    assert.deepEqual(ok.errors, []);
    const bad = validateRunRequest({ category: 'jeans', input_mode: 'SNOWFLAKE', config: { facility_minimum_mode: 'DROP' } });
    assert.ok(bad.errors.some((e) => e.includes('facility_minimum_mode')));
});

await test('retention: unsaved > 3 days goes, saved stays 30 days, latest never goes', async () => {
    const now = Date.parse('2026-12-15T00:00:00Z');
    const day = 86_400_000;
    const runs = [
        { category: 'jeans', run_id: 'OLD', newest_ms: now - 4 * day },
        { category: 'jeans', run_id: 'NEW', newest_ms: now - 1 * day },
        { category: 'jeans', run_id: 'SAVED', newest_ms: now - 10 * day },
        { category: 'jeans', run_id: 'LATEST', newest_ms: now - 9 * day },
    ];
    const saved = [{ category: 'jeans', run_id: 'SAVED', saved_at: new Date(now - 10 * day).toISOString() },
                   { category: 'jeans', run_id: 'ANCIENT', saved_at: new Date(now - 31 * day).toISOString() }];
    const plan = retentionPlan({ runs, saved, latest: { jeans: 'LATEST' }, now });
    assert.deepEqual(plan.unsaved.map((r) => r.run_id), ['OLD']);
    assert.deepEqual(plan.expiredSaved.map((r) => r.run_id), ['ANCIENT']);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
