// RPL simulator: re-plans the replenishment in the browser from rpl_sim/<cat>.json.gz.
//
// A port of bottomwear_rpl_engine.run_replenishment's loop -- build_topup_curve, cap_to_depth,
// the five passes in STORE_FIRST order and the warehouse ledger -- over the candidates and
// size-curve TARGETS that export_rpl_sim.py publishes from prepare_rpl_inputs. The targets are
// precomputed by the engine itself, so the rounding is the engine's, not a re-implementation.
//
// Then enrich_rpl_result: map_wms_feasibility against live Unicommerce stock per building, the
// drop of any option WMS cannot fill, and apply_rpl_facility_minimum (trim / +1-per-line top-up,
// cascade, size cap, full-size re-check).
//
// An ESTIMATE in two places only: priority order is the run's order with no pareto bar (the bar
// can reorder near-ties), and facility include/exclude selectors are not applied.
// dev/rplsim.test.mjs holds it to the engine's own output on the fixture.

const NEED_EPS = 1e-9;

export function needUnits(l30, days) {
    if (!days) return null;
    return Math.max(Math.ceil(Math.max(Number(l30) || 0, 0) / 30 * days - NEED_EPS), 0);
}

export function needBySize(target, total) {
    const tot = target.reduce((a, b) => a + b, 0);
    if (total <= 0 || tot <= 0) return target.map(() => 0);
    return target.map((t) => (t > 0 ? Math.ceil(total * t / tot - NEED_EPS) : 0));
}

export function isFullSize(stock, data) {
    const { sizes, core_sizes: core, rules } = data;
    let n = 0;
    let c = 0;
    stock.forEach((q, i) => {
        if (q > 0) {
            n += 1;
            if (core.includes(sizes[i])) c += 1;
        }
    });
    return c >= rules.full_size_min_core && n >= rules.full_size_min_total;
}

/** bottomwear_rpl_engine.cap_to_depth: trim held sizes first, never a missing size below min(planned, 2). */
export function capToDepth(held, send, window, depth, trimRank) {
    send = send.slice();
    const planned = send.slice();
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const heldTotal = sum(held);
    while (heldTotal + sum(send) > depth) {
        let options = window.filter((i) => send[i] > 0 && held[i] > 0);
        if (!options.length) options = window.filter((i) => held[i] === 0 && send[i] > Math.min(planned[i], 2));
        if (!options.length) return { send, capLimited: true };
        let best = options[0];
        for (const i of options.slice(1)) {
            const a = [held[i] + send[i], send[i], -trimRank[i]];
            const b = [held[best] + send[best], send[best], -trimRank[best]];
            if (a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])))) best = i;
        }
        send[best] -= 1;
    }
    return { send, capLimited: false };
}

/** build_topup_curve over precomputed targets. Returns null when no window is feasible. */
export function topupCurve(held, avail, targets, windowIdx, depth, opts, data) {
    const n = held.length;
    const { size_cap: cap, short_allowance: allow, short_min_depth: minDepth } = data.rules;
    for (const wi of windowIdx) {
        const target = targets[wi];
        if (!target) continue;
        const window = data._windowIdx[wi];
        const inW = data._inWindow[wi];
        let send = target.map((t, i) => (inW[i] ? Math.max(t - held[i], 0) : 0));
        // Each size to max(need, depth-ratio units): the ratio is the floor (engine 2026-12-24).
        let needAdd = 0;
        if (opts.needTotal !== null) {
            const ns = needBySize(target, opts.needTotal);
            send = send.map((s, i) => {
                if (!inW[i]) return s;
                const goal = Math.max(Math.max(target[i], ns[i]) - held[i], 0);
                needAdd += goal - s;
                return goal;
            });
        }
        if (cap) send = send.map((s, i) => Math.min(s, cap[i]));
        send = capToDepth(held, send, window, depth, data._trimRank).send;
        const total = send.reduce((a, b) => a + b, 0);
        if (total === 0) continue;
        const heldTotal = held.reduce((a, b) => a + b, 0);
        const plannedPost = Math.min(depth, heldTotal + total);
        if (window.some((i) => send[i] > avail[i])) {
            const capped = send.map((s, i) => Math.min(s, avail[i]));
            const post = heldTotal + capped.reduce((a, b) => a + b, 0);
            const allowance = depth >= minDepth ? (allow || 0) : 0;
            if (allowance > 0 && window.every((i) => held[i] + capped[i] >= 1)
                && post >= plannedPost - allowance && capped.some((v) => v > 0)) {
                send = capped;
            } else {
                continue;
            }
        }
        if (opts.requireFullSize && !isFullSize(send.map((s, i) => s + held[i]), data)) {
            opts.fullSizeRejects.add(opts.row);
            continue;
        }
        return { send, needAdd, window: wi };
    }
    return null;
}

function prepare(data) {
    if (data._prepared) return data;
    data._windowIdx = data.windows.map((w) => w.split('-').map((s) => data.sizes.indexOf(s)));
    data._inWindow = data._windowIdx.map((w) => data.sizes.map((_, i) => w.includes(i)));
    data._trimRank = data.sizes.map((s) => data.trim_order.indexOf(s));
    data._prepared = true;
    return data;
}

const asSet = (v) => (v && v.length ? new Set(v.map(String)) : null);

/**
 * settings: { pareto_pct|null, need_days|null, require_full_size, max_held|null,
 *             excluded_windows[], allow_cross_zone, exclude_sale_stock, facility_minimum,
 *             facility_minimum_mode, include/exclude: { branch_code, fit, sku_group } }
 */
export function simulate(raw, settings) {
    const data = prepare(raw);
    const s = settings || {};
    const c = data.cand;
    const n = c.b.length;
    const nz = data.sizes.length;
    const inc = s.include || {};
    const exc = s.exclude || {};
    const incB = asSet(inc.branch_code);
    const excB = asSet(exc.branch_code);
    const incF = asSet(inc.fit);
    const excF = asSet(exc.fit);
    const incK = asSet(inc.sku_group);
    const excK = asSet(exc.sku_group);
    const maxHeld = s.max_held === null || s.max_held === undefined ? null : Number(s.max_held);
    const pct = s.pareto_pct === null || s.pareto_pct === undefined ? null : Number(s.pareto_pct);
    const excluded = new Set((s.excluded_windows || []).map((w) => String(w).toUpperCase()));
    const windowsAll = data.windows.map((w, i) => i).filter((i) => !excluded.has(data.windows[i]));
    const fullOnly = windowsAll.filter((i) => i === 0);
    const pool = s.exclude_sale_stock ? data.pool.without_sale : data.pool.with_sale;
    const ledger = new Map();
    for (const [sku, byWh] of Object.entries(pool)) {
        for (const [wh, q] of Object.entries(byWh)) ledger.set(`${sku}|${wh}`, q.slice());
    }
    const zones = Object.keys(data.zones);

    const counts = { trigger: 0, pareto_out: 0 };
    const fullSizeRejects = new Set();
    const committed = [];
    for (let r = 0; r < n; r += 1) {
        const b = c.b[r];
        const sku = data.skus[c.k[r]];
        const fit = data.fits[c.f[r]];
        if (maxHeld !== null && c.hq[r] > maxHeld) continue;
        if ((incB && !incB.has(b)) || (excB && excB.has(b)) || (incF && !incF.has(fit)) || (excF && excF.has(fit))
            || (incK && !incK.has(sku)) || (excK && excK.has(sku))) continue;
        counts.trigger += 1;
        if (pct !== null && !(c.pp[r] < pct && c.l30[r] > 0)) {
            counts.pareto_out += 1;
            continue;
        }
        const zone = (data.stores[b] || {}).zone;
        const others = s.allow_cross_zone ? zones.filter((z) => z !== zone) : [];
        const ownFirst = [zone, ...others];
        const passes = [[[zone], fullOnly, 0], [others, fullOnly, 0], [ownFirst, windowsAll, 0],
                        [ownFirst, windowsAll, 1], [ownFirst, windowsAll, 2]];
        const ladder = data.rules.depth_fallback[String(c.d[r])] || [c.d[r]];
        const held = c.held[r];
        const opts = { needTotal: needUnits(c.l30[r], s.need_days || null),
                       requireFullSize: Boolean(s.require_full_size), fullSizeRejects, row: r };
        for (const [whs, wins, step] of passes) {
            if (step >= ladder.length || !whs.length || !wins.length) continue;
            if (!whs.some((w) => ledger.has(`${sku}|${w}`)) && !zones.some((w) => ledger.has(`${sku}|${w}`))) break;
            const depth = ladder[step];
            const targets = data.targets[`${b}|${fit}|${depth}`];
            if (!targets) continue;
            const avail = new Array(nz).fill(0);
            for (const w of whs) {
                const q = ledger.get(`${sku}|${w}`);
                if (q) for (let i = 0; i < nz; i += 1) avail[i] += q[i];
            }
            const curve = topupCurve(held, avail, targets, wins, depth, opts, data);
            if (!curve) continue;
            const lines = [];
            for (let i = 0; i < nz; i += 1) {
                let rem = curve.send[i];
                for (const w of whs) {
                    if (!rem) break;
                    const q = ledger.get(`${sku}|${w}`);
                    if (!q) continue;
                    const take = Math.min(q[i], rem);
                    if (take) {
                        q[i] -= take;
                        rem -= take;
                        lines.push([w, i, take]);
                    }
                }
            }
            committed.push({ r, b, sku, fit, slot: c.slot[r], held, send: curve.send, needAdd: curve.needAdd,
                             lines, window: curve.window });
            fullSizeRejects.delete(r);
            break;
        }
    }

    const post = enrich(data, committed, ledger, s, windowsAll);

    const bySize = new Array(nz).fill(0);
    const stores = new Set();
    const perStore = new Map();
    let units = 0;
    let needAdd = 0;
    for (const o of committed) {
        o.send.forEach((q, i) => { bySize[i] += q; });
        const t = o.send.reduce((a, b) => a + b, 0);
        units += t;
        needAdd += o.needAdd;
        stores.add(o.b);
        const ps = perStore.get(o.b) || { options: 0, units: 0 };
        ps.options += 1;
        ps.units += t;
        perStore.set(o.b, ps);
    }
    return {
        units, options: committed.length, stores: stores.size, bySize,
        candidates: counts.trigger, paretoOut: counts.pareto_out,
        notFullSize: fullSizeRejects.size, needAddedUnits: needAdd,
        wmsDroppedOptions: post.wmsDropped, facilityRemovedUnits: post.trimmed, facilityToppedUpUnits: post.toppedUp,
        perStore,
    };
}

/** The panel's comparison rows: current settings, each new rule switched off alone, and all three off. */
export function compareRules(data, settings) {
    const off = { pareto_pct: null, need_days: null, require_full_size: false };
    return [
        { id: 'current', label: 'Current settings', result: simulate(data, settings) },
        { id: 'no_pareto', label: 'Without pareto', result: simulate(data, { ...settings, pareto_pct: null }) },
        { id: 'no_need', label: 'Without need days', result: simulate(data, { ...settings, need_days: null }) },
        { id: 'no_full', label: 'Without full-size check',
          result: simulate(data, { ...settings, require_full_size: false }) },
        { id: 'none', label: 'None of the three', result: simulate(data, { ...settings, ...off }) },
    ];
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** enrich_rpl_result after the loop. Mutates `committed` (drops / restates options) and returns counts. */
function enrich(data, committed, catalogue, s, windowsAll) {
    const sizes = data.sizes;
    const nz = sizes.length;
    const live = new Map();
    for (const [sku, byFac] of Object.entries(data.live || {})) {
        for (const [fac, q] of Object.entries(byFac)) live.set(`${sku}|${fac}`, q.slice());
    }
    const named = new Set(data.wms_stores || []);
    const unpriced = data.unpriced || {};

    // map_wms_feasibility: one unit row per option x size x location, in the engine's sort order.
    const units = [];
    committed.forEach((o, oi) => {
        for (const [loc, i, q] of o.lines) units.push({ oi, o, loc, i, q });
    });
    units.sort((x, y) => cmp(x.o.b, y.o.b) || cmp(x.o.fit, y.o.fit) || (x.o.slot - y.o.slot)
        || cmp(x.o.sku, y.o.sku) || cmp(sizes[x.i], sizes[y.i]) || cmp(x.loc, y.loc));
    const lines = [];
    const blocked = new Set();
    for (const u of units) {
        const facs = data.zones[u.loc] || [];
        const bad = !named.has(u.o.b) || !facs.length || (unpriced[u.o.sku] || []).includes(u.i);
        let rem = u.q;
        if (!bad) {
            for (const f of facs) {
                const q = live.get(`${u.o.sku}|${f}`);
                const take = q ? Math.min(q[u.i], rem) : 0;
                if (take) {
                    q[u.i] -= take;
                    rem -= take;
                    lines.push({ oi: u.oi, b: u.o.b, sku: u.o.sku, f, loc: u.loc, i: u.i, q: take, keep: true });
                }
                if (!rem) break;
            }
        }
        if (bad || rem) blocked.add(u.oi);
    }
    // drop_rpl_wms_blocked: an option with any unit WMS cannot fill goes whole.
    for (const l of lines) {
        if (blocked.has(l.oi)) {
            live.get(`${l.sku}|${l.f}`)[l.i] += l.q;
            l.keep = false;
        }
    }
    for (const oi of blocked) {
        for (const [loc, i, q] of committed[oi].lines) catalogue.get(`${committed[oi].sku}|${loc}`)[i] += q;
    }

    let trimmed = 0;
    let toppedUp = 0;
    const min = data.rules.facility_minimum;
    if (s.facility_minimum !== false && min > 0) {
        const floor = String(s.facility_minimum_mode || 'TOPUP').toUpperCase() === 'REMOVE'
            ? min : data.rules.facility_topup_floor;
        const cap = data.rules.size_cap;
        const perLine = data.rules.topup_max_per_line || 1;
        const kept = () => lines.filter((l) => l.keep);
        const covered = (o, sent) => {
            const p = o.held.map((h, i) => h + (sent[i] || 0));
            if (s.require_full_size && !isFullSize(p, data)) return false;
            const own = [o.window];
            return own.concat(windowsAll.filter((w) => w !== o.window))
                .some((w) => data._windowIdx[w].every((i) => p[i] >= 1));
        };
        const sentOf = (b, sku) => {
            const sent = new Array(nz).fill(0);
            for (const l of lines) if (l.keep && l.b === b && l.sku === sku) sent[l.i] += l.q;
            return sent;
        };
        const optOf = new Map(committed.map((o) => [`${o.b}|${o.sku}`, o]));
        const release = (l) => { live.get(`${l.sku}|${l.f}`)[l.i] += l.q; l.keep = false; };
        const qtyOf = (b, f) => lines.reduce((a, l) => a + (l.keep && l.b === b && l.f === f ? l.q : 0), 0);
        const trim = (b, f) => {
            const own = lines.filter((l) => l.keep && l.b === b && l.f === f);
            const skus = [...new Set(own.map((l) => l.sku))].sort();
            for (const l of own) { trimmed += l.q; release(l); }
            for (const sku of skus) {
                if (covered(optOf.get(`${b}|${sku}`), sentOf(b, sku))) continue;
                for (const l of lines) if (l.keep && l.b === b && l.sku === sku) { trimmed += l.q; release(l); }
            }
        };
        const shortKeys = () => {
            const tot = new Map();
            for (const l of kept()) tot.set(`${l.b}\u0000${l.f}`, (tot.get(`${l.b}\u0000${l.f}`) || 0) + l.q);
            return [...tot].filter(([, q]) => q < min).map(([k]) => k.split('\u0000')).sort((x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]));
        };
        for (let it = 0; it < 5; it += 1) {
            const short = shortKeys();
            if (!short.length) break;
            let progressed = false;
            for (const [b, f] of short) {
                const q = qtyOf(b, f);
                if (q >= floor || q === 0) continue;
                trim(b, f);
                progressed = true;
            }
            for (const [b, f] of shortKeys()) {
                const q = qtyOf(b, f);
                if (q < floor || q >= min) continue;
                let need = min - q;
                let own = lines.filter((l) => l.keep && l.b === b && l.f === f);
                if (cap) {
                    const used = new Map();
                    for (const l of lines) if (l.keep && l.b === b) used.set(`${l.sku}|${l.i}`, (used.get(`${l.sku}|${l.i}`) || 0) + l.q);
                    const room = new Map([...used].map(([k, v]) => [k, cap[Number(k.split('|')[1])] - v]));
                    own = own.filter((l) => {
                        const k = `${l.sku}|${l.i}`;
                        if ((room.get(k) || 0) > 0) { room.set(k, room.get(k) - 1); return true; }
                        return false;
                    });
                }
                // spread_topup_plan: one unit per line per round, headroom = min(live, catalogue).
                const free = new Map();
                const fk = (l) => `${l.sku}|${l.f}|${l.loc}|${l.i}`;
                for (const l of own) {
                    free.set(fk(l), Math.min(live.get(`${l.sku}|${l.f}`)[l.i], (catalogue.get(`${l.sku}|${l.loc}`) || [])[l.i] || 0));
                }
                const added = new Map(own.map((l) => [l, 0]));
                for (let round = 0; round < perLine && need > 0; round += 1) {
                    for (const l of own) {
                        if (need <= 0) break;
                        if (added.get(l) < perLine && free.get(fk(l)) > 0) {
                            added.set(l, added.get(l) + 1);
                            free.set(fk(l), free.get(fk(l)) - 1);
                            need -= 1;
                        }
                    }
                }
                if (need <= 0) {
                    for (const [l, take] of added) {
                        if (!take) continue;
                        live.get(`${l.sku}|${l.f}`)[l.i] -= take;
                        catalogue.get(`${l.sku}|${l.loc}`)[l.i] -= take;
                        l.q += take;
                    }
                    toppedUp += min - q;
                    progressed = true;
                    continue;
                }
                trim(b, f);
                progressed = true;
            }
            if (!progressed) break;
        }
    }

    // Restate every option from the lines that survived; drop what no longer covers a window.
    const out = [];
    committed.forEach((o, oi) => {
        if (blocked.has(oi)) return;
        const sent = new Array(nz).fill(0);
        for (const l of lines) if (l.keep && l.oi === oi) sent[l.i] += l.q;
        if (!sent.some((v) => v > 0)) return;
        if (s.facility_minimum !== false && min > 0) {
            const p = o.held.map((h, i) => h + sent[i]);
            if (s.require_full_size && !isFullSize(p, data)) return;
            const ok = [o.window, ...windowsAll.filter((w) => w !== o.window)]
                .some((w) => data._windowIdx[w].every((i) => p[i] >= 1));
            if (!ok) return;
        }
        out.push({ ...o, send: sent });
    });
    committed.length = 0;
    committed.push(...out);
    return { wmsDropped: blocked.size, trimmed, toppedUp };
}
