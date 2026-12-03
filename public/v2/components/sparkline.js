// A 56x16 SVG sparkline, on every KPI card, always on and independent of comparison mode.
//
// Ambient trend is free once it is drawn from the runs index, which is already loaded at
// boot. That is what lets the explicit delta mode stay a deliberate, infrequent action
// instead of the default, and it is what keeps the Trends tab from becoming the only
// place anyone can see movement.
//
// SVG rather than canvas, deliberately: `html { zoom: 0.75 }` is global and load-bearing,
// and the two existing canvas donuts already hand-patch devicePixelRatio to survive it.
// A second scaling system fighting the zoom is a bug source nothing new should inherit.

const W = 56;
const H = 16;
const PAD = 1.5;

/**
 * @param {Array<number|null>} values oldest to newest; null is a gap, not a zero
 * @param {object} [opts]
 * @param {string} [opts.label] accessible description, e.g. "fill rate, last 12 runs"
 */
export function sparkline(values, { label = '' } = {}) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('width', String(W));
    svg.setAttribute('height', String(H));
    svg.setAttribute('class', 'sparkline');
    svg.setAttribute('role', 'img');
    if (label) svg.setAttribute('aria-label', label);

    const points = values.filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
    // One point is not a trend, and drawing a flat line through it implies eleven runs
    // of stability that were never measured.
    if (points.length < 2) {
        svg.classList.add('sparkline-empty');
        return svg;
    }

    const min = Math.min(...points);
    const max = Math.max(...points);
    const span = max - min || 1; // a flat series draws down the middle rather than dividing by zero
    const stepX = (W - PAD * 2) / (values.length - 1);
    const y = (v) => H - PAD - ((v - min) / span) * (H - PAD * 2);

    // Gaps break the path rather than interpolating across them: a run that did not
    // publish a metric is not a straight line between its neighbours.
    let d = '';
    let pen = 'M';
    values.forEach((v, i) => {
        if (v === null || v === undefined || Number.isNaN(v)) { pen = 'M'; return; }
        d += `${pen}${(PAD + i * stepX).toFixed(2)},${y(v).toFixed(2)}`;
        pen = 'L';
    });

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('class', 'sparkline-path');
    svg.appendChild(path);

    const lastIndex = values.length - 1 - [...values].reverse()
        .findIndex((v) => v !== null && v !== undefined && !Number.isNaN(v));
    const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    dot.setAttribute('cx', (PAD + lastIndex * stepX).toFixed(2));
    dot.setAttribute('cy', y(values[lastIndex]).toFixed(2));
    dot.setAttribute('r', '1.6');
    dot.setAttribute('class', 'sparkline-dot');
    svg.appendChild(dot);

    return svg;
}
