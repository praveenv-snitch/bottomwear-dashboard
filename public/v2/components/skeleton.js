// Skeletons, not spinners.
//
// A spinner says "something is happening" and nothing else. A skeleton says what is
// coming and how much of it, at the exact final geometry -- so the layout does not jump
// when the data lands, and a slow tier-3 fetch looks like loading rather than breakage.
//
// Geometry comes from the same CSS custom properties the real components use
// (`--row-h` above all), never from measurement. That is what keeps every block aligned
// under the global `zoom: 0.75`.

function block(className, extra = {}) {
    const el = document.createElement('div');
    el.className = `skel ${className}`;
    for (const [k, v] of Object.entries(extra)) el.style.setProperty(k, v);
    return el;
}

/** A table skeleton at the real row height: n rows, one block per column. */
export function skeletonTable(rows, columns) {
    const wrap = document.createElement('div');
    wrap.className = 'skel-table';
    wrap.setAttribute('aria-busy', 'true');
    for (let r = 0; r < rows; r++) {
        const row = document.createElement('div');
        row.className = 'skel-row';
        for (let c = 0; c < columns; c++) {
            // The first column is the label column everywhere in this dashboard, so it
            // is drawn wide; the rest are figures and are drawn narrow and equal.
            row.appendChild(block(c === 0 ? 'skel-cell skel-cell-wide' : 'skel-cell'));
        }
        wrap.appendChild(row);
    }
    return wrap;
}

/** A KPI row skeleton: n cards at the real card geometry. */
export function skeletonCards(count) {
    const wrap = document.createElement('div');
    wrap.className = 'skel-cards';
    wrap.setAttribute('aria-busy', 'true');
    for (let i = 0; i < count; i++) {
        const card = document.createElement('div');
        card.className = 'skel-card';
        card.appendChild(block('skel-line skel-line-label'));
        card.appendChild(block('skel-line skel-line-value'));
        card.appendChild(block('skel-line skel-line-sub'));
        wrap.appendChild(card);
    }
    return wrap;
}

export function skeletonBar() {
    const wrap = document.createElement('div');
    wrap.className = 'skel-barwrap';
    wrap.setAttribute('aria-busy', 'true');
    wrap.appendChild(block('skel-bar'));
    wrap.appendChild(block('skel-line skel-line-sub'));
    return wrap;
}
