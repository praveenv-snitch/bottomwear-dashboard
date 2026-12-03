// The fill-rate dot strip — the object that replaces the 12-segment donut.
//
// x = fill rate 0-100%, dot area proportional to need options, with a dashed line at the
// overall rate. The donut encoded need-share and hid the thing that matters: it rendered
// a tidy ring while BOOTCUT sat at 36% and SKINNY at 0%, and it manufactured the
// "77% overall" that the whole design is arguing with.
//
// On the live trousers data this draws four dots jammed against 100%, three spread
// across 10-33%, and the overall line sitting in the empty middle WHERE NO FIT ACTUALLY
// IS. That gap is the insight and it is legible before you read a single number -- which
// is the entire reason this is a chart and not another table.
//
// Area, not radius, is proportional to need: radius-proportional sizing overstates big
// values by the square and is the most common way a bubble chart lies.

const W = 460;
const MIN_PLOT_H = 80;
const PAD_L = 34;
const PAD_R = 16;
const PAD_T = 14;
const PAD_B = 26;
const MIN_R = 3;
const MAX_R = 16;

const svgEl = (name) => document.createElementNS('http://www.w3.org/2000/svg', name);

function attrs(el, map) {
    for (const [k, v] of Object.entries(map)) el.setAttribute(k, String(v));
    return el;
}

/**
 * @param {Array<{fit: string, fillPct: number|null, need: number, unfilled: number}>} fits
 * @param {number|null} overallPct
 */
/**
 * Where each dot goes. Pure -- no DOM -- so the geometry is testable, which matters
 * because its failure mode is silent: a buried dot looks like a fit that is simply not
 * there, and only shows up on data where fits happen to coincide.
 *
 * @returns {{dots: Array, H: number, midY: number, x: function}}
 */
export function planDots(fits) {
    const plotW = W - PAD_L - PAD_R;
    const x = (pct) => PAD_L + (pct / 100) * plotW;

    // Fits with no need have no fill rate and are not plotted -- a zero-need fit at 0%
    // would read as a failure and at 100% as a success, and it is neither.
    const plotted = fits.filter((f) => f.fillPct !== null && f.fillPct !== undefined && f.need > 0);
    const maxNeed = Math.max(1, ...plotted.map((f) => f.need));
    // Area, not radius, proportional to need: radius-proportional sizing overstates big
    // values by the square and is the commonest way a bubble chart lies.
    const radius = (need) => {
        const area = (need / maxNeed) * (Math.PI * MAX_R * MAX_R);
        return Math.max(MIN_R, Math.sqrt(area / Math.PI));
    };

    const sorted = [...plotted].sort((a, b) => a.fillPct - b.fillPct);
    const dots = sorted.map((fit) => ({ fit, cx: x(fit.fillPct), r: radius(fit.need), offset: 0 }));

    // Spread vertically only where dots would overlap, so position still reads as "all
    // of these are on one axis" rather than implying a second dimension.
    //
    // Clusters are spread across as many rows as they actually contain. A fixed number
    // of rows with a modulo wrap is not enough and fails silently: on the trousers run
    // FOUR fits sit at exactly 100%, so a three-row cycle put STRAIGHT (825 need, the
    // largest dot) directly on top of BAGGY and hid it completely.
    const clusters = [];
    for (const item of dots) {
        const last = clusters[clusters.length - 1];
        const prev = last && last[last.length - 1];
        if (prev && item.cx - prev.cx < prev.r + item.r) last.push(item);
        else clusters.push([item]);
    }

    let spread = 0;
    for (const cluster of clusters) {
        // Biggest dot at the centre of its cluster, so a large circle never buries a
        // small one drawn after it.
        const order = [...cluster].sort((a, b) => b.r - a.r);
        const step = Math.max(...cluster.map((c) => c.r)) * 2 + 3;
        order.forEach((item, i) => {
            // 0, +1, -1, +2, -2 ... outward from the middle.
            const rank = i === 0 ? 0 : (i % 2 ? Math.ceil(i / 2) : -i / 2);
            item.offset = rank * step;
            spread = Math.max(spread, Math.abs(item.offset) + item.r);
        });
    }

    // Height follows the spread rather than being fixed, so a run whose fits bunch into
    // one column cannot push dots outside the viewBox and silently lose them.
    const plotH = Math.max(MIN_PLOT_H, spread * 2 + 18);
    return { dots, H: PAD_T + plotH + PAD_B, midY: PAD_T + plotH / 2, x };
}

export function dotStrip(fits, overallPct) {
    const { dots: placed, H, midY, x } = planDots(fits);

    const svg = attrs(svgEl('svg'), {
        viewBox: `0 0 ${W} ${H}`,
        class: 'dotstrip',
        role: 'img',
        'aria-label': 'Fill rate by fit; dot area is need options',
    });

    for (const tick of [0, 25, 50, 75, 100]) {
        svg.appendChild(attrs(svgEl('line'), {
            x1: x(tick), x2: x(tick), y1: PAD_T, y2: H - PAD_B, class: 'dotstrip-grid',
        }));
        const label = attrs(svgEl('text'), {
            x: x(tick), y: H - PAD_B + 13, class: 'dotstrip-tick',
        });
        label.textContent = `${tick}%`;
        svg.appendChild(label);
    }

    if (overallPct !== null && overallPct !== undefined) {
        svg.appendChild(attrs(svgEl('line'), {
            x1: x(overallPct), x2: x(overallPct), y1: PAD_T - 4, y2: H - PAD_B,
            class: 'dotstrip-overall',
        }));
        const tag = attrs(svgEl('text'), {
            x: x(overallPct), y: PAD_T - 6, class: 'dotstrip-overall-label',
        });
        tag.textContent = `overall ${overallPct.toFixed(1)}%`;
        svg.appendChild(tag);
    }

    for (const { fit, cx, offset, r } of placed) {
        const cy = midY + offset;
        const dot = attrs(svgEl('circle'), { cx, cy, r, class: 'dotstrip-dot' });
        const title = svgEl('title');
        title.textContent = `${fit.fit}: ${fit.fillPct.toFixed(1)}% fill, `
            + `${fit.need} need, ${fit.unfilled} unfilled`;
        dot.appendChild(title);
        svg.appendChild(dot);

        const label = attrs(svgEl('text'), {
            x: cx, y: cy - r - 3, class: 'dotstrip-dot-label',
        });
        label.textContent = fit.fit;
        svg.appendChild(label);
    }

    return svg;
}

/**
 * A 6-bar size micro-histogram for one fit.
 *
 * A SIZE WITH ZERO UNITS ACROSS THE WHOLE FIT RENDERS AS A RED BASELINE TICK. That tick
 * is how BELLBOTTOM's missing XXL announces itself in a table cell -- and red is correct
 * here under the colour rule, because a structural zero is one of its two reserved uses.
 */
export function sizeHistogram(sizes, counts) {
    const w = 54;
    const h = 16;
    const gap = 1;
    const barW = (w - gap * (sizes.length - 1)) / sizes.length;
    const max = Math.max(1, ...counts);

    const svg = attrs(svgEl('svg'), {
        viewBox: `0 0 ${w} ${h}`, width: w, height: h, class: 'sizehisto', role: 'img',
        'aria-label': sizes.map((s, i) => `${s} ${counts[i]}`).join(', '),
    });

    sizes.forEach((size, i) => {
        const value = counts[i];
        const x = i * (barW + gap);
        if (value <= 0) {
            svg.appendChild(attrs(svgEl('rect'), {
                x, y: h - 1.5, width: barW, height: 1.5, class: 'sizehisto-zero',
            }));
        } else {
            const barH = Math.max(1.5, (value / max) * (h - 2));
            svg.appendChild(attrs(svgEl('rect'), {
                x, y: h - barH, width: barW, height: barH, class: 'sizehisto-bar',
            }));
        }
        const title = svgEl('title');
        title.textContent = `${size}: ${value} units`;
        svg.lastChild.appendChild(title);
    });

    return svg;
}
