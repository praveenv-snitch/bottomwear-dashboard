// Store Health, hosted inside the v2 shell.
//
// WHY A FRAME AND NOT A PORT. Store Health is carried forward UNCHANGED -- its data path
// (server_build.py -> r2_upload.py -> /api/data/denims|trousers) is untouched end to end
// by the rehaul, and its figures are the verification checkpoint every other phase is
// measured against. Re-rendering it in v2 would mean proving the new render matches the
// old one number for number before it could replace it; that is the P5/P6 port, and it is
// still worth doing. This module is the SEAM that makes the two pages one site in the
// meantime (Kanishk's call, 2026-12-07): one shell, one nav, one URL, no page jump.
//
// What the reader sees is a single site. What is actually here is the legacy document in
// an iframe, with its own nav and its own category toggle hidden, driven by the shell's.
// Nothing about Store Health's numbers passes through this file, which is the point: a
// seam that cannot change a figure cannot break one.
//
// WHEN THE PORT LANDS, delete this file's body and render natively. The tab id, the hash
// route and the URL do not change, so nothing outside this file moves.

const SRC = '/legacy.html?embed=1';

// The shell says 'jeans'; the legacy page has said 'denims' since before the rehaul and
// its button ids, its R2 keys and its payload names all agree with each other. Renaming
// that is a migration, not a mapping, so the mapping lives here -- in one line, in the
// one place the two vocabularies meet.
const CATEGORY = { jeans: 'denims', trousers: 'trousers' };

let frame = null;
let host = null;
let ready = false;
let pending = null;

function send(cat) {
    const value = CATEGORY[cat] || 'denims';
    // Before the frame's own listener exists a postMessage is simply lost, so the last
    // requested category is held and replayed on load. Without this, entering the tab
    // with ?cat=trousers shows denims until the reader clicks something.
    if (!ready || !frame || !frame.contentWindow) {
        pending = value;
        return;
    }
    frame.contentWindow.postMessage({ type: 'snitch:category', value }, window.location.origin);
}

export function mount(ctx) {
    host = ctx.el;
    host.className = 'tab-panel sh-embed';

    frame = document.createElement('iframe');
    frame.className = 'sh-frame';
    frame.title = 'Store Health';
    // The legacy page is same-origin (same Worker, same host), which is what lets the
    // category message through at all. It is NOT sandboxed: sandboxing would cost it the
    // same-origin privilege and with it the Refresh Data button's fetches.
    frame.setAttribute('loading', 'eager');
    frame.src = SRC;

    frame.addEventListener('load', () => {
        ready = true;
        if (pending) {
            frame.contentWindow.postMessage(
                { type: 'snitch:category', value: pending }, window.location.origin);
            pending = null;
        }
    });

    host.appendChild(frame);
    send((ctx.params && ctx.params.cat) || 'jeans');
}

export function update(ctx) {
    send((ctx.params && ctx.params.cat) || 'jeans');
}

export function unmount() {
    // The subtree is RETAINED by the router, so the frame keeps its document and scroll
    // position and re-entry is instant. Nothing here holds a canvas, a resize observer or
    // a RAF loop -- the legacy page owns its own lifecycle inside the frame -- so there is
    // deliberately nothing to release. Blanking frame.src would throw the document away
    // and re-fetch /api/data/* on every visit to the tab.
    ready = ready && !!frame;
}
