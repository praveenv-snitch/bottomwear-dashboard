// The Need Bar -- the reconciliation spine made visible.
//
// An 8px 100% stacked bar in pass order, always rendered with its literal identity line:
//
//     NEED 1,184 = 912 ALLOC + 272 UNFILLED  (check)
//
// where the tick is a live assertion, not decoration: the three numbers are all read from
// the payload and compared here. Nothing derives the third term.
//
// UNFILLED IS GREY, NOT RED. Red is reserved for gate failure and structural zero. A
// shortfall of 23% is the structurally expected outcome of most runs, and colouring it
// red every single time is how you train a room full of people to ignore red.
//
// The four allocated segments are one hue at descending luminance, so the bar reads in
// grayscale, on a mono printer and under every CVD type by lightness alone -- with
// segment position encoding pass order redundantly.

import { checkIdentity, fmtInt } from '../format.js';

export const SEGMENTS = [
    { key: 'LOOP1_SAME', label: 'L1 SAME', cls: 'nb-p1' },
    { key: 'LOOP1_CROSS', label: 'L1 CROSS', cls: 'nb-p2' },
    { key: 'LOOP2_GLOBAL', label: 'L2 GLOBAL', cls: 'nb-p3' },
    { key: 'DEPTH_FALLBACK_GLOBAL', label: 'DEPTH FALLBACK', cls: 'nb-p4' },
];

/**
 * @param {object} opts
 * @param {number} opts.need       read from the payload
 * @param {number} opts.allocated  read from the payload
 * @param {number} opts.unfilled   read from the payload -- never need - allocated
 * @param {object} [opts.byPass]   { LOOP1_SAME: n, ... }; omitted renders one allocated block
 * @param {boolean} [opts.showIdentity]
 */
export function needBar({ need, allocated, unfilled, byPass = null, showIdentity = true }) {
    const identity = checkIdentity(need, allocated, unfilled);
    const el = document.createElement('div');
    el.className = 'need-bar-wrap';

    const track = document.createElement('div');
    track.className = 'need-bar';
    // need === 0 means there was nothing to fill. An empty track is the honest picture;
    // a full green bar would read as "100% fulfilled", which is the zero-need trap.
    const denominator = need > 0 ? need : 0;

    if (denominator > 0) {
        const parts = byPass
            ? SEGMENTS.map((s) => ({ ...s, value: byPass[s.key] || 0 }))
            : [{ key: 'ALLOCATED', label: 'ALLOCATED', cls: 'nb-p1', value: allocated }];
        for (const part of parts) {
            if (!part.value) continue;
            const seg = document.createElement('div');
            seg.className = `need-bar-seg ${part.cls}`;
            seg.style.setProperty('--grow', String(part.value));
            seg.title = `${part.label}: ${fmtInt(part.value)} opt`;
            track.appendChild(seg);
        }
        if (unfilled > 0) {
            const seg = document.createElement('div');
            seg.className = 'need-bar-seg nb-unfilled';
            seg.style.setProperty('--grow', String(unfilled));
            seg.title = `UNFILLED: ${fmtInt(unfilled)} opt`;
            track.appendChild(seg);
        }
    } else {
        track.classList.add('need-bar-zero');
    }
    el.appendChild(track);

    if (showIdentity) {
        const line = document.createElement('div');
        line.className = `need-bar-identity${identity.holds ? '' : ' need-bar-broken'}`;
        line.textContent = denominator > 0 ? identity.text : 'ZERO NEED';
        el.appendChild(line);
    }
    return el;
}
