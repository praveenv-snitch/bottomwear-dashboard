// Dispatching an allocation, and following it. (Plan E2 layer 1 caller, E3, E4.)
//
// Split out of `tabs/config.js` so the parts that decide things are testable without a
// DOM: what gets sent, how each HTTP outcome should read, and when polling stops.
//
// The four outcomes of a dispatch are genuinely different and the UI must not flatten
// them into "something went wrong":
//
//   202  accepted      -> attach to the token and start polling
//   400  invalid       -> the operator's own request; show the reasons, they can fix it
//   409  in flight     -> NOT an error. A run is already going; attach to THAT one
//   503  check failed  -> the Worker could not tell; retrying is the right move
//   502  dispatch bad  -> GitHub refused. Usually the workflow file is not on main yet
//
// 409 deserves the most care. Treating it as a failure is how an operator ends up
// clicking Run again, which is the exact behaviour the Worker's guard exists to stop.

import { SIZE_WINDOW_KEYS } from './runconfig.js';

const TOKEN_STORAGE_KEY = 'v2.runner.token';

/** Phases the engine reports, in order. Mirrors run_progress.py's PHASES. */
export const PHASES = ['validating', 'fetching_snapshot', 'engine', 'gates', 'publishing'];
export const TERMINAL = ['done', 'failed', 'rejected'];

export const POLL_MS = 4000;
//: Roughly 25 minutes at POLL_MS. The workflow's own timeout is 45, but a UI that polls
//: forever on a job that died silently is worse than one that says "stopped watching".
export const MAX_POLLS = 375;

/**
 * The body `POST /api/trigger-run` expects.
 *
 * `config` carries ONLY run settings. `category` and `run_day` are top-level dispatch
 * inputs, and the Worker's allowlist rejects them inside `config` -- a mismatch here is
 * a 400 the operator cannot act on, because the UI built it, not them.
 */
/** RunConfig fields the replenishment engine never reads, and one it RAISES on.
 *
 * Not merely unused: a run whose CONFIG_JSON records a guardrail setting the engine
 * ignored cannot be reproduced from its own metadata, and the Worker refuses them. So
 * they are never SENT on an RPL run -- the page does not offer them either, but the
 * body builder is the layer that must not depend on the form having been right.
 */
const RPL_DROPS = new Set(['enable_colour_guardrail', 'enable_depth_fallback',
                           'priority_method', 'delivery_filter_enabled',
                           // Added 2026-12-01 and FRESH-only by construction: the
                           // replenishment engine shares build_size_curve and opts out
                           // of the prepack pass entirely.
                           'enable_prepack_swap']);

/**
 * The size-window selection, in whichever vocabulary the chosen engine takes.
 *
 * ONE control on the form, two shapes on the wire, and the conversion lives here rather
 * than in the form so a mistake is provable without a DOM:
 *
 *   FRESH  RunConfig.included_windows  -- an ALLOWLIST. Empty means all six.
 *   RPL    rpl.excluded_windows        -- a DENYLIST, as --exclude-windows has been
 *                                         since 2026-11-02.
 *
 * Selecting ALL SIX sends nothing at all, on either engine. `included_windows: [all six]`
 * and an absent key mean the same thing to `resolve_allowed_windows`, but only the absent
 * key says "this run did not narrow the windows" in CONFIG_JSON -- and CONFIG_JSON is
 * what a later reader reconstructs the run from. Same argument as the facility minimum.
 *
 * An unapproved key is dropped rather than forwarded: the engine raises a ValueError on
 * one, 14 minutes in, and the picker cannot produce one anyway.
 */
export function windowSelection(selected, engine) {
    const approved = new Set(SIZE_WINDOW_KEYS);
    const keep = [...new Set((selected || [])
        .map((w) => String(w).trim().toUpperCase())
        .filter((w) => approved.has(w)))];
    if (!keep.length || keep.length === SIZE_WINDOW_KEYS.length) return { include: [], exclude: [] };
    // Both lists are re-ordered into SIZE_WINDOWS' own order. The engine does this
    // anyway; doing it here means the record reads the same way the engine tried them.
    return {
        include: SIZE_WINDOW_KEYS.filter((w) => keep.includes(w)),
        exclude: SIZE_WINDOW_KEYS.filter((w) => !keep.includes(w)),
    };
}

export function buildDispatchBody({ category, snapshotHash, inputMode = 'SNAPSHOT',
                                    settings = {}, rules = [], scope = null,
                                    allocationType = 'FRESH', rpl = null,
                                    freshnessVerified = false }) {
    const type = String(allocationType || 'FRESH').toUpperCase();
    const isRpl = type === 'RPL';
    const config = {};
    for (const key of ['delivery_filter_enabled', 'enable_colour_guardrail',
                       'enable_depth_fallback', 'exclude_sale_stock']) {
        if (typeof settings[key] === 'boolean' && !(isRpl && RPL_DROPS.has(key))) {
            config[key] = settings[key];
        }
    }
    if (settings.priority_method && !isRpl) config.priority_method = settings.priority_method;

    // The prepack swap, FRESH only. Sent ONLY when ON, for the same reason the facility
    // minimum is sent only when off: the engine's default is False, so omitting the key
    // leaves a default run's CONFIG_JSON byte-identical to every run written before the
    // field existed, and a run that turned it on says so in its own record.
    if (!isRpl && settings.enable_prepack_swap === true) config.enable_prepack_swap = true;

    // Cross-zone, both engines. Sent only when ON: the engine default is own-zone only,
    // so a default run's CONFIG_JSON carries no key for it.
    if (settings.allow_cross_zone === true) config.allow_cross_zone = true;

    // Under-15 store x facility orders: TOPUP (engine default, +1 per size line from live
    // stock) or REMOVE (drop the order). Sent only when REMOVE, so a default run's
    // CONFIG_JSON is unchanged.
    if (String(settings.facility_minimum_mode || '').toUpperCase() === 'REMOVE') {
        config.facility_minimum_mode = 'REMOVE';
    }

    // The facility minimum, FRESH only -- RPL carries its own in the `rpl` block.
    //
    // Sent ONLY when switched off, as an explicit 0. Ticked is the default, and the
    // engine's default is `None` = "use the category's 15", so omitting the key leaves a
    // default run's CONFIG_JSON byte-identical to every run written before the field
    // existed. Sending 15 instead would pin the threshold into the record and make a
    // later change to the category silently not apply to a re-run of it.
    if (!isRpl && settings.facility_minimum_fresh === false) {
        config.minimum_facility_order_units = 0;
    }

    // "Luxe only" is not an engine flag: it is include.l1_category, which is what the
    // engine actually reads (apply_scopes filters the catalogue on L1_CATEGORY). Sending
    // a boolean named luxe_only would be sending a field RunConfig does not define, and
    // the Worker would refuse it as an unknown config key -- correctly.
    const luxe = settings.luxe_only;
    delete config.luxe_only;

    for (const rule of rules) {
        const side = rule.side === 'include' ? 'include' : 'exclude';
        config[side] = config[side] || {};
        (config[side][rule.dim] = config[side][rule.dim] || []).push(String(rule.value));
    }

    // The selector block, flattened into the same include/exclude shape the engine takes.
    // An EMPTY selection is not sent at all: `include.fit: []` and no `include.fit` mean
    // the same thing to the engine, but only the second says "all fits" in CONFIG_JSON,
    // and CONFIG_JSON is what a later reader reconstructs the run from.
    if (scope) {
        const add = (side, dim, values) => {
            const clean = (values || []).map(String).filter(Boolean);
            if (!clean.length) return;
            config[side] = config[side] || {};
            config[side][dim] = [...new Set([...(config[side][dim] || []), ...clean])];
        };
        if (scope.storeMode && scope.storeMode !== 'all') {
            // `paste` collects branch codes; every other mode names its own dimension.
            const dim = scope.storeMode === 'paste' ? 'branch_code' : scope.storeMode;
            add('include', dim, scope.stores);
        }
        add('include', 'fit', scope.fits);
        add('include', 'facility', scope.warehouses);
        add('include', 'sku_group', scope.skus);
        add('exclude', 'branch_code', scope.excludeStores);
        add('exclude', 'fit', scope.excludeFits);
        add('exclude', 'sku_group', scope.excludeSkus);
    }

    // Size windows. FRESH carries the allowlist in `config`; RPL's denylist travels in
    // the `rpl` block below, because it is an argument to the pass and not a RunConfig
    // field -- `config_json` is filtered against RunConfig's own fields and would drop it
    // without a word.
    const windows = windowSelection(scope && scope.windows, type);
    if (!isRpl && windows.include.length) config.included_windows = windows.include;

    if (luxe) {
        config.include = config.include || {};
        config.include.l1_category = [...new Set([...(config.include.l1_category || []), 'LUXE'])];
    }

    const body = { category, input_mode: inputMode, config, allocation_type: type };
    if (inputMode === 'SNAPSHOT') body.snapshot_hash = snapshotHash || '';
    // Only sent when set: an empty string is a value the validator would try to parse.
    // RPL has no delivery filter, so a run_day on an RPL run is meaningless.
    if (settings.run_day && !isRpl) body.run_day = settings.run_day;
    // The RPL knobs are arguments to the pass, not RunConfig fields, so they travel in
    // their own block -- `config_json` is filtered against RunConfig's own fields and
    // would drop them without a word.
    if (isRpl && rpl) {
        const block = {};
        if (rpl.max_held !== undefined && rpl.max_held !== '') block.max_held = rpl.max_held;
        // The picker is authoritative. An `excluded_windows` passed in by a caller is
        // honoured only when the form chose nothing, so the two can never disagree.
        const excluded = windows.exclude.length
            ? windows.exclude
            : (Array.isArray(rpl.excluded_windows) ? rpl.excluded_windows : []);
        if (excluded.length) block.excluded_windows = excluded;
        if (typeof rpl.facility_minimum === 'boolean') block.facility_minimum = rpl.facility_minimum;
        // Eligibility rules: null is "off for this run", so it is sent, not omitted.
        for (const key of ['pareto_pct', 'need_days']) if (rpl[key] !== undefined) block[key] = rpl[key];
        if (typeof rpl.require_full_size === 'boolean') block.require_full_size = rpl.require_full_size;
        if (Object.keys(block).length) body.rpl = block;
    }
    if (freshnessVerified) body.freshness_verified = true;
    return body;
}

/** How a dispatch response should read on screen. Pure: status + body in, meaning out. */
export function describeOutcome(status, json = {}) {
    if (status === 202) {
        return { kind: 'accepted', token: json.client_run_token,
                 message: 'Dispatched. Following the run below.' };
    }
    if (status === 400) {
        return { kind: 'invalid', reasons: json.errors || ['the request was rejected'],
                 message: 'Not dispatched - the request has problems:' };
    }
    if (status === 409) {
        // Deliberately not an error: there IS a run, and watching it is what the
        // operator wanted. Clicking Run again is the thing to prevent.
        return { kind: 'in_flight', htmlUrl: json.html_url, title: json.display_title,
                 message: 'An allocation is already running for this category. '
                        + 'Following it instead of starting a second one.' };
    }
    if (status === 503) {
        return { kind: 'retry',
                 message: json.detail || 'Could not check whether a run is already going. '
                        + 'Nothing was dispatched - try again.' };
    }
    if (status === 501) {
        return { kind: 'unavailable',
                 message: 'Dispatch is not configured on the Worker (no GitHub token).' };
    }
    if (status === 502) {
        // REPORT WHAT GITHUB SAID; DO NOT ASSERT A CAUSE (2026-12-07).
        //
        // This used to read "the most likely cause is that allocation-run.yml is not on
        // main in the engine repo yet" whatever had actually happened. That was true
        // once and became a lie the moment the workflow landed (engine e58d967) -- the
        // screen kept naming a fixed problem while the real one went unnamed.
        //
        // The Worker has always passed GitHub's own status through in `json.status`;
        // nothing read it. These three mean genuinely different things and have
        // genuinely different fixes, so they are now told apart.
        const gh = Number(json.status) || null;
        const cause = gh === 404
            ? 'allocation-run.yml is not on main in the engine repo, or the token cannot '
              + 'see that repo at all.'
            : gh === 403
            ? 'the token may not dispatch workflows there -- either Actions is disabled '
              + 'on the engine repo, or the PAT lacks the workflow (Actions: write) '
              + 'scope. Listing runs only needs read, so a token can pass a status check '
              + 'and still be refused here.'
            : gh === 422
            ? 'GitHub accepted the request but rejected its inputs -- the workflow on '
              + 'main declares a different set from the one the Worker sent.'
            : 'no further detail was returned.';
        return { kind: 'failed',
                 message: `GitHub refused the dispatch${gh ? ` (HTTP ${gh})` : ''}: ${cause}` };
    }
    return { kind: 'failed', message: `Dispatch failed (HTTP ${status}).` };
}

/** Where we are in the ladder, for drawing it. -1 when the phase is unknown. */
export function phaseIndex(phase) {
    return PHASES.indexOf(phase);
}

export function isTerminal(phase) {
    return TERMINAL.includes(phase);
}

/**
 * One poll's worth of interpretation.
 * `progress` is the R2 in-flight record; `status` is the GitHub fallback.
 *
 * R2 is the authority on PHASE because it carries the engine's own phases. GitHub is the
 * authority on FAILURE, because a job that died before writing an in-flight record leaves
 * R2 saying nothing at all -- and "nothing" must not render as "still running" forever.
 */
export function interpretPoll(progress, status) {
    if (progress && progress.phase) {
        return {
            phase: progress.phase,
            detail: progress.detail || null,
            reasons: progress.reasons || null,
            runId: progress.run_id || null,
            runStatus: progress.run_status || null,
            logUrl: progress.log_url || null,
            done: isTerminal(progress.phase),
            source: 'r2',
        };
    }
    if (status && status.status === 'completed') {
        const failed = status.conclusion !== 'success';
        return {
            phase: failed ? 'failed' : 'done',
            detail: failed
                ? `the workflow finished as ${status.conclusion} without reporting a phase`
                : 'finished',
            logUrl: status.html_url || null,
            done: true,
            source: 'github',
        };
    }
    if (status && status.status) {
        // Queued or in_progress but no in-flight record yet: the job exists, the engine
        // has not reached its first phase boundary. Say that rather than guess a phase.
        return { phase: null, detail: `workflow ${status.status}`, done: false, source: 'github' };
    }
    return { phase: null, detail: 'waiting for the run to report', done: false, source: null };
}

/** Remember the token across a tab switch or a reload, so the run is not "lost". */
export function rememberToken(category, token) {
    try {
        sessionStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify({ category, token }));
    } catch { /* private window, blocked storage: the run still polls in this view */ }
}

export function recallToken() {
    try {
        const raw = sessionStorage.getItem(TOKEN_STORAGE_KEY);
        return raw ? JSON.parse(raw) : null;
    } catch { return null; }
}

export function forgetToken() {
    try { sessionStorage.removeItem(TOKEN_STORAGE_KEY); } catch { /* as above */ }
}

/**
 * Dispatch, then poll until terminal. `onUpdate` is called for every state change so the
 * tab and the nav dot can both render from one source.
 */
export class Runner {
    constructor({ fetchImpl = null, onUpdate = () => {} } = {}) {
        // Wrapped, not assigned. `this.fetch = fetch` then calling `this.fetch(...)`
        // invokes the global as a METHOD of Runner, so `this` is the Runner and the
        // browser throws "Illegal invocation" -- fetch requires the window as its
        // receiver. Late-bound through globalThis so a test can still swap it.
        this.fetch = fetchImpl || ((...args) => globalThis.fetch(...args));
        this.onUpdate = onUpdate;
        this.state = { active: false, phase: null, token: null, category: null, outcome: null };
        this._timer = null;
        this._polls = 0;
    }

    _set(patch) {
        this.state = { ...this.state, ...patch };
        this.onUpdate(this.state);
    }

    async dispatch(body) {
        this._set({ active: true, phase: null, outcome: null, category: body.category });
        let response;
        try {
            response = await this.fetch('/api/trigger-run', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
        } catch (err) {
            this._set({ active: false, outcome: { kind: 'failed', message: `Network error: ${err.message}` } });
            return this.state.outcome;
        }
        const json = await response.json().catch(() => ({}));
        const outcome = describeOutcome(response.status, json);

        if (outcome.kind === 'accepted') {
            this._set({ outcome, token: outcome.token });
            rememberToken(body.category, outcome.token);
            this.startPolling(body.category, outcome.token);
        } else if (outcome.kind === 'in_flight') {
            // No token to poll with -- the Worker knows the GitHub run, not our token.
            // The link is what the operator needs, so surface it and stop.
            this._set({ active: false, outcome });
        } else {
            this._set({ active: false, outcome });
        }
        return outcome;
    }

    startPolling(category, token) {
        this.stop();
        this._polls = 0;
        this._set({ active: true, token, category });
        const tick = async () => {
            this._polls += 1;
            if (this._polls > MAX_POLLS) {
                this._set({ active: false, phase: null,
                            outcome: { kind: 'failed', message: 'Stopped watching after 25 minutes. The run may still be going; check the log.' } });
                return;
            }
            const update = await this.pollOnce(category, token);
            this._set({ phase: update.phase, detail: update.detail, reasons: update.reasons,
                        runId: update.runId, runStatus: update.runStatus, logUrl: update.logUrl });
            if (update.done) {
                this._set({ active: false });
                forgetToken();
                return;
            }
            this._timer = setTimeout(tick, POLL_MS);
        };
        tick();
    }

    async pollOnce(category, token) {
        const progress = await this._json(`/api/run-progress?cat=${encodeURIComponent(category)}&token=${encodeURIComponent(token)}`);
        // The GitHub fallback costs an API call, so it is only consulted when R2 has
        // nothing to say -- which is exactly the case it exists for.
        const status = progress && progress.phase
            ? null
            : await this._json(`/api/run-status?token=${encodeURIComponent(token)}`);
        return interpretPoll(progress, status);
    }

    async _json(url) {
        try {
            const response = await this.fetch(url);
            if (!response.ok) return null;
            return await response.json();
        } catch { return null; }
    }

    stop() {
        if (this._timer) clearTimeout(this._timer);
        this._timer = null;
    }
}
