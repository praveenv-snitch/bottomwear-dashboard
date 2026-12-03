// A KPI card: label, value, a sub-line, and a 56x16 sparkline.
//
// The four legacy cards asked the right questions and rendered them as decorative
// gradient tiles with a single number each. The questions are carried forward; the
// single number is not.
//
// EVERY CARD CARRIES ITS CONCENTRATION. "77% fill" actively misleads when 184 of 257
// unfilled options sit in one fit, so the sub-line is not decoration -- it is the part
// that stops the headline lying. A card with nothing to qualify it says so plainly
// rather than padding the slot.

import { MISSING } from '../format.js';
import { sparkline } from './sparkline.js';

/**
 * @param {object} opts
 * @param {string} opts.label        e.g. "NEED"
 * @param {string|Node} opts.value   the headline figure, already formatted
 * @param {string} [opts.sub]        the concentration / qualifier line
 * @param {Array<number|null>} [opts.trend]  oldest to newest; <2 points renders empty
 * @param {string} [opts.trendLabel]
 * @param {string} [opts.tone]       '' | 'warn' | 'bad' -- bad is gate failure only
 * @param {function} [opts.onClick]  makes the card a button (GATES opens the drawer)
 */
export function kpiCard({ label, value, sub = '', trend = null, trendLabel = '',
    tone = '', onClick = null }) {
    const card = document.createElement(onClick ? 'button' : 'div');
    card.className = `kpi2${tone ? ` kpi2-${tone}` : ''}${onClick ? ' kpi2-clickable' : ''}`;
    if (onClick) {
        card.type = 'button';
        card.addEventListener('click', onClick);
    }

    const head = document.createElement('div');
    head.className = 'kpi2-head';
    const l = document.createElement('span');
    l.className = 'kpi2-label';
    l.textContent = label;
    head.appendChild(l);
    // Always on, independent of comparison mode: ambient trend is what lets the delta
    // toggle stay a deliberate, infrequent action instead of the default.
    if (trend) head.appendChild(sparkline(trend, { label: trendLabel || `${label} trend` }));
    card.appendChild(head);

    const v = document.createElement('div');
    v.className = 'kpi2-value';
    if (value instanceof Node) v.appendChild(value);
    else v.textContent = value === null || value === undefined ? MISSING : String(value);
    card.appendChild(v);

    const s = document.createElement('div');
    s.className = 'kpi2-sub';
    s.textContent = sub || '';
    card.appendChild(s);

    return card;
}

/**
 * The STORES card's value: a composite, deliberately not a single number.
 *
 * "123 stores allocated" invites the question it hides -- allocated *what proportion of
 * what they needed*? Three counts side by side cannot be read as one score.
 */
export function compositeValue(parts) {
    const wrap = document.createElement('span');
    wrap.className = 'kpi2-composite';
    parts.forEach((part, i) => {
        if (i) {
            const sep = document.createElement('span');
            sep.className = 'kpi2-composite-sep';
            sep.textContent = '·';
            wrap.appendChild(sep);
        }
        const el = document.createElement('span');
        el.className = `kpi2-composite-part${part.tone ? ` kpi2-${part.tone}` : ''}`;
        el.textContent = `${part.n} ${part.label}`;
        wrap.appendChild(el);
    });
    return wrap;
}
