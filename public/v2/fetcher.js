// Tiered fetch, parse once, cache per run id.
//
// A run payload is immutable and its id is in the path, so once fetched it never needs
// refetching and never needs invalidating. The only uncacheable request in a page load is
// the `latest` pointer; everything after it is free. That is the whole caching design, and
// it is why no route here ever contains the word "latest" as a run id.
//
// Tiers (plan, Performance and interaction rules):
//   0  runs_index                                           at boot
//   1  summary, stores, store_fits, validation  (~300 KB)   on run selection
//   2  unfulfilled, colour, flagged, rules, diagnosis       on Diagnostics / Config entry
//   3  options, warehouses, residual, wms_blocked (~3 MB)   on Dispatch entry or slot drill
//   4  mapping/{branch}                                     on drawer open
//
// Comparison mode fetches tier 1 only for the `vs` run. A tier-3 delta needs an explicit
// "Load comparison detail" -- a silent 6 MB fetch because someone toggled a pill is the
// kind of thing that makes a dashboard feel broken on a store's connection.

import { Frame } from './columnar.js';

export const TIERS = {
    1: ['meta', 'summary', 'stores', 'store_fits', 'validation'],
    2: ['unfulfilled', 'colour', 'flagged', 'rules', 'diagnosis'],
    3: ['options', 'warehouses', 'residual', 'wms_blocked'],
};

// A payload becomes a Frame when it IS one -- `col` is the marker publish_run.py's
// `encode()` writes. Detected from the payload rather than kept as a list of names here,
// because a list duplicates knowledge the data already carries and then drifts from it:
// the first version of this file listed `colour` and `flagged` as tabular and they are
// both nested rollups, which went unnoticed until tier 2 became fetchable.
function isColumnar(json) {
    return !!json && typeof json === 'object' && !!json.col;
}

export class PayloadUnavailableError extends Error {
    constructor(category, runId, payload, status) {
        super(`payload ${payload} unavailable for ${category}/${runId} (HTTP ${status})`);
        this.name = 'PayloadUnavailableError';
        this.category = category;
        this.runId = runId;
        this.payload = payload;
        this.status = status;
    }
}

/** Live source: the Worker's routes, exactly as `src/worker.js` defines them. */
export class ApiSource {
    constructor(fetchImpl = globalThis.fetch.bind(globalThis)) {
        this.fetch = fetchImpl;
    }

    indexUrl() { return '/api/runs/index'; }

    latestUrl(category) { return `/api/runs/${category}/latest`; }

    payloadUrl(category, runId, payload) { return `/api/run/${category}/${runId}/${payload}`; }

    /**
     * Omitting `branch` asks for the branch index. That is the Worker's own contract --
     * `handleMappingShard` serves `mapping/_index.json` when the query param is absent
     * and `mapping/{branch}.json.gz` when it is present. The index is the one file in
     * that directory that is NOT gzipped, so it cannot be fetched as a branch named
     * "_index".
     */
    mappingUrl(category, runId, branch = null) {
        const base = `/api/run/${category}/${runId}/mapping`;
        return branch === null ? base : `${base}?branch=${encodeURIComponent(branch)}`;
    }
}

/**
 * Development source: the same shapes read off disk.
 *
 * P4 runs before P2 is deployed and before P3 promotes anything, so there is no live
 * `/api/runs/*` to read. The fixture set is tier 0 and tier 1 only -- a tier-2 or tier-3
 * fetch 404s here, and that is correct rather than a gap to paper over: it proves the
 * tier boundaries are real and that a screen asking for a payload it has not declared
 * fails loudly now instead of silently on the day R2 is slow.
 */
export class FixtureSource extends ApiSource {
    constructor(base, fetchImpl) {
        super(fetchImpl);
        this.base = base.replace(/\/$/, '');
    }

    indexUrl() { return `${this.base}/runs_index.json`; }

    latestUrl(category) { return `${this.base}/runs/${category}/latest.json`; }

    payloadUrl(category, runId, payload) {
        return `${this.base}/runs/${category}/${runId}/${payload}.json`;
    }

    mappingUrl(category, runId, branch = null) {
        const name = branch === null ? '_index' : encodeURIComponent(branch);
        return `${this.base}/runs/${category}/${runId}/mapping/${name}.json`;
    }
}

export class RunStore {
    constructor(source) {
        this.source = source;
        this.index = null;
        this.runs = new Map();     // `${category}/${runId}` -> Map(payload -> value)
        this.inflight = new Map(); // url -> Promise, so two tabs asking at once fetch once
    }

    async getJson(url) {
        if (this.inflight.has(url)) return this.inflight.get(url);
        const p = (async () => {
            const res = await this.source.fetch(url);
            if (!res.ok) {
                const err = new Error(`GET ${url} -> ${res.status}`);
                err.status = res.status;
                throw err;
            }
            return res.json();
        })().finally(() => this.inflight.delete(url));
        this.inflight.set(url, p);
        return p;
    }

    async loadIndex() {
        if (this.index) return this.index;
        this.index = await this.getJson(this.source.indexUrl());
        return this.index;
    }

    async latestRunId(category) {
        const pointer = await this.getJson(this.source.latestUrl(category));
        return pointer.run_id;
    }

    cacheFor(category, runId) {
        const key = `${category}/${runId}`;
        if (!this.runs.has(key)) this.runs.set(key, new Map());
        return this.runs.get(key);
    }

    /** One payload, parsed and cached. A table arrives as a Frame, not as rows. */
    async payload(category, runId, name) {
        const cache = this.cacheFor(category, runId);
        if (cache.has(name)) return cache.get(name);
        let json;
        try {
            json = await this.getJson(this.source.payloadUrl(category, runId, name));
        } catch (err) {
            throw new PayloadUnavailableError(category, runId, name, err.status || 0);
        }
        const value = isColumnar(json) ? new Frame(json) : json;
        cache.set(name, value);
        return value;
    }

    /** A whole tier in parallel. Rejects if any member is unavailable. */
    async tier(category, runId, level) {
        const names = TIERS[level];
        if (!names) throw new RangeError(`no tier ${level}`);
        const values = await Promise.all(names.map((n) => this.payload(category, runId, n)));
        return Object.fromEntries(names.map((n, i) => [n, values[i]]));
    }

    /** True once every member of a tier is in cache -- lets a tab render without awaiting. */
    hasTier(category, runId, level) {
        const cache = this.cacheFor(category, runId);
        return (TIERS[level] || []).every((n) => cache.has(n));
    }

    /**
     * Tier 4: one branch's pick list, cached like any other payload.
     *
     * Keyed separately from the flat payloads so `mapping/112` and a payload named
     * `112` could never collide in the cache.
     */
    async mapping(category, runId, branch = null) {
        const cache = this.cacheFor(category, runId);
        const key = `mapping/${branch === null ? '_index' : branch}`;
        if (cache.has(key)) return cache.get(key);
        let json;
        try {
            json = await this.getJson(this.source.mappingUrl(category, runId, branch));
        } catch (err) {
            throw new PayloadUnavailableError(category, runId, key, err.status || 0);
        }
        const value = isColumnar(json) ? new Frame(json) : json;
        cache.set(key, value);
        return value;
    }

    /** The branch index beside the shards: which branches exist, and how big each is. */
    async mappingIndex(category, runId) {
        return this.mapping(category, runId, null);
    }

    indexRecord(category, runId) {
        if (!this.index) return null;
        return this.index.runs.find((r) => r.category === category && r.run_id === runId) || null;
    }
}
