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
// an iframe with its own nav hidden entirely, its category driven by the shell's chips
// and its three header controls re-rendered in the shell's own header. Nothing about
// Store Health's NUMBERS passes through this file, which is the point: a seam that
// cannot change a figure cannot break one.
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
let wanted = 'denims';
let onReady = null;

// The shell-side header controls, and the observer keeping them true.
let controls = null;
let proxyExport = null;
let proxyRefresh = null;
let proxyLabel = null;
let proxyBadge = null;
let observer = null;

function send(cat) {
    // REMEMBER IT ALWAYS, SEND IT ONLY WHEN THE PAGE CAN ACT ON IT.
    //
    // "Ready" is not the iframe's load event -- that fires before the embedded page has
    // fetched its data or even loaded script.js, so a message sent then lands on a page
    // with no button handlers and is silently lost. The page tells us itself, with
    // `snitch:ready`, once script.js has run (see data-loader.js).
    wanted = CATEGORY[cat] || 'denims';
    if (!ready || !frame || !frame.contentWindow) return;
    frame.contentWindow.postMessage(
        { type: 'snitch:category', value: wanted }, window.location.origin);
}

/* ── the three header controls ─────────────────────────────────────────────
 *
 * ONE HEADER, NOT TWO. (Kanishk, 2026-12-07: "why separate headers".) The embedded page
 * used to show its own nav bar under the shell's, because Export Excel, Refresh Data and
 * the run-date badge live inside it. They are now rendered HERE, in the shell's header,
 * and the embedded nav is hidden outright.
 *
 * DRIVEN THROUGH THE DOM, NOT RE-IMPLEMENTED. These buttons do nothing themselves: they
 * click the originals, which are still in the embedded document with script.js's own
 * handlers bound to them. That matters for Refresh Data in particular -- it POSTs to
 * /api/trigger-refresh, polls the Actions run for up to twenty minutes and reloads the
 * page when it lands. Re-implementing that here would be a second copy of a twenty-minute
 * state machine, and the two copies would disagree the first time either changed.
 *
 * The iframe is same-origin (same Worker, same host), which is what makes reaching into
 * it legal. `display: none` does not stop `.click()` from dispatching, and does not stop
 * textContent from being read.
 */

function frameDoc() {
    try { return frame && frame.contentDocument; } catch { return null; }
}

function icon(paths) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of paths) {
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
    }
    return svg;
}

/**
 * Belt and braces for "one header" (2026-12-15). The legacy page hides its own nav in
 * embed mode -- but only if the copy in R2 knows about embed mode. A stale
 * site/index.html showed a second Export / Refresh / Jeans-Trousers row under the
 * shell's. Injecting the two rules from here makes that impossible whatever version is
 * served. Same origin, so this is allowed; the originals stay in the DOM for the proxies.
 */
function hideEmbeddedNav() {
    const doc = frameDoc();
    if (!doc || !doc.head || doc.getElementById('v2-embed-guard')) return;
    doc.documentElement.classList.add('embed-mode');
    const style = doc.createElement('style');
    style.id = 'v2-embed-guard';
    style.textContent = '.top-nav{display:none!important}.page-wrapper{top:0!important}';
    doc.head.appendChild(style);
}

/** Click the original, by id, inside the embedded document. */
function clickInFrame(id) {
    const doc = frameDoc();
    const target = doc && doc.getElementById(id);
    if (target) target.click();
    return Boolean(target);
}

function buildControls() {
    const wrap = document.createElement('div');
    wrap.className = 'sh-controls';

    proxyExport = document.createElement('button');
    proxyExport.type = 'button';
    proxyExport.className = 'sh-btn sh-btn-export';
    proxyExport.title = 'Download Excel workbook for current dashboard data';
    proxyExport.appendChild(icon([
        'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4',
        'M7 10l5 5 5-5',
        'M12 15V3',
    ]));
    proxyExport.appendChild(document.createTextNode('Export Excel'));
    proxyExport.addEventListener('click', () => clickInFrame('btn-export-excel'));

    proxyRefresh = document.createElement('button');
    proxyRefresh.type = 'button';
    proxyRefresh.className = 'sh-btn sh-btn-refresh';
    proxyRefresh.appendChild(icon([
        'M23 4v6h-6',
        'M20.49 15a9 9 0 1 1-2.12-9.36L23 10',
    ]));
    proxyLabel = document.createElement('span');
    proxyLabel.textContent = 'Refresh Data';
    proxyRefresh.appendChild(proxyLabel);
    proxyRefresh.addEventListener('click', () => {
        // Acknowledge the click at once; the real label takes over within a moment.
        proxyRefresh.disabled = true;
        proxyLabel.textContent = 'Requesting\u2026';
        if (!clickInFrame('btn-refresh-data')) {
            proxyRefresh.disabled = false;
            proxyLabel.textContent = 'Refresh Data';
            proxyRefresh.title = 'Store Health is still loading \u2014 try again in a moment.';
            return;
        }
        setTimeout(syncControls, 50);
    });

    proxyBadge = document.createElement('span');
    proxyBadge.className = 'sh-badge';

    wrap.append(proxyExport, proxyRefresh, proxyBadge);
    return wrap;
}

/**
 * Copy the originals' state onto the proxies.
 *
 * Refresh Data carries its whole state in two places -- the label's text ("Requesting…",
 * "Refreshing… (3m 12s)", "Refresh failed to start") and the button's `disabled` -- so
 * mirroring those two is mirroring the state machine without knowing anything about it.
 * The badge is one string. Nothing is interpreted here; a proxy that decided for itself
 * what a label MEANT would be a second state machine, which is what this avoids.
 */
function syncControls() {
    const doc = frameDoc();
    if (!doc || !proxyRefresh) return;
    const realBtn = doc.getElementById('btn-refresh-data');
    const realLabel = doc.getElementById('btn-refresh-data-label');
    const realBadge = doc.getElementById('alloc-run-date-badge');
    if (realLabel) proxyLabel.textContent = realLabel.textContent;
    if (realBtn) {
        proxyRefresh.disabled = realBtn.disabled;
        proxyRefresh.title = realBtn.title;
    }
    if (realBadge) {
        const text = realBadge.textContent.trim();
        proxyBadge.textContent = text;
        // Empty until the payload lands. A badge-shaped blank pill is worse than nothing
        // there at all, so it only exists once it says something.
        proxyBadge.hidden = text === '';
    }
}

/** Watch the originals so the proxies follow without polling. */
function watchControls() {
    const doc = frameDoc();
    if (!doc) return;
    if (observer) observer.disconnect();
    observer = new MutationObserver(syncControls);
    const nav = doc.querySelector('.nav-right-controls');
    if (nav) {
        observer.observe(nav, {
            subtree: true, childList: true, characterData: true,
            attributes: true, attributeFilter: ['disabled', 'title'],
        });
    }
    syncControls();
}

export function mount(ctx) {
    host = ctx.el;
    host.className = 'tab-panel sh-embed';

    frame = document.createElement('iframe');
    frame.className = 'sh-frame';
    frame.title = 'Store Health';
    // The legacy page is same-origin (same Worker, same host), which is what lets the
    // category message through AND what lets the header proxies above reach the
    // originals. It is NOT sandboxed: sandboxing would cost it the same-origin
    // privilege and with it both of those, plus Refresh Data's own fetches.
    frame.setAttribute('loading', 'eager');
    frame.src = SRC;

    onReady = (e) => {
        if (e.origin !== window.location.origin) return;
        if (!e.data || e.data.type !== 'snitch:ready') return;
        if (!frame || e.source !== frame.contentWindow) return;
        ready = true;
        // Replay whatever the shell is showing now, which may not be what it was showing
        // when the frame started loading.
        frame.contentWindow.postMessage(
            { type: 'snitch:category', value: wanted }, window.location.origin);
        watchControls();
    };
    window.addEventListener('message', onReady);

    // A reload inside the frame (Refresh Data finishes and reloads the page, someone hits
    // F5 in it) means the page boots again and announces itself again, so `ready` must go
    // back to false or an update() in between would post into a page that cannot act on
    // it yet. The observer is watching nodes that reload throws away, so it is dropped
    // here and re-attached on the next `snitch:ready`.
    frame.addEventListener('load', () => {
        if (observer) { observer.disconnect(); observer = null; }
        hideEmbeddedNav();
        // RACE FIX (2026-12-15): `snitch:ready` can arrive BEFORE this load event. Resetting
        // `ready` unconditionally then left the shell deaf for the page's whole life: the
        // header Refresh never showed "Refreshing…", and the run-date badge stayed blank.
        // The page also sets a flag, so ask it directly.
        let w = null;
        try { w = frame.contentWindow; } catch { w = null; }
        if (w && w.__snitchReady) {
            ready = true;
            w.postMessage({ type: 'snitch:category', value: wanted }, window.location.origin);
            watchControls();
        } else {
            ready = false;
        }
    });

    controls = buildControls();
    if (ctx.chrome) ctx.chrome.setRightControls(controls);

    host.appendChild(frame);
    send((ctx.params && ctx.params.cat) || 'jeans');
}

export function update(ctx) {
    // Re-entry comes through here, not mount(), because the router retains the subtree --
    // and the chrome clears its slots on every tab change, so the controls are reinstated
    // here or they are gone the second time anyone opens this tab.
    if (ctx.chrome && controls) ctx.chrome.setRightControls(controls);
    send((ctx.params && ctx.params.cat) || 'jeans');
    syncControls();
}

export function unmount(ctx) {
    // The subtree is RETAINED by the router, so the frame keeps its document and scroll
    // position and re-entry is instant. The legacy page owns its own lifecycle inside the
    // frame, so there is deliberately nothing to release there -- blanking frame.src
    // would throw the document away and re-fetch /api/data/* on every visit to the tab.
    //
    // The observer is the one thing that must stop: it is watching another document's
    // nodes and would keep firing syncControls() against controls no longer in the bar.
    if (observer) { observer.disconnect(); observer = null; }
    if (ctx && ctx.chrome) ctx.chrome.setRightControls(null);
    ready = ready && !!frame;
}
