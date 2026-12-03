// Parse once, columnar.
//
// `publish_run.py` already emits the table payloads column-wise:
//
//   { col: { NEED: [...], CLUSTER_i: [...] }, dict: { CLUSTER: [...] }, row_count: 140 }
//
// A `*_i` column holds integer codes into the same-named array in `dict` -- the strings
// are stored once rather than 140 or 40,000 times. This module turns that into typed
// arrays on arrival and never re-walks the JSON again.
//
// Filtering is a bitwise AND over per-facet bitsets plus a popcount, which is
// sub-millisecond over 40k rows and allocates nothing per keystroke. The alternative --
// `rows.filter(...)` over an array of objects -- allocates a new array of object
// references on every interaction and is what makes a 40k-row table feel slow.

const CODE_SUFFIX = '_i';

// Int32 covers every count and code; floats are mixes, percentages and ranks. Booleans
// go to Uint8 rather than Array<boolean> so a bitset can be built from them without a
// branch per row.
//
// THE TYPE IS DECLARED BY THE PUBLISHER, in `payload.types`. The browser only ever sees
// the values one run happened to produce, and that is not enough: TARGET_RANK is wholly
// integral on most runs, so a guess packs it Int32 and a later run with one tied,
// averaged rank is silently truncated. publish_run.py reads the dtype, which knows.
//
// The scan below is the fallback for a run published before `types` existed. It is
// deliberately conservative -- it reads the WHOLE column and promotes to Float64 at the
// first non-integral value, so it is lossless even though it is still a guess.
function typeOf(values) {
    let numeric = false;
    for (const v of values) {
        if (v === null || v === undefined) continue;
        if (typeof v === 'boolean') return 'bool';
        if (typeof v === 'string') return 'str';
        if (typeof v !== 'number') return 'raw';
        numeric = true;
        if (!Number.isInteger(v)) return 'float';
    }
    return numeric ? 'int' : 'raw'; // all null -- the caller renders it as missing
}

function pack(values, kind) {
    if (kind === 'int') {
        const out = new Int32Array(values.length);
        for (let i = 0; i < values.length; i++) out[i] = values[i] === null ? 0 : values[i];
        return out;
    }
    if (kind === 'float') {
        const out = new Float64Array(values.length);
        // NaN, not 0: a missing mix is not a mix of zero, and NaN propagates visibly
        // instead of quietly dragging an average down.
        for (let i = 0; i < values.length; i++) out[i] = values[i] === null ? NaN : values[i];
        return out;
    }
    if (kind === 'bool') {
        const out = new Uint8Array(values.length);
        for (let i = 0; i < values.length; i++) out[i] = values[i] ? 1 : 0;
        return out;
    }
    return values;
}

export class Frame {
    constructor(payload) {
        if (!payload || !payload.col) {
            throw new TypeError('Frame expects a columnar payload with a "col" member');
        }
        this.rowCount = payload.row_count !== undefined
            ? payload.row_count
            : (Object.values(payload.col)[0] || []).length;
        this.dict = payload.dict || {};
        this.columns = new Map();
        this.kinds = new Map();
        const declared = payload.types || {};
        // Recorded so a screen can say which runs are still being guessed at, and so the
        // tests can tell a declared type from a lucky one.
        this.typesDeclared = Object.keys(declared).length > 0;

        for (const [name, values] of Object.entries(payload.col)) {
            if (values.length !== this.rowCount) {
                throw new RangeError(
                    `column ${name} has ${values.length} values, row_count is ${this.rowCount}`,
                );
            }
            // 'null' means the publisher saw nothing but nulls; keep the values as they
            // are so the caller renders them missing rather than as a column of zeros.
            const kind = declared[name] && declared[name] !== 'null'
                ? declared[name]
                : typeOf(values);
            this.columns.set(name, pack(values, kind));
            this.kinds.set(name, kind);
        }
    }

    /**
     * Is this column present, under either spelling?
     *
     * Dictionary-aware, like `label()`: `has('FIT')` is true when the payload published
     * `FIT_i` plus a `FIT` vocabulary. Callers should not have to know which columns
     * happened to be dictionary-coded at publish time -- when `has()` was literal and
     * `label()` was not, a guard reading `has('FIT')` silently failed on a payload whose
     * `label('FIT', i)` worked perfectly, and the section it guarded rendered as missing.
     */
    has(name) {
        if (this.columns.has(name)) return true;
        if (name.endsWith(CODE_SUFFIX)) return false;
        return this.columns.has(name + CODE_SUFFIX) && !!this.dict[name];
    }

    /** Raw column access. For a `*_i` column this is the code array, not the labels. */
    col(name) {
        const c = this.columns.get(name);
        if (!c) throw new ReferenceError(`no column ${name}`);
        return c;
    }

    /**
     * The string behind a dictionary-coded column. `label('CLUSTER', 7)` works whether
     * the payload named the column `CLUSTER` or `CLUSTER_i` -- callers should not have
     * to know which columns happened to be dictionary-coded at publish time.
     */
    label(name, row) {
        if (this.columns.has(name) && this.kinds.get(name) === 'str') {
            return this.columns.get(name)[row];
        }
        const coded = name.endsWith(CODE_SUFFIX) ? name : name + CODE_SUFFIX;
        const codes = this.columns.get(coded);
        if (!codes) throw new ReferenceError(`no column ${name} or ${coded}`);
        const base = coded.slice(0, -CODE_SUFFIX.length);
        const table = this.dict[base];
        if (!table) throw new ReferenceError(`no dictionary for ${base}`);
        return table[codes[row]];
    }

    /** The distinct values of a dictionary-coded column, in publish order. */
    levels(name) {
        const base = name.endsWith(CODE_SUFFIX) ? name.slice(0, -CODE_SUFFIX.length) : name;
        return this.dict[base] || null;
    }

    /** A bitset of the rows where `predicate(value, row)` holds. */
    where(name, predicate) {
        const values = this.col(name);
        const bits = emptyBitset(this.rowCount);
        for (let i = 0; i < this.rowCount; i++) {
            if (predicate(values[i], i)) bits[i >>> 5] |= 1 << (i & 31);
        }
        return bits;
    }

    /** A bitset of the rows whose dictionary-coded column equals `label`. */
    whereLabel(name, label) {
        const base = name.endsWith(CODE_SUFFIX) ? name.slice(0, -CODE_SUFFIX.length) : name;
        const table = this.dict[base];
        if (table) {
            const code = table.indexOf(label);
            if (code < 0) return emptyBitset(this.rowCount); // a level that does not occur
            return this.where(base + CODE_SUFFIX, (v) => v === code);
        }
        return this.where(name, (v) => v === label);
    }

    all() {
        const bits = emptyBitset(this.rowCount);
        bits.fill(0xffffffff);
        const tail = this.rowCount & 31;
        if (tail) bits[bits.length - 1] = (1 << tail) - 1; // do not set bits past row_count
        return bits;
    }

    /** Sum of a numeric column over a bitset. Returns NaN if any summed value is NaN. */
    sum(name, bits) {
        const values = this.col(name);
        let total = 0;
        forEachRow(bits, this.rowCount, (i) => { total += values[i]; });
        return total;
    }
}

export function emptyBitset(rowCount) {
    return new Uint32Array((rowCount + 31) >>> 5);
}

export function and(...sets) {
    const out = new Uint32Array(sets[0]);
    for (let s = 1; s < sets.length; s++) {
        for (let w = 0; w < out.length; w++) out[w] &= sets[s][w];
    }
    return out;
}

export function or(...sets) {
    const out = new Uint32Array(sets[0]);
    for (let s = 1; s < sets.length; s++) {
        for (let w = 0; w < out.length; w++) out[w] |= sets[s][w];
    }
    return out;
}

// Hamming weight, SWAR. Counts a 40k-row bitset in 1,250 word operations.
export function popcount(bits) {
    let total = 0;
    for (let w = 0; w < bits.length; w++) {
        let x = bits[w];
        x = x - ((x >>> 1) & 0x55555555);
        x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
        x = (x + (x >>> 4)) & 0x0f0f0f0f;
        total += (x * 0x01010101) >>> 24;
    }
    return total;
}

export function forEachRow(bits, rowCount, fn) {
    for (let w = 0; w < bits.length; w++) {
        let word = bits[w];
        while (word) {
            const bit = word & -word;
            // clz32 rather than log2: integer arithmetic throughout, no float round-trip.
            const row = (w << 5) + (31 - Math.clz32(bit >>> 0));
            if (row < rowCount) fn(row);
            word ^= bit;
        }
    }
}

/**
 * Group a frame into a tree over several columns, summing the named measures at every
 * level. The Drill Rail pattern applied to any grain -- the dispatch matrix is
 * facility > warehouse > fit > SKU, the store rail is cluster > store > fit.
 *
 * Totals roll up from the leaves, so a parent is always the sum of its children and
 * cannot drift from them. Percentages are NEVER computed here, for the same reason as
 * in `groupSum`: they are recomputed by the caller from summed numerator and
 * denominator, because averaging child percentages is how this dashboard would lie.
 *
 * @param {Frame} frame
 * @param {string[]} levels   column names, outermost first
 * @param {string[]} measures numeric columns to sum
 * @param {Uint32Array} [bits]
 * @returns {{label: string, level: number, children: Array|null, [measure]: number}}
 */
export function groupTree(frame, levels, measures, bits = null) {
    const rows = bits || frame.all();
    const root = { label: 'ALL', key: 'ALL', level: 0, children: [], rows: 0 };
    for (const m of measures) root[m] = 0;

    const index = new Map(); // "a>b>c" -> node; ">" is URL-safe and appears in no label

    forEachRow(rows, frame.rowCount, (i) => {
        let node = root;
        let path = '';
        node.rows += 1;
        for (const m of measures) node[m] += frame.col(m)[i];

        levels.forEach((column, depth) => {
            const value = frame.label(column, i);
            path = path ? `${path}>${value}` : value;
            let child = index.get(path);
            if (!child) {
                child = {
                    label: value,
                    key: path,
                    level: depth + 1,
                    // The deepest level has no children, which is what tells the
                    // renderer not to draw an expander on it.
                    children: depth + 1 < levels.length ? [] : null,
                    rows: 0,
                };
                for (const m of measures) child[m] = 0;
                index.set(path, child);
                node.children.push(child);
            }
            child.rows += 1;
            for (const m of measures) child[m] += frame.col(m)[i];
            node = child;
        });
    });

    const sortTree = (n) => {
        if (!n.children) return;
        n.children.sort((a, b) => (b[measures[0]] || 0) - (a[measures[0]] || 0)
            || a.label.localeCompare(b.label));
        n.children.forEach(sortTree);
    };
    sortTree(root);
    return root;
}

/**
 * Group rows by a dictionary-coded or string column, summing the named numeric columns.
 *
 * Percentages are NEVER computed here. They are recomputed by the caller from the summed
 * numerator and denominator -- averaging child percentages is the single most common way
 * this dashboard would lie, and it is the reason the Drill Rail exists.
 */
export function groupSum(frame, byColumn, numericColumns, bits = null) {
    const rows = bits || frame.all();
    const groups = new Map();
    forEachRow(rows, frame.rowCount, (i) => {
        const key = frame.label(byColumn, i);
        let acc = groups.get(key);
        if (!acc) {
            acc = { key, rows: 0 };
            for (const c of numericColumns) acc[c] = 0;
            groups.set(key, acc);
        }
        acc.rows += 1;
        for (const c of numericColumns) acc[c] += frame.col(c)[i];
    });
    return groups;
}
