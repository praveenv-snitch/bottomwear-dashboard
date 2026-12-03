// Selection controls for Run Configuration.
//
// Three things, each of which exists because a plain <select multiple> cannot do it:
//
//   searchMultiSelect  type to filter, click to toggle, chips for what is chosen.
//                      The vocabularies here run to 138 stores and 10 fits; a native
//                      multi-select of 138 rows is unusable with a mouse.
//   pasteList          the operator's real input shape. Branch codes and SKUs arrive
//                      pasted from a sheet -- newline, comma, tab or space separated --
//                      and typing 48 of them into a picker is not a workflow.
//   segmented          a small, mutually exclusive choice that must show every option
//                      at once (category, allocation type). A dropdown hides the
//                      alternatives, and these are choices you want to see.
//
// All three are UNCONTROLLED in the React sense: they own their DOM and call back with
// the full selection. The tab keeps the state.

/** Split pasted text the way a person actually pastes. */
export function parsePasted(text) {
    return String(text || '')
        .split(/[\s,;]+/)
        .map((v) => v.trim())
        .filter(Boolean);
}

/** De-duplicate case-insensitively, keeping the first spelling seen. */
export function dedupe(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
        const key = String(value).toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(String(value));
    }
    return out;
}

/**
 * Which pasted values are not in the vocabulary.
 * Returns [] when there is no vocabulary to check against -- "we could not check" must
 * never render as "these are wrong".
 */
export function unknownAgainst(values, vocabulary) {
    if (!vocabulary || !vocabulary.length) return [];
    const known = new Set(vocabulary.map((v) => String(v).toLowerCase()));
    return values.filter((v) => !known.has(String(v).toLowerCase()));
}

/**
 * What a dimension will ACTUALLY run with, given both lists.
 *
 * The engine's precedence is not a guess: `apply_scopes` does
 *   IN_SCOPE &= isin(include)   then   IN_SCOPE &= ~isin(exclude)
 * on every dimension -- stores, SKUs, fits, tier, warehouses. **Exclude always wins.**
 *
 * So a value in both lists is excluded, and showing the two lists side by side without
 * saying so leaves the operator to guess which won. It is also almost always a mistake,
 * which is why `overlap` comes back separately rather than being silently resolved.
 */
export function resolveNet(include, exclude, vocabulary) {
    const inc = (include || []).map(String);
    const exc = new Set((exclude || []).map((v) => String(v).toLowerCase()));
    const base = inc.length ? inc : (vocabulary || []).map(String);
    const net = base.filter((v) => !exc.has(String(v).toLowerCase()));
    const overlap = inc.filter((v) => exc.has(String(v).toLowerCase()));
    return { net, overlap, narrowed: inc.length > 0 };
}


function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

/**
 * A segmented, mutually exclusive choice.
 * `options`: [{ value, label, help }]
 */
export function segmented({ options, value, onChange, name }) {
    const wrap = el('div', 'pick-segmented');
    wrap.setAttribute('role', 'radiogroup');
    if (name) wrap.setAttribute('aria-label', name);
    for (const option of options) {
        const button = el('button', 'pick-seg', option.label);
        button.type = 'button';
        button.setAttribute('role', 'radio');
        const active = option.value === value;
        button.setAttribute('aria-checked', String(active));
        if (active) button.classList.add('is-active');
        if (option.help) button.title = option.help;
        button.addEventListener('click', () => onChange(option.value));
        wrap.appendChild(button);
    }
    return wrap;
}

/**
 * Type-to-filter multi-select with chips.
 * `selected` is an array; `onChange` receives the new array.
 */
export function searchMultiSelect({ vocabulary, selected, onChange, placeholder = 'search',
                                    emptyLabel = 'All', maxVisible = 60, conflicts = [] }) {
    const wrap = el('div', 'pick-multi');
    const chosen = dedupe(selected || []);
    const isAll = chosen.length === 0;
    const clash = new Set((conflicts || []).map((v) => String(v).toLowerCase()));

    // ALL IS AN OPTION, NOT AN ABSENCE.
    //
    // It used to be a grey sentence -- "empty means all" -- that you had to read, and
    // believe, to know what an empty picker would do. A default you have to read about
    // is a default nobody is sure of. It is now the first chip, selected, and clicking
    // it clears the rest: the control states its own behaviour.
    const options = el('div', 'pick-options');

    const allChip = el('button', `pick-option pick-option-all${isAll ? ' is-chosen' : ''}`, emptyLabel);
    allChip.type = 'button';
    allChip.setAttribute('aria-pressed', String(isAll));
    allChip.addEventListener('click', () => onChange([]));
    options.appendChild(allChip);

    const sep = el('span', 'pick-sep');
    sep.setAttribute('aria-hidden', 'true');
    options.appendChild(sep);

    const search = el('input', 'cfg-input pick-search');
    search.type = 'text';
    search.placeholder = placeholder;

    const paint = () => {
        [...options.querySelectorAll('.pick-option:not(.pick-option-all)')].forEach((n) => n.remove());
        const needle = search.value.trim().toLowerCase();
        const matches = (vocabulary || [])
            .filter((v) => !needle || String(v).toLowerCase().includes(needle));
        if (!matches.length) {
            options.appendChild(el('span', 'pick-none',
                vocabulary && vocabulary.length ? 'no match' : 'none published for this run'));
            return;
        }
        for (const value of matches.slice(0, maxVisible)) {
            const text = String(value);
            const row = el('button', 'pick-option', text);
            row.type = 'button';
            const on = chosen.includes(text);
            row.setAttribute('aria-pressed', String(on));
            if (on) row.classList.add('is-chosen');
            // A value also sitting in the opposite list: the engine will drop it, so the
            // picker says so here rather than leaving it to the summary alone.
            if (clash.has(text.toLowerCase())) {
                row.classList.add('is-clash');
                row.title = 'also in the exclude list — exclude wins, so this will NOT run';
            }
            row.addEventListener('click', () => {
                onChange(on ? chosen.filter((v) => v !== text) : [...chosen, text]);
            });
            options.appendChild(row);
        }
        if (matches.length > maxVisible) {
            options.appendChild(el('span', 'pick-none',
                `${matches.length - maxVisible} more — keep typing`));
        }
    };

    // Search only earns its space on a long list.
    if ((vocabulary || []).length > 12) {
        wrap.appendChild(search);
        search.addEventListener('input', paint);
    }
    wrap.appendChild(options);
    paint();
    return wrap;
}

/**
 * A paste box for the shape the operator's input really arrives in.
 * `onChange` receives the parsed, de-duplicated list.
 */
export function pasteList({ values, onChange, vocabulary = null, placeholder, label }) {
    const wrap = el('div', 'pick-paste');
    const box = el('textarea', 'cfg-input pick-textarea');
    box.rows = 3;
    box.placeholder = placeholder || 'paste values — newline, comma, tab or space separated';
    box.value = (values || []).join('\n');
    if (label) box.setAttribute('aria-label', label);

    const summary = el('p', 'pick-summary');
    const paint = () => {
        const parsed = dedupe(parsePasted(box.value));
        summary.textContent = '';
        if (!parsed.length) {
            summary.appendChild(el('span', 'cfg-help', 'nothing pasted'));
            return parsed;
        }
        summary.appendChild(el('span', 'pick-count', `${parsed.length} value${parsed.length === 1 ? '' : 's'}`));
        const unknown = unknownAgainst(parsed, vocabulary);
        if (unknown.length) {
            // Flagged, never dropped: an unknown value is the operator's to resolve, and
            // the engine's validator fails the run on one rather than ignoring it.
            const shown = unknown.slice(0, 6).join(', ');
            summary.appendChild(el('span', 'pick-unknown',
                ` — ${unknown.length} not in this run: ${shown}${unknown.length > 6 ? '…' : ''}`));
        } else if (vocabulary && vocabulary.length) {
            summary.appendChild(el('span', 'pick-ok', ' — all recognised'));
        }
        return parsed;
    };
    box.addEventListener('input', () => { paint(); });
    box.addEventListener('change', () => { onChange(dedupe(parsePasted(box.value))); });
    box.addEventListener('blur', () => { onChange(dedupe(parsePasted(box.value))); });
    paint();

    wrap.appendChild(box);
    wrap.appendChild(summary);
    return wrap;
}
