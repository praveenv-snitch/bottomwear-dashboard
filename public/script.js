// Custom MultiSelect UI Component
class MultiSelect {
    constructor(selectElement) {
        this.selectElement = selectElement;
        this.options = Array.from(selectElement.options);
        this.selectedValues = new Set(this.options.filter(o => o.selected).map(o => o.value));

        this.buildUI();
        this.setupEvents();
    }

    buildUI() {
        this.container = document.createElement('div');
        this.container.className = 'custom-multiselect';

        this.button = document.createElement('div');
        this.button.className = 'multiselect-btn';
        this.updateButtonText();

        this.dropdown = document.createElement('div');
        this.dropdown.className = 'multiselect-dropdown';

        this.searchInput = document.createElement('input');
        this.searchInput.type = 'text';
        this.searchInput.className = 'multiselect-search';
        this.searchInput.placeholder = 'Search...';

        this.optionsContainer = document.createElement('div');
        this.optionsContainer.className = 'multiselect-options';

        this.dropdown.appendChild(this.searchInput);
        this.dropdown.appendChild(this.optionsContainer);

        this.container.appendChild(this.button);
        this.container.appendChild(this.dropdown);

        this.selectElement.style.display = 'none';
        this.selectElement.parentNode.insertBefore(this.container, this.selectElement);

        this.renderOptions();
    }

    renderOptions(filterText = '') {
        this.optionsContainer.innerHTML = '';
        const lowerFilter = filterText.toLowerCase();

        // Partition options into selected and unselected
        let filteredOptions = this.options.filter(opt => opt.text.toLowerCase().includes(lowerFilter));
        let selectedOpts = filteredOptions.filter(opt => this.selectedValues.has(opt.value));
        let unselectedOpts = filteredOptions.filter(opt => !this.selectedValues.has(opt.value));

        // Sort alphabetically within groups
        const alphaSort = (a, b) => a.text.localeCompare(b.text);
        selectedOpts.sort(alphaSort);
        unselectedOpts.sort(alphaSort);

        const sortedOptions = [...selectedOpts, ...unselectedOpts];

        if (sortedOptions.length > 0) {
            const selectAllLabel = document.createElement('label');
            selectAllLabel.className = 'multiselect-option select-all';
            const allChecked = this.selectedValues.size === this.options.length && this.options.length > 0;
            selectAllLabel.innerHTML = `<input type="checkbox" ${allChecked ? 'checked' : ''}> <span>(Select All)</span>`;
            selectAllLabel.querySelector('input').addEventListener('change', (e) => {
                const isChecked = e.target.checked;
                this.options.forEach(opt => {
                    if (isChecked) this.selectedValues.add(opt.value);
                    else this.selectedValues.delete(opt.value);
                    opt.selected = isChecked;
                });
                this.renderOptions(filterText);
                this.updateButtonText();
                this.selectElement.dispatchEvent(new Event('change'));
            });
            this.optionsContainer.appendChild(selectAllLabel);
        }

        sortedOptions.forEach(opt => {
            const label = document.createElement('label');
            label.className = 'multiselect-option';
            const isChecked = this.selectedValues.has(opt.value);
            label.innerHTML = `<input type="checkbox" value="${opt.value}" ${isChecked ? 'checked' : ''}> <span>${opt.text}</span>`;

            label.querySelector('input').addEventListener('change', (e) => {
                if (e.target.checked) {
                    this.selectedValues.add(opt.value);
                    opt.selected = true;
                } else {
                    this.selectedValues.delete(opt.value);
                    opt.selected = false;
                }
                this.updateButtonText();

                const selectAllCheckbox = this.optionsContainer.querySelector('.select-all input');
                if (selectAllCheckbox) {
                    selectAllCheckbox.checked = this.selectedValues.size === this.options.length;
                }

                // Dispatch change event on the original select element so we can listen to it
                this.selectElement.dispatchEvent(new Event('change'));
            });

            this.optionsContainer.appendChild(label);
        });
    }

    updateButtonText() {
        if (this.selectedValues.size === 0) {
            // Nothing ticked = no filter = every store is shown (2026-12-15).
            this.button.textContent = 'All';
        } else if (this.selectedValues.size === this.options.length) {
            this.button.textContent = 'All selected';
        } else {
            this.button.textContent = `${this.selectedValues.size} selected`;
        }
    }

    setupEvents() {
        this.button.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = this.dropdown.classList.contains('show');
            document.querySelectorAll('.multiselect-dropdown').forEach(el => el.classList.remove('show'));
            if (!isOpen) {
                this.dropdown.classList.add('show');
                // Clear search and re-render sorted when opening
                this.searchInput.value = '';
                this.renderOptions('');
                this.searchInput.focus();
            }
        });

        this.searchInput.addEventListener('input', (e) => {
            this.renderOptions(e.target.value);
        });

        this.dropdown.addEventListener('click', (e) => {
            e.stopPropagation();
        });

        document.addEventListener('click', () => {
            this.dropdown.classList.remove('show');
        });
    }

    clear() {
        this.selectedValues.clear();
        this.options.forEach(opt => opt.selected = false);
        this.updateButtonText();
        this.renderOptions(this.searchInput.value);
    }

    updateOptions(newValues) {
        // Keep currently selected values if they are still valid, else remove them
        const validSelections = new Set();

        // Remove old options from select element
        this.selectElement.innerHTML = '';
        this.options = [];

        newValues.forEach(val => {
            const isSelected = this.selectedValues.has(val);
            if (isSelected) validSelections.add(val);
            const opt = new Option(val, val, false, isSelected);
            this.selectElement.add(opt);
            this.options.push(opt);
        });

        this.selectedValues = validSelections;
        this.updateButtonText();
        this.renderOptions(this.searchInput.value);
    }
}

// DOM Elements
const filterZoneEl = document.getElementById('filter-zone');
const filterClusterEl = document.getElementById('filter-cluster');
const filterPocEl = document.getElementById('filter-poc');
const filterStoreEl = document.getElementById('filter-store');
const filterFitEl = document.getElementById('filter-fit');
const filterStoreTypeEl = document.getElementById('filter-store-type');
// Sorting is driven entirely by the table's column headers now; the Sort By / Order
// dropdowns were removed so the two could not silently disagree.
const SH_DEFAULT_SORT = 'delta';
const SH_DEFAULT_SORT_DIR = -1;
const btnApply = document.getElementById('btn-apply');
const btnClear = document.getElementById('btn-clear');
const whContainer = document.getElementById('warehouse-cards-container');

// MultiSelect instances
let msZone, msCluster, msPoc, msStore, msFit, msStoreType;
let storesData = [];

// ============ Missing-value handling ============
// A value that was never extracted is NOT zero and NOT an estimate. It renders as
// MISSING_TEXT so a planner can never mistake an absent field for a real figure.
// Never reintroduce multiplier fallbacks (e.g. total * 0.85) or non-zero defaults.
const MISSING_TEXT = '—';

// Adds v to a running total. A missing contributor makes the whole total unknown (null),
// because a partial sum silently understates it.
/* ── re-homed from allocation_script.js in P11 ─────────────────────────────
 *
 * These three belonged to Store Health all along and only lived in
 * allocation_script.js by accident of history. index.html carried an explicit warning
 * about it:
 *
 *   "allocation_script.js:1591 holds the ONLY binding for .alloc-cat-btn, and its step 2
 *    calls switchTab() -- so it owns the toggle that switches STORE HEALTH between Jeans
 *    and Trousers. Deleting the file breaks the one page that must not break."
 *
 * It did exactly that: the category toggle went dead when the file was deleted, caught
 * by clicking it. Re-homed here, stripped of the allocation half (loadAllocCategory,
 * flippedStores, cardSortState) which went with the retired pages.
 */

function shortStoreName(name) {
    if (!name) return '';
    let res = name;
    // Remove "Snitch - " if present
    if (res.toUpperCase().startsWith('SNITCH - ')) {
        res = res.substring(9);
    }
    // Remove "COCO - ", "FOCO - ", "COFO - ", "SIS - " if present
    const prefixes = ['COCO - ', 'FOCO - ', 'COFO - ', 'SIS - '];
    for (const prefix of prefixes) {
        if (res.toUpperCase().startsWith(prefix)) {
            res = res.substring(prefix.length);
            break;
        }
    }
    return res.trim();
}

function updateHeaderRunDate() {
    const badge = document.getElementById('alloc-run-date-badge');
    if (!badge) return;
    // Store Health is the only page left, so the run date always comes from its own
    // payload. The old version branched on which of three pages was active and fell back
    // to ALLOCATION_DATA; both the other pages and that payload are gone.
    const activeCatBtn = document.querySelector('.alloc-cat-btn.active');
    const cat = activeCatBtn ? activeCatBtn.dataset.cat : 'denims';
    const healthData = (cat === 'trousers' || cat === 'trouser')
        ? (typeof STORE_HEALTH_DATA_TROUSERS !== 'undefined' ? STORE_HEALTH_DATA_TROUSERS : null)
        : (typeof STORE_HEALTH_DATA_DENIMS !== 'undefined' ? STORE_HEALTH_DATA_DENIMS : null);
    const dateStr = healthData && healthData.run_date ? healthData.run_date : '';
    // timeStr is blank for any data built before run_time existed -- degrades to date-only.
    const timeStr = healthData && healthData.run_time ? healthData.run_time : '';
    badge.textContent = dateStr ? `Run: ${dateStr}${timeStr ? ' ' + timeStr : ''}` : '';
}

// THE toggle that switches Store Health between Jeans and Trousers. Its two allocation
// steps are gone; what remains is the active class and the switchTab call, which is all
// Store Health ever needed from it.
function initCategoryToggle() {
    document.querySelectorAll('.alloc-cat-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.alloc-cat-btn')
                .forEach(b => b.classList.toggle('active', b === btn));
            // switchTab expects "denim" or "trousers", not the button's "denims".
            switchTab(btn.dataset.cat === 'denims' ? 'denim' : 'trousers');
            updateHeaderRunDate();
        });
    });
    updateHeaderRunDate();
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCategoryToggle);
} else {
    // data-loader.js appends this script at the end of boot, so DOMContentLoaded has
    // usually already fired by the time we get here -- binding on it alone would mean
    // the toggle silently never binds.
    initCategoryToggle();
}

function addNullable(acc, v) {
    if (acc === null) return null;
    const n = num(v);
    return n === null ? null : acc + n;
}

// Returns a finite Number, or null if the field is absent/non-numeric.
function num(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

// CAT_MIX (and other ideal-table fields like MOC/DEPTH) is a store-level constant repeated
// identically on every fit row -- but a store can have SOME fits with no ideal-table match
// (a genuine fit-level gap) while still having real coverage on others. Reading fits[0]
// blindly misreads a store as "missing Cat Mix" whenever its first fit happens to be one of
// the unmatched ones (found 2026-09-24: 4 trousers stores where fits[0] is LOOSE FIT, which
// has no ideal-table row there, even though the store's other fits show a real Cat Mix).
// This finds the first fit that actually has the value, not just the first fit in the array.
function firstFitValue(fits, field) {
    for (const f of (fits || [])) {
        const v = num(f ? f[field] : null);
        if (v !== null) return v;
    }
    return null;
}

// Sums `key` across items. Returns null if ANY contributor is missing, because a
// partial sum silently understates the total.
function sumField(items, key) {
    if (!items || items.length === 0) return 0;
    let total = 0;
    for (const item of items) {
        const v = num(item ? item[key] : null);
        if (v === null) return null;
        total += v;
    }
    return total;
}

// Like sumField, but a missing contributor is excluded from the sum (and counted) rather
// than nulling the whole total. Used for MOC/Gap: "we don't have a target for this store"
// should not erase the totals for every store that does have one.
function sumFieldSkipNull(items, key) {
    let total = 0, missing = 0;
    (items || []).forEach(item => {
        const v = num(item ? item[key] : null);
        if (v === null) missing += 1; else total += v;
    });
    return { total, missing, count: (items || []).length };
}

// Formats a count. null -> '—'.
function fmtNum(v) {
    const n = num(v);
    return n === null ? MISSING_TEXT : n.toLocaleString();
}

// Formats num/den as a percentage. Missing numerator or zero/missing denominator -> '—'.
function fmtPct(numerator, denominator, digits = 1) {
    const a = num(numerator);
    const b = num(denominator);
    if (a === null || b === null || b === 0) return MISSING_TEXT;
    return `${((a / b) * 100).toFixed(digits)}%`;
}

// Percentages read as '(16.4%)'. A missing value stays a bare em dash -- '(2014)' would
// look like a formatted number rather than an absent one.
function wrapPct(pctText) {
    return (pctText === MISSING_TEXT || !pctText) ? pctText : '(' + pctText + ')';
}

// Spreadsheet cell value. A field that was never extracted exports as blank, never 0,
// so it cannot be silently summed as a real zero downstream.
function xv(v) {
    const n = num(v);
    return n === null ? '' : n;
}

// Wraps missing output so CSS can mute it and the tooltip can say what is absent.
function missingCell(reason) {
    return `<span class="val-missing" title="${reason}">${MISSING_TEXT}</span>`;
}

function enrichStoresWithZone(stores) {
    if (!stores) return [];
    // Zone now arrives ON THE STORE ROW, from STORE_CATEGORY_DELTA.ZONE, written by
    // server_build.py on every build and keyed by BRANCH CODE at source.
    //
    // It used to be looked up in the ALLOCATION_DATA payload by STORE NAME -- a string
    // match between two separately-built datasets, which is how a renamed or
    // differently-spaced store silently lost its zone. Reading the field the builder
    // already puts here removes both the second payload (P11) and the name matching.
    //
    // A store whose zone the source does not carry stays UNKNOWN and is VISIBLE as such
    // in the filter. That was already the behaviour for an unmatched name, and it is the
    // honest one: the previous-previous version guessed from a hardcoded city list with a
    // silent SOUTH catch-all, which mislabelled every store it did not recognise.
    stores.forEach(store => {
        const zone = String(store.zone || '').trim().toUpperCase();
        store.zone = zone || 'UNKNOWN';
    });
    return stores;
}

// ============ Tab State ============
// Active tab: 'denim' or 'trousers'
let activeTab = 'denim';
let currentWarehousesData = null;

// Fit definitions per category
// DENIM_FITS uses the V2 engine's 10-fit taxonomy (BARREL excluded, business hold)
const DENIM_FITS = ['BAGGY', 'LOOSE', 'FLARED', 'CARROT', 'SLIM', 'BOOTCUT', 'BALLOON', 'SKINNY', 'REGULAR', 'STRAIGHT'];
const TROUSERS_FITS = ['STRAIGHT FIT', 'BAGGY FIT', 'CARROT FIT', 'CUSTOM FIT', 'LOOSE FIT', 'SLIM FIT'];

const DENIM_FIT_SHORTS = {
    'BAGGY': 'BGY', 'LOOSE': 'LSE', 'FLARED': 'FLR', 'CARROT': 'CRT', 'SLIM': 'SLM',
    'BOOTCUT': 'BTC', 'BALLOON': 'BLN', 'SKINNY': 'SKN', 'REGULAR': 'REG', 'STRAIGHT': 'STR'
};
const TROUSERS_FIT_SHORTS = {
    'STRAIGHT FIT': 'STR', 'BAGGY FIT': 'BGY', 'CARROT FIT': 'CRT',
    'CUSTOM FIT': 'CST', 'LOOSE FIT': 'LSE', 'SLIM FIT': 'SLM'
};

// Populated from each dataset's own `filters.fits` (server_build.py emits spec.fits) so the
// fit taxonomy is read from the data, not duplicated here. DENIM_FITS/TROUSERS_FITS above
// remain only as a fallback for a data.js generated before this field existed.
let currentFitsOverride = null;

function getCurrentFits() {
    if (currentFitsOverride && currentFitsOverride.length > 0) return currentFitsOverride;
    return activeTab === 'trousers' ? TROUSERS_FITS : DENIM_FITS;
}
function getCurrentFitShorts() {
    return activeTab === 'trousers' ? TROUSERS_FIT_SHORTS : DENIM_FIT_SHORTS;
}

// ============ Tab Switching ============
function switchTab(tab) {
    activeTab = tab;

    // Update button active state
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.textContent.trim().toLowerCase() === tab);
    });

    // Load correct dataset
    let filtersData = null;
    if (tab === 'trousers') {
        if (typeof STORE_HEALTH_DATA_TROUSERS !== 'undefined') {
            storesData = enrichStoresWithZone(STORE_HEALTH_DATA_TROUSERS.stores || []);
            filtersData = STORE_HEALTH_DATA_TROUSERS.filters || null;
            currentWarehousesData = STORE_HEALTH_DATA_TROUSERS.warehouses || null;
        } else {
            storesData = [];
            currentWarehousesData = null;
            console.error("trousers_data.js did not load. Run server.py to generate it.");
        }
    } else {
        if (typeof STORE_HEALTH_DATA_DENIMS !== 'undefined') {
            storesData = enrichStoresWithZone(STORE_HEALTH_DATA_DENIMS.stores || []);
            filtersData = STORE_HEALTH_DATA_DENIMS.filters || null;
            currentWarehousesData = STORE_HEALTH_DATA_DENIMS.warehouses || null;
        } else {
            storesData = [];
            currentWarehousesData = null;
            console.error("data.js did not load. Run server.py to generate it.");
        }
    }

    // Re-populate filters with new data & fits
    filterZoneEl.innerHTML = '';
    filterClusterEl.innerHTML = '';
    filterPocEl.innerHTML = '';
    filterStoreEl.innerHTML = '';
    filterFitEl.innerHTML = '';
    if (filterStoreTypeEl) filterStoreTypeEl.innerHTML = '';
    populateFilters(filtersData);

    // Rebuild MultiSelect UIs
    // Remove old custom multiselect DOM elements
    document.querySelectorAll('#page-store-health .custom-multiselect').forEach(el => el.remove());
    // Un-hide the original selects so MultiSelect can re-wrap them
    [filterZoneEl, filterClusterEl, filterPocEl, filterStoreEl, filterFitEl, filterStoreTypeEl]
        .filter(Boolean).forEach(el => el.style.display = '');

    msZone = new MultiSelect(filterZoneEl);
    msCluster = new MultiSelect(filterClusterEl);
    msPoc = new MultiSelect(filterPocEl);
    msStore = new MultiSelect(filterStoreEl);
    msFit = new MultiSelect(filterFitEl);
    if (filterStoreTypeEl) msStoreType = new MultiSelect(filterStoreTypeEl);

    // Re-render
    renderDashboard();
    renderPanelC(currentWarehousesData);
    if (typeof updateHeaderRunDate === 'function') updateHeaderRunDate();
}

async function init() {
    let filtersData = null;

    if (typeof STORE_HEALTH_DATA_DENIMS !== 'undefined') {
        storesData = enrichStoresWithZone(STORE_HEALTH_DATA_DENIMS.stores || []);
        filtersData = STORE_HEALTH_DATA_DENIMS.filters || null;
        currentWarehousesData = STORE_HEALTH_DATA_DENIMS.warehouses || null;
    } else {
        console.error("data.js did not load properly. Run server.py to generate it.");
    }

    populateFilters(filtersData);

    msZone = new MultiSelect(filterZoneEl);
    msCluster = new MultiSelect(filterClusterEl);
    msPoc = new MultiSelect(filterPocEl);
    msStore = new MultiSelect(filterStoreEl);
    msFit = new MultiSelect(filterFitEl);
    if (filterStoreTypeEl) msStoreType = new MultiSelect(filterStoreTypeEl);

    // Add event listeners for cascading filters
    filterZoneEl.addEventListener('change', () => handleFilterChange('zone'));
    if (filterStoreTypeEl) filterStoreTypeEl.addEventListener('change', () => handleFilterChange('storeType'));
    filterClusterEl.addEventListener('change', () => handleFilterChange('cluster'));
    filterPocEl.addEventListener('change', () => handleFilterChange('poc'));

    if (btnApply) btnApply.addEventListener('click', renderDashboard);
    if (btnClear) btnClear.addEventListener('click', clearFilters);

    // Free-text store search. The tab previously had none -- only per-dropdown search.
    const shSearch = document.getElementById('sh-search');
    if (shSearch) {
        shSearch.addEventListener('input', (e) => {
            storeHealthSearch = e.target.value.trim();
            renderDashboard();
        });
    }

    // Fit breakdown drawer. Panel O is a compact KPI strip; the 16-column fit table lives
    // behind this toggle so the store table starts near the top of the page.
    // renderPanelO keeps populating the tbody either way, so there is no render coupling.
    const fbToggle = document.getElementById('fit-breakdown-toggle');
    const fbPanel = document.getElementById('fit-breakdown-panel');
    if (fbToggle && fbPanel) {
        const setFitBreakdown = (open) => {
            fbPanel.hidden = !open;
            fbToggle.setAttribute('aria-expanded', String(open));
            fbToggle.classList.toggle('open', open);
            // Per-viewer convenience only; a blocked or cleared store must not break the page.
            try { localStorage.setItem('sh-fit-breakdown', open ? '1' : '0'); } catch (e) { /* ignore */ }
            // The drawer moves the table's top edge, so its measured height is now stale.
            sizeStoreHealthTable();
        };
        let initialOpen = false;
        try { initialOpen = localStorage.getItem('sh-fit-breakdown') === '1'; } catch (e) { initialOpen = false; }
        setFitBreakdown(initialOpen);
        fbToggle.addEventListener('click', () => setFitBreakdown(fbPanel.hidden));
    }

    // Data quality drawer -- same toggle pattern as the fit breakdown drawer above.
    const dqToggle = document.getElementById('data-quality-toggle');
    const dqPanel = document.getElementById('data-quality-panel');
    if (dqToggle && dqPanel) {
        const setDataQuality = (open) => {
            dqPanel.hidden = !open;
            dqToggle.setAttribute('aria-expanded', String(open));
            dqToggle.classList.toggle('open', open);
            try { localStorage.setItem('sh-data-quality', open ? '1' : '0'); } catch (e) { /* ignore */ }
            sizeStoreHealthTable();
        };
        let dqInitialOpen = false;
        try { dqInitialOpen = localStorage.getItem('sh-data-quality') === '1'; } catch (e) { dqInitialOpen = false; }
        setDataQuality(dqInitialOpen);
        dqToggle.addEventListener('click', () => setDataQuality(dqPanel.hidden));
    }

    window.addEventListener('resize', sizeStoreHealthTable);
    // Google Fonts (Inter) loads async; if it swaps in after the first measurement, row/
    // header heights shift and the table's computed max-height goes stale. Re-measure once
    // it's actually settled rather than leaving a gap until the next manual resize.
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(sizeStoreHealthTable).catch(() => {});
    }

    // Sortable column headers. These are now the only sort control on this tab.
    // Show the default sort (delta, descending) rather than leaving it implicit.
    const defaultTh = document.querySelector(`.store-health-table th.sortable-col[data-col="${SH_DEFAULT_SORT}"]`);
    if (defaultTh) defaultTh.classList.add(SH_DEFAULT_SORT_DIR === 1 ? 'sorted-asc' : 'sorted-desc');

    document.querySelectorAll('.store-health-table th.sortable-col').forEach(th => {
        th.addEventListener('click', () => {
            const col = th.dataset.col;
            if (storeHealthSortCol === col) {
                storeHealthSortDir = -storeHealthSortDir;
            } else {
                storeHealthSortCol = col;
                storeHealthSortDir = (col === 'storeName' || col === 'branchCode') ? 1 : -1;
            }
            document.querySelectorAll('.store-health-table th.sortable-col').forEach(o => {
                o.classList.remove('sorted-asc', 'sorted-desc');
            });
            th.classList.add(storeHealthSortDir === 1 ? 'sorted-asc' : 'sorted-desc');
            renderDashboard();
        });
    });

    // Wire up tab buttons
    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tabName = btn.textContent.trim().toLowerCase();
            if (tabName !== activeTab) {
                switchTab(tabName);
            }
        });
    });

    // Initial render
    renderDashboard();
    renderPanelC(currentWarehousesData);
    if (typeof updateHeaderRunDate === 'function') updateHeaderRunDate();
}

function populateFilters(filtersData) {
    let clusters = [];
    let pocs = [];
    let stores = [];

    if (filtersData) {
        clusters = filtersData.clusters || clusters;
        pocs = filtersData.pocs || pocs;
        stores = filtersData.stores || stores;
    }
    currentFitsOverride = (filtersData && filtersData.fits && filtersData.fits.length > 0)
        ? filtersData.fits : null;

    // Zones are derived from the data, not hardcoded, so an UNKNOWN zone (a store with
    // no match in ALLOCATION_DATA) is visible in the filter instead of hiding in SOUTH.
    const zonesPresent = Array.from(new Set((storesData || []).map(s => s.zone).filter(Boolean)));
    zonesPresent.sort((a, b) => (a === 'UNKNOWN') - (b === 'UNKNOWN') || a.localeCompare(b));
    zonesPresent.forEach(zone => filterZoneEl.add(new Option(zone, zone, false, false)));

    // Store Type (A+B / Normal) is derived from the data too, not hardcoded, so a future
    // third category needs no code change here.
    const storeTypesPresent = Array.from(new Set((storesData || []).map(s => s.storeType).filter(Boolean)));
    storeTypesPresent.sort();
    if (filterStoreTypeEl) {
        storeTypesPresent.forEach(t => filterStoreTypeEl.add(new Option(t, t, false, false)));
    }

    clusters.forEach(cluster => filterClusterEl.add(new Option(cluster, cluster, false, false)));
    pocs.forEach(poc => filterPocEl.add(new Option(poc, poc, false, false)));
    stores.forEach(store => filterStoreEl.add(new Option(store, store, false, false)));
    getCurrentFits().forEach(fit => {
        filterFitEl.add(new Option(fit, fit, false, false));
    });
}

function handleFilterChange() {
    const selectedZones = getSelectedValues(filterZoneEl);
    const selectedClusters = getSelectedValues(filterClusterEl);
    const selectedPocs = getSelectedValues(filterPocEl);
    const selectedStores = getSelectedValues(filterStoreEl);

    let validZones = new Set();
    let validClusters = new Set();
    let validPocs = new Set();
    let validStores = new Set();

    storesData.forEach(store => {
        const matchZone = selectedZones.length === 0 || selectedZones.includes(store.zone);
        const matchCluster = selectedClusters.length === 0 || selectedClusters.includes(store.cluster);
        const matchPoc = selectedPocs.length === 0 || selectedPocs.includes(store.poc);
        const matchStore = selectedStores.length === 0 || selectedStores.includes(store.storeName);

        if (matchCluster && matchPoc && matchStore) validZones.add(store.zone);
        if (matchZone && matchPoc && matchStore) validClusters.add(store.cluster);
        if (matchZone && matchCluster && matchStore) validPocs.add(store.poc);
        if (matchZone && matchCluster && matchPoc) validStores.add(store.storeName);
    });

    msZone.updateOptions(Array.from(validZones).sort());
    msCluster.updateOptions(Array.from(validClusters).sort());
    msPoc.updateOptions(Array.from(validPocs).sort());
    msStore.updateOptions(Array.from(validStores).sort());
}

function clearFilters() {
    msZone.clear();
    msCluster.clear();
    msPoc.clear();
    msStore.clear();
    msFit.clear();
    if (msStoreType) msStoreType.clear();

    // Reset options to full lists
    handleFilterChange();

    renderDashboard();
}

function getSelectedValues(selectElement) {
    let msInstance = null;
    if (typeof filterZoneEl !== 'undefined' && selectElement === filterZoneEl && typeof msZone !== 'undefined') msInstance = msZone;
    else if (typeof filterClusterEl !== 'undefined' && selectElement === filterClusterEl && typeof msCluster !== 'undefined') msInstance = msCluster;
    else if (typeof filterPocEl !== 'undefined' && selectElement === filterPocEl && typeof msPoc !== 'undefined') msInstance = msPoc;
    else if (typeof filterStoreEl !== 'undefined' && selectElement === filterStoreEl && typeof msStore !== 'undefined') msInstance = msStore;
    else if (typeof filterFitEl !== 'undefined' && selectElement === filterFitEl && typeof msFit !== 'undefined') msInstance = msFit;
    else if (typeof filterStoreTypeEl !== 'undefined' && filterStoreTypeEl && selectElement === filterStoreTypeEl && typeof msStoreType !== 'undefined') msInstance = msStoreType;

    if (msInstance && msInstance.selectedValues) {
        return Array.from(msInstance.selectedValues);
    }
    return Array.from(selectElement.options).filter(o => o.selected).map(o => o.value);
}

function renderDashboard() {
    const selectedZones = getSelectedValues(filterZoneEl);
    const selectedClusters = getSelectedValues(filterClusterEl);
    const selectedPocs = getSelectedValues(filterPocEl);
    const selectedStores = getSelectedValues(filterStoreEl);
    const selectedFits = getSelectedValues(filterFitEl);
    const selectedStoreTypes = filterStoreTypeEl ? getSelectedValues(filterStoreTypeEl) : [];

    // Filter Stores - Empty means Show All
    let filteredStores = storesData.filter(store => {
        const matchZone = selectedZones.length === 0 || selectedZones.includes(store.zone);
        const matchCluster = selectedClusters.length === 0 || selectedClusters.includes(store.cluster);
        const matchPoc = selectedPocs.length === 0 || selectedPocs.includes(store.poc);
        const matchStore = selectedStores.length === 0 || selectedStores.includes(store.storeName);
        const matchStoreType = selectedStoreTypes.length === 0 || selectedStoreTypes.includes(store.storeType);
        return matchZone && matchCluster && matchPoc && matchStore && matchStoreType;
    });

    // Deep copy and filter fits within each store. fitScoped tells the store-level maths
    // (Panel O tiles and the store rows) to use the selected fits' own figures -- MOC, mixes,
    // Delta -- instead of the whole store's, so a fit filter changes every column and tile.
    filteredStores = filteredStores.map(store => {
        return {
            ...store,
            fitScoped: selectedFits.length > 0,
            fits: store.fits.filter(fit => selectedFits.length === 0 || selectedFits.includes(fit.fit))
        };
    }).filter(store => store.fits.length > 0);

    renderPanelO(filteredStores);
    renderPanelA(filteredStores);
}

// Data-quality disclaimer: which stores are missing Base Stock / Cat Mix / Meta Mix, as
// opposed to legitimately carrying a real 0 for one of them. Relies on server_build.py's
// CAT_MIX_RAW/META_MIX_RAW columns keeping the null/zero distinction the filled columns
// (used everywhere else) deliberately erase -- see that file's fillna comment. A Meta Mix of
// exactly 0 is a real business decision ("we don't want this fit stocked here") and must
// NOT be flagged; only a genuinely missing (null) value is.
//
// Also flags stores with real "Others" (unmapped-fit) inventory/sales -- SKUs whose fit
// couldn't be classified into any of the 10 named jeans fits. This is deliberately NOT a
// row in the per-store fit table (it would render 0 almost everywhere); it only shows up
// here, and only when genuinely non-zero, per Kanishk's call.
function renderDataQuality(filteredStores) {
    const tbody = document.getElementById('data-quality-tbody');
    const countEl = document.getElementById('data-quality-count');
    if (!tbody) return;

    const rows = [];
    filteredStores.forEach(store => {
        const missing = [];
        if (num(store.storeTotalBaseStock) === null) missing.push('BASE STOCK');

        const catMixMissing = (store.fits || []).some(f => num(f.catMix) === null);
        if (catMixMissing) missing.push('CAT MIX');

        const missingMetaFits = (store.fits || [])
            .filter(f => num(f.metaMix) === null)
            .map(f => f.fit);
        if (missingMetaFits.length > 0) {
            missing.push(`META MIX (${missingMetaFits.join(', ')})`);
        }

        const othersCurrentInv = num(store.othersCurrentInv);
        const othersFullSizeInv = num(store.othersFullSizeInv);
        if ((othersCurrentInv !== null && othersCurrentInv > 0) ||
            (othersFullSizeInv !== null && othersFullSizeInv > 0)) {
            missing.push(`OTHERS FIT (${fmtNum(othersCurrentInv)} inv unmapped)`);
        }

        if (missing.length > 0) {
            rows.push({ branchCode: store.branchCode, storeName: store.storeName, missing });
        }
    });

    if (countEl) {
        if (rows.length > 0) {
            countEl.textContent = String(rows.length);
            countEl.hidden = false;
        } else {
            countEl.hidden = true;
        }
    }

    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" class="sh-empty">No missing Base Stock / Cat Mix / Meta Mix values, or unmapped-fit inventory, in this selection.</td></tr>';
        return;
    }

    tbody.innerHTML = rows.map(r =>
        '<tr><td>' + (parseInt(r.branchCode, 10) || r.branchCode) + '</td>' +
        '<td>' + shortenStoreName(r.storeName) + '</td>' +
        '<td>' + r.missing.join(' · ') + '</td></tr>'
    ).join('');
}

// Share of the store's base stock belonging to these fits: sum of metaMix x catMix. Null if
// any fit lacks either value, so a partial sum never understates it.
function scopedBaseShare(fits) {
    let share = 0;
    for (const f of (fits || [])) {
        const meta = num(f ? f.metaMix : null);
        const cat = num(f ? f.catMix : null);
        if (meta === null || cat === null) return null;
        share += meta * cat;
    }
    return share;
}

function renderPanelO(filteredStores) {
    renderDataQuality(filteredStores);
    // "MOC" (minimum option count) now exists at two levels that are deliberately NOT
    // expected to reconcile: store-level MOC is a VM-sized target read straight off the
    // ideal table (store.moc); fit-level MOC is the ceil(CAT_MIX x META_MIX x BASE_STOCK /
    // DEPTH) formula, summed per fit. Gap is split the same way. See the MOC (Store) card's
    // tooltip for why they disagree -- this is expected, not a bug.
    let totalMocFit = 0;
    let totalCurrent = 0;
    let totalFullSize = 0;
    let totalFullSizeGT4 = 0;
    let totalFullSizeGT8 = 0;
    let totalFullSizeGT12 = 0;
    let totalFullSizeGT16 = 0;
    let totalGapFit = 0;
    // Gap (Fit) Inv Delta: gapMix% x BASE_STOCK per (store, fit), clamped at 0 and summed --
    // the engine's own NEED_RAW multiplier, at the same grain Gap (Fit) itself sums at. The
    // `x CAT_MIX` here was removed on 2026-09-25: gapMix became a share of the whole store
    // and already carries CAT_MIX inside it, so multiplying again double-counted it. Signed
    // per-row values still show on the table; only this KPI sum excludes negatives.
    let totalFitInvDeltaUnits = 0;

    let totalMocStore = 0;
    let mocStoreMissing = 0;
    let totalGapStore = 0;
    let gapStoreMissing = 0;
    let storeCount = 0;
    // Gap (Store) Inv Delta: delta% x that store's own Base Stock, clamped at 0 and summed --
    // replaces the old inventory-weighted-mean method (removed 2026-09-23) so this number and
    // its % always reconcile with each other by construction.
    let totalStoreInvDeltaUnits = 0;

    let totalStoreBaseStock = 0;
    let totalStoreInv = 0;
    let totalCatCurrentInvDenom = 0;
    let totalCatFullSizeInvDenom = 0;
    const anyFitScoped = filteredStores.some(s => s.fitScoped);
    let totalBaseStockCat = 0;
    let totalBaseStockCatAll = 0;
    let totalCurrentInvCat = 0;
    let totalFullSizeInvCat = 0;
    let totalFullSizeInvCatGT4 = 0;
    let totalFullSizeInvCatGT8 = 0;
    let totalFullSizeInvCatGT12 = 0;
    let totalFullSizeInvCatGT16 = 0;

    let storesWithCatMix = 0;
    let storesMissingCatMix = 0;

    const uniqueStoreNames = new Set();
    filteredStores.forEach(store => {
        const storeName = store.storeName;
        if (!uniqueStoreNames.has(storeName)) {
            uniqueStoreNames.add(storeName);
            totalStoreBaseStock += store.storeTotalBaseStock || 0;
            totalStoreInv += store.storeTotalInv || 0;
            totalCatCurrentInvDenom += store.catCurrentInvGuarded || 0;
            totalCatFullSizeInvDenom += store.catFullSizeInvGuarded || 0;
            
            // Base Stock Category for the store.
            // catMix is a genuine fraction and may legitimately be 0 (server.py fills a
            // missing CAT MIX with 0.0). The old '|| 0.25' turned both an absent value AND
            // a real zero into a fabricated 25%, inflating displayed base stock. A store
            // with no usable catMix is now excluded from the total and counted instead.
            const catMix = firstFitValue(store.fits, 'catMix');
            // The category's base stock, whatever the fit filter: the Gap (Fit) % divides by it.
            if (catMix !== null) totalBaseStockCatAll += (store.storeTotalBaseStock || 0) * catMix;
            // The Base Stock tile: with a fit filter, only the selected fits' share of it
            // (metaMix x catMix per fit -- the same term the fit drawer sums).
            const baseShare = store.fitScoped ? scopedBaseShare(store.fits) : catMix;
            if (baseShare === null) {
                storesMissingCatMix += 1;
            } else {
                totalBaseStockCat += (store.storeTotalBaseStock || 0) * baseShare;
                storesWithCatMix += 1;
            }

            // MOC (Store) / Gap (Store): a store missing store.moc is excluded from the
            // sum and counted, rather than nulling the whole total (sumFieldSkipNull's
            // logic, inlined here since this loop already dedupes by store).
            storeCount += 1;
            // With a fit filter the "store" target is the selected fits' own options target.
            const storeMoc = store.fitScoped ? sumField(store.fits, 'idealOptions') : num(store.moc);
            const storeFullSize = (store.fits || []).reduce((acc, f) => acc + (f.actualFullSize || 0), 0);
            if (storeMoc === null) {
                mocStoreMissing += 1;
                gapStoreMissing += 1;
            } else {
                totalMocStore += storeMoc;
                totalGapStore += Math.max(0, storeMoc - storeFullSize);
            }

            // Likewise Delta: the selected fits' own gap mix, summed, not the store's.
            const storeDelta = store.fitScoped ? sumField(store.fits, 'gapMix') : num(store.delta);
            if (storeDelta !== null) {
                const storeInvDeltaUnits = (storeDelta / 100) * (store.storeTotalBaseStock || 0);
                totalStoreInvDeltaUnits += Math.max(0, storeInvDeltaUnits);
            }
        }
    });

    const fitAggregates = {};

    filteredStores.forEach(store => {
        store.fits.forEach(fit => {
            const ideal = fit.idealOptions || 0;
            const current = fit.currentOptions || 0;
            const atStore = fit.atStore || 0;
            const replenishment = fit.replenishment || 0;
            const fresh = fit.fresh || 0;
            const fullSize = fit.actualFullSize || 0;
            
            const fullSizeGT4 = num(fit.actualFullSizeGT4);
            const fullSizeGT8 = num(fit.actualFullSizeGT8);
            const fullSizeGT12 = num(fit.actualFullSizeGT12);
            const fullSizeGT16 = num(fit.actualFullSizeGT16);

            const atStoreGT4 = num(fit.atStoreGT4);
            const atStoreGT8 = num(fit.atStoreGT8);
            const atStoreGT12 = num(fit.atStoreGT12);

            const freshGT4 = num(fit.freshGT4);
            const freshGT8 = num(fit.freshGT8);
            const freshGT12 = num(fit.freshGT12);
            
            const currentInv = fit.currentInvStd || 0;
            const fullSizeInv = fit.fullSizeInvStd || 0;
            const fullSizeInvGT4 = num(fit.fullSizeInvStdGT4);
            const fullSizeInvGT8 = num(fit.fullSizeInvStdGT8);
            const fullSizeInvGT12 = num(fit.fullSizeInvStdGT12);
            const fullSizeInvGT16 = num(fit.fullSizeInvStdGT16);

            const atStoreInv = fit.atStoreInvStd || 0;
            const replenishmentInv = fit.replenishmentInvStd || 0;
            const freshInv = fit.freshInvStd || 0;

            totalMocFit += ideal;
            totalCurrent += current;
            totalFullSize += fullSize;
            totalFullSizeGT4 = addNullable(totalFullSizeGT4, fullSizeGT4);
            totalFullSizeGT8 = addNullable(totalFullSizeGT8, fullSizeGT8);
            totalFullSizeGT12 = addNullable(totalFullSizeGT12, fullSizeGT12);
            totalFullSizeGT16 = addNullable(totalFullSizeGT16, fullSizeGT16);
            totalGapFit += Math.max(0, ideal - fullSize);

            const fitGapMix = num(fit.gapMix);
            if (fitGapMix !== null) {
                const fitInvDeltaUnits = (fitGapMix / 100) * (store.storeTotalBaseStock || 0);
                totalFitInvDeltaUnits += Math.max(0, fitInvDeltaUnits);
            }

            totalCurrentInvCat += currentInv;
            totalFullSizeInvCat += fullSizeInv;
            totalFullSizeInvCatGT4 = addNullable(totalFullSizeInvCatGT4, fullSizeInvGT4);
            totalFullSizeInvCatGT8 = addNullable(totalFullSizeInvCatGT8, fullSizeInvGT8);
            totalFullSizeInvCatGT12 = addNullable(totalFullSizeInvCatGT12, fullSizeInvGT12);
            totalFullSizeInvCatGT16 = addNullable(totalFullSizeInvCatGT16, fullSizeInvGT16);

            const fitName = fit.fit.toUpperCase();
            if (!fitAggregates[fitName]) {
                fitAggregates[fitName] = { 
                    ideal: 0, current: 0, atStore: 0, atStoreGT4: 0, atStoreGT8: 0, atStoreGT12: 0,
                    replenishment: 0, fresh: 0, freshGT4: 0, freshGT8: 0, freshGT12: 0,
                    fullSize: 0, fullSizeGT4: 0, fullSizeGT8: 0, fullSizeGT12: 0, fullSizeGT16: 0, gap: 0,
                    baseStock: 0, currentInv: 0, fullSizeInv: 0, fullSizeInvGT4: 0, fullSizeInvGT8: 0, fullSizeInvGT12: 0, fullSizeInvGT16: 0,
                    atStoreInv: 0, replenishmentInv: 0, freshInv: 0,
                    salesMixL30Weighted: 0, salesMixL30Weight: 0
                };
            }
            fitAggregates[fitName].ideal += ideal;
            fitAggregates[fitName].current += current;
            fitAggregates[fitName].atStore += atStore;
            fitAggregates[fitName].atStoreGT4 = addNullable(fitAggregates[fitName].atStoreGT4, atStoreGT4);
            fitAggregates[fitName].atStoreGT8 = addNullable(fitAggregates[fitName].atStoreGT8, atStoreGT8);
            fitAggregates[fitName].atStoreGT12 = addNullable(fitAggregates[fitName].atStoreGT12, atStoreGT12);
            fitAggregates[fitName].replenishment += replenishment;
            fitAggregates[fitName].fresh += fresh;
            fitAggregates[fitName].freshGT4 = addNullable(fitAggregates[fitName].freshGT4, freshGT4);
            fitAggregates[fitName].freshGT8 = addNullable(fitAggregates[fitName].freshGT8, freshGT8);
            fitAggregates[fitName].freshGT12 = addNullable(fitAggregates[fitName].freshGT12, freshGT12);
            fitAggregates[fitName].fullSize += fullSize;
            fitAggregates[fitName].fullSizeGT4 = addNullable(fitAggregates[fitName].fullSizeGT4, fullSizeGT4);
            fitAggregates[fitName].fullSizeGT8 = addNullable(fitAggregates[fitName].fullSizeGT8, fullSizeGT8);
            fitAggregates[fitName].fullSizeGT12 = addNullable(fitAggregates[fitName].fullSizeGT12, fullSizeGT12);
            fitAggregates[fitName].fullSizeGT16 = addNullable(fitAggregates[fitName].fullSizeGT16, fullSizeGT16);
            fitAggregates[fitName].gap += Math.max(0, ideal - fullSize);
            
            // Fit-wise Inventory calculations
            fitAggregates[fitName].baseStock += (fit.metaMix || 0) * (fit.catMix || 0) * (store.storeTotalBaseStock || 0);
            fitAggregates[fitName].currentInv += currentInv;
            fitAggregates[fitName].fullSizeInv += fullSizeInv;
            fitAggregates[fitName].fullSizeInvGT4 = addNullable(fitAggregates[fitName].fullSizeInvGT4, fullSizeInvGT4);
            fitAggregates[fitName].fullSizeInvGT8 = addNullable(fitAggregates[fitName].fullSizeInvGT8, fullSizeInvGT8);
            fitAggregates[fitName].fullSizeInvGT12 = addNullable(fitAggregates[fitName].fullSizeInvGT12, fullSizeInvGT12);
            fitAggregates[fitName].fullSizeInvGT16 = addNullable(fitAggregates[fitName].fullSizeInvGT16, fullSizeInvGT16);
            fitAggregates[fitName].atStoreInv += atStoreInv;
            fitAggregates[fitName].replenishmentInv += replenishmentInv;
            fitAggregates[fitName].freshInv += freshInv;

            // Sales Mix (L30): an inventory-weighted mean of each store-fit's own ratio
            // (FIT_SALES_MIX_30D), same weighting convention as the per-store table's totals
            // row (invWeightedMean, weight = store's total inventory). This is the only ratio
            // column in this drawer -- every other column here is a plain sum.
            const salesMixL30 = num(fit.salesMixL30);
            const storeTotalInvForWeight = num(store.storeTotalInv);
            if (salesMixL30 !== null && storeTotalInvForWeight !== null) {
                fitAggregates[fitName].salesMixL30Weighted += salesMixL30 * storeTotalInvForWeight;
                fitAggregates[fitName].salesMixL30Weight += storeTotalInvForWeight;
            }
        });
    });

    // MOC (Store) and Gap (Store): a store with no ideal-table row is excluded from the sum
    // (and counted), never nulling the whole card the way sumField's strict all-or-nothing
    // behavior would.
    const mocStoreEl = document.getElementById('val-moc-store');
    if (mocStoreEl) {
        mocStoreEl.textContent = totalMocStore.toLocaleString();
        mocStoreEl.classList.toggle('val-missing', false);
        mocStoreEl.title = mocStoreMissing > 0
            ? `${mocStoreMissing} of ${storeCount} stores excluded: no MOC value.`
            : '';
    }
    const gapStoreEl = document.getElementById('val-gap-store');
    if (gapStoreEl) {
        gapStoreEl.textContent = totalGapStore.toLocaleString();
        gapStoreEl.title = gapStoreMissing > 0
            ? `${gapStoreMissing} of ${storeCount} stores excluded: no MOC value.`
            : '';
    }
    const mocFitEl = document.getElementById('val-moc-fit');
    if (mocFitEl) mocFitEl.textContent = totalMocFit.toLocaleString();
    // Legacy ids, kept so this still renders sensibly if index.html hasn't been updated yet.
    const idealEl = document.getElementById('val-ideal');
    if (idealEl) idealEl.textContent = totalMocFit.toLocaleString();

    document.getElementById('val-current').textContent = totalCurrent.toLocaleString();

    // Render Panel Card Sub-metrics
    const baseStockCatPct = (totalStoreBaseStock > 0) ? (totalBaseStockCat / totalStoreBaseStock) * 100 : 0;
    // With a fit filter the tiles divide by the category total, matching the store rows.
    const invDenomCur = anyFitScoped ? totalCatCurrentInvDenom : totalStoreInv;
    const invDenomFull = anyFitScoped ? totalCatFullSizeInvDenom : totalStoreInv;
    const currentInvCatPct = (invDenomCur > 0) ? (totalCurrentInvCat / invDenomCur) * 100 : 0;
    const fullSizeInvCatPct = (invDenomFull > 0) ? (totalFullSizeInvCat / invDenomFull) * 100 : 0;

    // If no store in the filtered set carries a usable catMix there is nothing to report.
    // Showing 0 would read as "zero base stock" rather than "not extracted".
    const baseStockEl = document.getElementById('val-base-stock');
    const baseStockPctEl = document.getElementById('val-base-stock-pct');
    if (storesWithCatMix === 0) {
        baseStockEl.textContent = MISSING_TEXT;
        baseStockPctEl.textContent = '';
        baseStockEl.title = 'No store in this selection has a CAT MIX value.';
    } else {
        baseStockEl.textContent = Math.round(totalBaseStockCat).toLocaleString();
        baseStockPctEl.textContent = `(${baseStockCatPct.toFixed(1)}%)`;
        baseStockEl.title = storesMissingCatMix > 0
            ? `${storesMissingCatMix} of ${storesWithCatMix + storesMissingCatMix} stores excluded: no CAT MIX value.`
            : '';
    }

    document.getElementById('val-current-inv').textContent = Math.round(totalCurrentInvCat).toLocaleString();
    document.getElementById('val-current-inv-pct').textContent = `(${currentInvCatPct.toFixed(1)}%)`;

    document.getElementById('val-fullsize-inv').textContent = Math.round(totalFullSizeInvCat).toLocaleString();
    document.getElementById('val-fullsize-inv-pct').textContent = `(${fullSizeInvCatPct.toFixed(1)}%)`;

    // Cluster Heading logic
    const selectedClusters = getSelectedValues(filterClusterEl);
    const selectedPocs = getSelectedValues(filterPocEl);
    const selectedStores = getSelectedValues(filterStoreEl);
    const selectedFits = getSelectedValues(filterFitEl);
    const selectedStoreTypes = filterStoreTypeEl ? getSelectedValues(filterStoreTypeEl) : [];

    const clusterHeading = document.getElementById('overview-cluster-name');
    const badgesContainer = document.getElementById('overview-filters-badges');

    const hasFilters = selectedClusters.length > 0 || selectedPocs.length > 0 || selectedStores.length > 0 || selectedFits.length > 0 || selectedStoreTypes.length > 0;

    if (!hasFilters) {
        clusterHeading.textContent = "Company Level";
        badgesContainer.innerHTML = '';
    } else {
        clusterHeading.textContent = "Filtered View";
        badgesContainer.innerHTML = '';

        if (selectedClusters.length > 0) {
            badgesContainer.innerHTML += `<div class="filter-badge">Cluster: ${selectedClusters.join(', ')}</div>`;
        }
        if (selectedPocs.length > 0) {
            badgesContainer.innerHTML += `<div class="filter-badge">POC: ${selectedPocs.join(', ')}</div>`;
        }
        if (selectedStores.length > 0) {
            badgesContainer.innerHTML += `<div class="filter-badge">Store: ${selectedStores.length} Selected</div>`;
        }
        if (selectedFits.length > 0) {
            badgesContainer.innerHTML += `<div class="filter-badge">Fit: ${selectedFits.join(', ')}</div>`;
        }
        if (selectedStoreTypes.length > 0) {
            badgesContainer.innerHTML += `<div class="filter-badge">Store Type: ${selectedStoreTypes.join(', ')}</div>`;
        }
    }

    document.getElementById('val-fullsize').textContent = totalFullSize.toLocaleString();

    // Depth pills. A tier whose source column was never extracted renders '—', never an
    // estimate and never 0 — those would be indistinguishable from a real result.
    [[4, totalFullSizeGT4, totalFullSizeInvCatGT4],
     [8, totalFullSizeGT8, totalFullSizeInvCatGT8],
     [12, totalFullSizeGT12, totalFullSizeInvCatGT12],
     [16, totalFullSizeGT16, totalFullSizeInvCatGT16]].forEach(([tier, opts, inv]) => {
        const valEl = document.getElementById(`val-fullsize-gt${tier}`);
        if (!valEl) return;
        const pctEl = document.getElementById(`val-fullsize-gt${tier}-pct`);
        const invEl = document.getElementById(`val-fullsize-gt${tier}-inv`);
        const missing = (opts === null);

        valEl.textContent = fmtNum(opts);
        valEl.classList.toggle('val-missing', missing);
        valEl.title = missing ? `No ACTUAL_FULL_OPTIONS_GT${tier} value in this dataset.` : '';

        if (pctEl) pctEl.textContent = missing ? '' : `(${fmtPct(opts, totalFullSize)})`;
        if (invEl) invEl.textContent = (inv === null) ? `| ${MISSING_TEXT} Inv` : `| ${Math.round(inv).toLocaleString()} Inv`;
    });

    const gapFitEl = document.getElementById('val-gap-fit');
    if (gapFitEl) gapFitEl.textContent = totalGapFit.toLocaleString();
    // Legacy id, kept so this still renders sensibly if index.html hasn't been updated yet.
    const gapEl = document.getElementById('val-gap');
    if (gapEl) {
        gapEl.textContent = totalGapFit.toLocaleString();
        gapEl.className = 'overview-value';
    }

    // Gap (Store) Inv Delta: units already summed above (totalStoreInvDeltaUnits, clamped at
    // 0 per store -- an oversupplied store contributes nothing to this KPI, though its own
    // row in the table still shows the real negative). % is derived back by dividing by
    // total Base Stock, not a separately-weighted mean, so the two numbers always reconcile
    // with each other exactly (removed the old inventory-weighted-mean method, 2026-09-23).
    const invDeltaPct = totalStoreBaseStock > 0 ? (totalStoreInvDeltaUnits / totalStoreBaseStock) * 100 : 0;
    const invDeltaUnits = Math.round(totalStoreInvDeltaUnits);

    const deltaSign = invDeltaPct >= 0 ? '+' : '';
    const valInvDeltaEl = document.getElementById('val-inv-delta');
    const valInvDeltaPctEl = document.getElementById('val-inv-delta-pct');

    valInvDeltaEl.textContent = `${deltaSign}${invDeltaUnits.toLocaleString()}`;
    valInvDeltaPctEl.textContent = `(${deltaSign}${invDeltaPct.toFixed(1)}%)`;

    valInvDeltaEl.classList.remove('gap-pos', 'gap-neg');
    valInvDeltaPctEl.classList.remove('gap-pos', 'gap-neg');
    if (invDeltaPct > 0) {
        valInvDeltaEl.classList.add('gap-pos');
        valInvDeltaPctEl.classList.add('gap-pos');
    } else if (invDeltaPct < 0) {
        valInvDeltaEl.classList.add('gap-neg');
        valInvDeltaPctEl.classList.add('gap-neg');
    }

    // Gap (Fit) Inv Delta: same method, at fit grain -- units summed above
    // (totalFitInvDeltaUnits, clamped per (store, fit)), % derived by dividing by
    // totalBaseStockCat (the category's own base stock across the selected stores).
    const fitInvDeltaPct = totalBaseStockCatAll > 0 ? (totalFitInvDeltaUnits / totalBaseStockCatAll) * 100 : 0;
    const fitInvDeltaUnitsRounded = Math.round(totalFitInvDeltaUnits);
    const fitDeltaSign = fitInvDeltaPct >= 0 ? '+' : '';
    const valFitInvDeltaEl = document.getElementById('val-fit-inv-delta');
    const valFitInvDeltaPctEl = document.getElementById('val-fit-inv-delta-pct');
    if (valFitInvDeltaEl && valFitInvDeltaPctEl) {
        valFitInvDeltaEl.textContent = `${fitDeltaSign}${fitInvDeltaUnitsRounded.toLocaleString()}`;
        valFitInvDeltaPctEl.textContent = `(${fitDeltaSign}${fitInvDeltaPct.toFixed(1)}%)`;
        valFitInvDeltaEl.classList.remove('gap-pos', 'gap-neg');
        valFitInvDeltaPctEl.classList.remove('gap-pos', 'gap-neg');
        if (fitInvDeltaPct > 0) {
            valFitInvDeltaEl.classList.add('gap-pos');
            valFitInvDeltaPctEl.classList.add('gap-pos');
        } else if (fitInvDeltaPct < 0) {
            valFitInvDeltaEl.classList.add('gap-neg');
            valFitInvDeltaPctEl.classList.add('gap-neg');
        }
    }

    // Render Summary Table
    const tbody = document.getElementById('overview-summary-tbody');
    tbody.innerHTML = '';

    const FIT_SHORTS = getCurrentFitShorts();
    const FIT_ORDER = getCurrentFits();

    FIT_ORDER.forEach(fitName => {
        const data = fitAggregates[fitName];
        if (data) {
            const shortFitName = FIT_SHORTS[fitName] || fitName;
            const absGap = data.gap;
            const gapSign = absGap > 0 ? '+' : '';

            // Calculate fit percentages
            const roundedBase = Math.round(data.baseStock);
            const roundedCurrent = Math.round(data.currentInv);
            const roundedAtStore = Math.round(data.atStoreInv);
            const roundedReplenishment = Math.round(data.replenishmentInv);
            const roundedFresh = Math.round(data.freshInv);
            const roundedFullSize = Math.round(data.fullSizeInv);

            const basePct = totalBaseStockCat > 0 ? ((roundedBase / totalBaseStockCat) * 100).toFixed(1) : '0.0';
            const currPct = totalCurrentInvCat > 0 ? ((roundedCurrent / totalCurrentInvCat) * 100).toFixed(1) : '0.0';

            const pctAtStore = roundedCurrent > 0 ? ((roundedAtStore / roundedCurrent) * 100).toFixed(1) : '0.0';
            const pctReplenishment = roundedCurrent > 0 ? ((roundedReplenishment / roundedCurrent) * 100).toFixed(1) : '0.0';
            const pctFresh = roundedCurrent > 0 ? ((roundedFresh / roundedCurrent) * 100).toFixed(1) : '0.0';
            const pctFullSize = roundedCurrent > 0 ? ((roundedFullSize / roundedCurrent) * 100).toFixed(1) : '0.0';

            // Sales Mix (L30): inventory-weighted mean of this fit's FIT_SALES_MIX_30D across
            // the filtered stores (see the accumulation above) -- the only ratio column in this
            // drawer, so it is not a plain sum like every other column here.
            const salesMixL30Pct = data.salesMixL30Weight > 0
                ? ((data.salesMixL30Weighted / data.salesMixL30Weight) * 100).toFixed(1)
                : null;

            const row = document.createElement('tr');
            row.innerHTML = `
                <td class="fit-cell">${shortFitName}</td>

                <!-- SALES MIX (L30) -->
                <td class="col-divider pct-label">${salesMixL30Pct === null ? MISSING_TEXT : salesMixL30Pct + '%'}</td>

                <!-- IDEAL columns -->
                <td class="col-divider num-main">${data.ideal.toLocaleString()}</td>
                <td class="num-sub">${roundedBase.toLocaleString()}</td>
                <td class="pct-label">${basePct}%</td>

                <!-- CURR columns -->
                <td class="col-divider num-main">${data.current.toLocaleString()}</td>
                <td class="num-sub">${roundedCurrent.toLocaleString()}</td>
                <td class="pct-label">${currPct}%</td>
                
                <!-- FULL SIZE (nested subcolumns: OPTS / INV (%)) -->
                <!-- I/H -->
                <td class="col-divider num-main fs-tooltip-cell">
                    ${data.atStore.toLocaleString()}
                    <div class="fs-tooltip-popover">
                        <div class="fs-tooltip-title">${shortFitName} — I/H Full Size Depth</div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">Total I/H Opts:</span><span class="fs-tooltip-val">${data.atStore.toLocaleString()}</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;4 Units:</span><span class="fs-tooltip-val">${fmtNum(data.atStoreGT4)}</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;8 Units:</span><span class="fs-tooltip-val">${fmtNum(data.atStoreGT8)}</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;12 Units:</span><span class="fs-tooltip-val">${fmtNum(data.atStoreGT12)}</span></div>
                    </div>
                </td>
                <td class="num-sub">${roundedAtStore.toLocaleString()}<br><span class="pct-label-blue">${pctAtStore}%</span></td>
                
                <!-- REP -->
                <td class="col-divider num-main">${data.replenishment.toLocaleString()}</td>
                <td class="num-sub">${roundedReplenishment.toLocaleString()}<br><span class="pct-label-blue">${pctReplenishment}%</span></td>
                
                <!-- FRESH -->
                <td class="col-divider num-main fs-tooltip-cell">
                    ${data.fresh.toLocaleString()}
                    <div class="fs-tooltip-popover">
                        <div class="fs-tooltip-title">${shortFitName} — Fresh Full Size Depth</div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">Total Fresh Opts:</span><span class="fs-tooltip-val">${data.fresh.toLocaleString()}</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;4 Units:</span><span class="fs-tooltip-val">${fmtNum(data.freshGT4)}</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;8 Units:</span><span class="fs-tooltip-val">${fmtNum(data.freshGT8)}</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;12 Units:</span><span class="fs-tooltip-val">${fmtNum(data.freshGT12)}</span></div>
                    </div>
                </td>
                <td class="num-sub">${roundedFresh.toLocaleString()}<br><span class="pct-label-blue">${pctFresh}%</span></td>
                
                <!-- TOTAL -->
                <td class="col-divider num-total fs-tooltip-cell">
                    ${data.fullSize.toLocaleString()}
                    <div class="fs-tooltip-popover">
                        <div class="fs-tooltip-title">${shortFitName} — Total Full Size Depth</div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">Total Full Size:</span><span class="fs-tooltip-val">${data.fullSize.toLocaleString()} Opts (${roundedFullSize.toLocaleString()} Inv)</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;4 Units:</span><span class="fs-tooltip-val">${fmtNum(data.fullSizeGT4)} Opts (${data.fullSizeInvGT4 === null ? MISSING_TEXT : Math.round(data.fullSizeInvGT4).toLocaleString()} Inv)</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;8 Units:</span><span class="fs-tooltip-val">${fmtNum(data.fullSizeGT8)} Opts (${data.fullSizeInvGT8 === null ? MISSING_TEXT : Math.round(data.fullSizeInvGT8).toLocaleString()} Inv)</span></div>
                        <div class="fs-tooltip-row"><span class="fs-tooltip-label">&gt;12 Units:</span><span class="fs-tooltip-val">${fmtNum(data.fullSizeGT12)} Opts (${data.fullSizeInvGT12 === null ? MISSING_TEXT : Math.round(data.fullSizeInvGT12).toLocaleString()} Inv)</span></div>
                    </div>
                </td>
                <td class="num-total">${roundedFullSize.toLocaleString()}<br><span class="pct-label-blue">${pctFullSize}%</span></td>
                
                <!-- GAP -->
                <td class="col-divider gap-cell">${gapSign}${absGap.toLocaleString()}</td>
            `;
            tbody.appendChild(row);
        }
    });
}

// ============ Store Health table ============
// One row per store, expandable to per-fit detail. Replaces the old card grid so stores can
// be scanned and sorted against each other -- this tab selects the allocation engine's input.

const SH_DEPTH_TIERS = [4, 8, 12, 16];

// Store-level rollup. Any metric whose source column is absent stays null and renders '—'.
function computeStoreMetrics(store) {
    const fits = store.fits || [];
    // With a fit filter the row shows only the selected fits, so the columns that are
    // store-level facts (MOC, the three mixes, Delta) switch to those fits' own values --
    // summed, as the shares are all fractions of the same whole. Without one, unchanged.
    const scoped = !!store.fitScoped;
    const m = {
        idealOptions:   sumField(fits, 'idealOptions'),
        currentOptions: sumField(fits, 'currentOptions'),
        currentInv:     sumField(fits, 'currentInvStd'),
        actualFullSize: sumField(fits, 'actualFullSize'),
        fullSizeInv:    sumField(fits, 'fullSizeInvStd'),
        atStore:        sumField(fits, 'atStore'),
        replenishment:  sumField(fits, 'replenishment'),
        fresh:          sumField(fits, 'fresh'),
        catMix:         scoped ? sumField(fits, 'metaMix') : firstFitValue(fits, 'catMix'),
        moc:            scoped ? sumField(fits, 'idealOptions') : num(store.moc),
        // Store-level target from the ideal table's own DEPTH column -- the same value on
        // every fit row for this store (see server_build.py's DEPTH_MAP), so read once here
        // rather than summed/averaged across fits.
        depth:          num(store.depth),
        // Category's share of the store's total last-30-day sales (CAT_SALES_MIX_30D) --
        // also store-level, read once here like depth/moc.
        salesMixL30:    scoped ? sumField(fits, 'salesMixL30') : num(store.salesMixL30),
        // Recency-weighted 60/25/15 blend of the 7/15/30-day sales mix -- the same
        // OPP_SALES_MIX_CAT term Delta % is built from (see server_build.py), exposed here
        // so the driver behind Delta is visible, not just its output.
        oppSalesMixCat: scoped ? sumField(fits, 'oppSalesMixCat') : num(store.oppSalesMixCat),
        delta:          scoped ? sumField(fits, 'gapMix') : num(store.delta),
        storeTotalInv:  num(store.storeTotalInv)
    };
    SH_DEPTH_TIERS.forEach(t => { m['gt' + t] = sumField(fits, 'actualFullSizeGT' + t); });

    // Options short of the store's minimum option count, clamped at 0.
    m.optionGap = (m.moc === null || m.actualFullSize === null)
        ? null : Math.max(0, m.moc - m.actualFullSize);

    // Inv Delta in units: delta% applied to this store's own Base Stock target -- same
    // term the Gap (Store) KPI's Inv Delta sub-line sums (there, clamped at 0 first; here,
    // signed -- an oversupplied store shows a real negative, not a fabricated 0).
    m.deltaUnits = m.delta === null
        ? null : Math.round((m.delta / 100) * (num(store.storeTotalBaseStock) || 0));

    // Inventory share of the store's ENTIRE inventory, matching the Panel O tiles and store
    // delta, so Cat Mix (target share) and Current inv% (actual share) compare directly.
    // With a fit filter the denominator is the category total (plus+MP excluded), exactly as
    // on the fit's own drawer row -- so the store row reads the same as its expanded fit row.
    m.invDenomCur  = scoped ? num(store.catCurrentInvGuarded)  : m.storeTotalInv;
    m.invDenomFull = scoped ? num(store.catFullSizeInvGuarded) : m.storeTotalInv;
    m.currentInvPct  = fmtPct(m.currentInv, m.invDenomCur);
    m.fullSizeInvPct = fmtPct(m.fullSizeInv, m.invDenomFull);

    // Sort key: gapMix averaged across fits, as the previous card sort did.
    const gapMixSum = sumField(fits, 'gapMix');
    m.gapMix = (gapMixSum === null || fits.length === 0) ? null : gapMixSum / fits.length;
    if (scoped) m.gapMix = m.delta;
    return m;
}

// Per-fit metrics, same shape as the store row so one renderer serves both.
function computeFitMetrics(fit, store) {
    const m = {
        idealOptions:   num(fit ? fit.idealOptions : null),
        currentOptions: num(fit ? fit.currentOptions : null),
        currentInv:     num(fit ? fit.currentInvStd : null),
        actualFullSize: num(fit ? fit.actualFullSize : null),
        fullSizeInv:    num(fit ? fit.fullSizeInvStd : null),
        atStore:        num(fit ? fit.atStore : null),
        replenishment:  num(fit ? fit.replenishment : null),
        fresh:          num(fit ? fit.fresh : null),
        catMix:         num(fit ? fit.metaMix : null),      // fit's ideal share WITHIN the category
        moc:            num(fit ? fit.idealOptions : null), // the fit's own option target
        // DEPTH TGT is a store-level value, not a fit-level one -- deliberately not repeated
        // on every fit row (it would just be the same number ten times).
        depth:          null,
        // Fit's share of its category's last-30-day sales at this store (FIT_SALES_MIX_30D).
        salesMixL30:    num(fit ? fit.salesMixL30 : null),
        // Recency-weighted blend (OPP_SALES_MIX_FIT) -- the driver behind Gap Mix, same as
        // oppSalesMixCat is behind Delta at store level. Was previously left unset here, so
        // this rendered "undefined * 100" -> NaN% on every fit row.
        oppSalesMixCat: num(fit ? fit.oppSalesMixCat : null),
        delta:          num(fit ? fit.gapMix : null),       // fit-within-category analogue of store delta
        storeTotalInv:  num(store.storeTotalInv),
        // Category totals (already plus+MP excluded, includes the Others bucket) -- the
        // fit-row Current/Full Size % denominators, NOT the store's whole inventory. A fit's
        // % is "this fit's share of the category," so these 10 rows can legitimately sum to
        // less than 100% wherever that store has real Others-tagged inventory.
        catCurrentInvGuarded:  num(store.catCurrentInvGuarded),
        catFullSizeInvGuarded: num(store.catFullSizeInvGuarded)
    };
    SH_DEPTH_TIERS.forEach(t => { m['gt' + t] = num(fit ? fit['actualFullSizeGT' + t] : null); });
    m.optionGap = (m.moc === null || m.actualFullSize === null)
        ? null : Math.max(0, m.moc - m.actualFullSize);
    m.currentInvPct  = fmtPct(m.currentInv, m.catCurrentInvGuarded);
    m.fullSizeInvPct = fmtPct(m.fullSizeInv, m.catFullSizeInvGuarded);

    // Inv Delta in units: gapMix% applied to BASE_STOCK, mirroring the engine's NEED_RAW.
    //
    // The `x CAT_MIX` that used to sit here was REMOVED on 2026-09-25 and must not come back.
    // gapMix is now a share of the WHOLE STORE, not of the category -- CAT_MIX is already
    // inside it (server_build.py's META_TARGET_MIX term), exactly as the engine's TARGET_MIX
    // carries it. Multiplying again here would apply CAT_MIX twice and under-count the units
    // by a factor of ~0.18. Same reasoning as the Gap (Fit) KPI sub-line in renderPanelO.
    //
    // Signed -- an oversupplied fit shows a real negative; only the KPI sum clamps.
    m.deltaUnits = m.delta === null
        ? null : Math.round((m.delta / 100) * (num(store.storeTotalBaseStock) || 0));
    return m;
}

// A count beside its inventory units and inventory share. All three stay on one line --
// "opts · inv units (inv %)" -- rather than stacked, so adding units never grows row height.
function metricStack(count, invUnits, pctText) {
    const main = count === null
        ? '<span class="val-missing" title="Not extracted">' + MISSING_TEXT + '</span>'
        : count.toLocaleString();
    const units = invUnits === null
        ? '' : '<span class="ms-units">· ' + invUnits.toLocaleString() + '</span>';
    return '<div class="metric-stack"><span class="ms-main">' + main + '</span>' +
           units + '<span class="ms-sub">' + wrapPct(pctText) + '</span></div>';
}

// Full-size total plus an I/H / REP / FRESH stacked bar.
// atStore + replenishment + fresh === actualFullSize (a clean partition; asserted below).
function fullSizeCell(m) {
    const total = m.actualFullSize;
    if (total === null) return metricStack(null, null, MISSING_TEXT);

    // Two segments, not three: replenishment is tiny estate-wide, so a third slice merged
    // into the others and read as noise. The bar answers "how much of this is sellable
    // today"; the three exact numbers below it keep rep and fresh separately visible.
    const known = [m.atStore, m.replenishment, m.fresh].every(v => v !== null);

    let bar = '';
    let note = '';
    if (known && total > 0) {
        const jit = m.replenishment + m.fresh;
        const segs = [
            ['ih',  m.atStore, 'In-hand: full size on physical units alone'],
            ['jit', jit,       'Needs JIT to be sellable: ' + m.replenishment.toLocaleString() +
                               ' replenishment + ' + m.fresh.toLocaleString() + ' fresh']
        ];
        bar = '<span class="fullsize-stack">' + segs.map(function (p) {
            if (!(p[1] > 0)) return '';
            return '<span class="fs-seg fs-seg-' + p[0] + '" style="width:' +
                   (p[1] / total * 100).toFixed(2) + '%" title="' + p[2] + ': ' +
                   p[1].toLocaleString() + '"></span>';
        }).join('') + '</span>';
        note = '<span class="fs-ih-note" title="In-hand / Replenishment / Fresh">' +
               m.atStore.toLocaleString() + ' \u00b7 ' + m.replenishment.toLocaleString() +
               ' \u00b7 ' + m.fresh.toLocaleString() + '</span>';
    }
    const unitsSpan = m.fullSizeInv === null
        ? '' : '<span class="ms-units">· ' + m.fullSizeInv.toLocaleString() + '</span>';
    return '<div class="fullsize-cell">' +
           '<span class="ms-main">' + total.toLocaleString() + '</span>' +
           unitsSpan +
           '<span class="ms-sub">' + wrapPct(m.fullSizeInvPct) + '</span>' +
           bar + note +
           '</div>';
}

// Depth tier: the count plus a bar showing its share of full-size options.
function depthCell(value, tier) {
    if (value === null) {
        return '<td class="num-cell depth-' + tier + '"><span class="val-missing" title="No ACTUAL_FULL_OPTIONS_GT' +
               tier + ' value in this dataset. Regenerate data.js to populate it.">' +
               MISSING_TEXT + '</span></td>';
    }
    return '<td class="num-cell depth-' + tier + '">' + value.toLocaleString() + '</td>';
}

// DELTA column: Inv Delta units (neutral colour) beside the delta %, which keeps the sign
// colour -- e.g. "250 (1.2%)". Units are signed and never clamped (an oversupplied
// store/fit shows a real negative, e.g. "-40 (-4.0%)"); only the Gap (Store)/Gap (Fit) KPI
// sub-line sums exclude negative rows, not this per-row display.
function deltaCell(m, extraClass) {
    if (m.delta === null) {
        return '<td class="num-cell ' + extraClass + '"><span class="val-missing">' + MISSING_TEXT + '</span></td>';
    }
    const sign = m.delta > 0 ? '+' : '';
    const colour = m.delta > 0 ? 'gap-pos' : (m.delta < 0 ? 'gap-neg' : '');
    const unitsText = m.deltaUnits === null ? MISSING_TEXT : m.deltaUnits.toLocaleString();
    const pctText = sign + m.delta.toLocaleString(undefined, { maximumFractionDigits: 1 }) + '%';
    return '<td class="num-cell ' + extraClass + '">' +
           '<span class="delta-units">' + unitsText + '</span> ' +
           '<span class="' + colour + '">(' + pctText + ')</span>' +
           '</td>';
}

// The numeric columns shared by store rows, fit rows and the totals row. `m.mocMissingCount`
// / `m.mocTotalCount` are only set on the pinned totals row (see sumFieldSkipNull), so a
// partial sum there still surfaces how many stores were excluded from it.
function sharedMetricCells(m) {
    const catMixCell = m.catMix === null
        ? '<span class="val-missing">' + MISSING_TEXT + '</span>'
        : (m.catMix * 100).toFixed(1) + '%';

    const mocTitle = m.moc === null
        ? 'No options target in this category’s ideal table.'
        : (m.mocMissingCount ? `${m.mocMissingCount} of ${m.mocTotalCount} stores excluded: no MOC value.` : '');
    const mocCell = '<span' + (m.moc === null ? ' class="val-missing"' : '') +
        (mocTitle ? ` title="${mocTitle}"` : '') + '>' +
        (m.moc === null ? MISSING_TEXT : m.moc.toLocaleString()) + '</span>';

    const salesMixCell = m.salesMixL30 === null
        ? '<span class="val-missing">' + MISSING_TEXT + '</span>'
        : (m.salesMixL30 * 100).toFixed(1) + '%';

    const oppSalesMixCell = m.oppSalesMixCat === null
        ? '<span class="val-missing">' + MISSING_TEXT + '</span>'
        : (m.oppSalesMixCat * 100).toFixed(1) + '%';

    return '<td class="num-cell">' + mocCell + '</td>' +
           '<td class="num-cell">' + catMixCell + '</td>' +
           '<td class="num-cell">' + salesMixCell + '</td>' +
           '<td class="num-cell">' + oppSalesMixCell + '</td>' +
           '<td class="num-cell col-divider">' + metricStack(m.currentOptions, m.currentInv, m.currentInvPct) + '</td>' +
           '<td class="num-cell col-divider">' + fullSizeCell(m) + '</td>' +
           SH_DEPTH_TIERS.map(function (t) { return depthCell(m['gt' + t], t); }).join('') +
           '<td class="num-cell col-divider"' +
           (m.mocMissingCount ? ` title="${m.mocMissingCount} of ${m.mocTotalCount} stores excluded: no MOC value."` : '') +
           '>' + fmtNum(m.optionGap) + '</td>' +
           deltaCell(m, 'col-divider');
}

// Depth Target, relocated from its own column into a badge beside the store name (2026-09-21).
// Same store.depth / DEPTH_MAP value, unchanged formula -- "D" is short for Depth Target,
// space-constrained cell, per Kanishk.
function depthBadge(depth) {
    if (depth === null || depth === undefined) return '';
    return '<span class="sh-depth-badge" title="Depth Target: the ideal table’s own DEPTH column -- planned units-per-size target, the denominator in the MOC (Fit) formula. Not the same as the DEPTH group of inventory tiers (&gt;4/&gt;8/&gt;12/&gt;16).">D ' +
           depth.toLocaleString(undefined, { maximumFractionDigits: 1 }) + '</span>';
}

// Prefer the allocation tab's prefix-aware shortener; fall back to the card-era split.
function shortenStoreName(fullName) {
    if (typeof shortStoreName === 'function') return shortStoreName(fullName);
    const parts = (fullName || '').split('-');
    return parts.length >= 3 ? parts.slice(2).join('-').trim() : fullName;
}

// Data invariants. A violation is a defect in the data or the pipeline, so it is reported
// to the console rather than hidden behind a rendered number.
function checkStoreHealthInvariants(stores) {
    const problems = [];
    stores.forEach(function (store) {
        (store.fits || []).forEach(function (fit) {
            const where = store.branchCode + ' / ' + fit.fit;
            const ih = num(fit.atStore), rep = num(fit.replenishment);
            const fr = num(fit.fresh), fs = num(fit.actualFullSize);

            if (ih !== null && rep !== null && fr !== null && fs !== null && ih + rep + fr !== fs) {
                problems.push(where + ': atStore+replenishment+fresh (' + (ih + rep + fr) +
                              ') !== actualFullSize (' + fs + ')');
            }
            const cur = num(fit.currentOptions);
            if (fs !== null && cur !== null && fs > cur) {
                problems.push(where + ': actualFullSize (' + fs + ') > currentOptions (' + cur + ')');
            }
            let prev = fs;
            SH_DEPTH_TIERS.forEach(function (t) {
                const v = num(fit['actualFullSizeGT' + t]);
                if (v !== null && prev !== null && v > prev) {
                    problems.push(where + ': GT' + t + ' (' + v + ') exceeds the tier above it (' + prev + ')');
                }
                if (v !== null) prev = v;
            });
            const fsi = num(fit.fullSizeInvStd), fsi4 = num(fit.fullSizeInvStdGT4);
            if (fsi !== null && fsi4 !== null && fsi4 > fsi) {
                problems.push(where + ': fullSizeInvStdGT4 (' + fsi4 + ') > fullSizeInvStd (' + fsi + ')');
            }
        });
    });
    if (problems.length > 0) {
        console.warn('[store-health] ' + problems.length + ' data invariant violation(s):');
        problems.slice(0, 50).forEach(function (p) { console.warn('  ' + p); });
        if (problems.length > 50) console.warn('  ...and ' + (problems.length - 50) + ' more.');
    }
    return problems;
}

// The rows currently rendered, in the order rendered. The export mirrors the table, so it
// must read what is on screen -- filtered, searched and sorted -- not the raw dataset.
let shRenderedRows = [];

let storeHealthSortCol = null;
let storeHealthSortDir = -1;
let storeHealthSearch = '';

// The table's sticky header offsets were hard-coded (top:31px, top:62px) against a layout
// that has since changed twice. Measure them instead, so the sticky rows always sit flush.
// (The table's overall height is CSS flex now, not computed here -- see styles.css.)
function sizeStoreHealthTable() {
    const wrap = document.querySelector('.store-health-table-wrap');
    const table = document.querySelector('.store-health-table');
    if (!wrap || !table) return;

    const headRows = table.querySelectorAll('thead tr');
    if (headRows.length) {
        const h1 = Math.round(headRows[0].getBoundingClientRect().height);
        const h2 = headRows.length > 1 ? Math.round(headRows[1].getBoundingClientRect().height) : 0;
        table.style.setProperty('--sh-head-row1', h1 + 'px');
        table.style.setProperty('--sh-head-total', (h1 + h2) + 'px');
    }

    // Height itself is handled by CSS flex (#panel-a / .store-health-table-container /
    // .store-health-table-wrap in styles.css) -- no px math here, so it can't drift out of
    // sync with page zoom, font-load reflow, or anything else the old JS-computed
    // max-height was vulnerable to. Only the sticky header row offsets above still need JS.
}

function renderPanelA(filteredStores) {
    const tbody = document.getElementById('store-health-tbody');
    if (!tbody) return;

    const colCount = 7 + SH_DEPTH_TIERS.length;

    filteredStores.forEach(function (store) {
        store.metrics = computeStoreMetrics(store);
        // aggMetrics keeps the existing sort-by dropdown working. Null sorts as 0 here, which
        // only affects ordering -- the cells themselves still render an em dash.
        const m = store.metrics;
        store.aggMetrics = {
            idealOptions:   m.idealOptions   ?? 0,
            currentOptions: m.currentOptions ?? 0,
            actualFullSize: m.actualFullSize ?? 0,
            gapMix:         m.gapMix         ?? 0,
            delta:          m.delta          ?? 0,
            currentInv:     m.currentInv     ?? 0,
            fullSizeInv:    m.fullSizeInv    ?? 0,
            optionGap:      m.optionGap      ?? 0,
            moc:            m.moc            ?? 0,
            catMix:         m.catMix         ?? 0,
            salesMixL30:    m.salesMixL30    ?? 0,
            oppSalesMixCat: m.oppSalesMixCat ?? 0,
            branchCode:     parseInt(store.branchCode, 10) || 0
        };
        SH_DEPTH_TIERS.forEach(function (t) { store.aggMetrics['gt' + t] = m['gt' + t] ?? 0; });
    });

    let rows = filteredStores;
    if (storeHealthSearch) {
        const q = storeHealthSearch.toLowerCase();
        rows = rows.filter(function (s) {
            return String(s.storeName || '').toLowerCase().indexOf(q) >= 0 ||
                   String(s.branchCode || '').toLowerCase().indexOf(q) >= 0;
        });
    }

    const sortCol = storeHealthSortCol || SH_DEFAULT_SORT;
    const dir = storeHealthSortCol ? storeHealthSortDir : SH_DEFAULT_SORT_DIR;
    rows = rows.slice().sort(function (a, b) {
        if (sortCol === 'storeName') {
            return String(a.storeName).localeCompare(String(b.storeName)) * dir;
        }
        return ((a.aggMetrics[sortCol] || 0) - (b.aggMetrics[sortCol] || 0)) * dir;
    });

    tbody.innerHTML = '';

    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="' + colCount + '" class="sh-empty">No data matches your filters.</td></tr>';
        shRenderedRows = [];
        return;
    }

    // Pinned totals row over the filtered set. Must reconcile with the Panel O tiles above.
    const ms = rows.map(function (s) { return s.metrics; });

    // Cat Mix (and Depth/Sales Mix) are shares, so they are averaged weighted by store
    // inventory, not summed. Delta no longer uses this -- see totalDeltaPct below.
    function invWeightedMean(key) {
        let weighted = 0, weight = 0;
        ms.forEach(function (m) {
            const v = m[key], w = m.storeTotalInv;
            if (v === null || w === null) return;
            weighted += v * w;
            weight += w;
        });
        return weight > 0 ? weighted / weight : null;
    }

    // MOC is skip-null (a store with no ideal-table row is excluded from the sum and
    // counted) rather than sumField's all-or-nothing null propagation -- otherwise this row
    // would show '—' for MOC/GAP outright whenever even one store in the filtered set lacks
    // a MOC value, which defeats the point of a totals row. DEPTH is a store-level per-size
    // target, not additive, so it gets the same inventory-weighted mean as CAT MIX/DELTA.
    const mocAgg = sumFieldSkipNull(ms, 'moc');
    const optionGapAgg = sumFieldSkipNull(ms, 'optionGap');

    // Delta/Inv Delta: summed in units (each row's own delta% x its own Base Stock), then
    // delta% is derived back by dividing by summed Base Stock -- no weighted-mean method any
    // more (removed 2026-09-23, matching the same change in renderPanelO's KPI tiles), so
    // this row's units and % always reconcile with each other exactly. Signed, not clamped.
    let totalDeltaUnits = 0;
    let totalBaseStockForDelta = 0;
    let deltaUnitsSeen = false;
    rows.forEach(function (store) {
        const m = store.metrics;
        if (m.deltaUnits === null) return;
        deltaUnitsSeen = true;
        totalDeltaUnits += m.deltaUnits;
        totalBaseStockForDelta += num(store.storeTotalBaseStock) || 0;
    });
    const totalDeltaPct = (deltaUnitsSeen && totalBaseStockForDelta > 0)
        ? (totalDeltaUnits / totalBaseStockForDelta) * 100 : null;

    const totals = {
        catMix: invWeightedMean('catMix'),
        delta:  totalDeltaPct,
        deltaUnits: deltaUnitsSeen ? totalDeltaUnits : null,
        depth:  invWeightedMean('depth'),
        salesMixL30: invWeightedMean('salesMixL30'),
        oppSalesMixCat: invWeightedMean('oppSalesMixCat'),
        moc:            mocAgg.total,
        mocMissingCount: mocAgg.missing,
        mocTotalCount:   mocAgg.count,
        currentOptions: sumField(ms, 'currentOptions'),
        currentInv:     sumField(ms, 'currentInv'),
        actualFullSize: sumField(ms, 'actualFullSize'),
        fullSizeInv:    sumField(ms, 'fullSizeInv'),
        atStore:        sumField(ms, 'atStore'),
        replenishment:  sumField(ms, 'replenishment'),
        fresh:          sumField(ms, 'fresh'),
        optionGap:      optionGapAgg.total,
        storeTotalInv:  sumField(ms, 'storeTotalInv')
    };
    SH_DEPTH_TIERS.forEach(function (t) { totals['gt' + t] = sumField(ms, 'gt' + t); });
    // Same denominator switch as the rows: category totals when a fit filter is on.
    const scopedRows = rows.some(function (s) { return s.fitScoped; });
    totals.currentInvPct  = fmtPct(totals.currentInv, scopedRows ? sumField(ms, 'invDenomCur') : totals.storeTotalInv);
    totals.fullSizeInvPct = fmtPct(totals.fullSizeInv, scopedRows ? sumField(ms, 'invDenomFull') : totals.storeTotalInv);

    const totalRow = document.createElement('tr');
    totalRow.className = 'sh-totals-row';
    totalRow.innerHTML =
        '<td class="sh-br-cell"></td>' +
        '<td class="sh-store-cell"><span class="sh-store-name">TOTAL — ' + rows.length +
        ' store' + (rows.length === 1 ? '' : 's') + '</span></td>' +
        sharedMetricCells(totals);
    tbody.appendChild(totalRow);

    const FIT_ORDER = getCurrentFits();
    const FIT_SHORTS = getCurrentFitShorts();

    rows.forEach(function (store, i) {
        const tr = document.createElement('tr');
        tr.className = 'sh-row';
        tr.id = 'sh-row-' + i;
        tr.innerHTML =
            '<td class="sh-br-cell"><span class="expand-arrow" id="sh-arrow-' + i + '">▶</span>' +
            (parseInt(store.branchCode, 10) || store.branchCode) + '</td>' +
            '<td class="sh-store-cell"><span class="sh-store-name">' + shortenStoreName(store.storeName) +
            depthBadge(store.metrics.depth) +
            '</span><span class="sh-store-meta">' + (store.cluster || '') +
            (store.poc ? ' · ' + store.poc : '') + '</span></td>' +
            sharedMetricCells(store.metrics);
        tbody.appendChild(tr);

        // Fit rows are siblings in the SAME table, not a nested <table> in a colspan cell.
        // The nested version had independent column widths, so its numbers drifted out of
        // line with the header and the group dividers stopped matching up once expanded.
        const fitByName = {};
        (store.fits || []).forEach(function (f) { fitByName[String(f.fit).toUpperCase()] = f; });

        // Iterate the full fit taxonomy, not just the store's own fits, so an absent fit is
        // visible as a zero row rather than silently omitted.
        const fitRows = FIT_ORDER.map(function (fitName) {
            const fit = fitByName[fitName.toUpperCase()];
            const ftr = document.createElement('tr');
            ftr.className = 'sh-fit-row';
            ftr.dataset.store = String(i);
            ftr.style.display = 'none';
            ftr.innerHTML =
                '<td class="sh-fit-name" colspan="2">' + (FIT_SHORTS[fitName] || fitName) + '</td>' +
                sharedMetricCells(computeFitMetrics(fit, store));
            tbody.appendChild(ftr);
            return ftr;
        });

        tr.addEventListener('click', function () {
            const isOpen = tr.classList.contains('expanded-row');
            fitRows.forEach(function (ftr) { ftr.style.display = isOpen ? 'none' : 'table-row'; });
            tr.classList.toggle('expanded-row', !isOpen);
            document.getElementById('sh-arrow-' + i).classList.toggle('open', !isOpen);
            sizeStoreHealthTable();
        });
    });

    shRenderedRows = rows;
    sizeStoreHealthTable();
    checkStoreHealthInvariants(rows);
}
function renderPanelC(whData) {
    const whContainer = document.getElementById('warehouse-cards-container');
    if (!whContainer) return;

    if (!whData) whData = WAREHOUSE_METRICS;

    whContainer.innerHTML = '';

    const FIT_SHORTS = getCurrentFitShorts();

    whData.forEach(wh => {
        const scene = document.createElement('div');
        scene.className = 'warehouse-card-scene';

        let tbodyHtml = '';
        wh.fits.forEach(f => {
            const shortFitName = FIT_SHORTS[f.fit.toUpperCase()] || f.fit;
            tbodyHtml += `
                <tr>
                    <td>${shortFitName}</td>
                    <td>${fmtNum(f.totalStyles)}<br><span class="pct-text">${num(f.totalStyles) ? "100%" : MISSING_TEXT}</span></td>
                    <td>${f.stylesWithFullOptions.toLocaleString()}<br><span class="pct-text">${fmtPct(f.stylesWithFullOptions, f.totalStyles)}</span></td>
                    <td>${f.stylesWith1FullOption.toLocaleString()}<br><span class="pct-text">${fmtPct(f.stylesWith1FullOption, f.totalStyles)}</span></td>
                    <td>${f.cutStyles.toLocaleString()}<br><span class="pct-text">${fmtPct(f.cutStyles, f.totalStyles)}</span></td>
                </tr>
            `;
        });

        // Add total row
        tbodyHtml += `
            <tr style="border-top: 2px solid #cbd5e1;">
                <td>TOTAL</td>
                <td>${fmtNum(wh.totalStyles)}<br><span class="pct-text">${num(wh.totalStyles) ? "100%" : MISSING_TEXT}</span></td>
                <td>${wh.stylesWithFullOptions.toLocaleString()}<br><span class="pct-text">${fmtPct(wh.stylesWithFullOptions, wh.totalStyles)}</span></td>
                <td>${wh.stylesWith1FullOption.toLocaleString()}<br><span class="pct-text">${fmtPct(wh.stylesWith1FullOption, wh.totalStyles)}</span></td>
                <td>${wh.cutStyles.toLocaleString()}<br><span class="pct-text">${fmtPct(wh.cutStyles, wh.totalStyles)}</span></td>
            </tr>
        `;

        scene.innerHTML = `
            <div class="warehouse-card">
                <div class="card-face card-face-front">
                    <div class="wh-unified-header-front">
                        <span class="wh-name-unified-front">${wh.warehouse}</span>
                        <span class="wh-badge-unified-front">${wh.totalStyles.toLocaleString()} Styles</span>
                    </div>
                    <div class="click-hint">Click for size breakdown →</div>
                </div>
                <div class="card-face card-face-back">
                    <div class="wh-unified-header">
                        <span class="wh-name-unified">${wh.warehouse}</span>
                    </div>
                    <table class="wh-stats-table">
                        <thead>
                            <tr>
                                <th rowspan="2" style="vertical-align: bottom;">Fit</th>
                                <th rowspan="2" style="vertical-align: bottom;">Total</th>
                                <th colspan="2" style="border-bottom: 1px solid #e2e8f0; padding-bottom: 0.15rem;">Full opts</th>
                                <th rowspan="2" style="vertical-align: bottom;">Cut</th>
                            </tr>
                            <tr>
                                <th style="font-weight: 500; font-size: 0.7rem; padding-top: 0.15rem;">(&gt; 5 sets)</th>
                                <th style="font-weight: 500; font-size: 0.7rem; padding-top: 0.15rem;">(0-5 sets)</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${tbodyHtml}
                        </tbody>
                    </table>
                    <div class="click-hint">← Click to flip back</div>
                </div>
            </div>
        `;
        scene.addEventListener('click', () => {
            const card = scene.querySelector('.warehouse-card');
            card.classList.toggle('is-flipped');
        });
        whContainer.appendChild(scene);
    });
}

// ============ EXPORT DATA TO EXCEL ============
// ─── Store Health export ───────────────────────────────────────────────
// Two sheets that mirror the table exactly: one row per store, one row per store-fit.
// Both read shRenderedRows, so the file contains what is on screen -- the current filters,
// search and sort order -- rather than the whole dataset. A value that was never extracted
// exports blank via xv(), never 0, so it cannot be silently summed downstream.

// The percentage columns export as a real number (0-100, 1dp) rather than the "(16.4%)"
// string the screen shows, so they stay sortable and chartable in Excel.
function pctNumber(numerator, denominator) {
    const a = num(numerator);
    const b = num(denominator);
    if (a === null || b === null || b === 0) return '';
    return Math.round((a / b) * 1000) / 10;
}

function storeHealthStoreSheet() {
    return shRenderedRows.map(function (store) {
        const m = store.metrics || computeStoreMetrics(store);
        const row = {
            'Branch Code': parseInt(store.branchCode, 10) || store.branchCode || '',
            'Store': shortenStoreName(store.storeName),
            'Store Name (full)': store.storeName || '',
            'Zone': store.zone || '',
            'Cluster': store.cluster || '',
            'POC': store.poc || '',
            'Cat Mix %': m.catMix === null ? '' : Math.round(m.catMix * 1000) / 10,
            'Sales Mix (L30) %': m.salesMixL30 === null ? '' : Math.round(m.salesMixL30 * 1000) / 10,
            'Opp Sales Mix %': m.oppSalesMixCat === null ? '' : Math.round(m.oppSalesMixCat * 1000) / 10,
            'MOC': xv(m.moc),
            'Depth Target': xv(m.depth),
            'Current Options': xv(m.currentOptions),
            'Current Inv': xv(m.currentInv),
            [store.fitScoped ? 'Current Inv % of Category' : 'Current Inv % of Store (ex-longtail)']: pctNumber(m.currentInv, m.invDenomCur),
            'Full Size Options': xv(m.actualFullSize),
            'Full Size Inv': xv(m.fullSizeInv),
            [store.fitScoped ? 'Full Size Inv % of Category' : 'Full Size Inv % of Store (ex-longtail)']: pctNumber(m.fullSizeInv, m.invDenomFull),
            'In-Hand Options': xv(m.atStore),
            'Replenishment Options': xv(m.replenishment),
            'Fresh Options': xv(m.fresh)
        };
        SH_DEPTH_TIERS.forEach(function (t) { row['Full Size >' + t + ' Units'] = xv(m['gt' + t]); });
        row['Option Gap (MOC - Full Size)'] = xv(m.optionGap);
        row['Delta %'] = xv(m.delta);
        row['Inv Delta (Units)'] = xv(m.deltaUnits);
        row['Store Total Inv (ex-longtail)'] = xv(m.storeTotalInv);
        return row;
    });
}

function storeHealthFitSheet() {
    const FIT_ORDER = getCurrentFits();
    const rows = [];
    shRenderedRows.forEach(function (store) {
        const fitByName = {};
        (store.fits || []).forEach(function (f) { fitByName[String(f.fit).toUpperCase()] = f; });

        // Same iteration as the table: the whole taxonomy, so an absent fit is a zero row
        // rather than a silently missing one.
        FIT_ORDER.forEach(function (fitName) {
            const fm = computeFitMetrics(fitByName[fitName.toUpperCase()], store);
            const row = {
                'Branch Code': parseInt(store.branchCode, 10) || store.branchCode || '',
                'Store': shortenStoreName(store.storeName),
                'Zone': store.zone || '',
                'Cluster': store.cluster || '',
                'POC': store.poc || '',
                'Fit': fitName,
                'Meta Mix %': fm.catMix === null ? '' : Math.round(fm.catMix * 1000) / 10,
                'Sales Mix (L30) %': fm.salesMixL30 === null ? '' : Math.round(fm.salesMixL30 * 1000) / 10,
                'Opp Sales Mix %': fm.oppSalesMixCat === null ? '' : Math.round(fm.oppSalesMixCat * 1000) / 10,
                'Ideal Options': xv(fm.moc),
                'Current Options': xv(fm.currentOptions),
                'Current Inv': xv(fm.currentInv),
                'Current Inv % of Store (ex-longtail)': pctNumber(fm.currentInv, fm.storeTotalInv),
                'Full Size Options': xv(fm.actualFullSize),
                'Full Size Inv': xv(fm.fullSizeInv),
                'Full Size Inv % of Store (ex-longtail)': pctNumber(fm.fullSizeInv, fm.storeTotalInv),
                'In-Hand Options': xv(fm.atStore),
                'Replenishment Options': xv(fm.replenishment),
                'Fresh Options': xv(fm.fresh)
            };
            SH_DEPTH_TIERS.forEach(function (t) { row['Full Size >' + t + ' Units'] = xv(fm['gt' + t]); });
            row['Option Gap (Ideal - Full Size)'] = xv(fm.optionGap);
            row['Gap Mix %'] = xv(fm.delta);
            row['Inv Delta (Units)'] = xv(fm.deltaUnits);
            rows.push(row);
        });
    });
    return rows;
}

// Records which view produced the file, so a shared export is self-describing.
function activeFilterSummary() {
    const parts = [];
    const add = (label, values) => { if (values && values.length) parts.push(label + ': ' + values.join(', ')); };
    try {
        add('Zone', getSelectedValues(filterZoneEl));
        add('Cluster', getSelectedValues(filterClusterEl));
        add('POC', getSelectedValues(filterPocEl));
        add('Store', getSelectedValues(filterStoreEl));
        add('Fit', getSelectedValues(filterFitEl));
        if (filterStoreTypeEl) add('Store Type', getSelectedValues(filterStoreTypeEl));
    } catch (e) { /* filters not built yet */ }
    if (storeHealthSearch) parts.push('Search: "' + storeHealthSearch + '"');
    return parts.length ? parts.join(' | ') : 'No filters applied';
}

function exportDashboardToExcel(exportType = 'all') {
    const currentCategory = (typeof activeTab !== 'undefined' ? activeTab : (typeof allocCat !== 'undefined' ? allocCat : 'denims')).toUpperCase();
    const dateStr = new Date().toISOString().slice(0, 10);
    const fileName = `Snitch_${currentCategory}_Analytics_${dateStr}.xlsx`;

    if (typeof XLSX === 'undefined') {
        console.warn('XLSX library not loaded. Falling back to CSV export.');
        if (typeof storesData !== 'undefined' && storesData.length > 0) {
            const csvRows = storesData.map(s => ({
                'Branch Code': s.branchCode || '',
                'Store Name': s.storeName || '',
                'Zone': s.zone || '',
                'Cluster': s.clusterName || '',
                'POC': s.poc || '',
                'Base Stock': s.baseStock || 0
            }));
            fallbackExportCSV(csvRows, `Snitch_${currentCategory}_Store_Health_${dateStr}.csv`);
        } else {
            alert('Export library is initializing. Please try again in a moment.');
        }
        return;
    }

    const wb = XLSX.utils.book_new();

    // 1. STORE HEALTH — two sheets mirroring the table exactly.
    if ((exportType === 'all' || exportType === 'health') && shRenderedRows.length > 0) {
        const storeRows = storeHealthStoreSheet();
        const fitRows = storeHealthFitSheet();

        const wsStore = XLSX.utils.json_to_sheet(storeRows);
        XLSX.utils.book_append_sheet(wb, wsStore, "Store Level");

        const wsFit = XLSX.utils.json_to_sheet(fitRows);
        XLSX.utils.book_append_sheet(wb, wsFit, "Fit Level");

        // A one-row provenance sheet: which category, which run, which view.
        const wsInfo = XLSX.utils.json_to_sheet([{
            'Category': currentCategory,
            'Run Date': (typeof STORE_HEALTH_DATA_DENIMS !== 'undefined' && activeTab !== 'trousers')
                ? (STORE_HEALTH_DATA_DENIMS.run_date || '')
                : (typeof STORE_HEALTH_DATA_TROUSERS !== 'undefined' ? (STORE_HEALTH_DATA_TROUSERS.run_date || '') : ''),
            'Exported': new Date().toISOString().slice(0, 19).replace('T', ' '),
            'Filters': activeFilterSummary(),
            'Stores Exported': storeRows.length,
            'Sort': (storeHealthSortCol || SH_DEFAULT_SORT) + ' ' +
                    ((storeHealthSortCol ? storeHealthSortDir : SH_DEFAULT_SORT_DIR) === 1 ? 'ascending' : 'descending'),
            'Note': 'Blank cells are values that were not extracted, not zeros.'
        }]);
        XLSX.utils.book_append_sheet(wb, wsInfo, "Export Info");
    }

    // The Allocation Summary, Dispatch Mapping, Warehouse SKU and Eligible Stores sheets
    // were removed in P11 with the ALLOCATION_DATA payload they read from. Allocation
    // Intelligence and Store Mapping were retired from this page in P6; these four sheets
    // were the last thing still reading their data, and keeping them alive meant shipping
    // a 6.5 MB payload on every page load for an export nobody could reach a button for.
    //
    // The same information, per run and reconciled, is on /v2/ -- Allocation Run and
    // Warehouse Dispatch both have their own Export. THIS export is Store Health's.

    if (wb.SheetNames.length === 0) {
        alert('No data available to export.');
        return;
    }

    XLSX.writeFile(wb, fileName);
}

function fallbackExportCSV(dataRows, filename) {
    if (!dataRows || !dataRows.length) return;
    const headers = Object.keys(dataRows[0]);
    const csvLines = [headers.join(',')];
    dataRows.forEach(row => {
        const values = headers.map(h => {
            let val = row[h] === null || row[h] === undefined ? '' : String(row[h]);
            val = val.replace(/"/g, '""');
            if (val.includes(',') || val.includes('"') || val.includes('\n')) {
                val = `"${val}"`;
            }
            return val;
        });
        csvLines.push(values.join(','));
    });
    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
}

function startScriptJs() {
    // 2. A failed data fetch used to show an empty page with no explanation.
    if (typeof STORE_HEALTH_DATA_DENIMS === 'undefined' && typeof STORE_HEALTH_DATA_TROUSERS === 'undefined') {
        setTimeout(() => showToast('Store Health data could not be loaded. Try Refresh, or reload the page.', 'bad'), 300);
    }
    try {
        const done = sessionStorage.getItem('sh-refreshed');
        if (done && Date.now() - Number(done) < 120000) {
            sessionStorage.removeItem('sh-refreshed');
            setTimeout(() => showToast('Store Health refreshed \u2014 showing the latest data.', 'ok'), 300);
        }
    } catch (e) { /* private mode */ }
    init();
    const btnExportExcel = document.getElementById('btn-export-excel');
    if (btnExportExcel) {
        // Tab-aware: export what you are looking at. On Store Health that is the two
        // table sheets; on the allocation tabs, the allocation datasets.
        btnExportExcel.addEventListener('click', () => {
            const page = document.querySelector('.page-wrapper.active-page');
            const id = page ? page.id : '';
            // A throw inside any one sheet used to abort the whole export with no file and
            // no message -- the button simply did nothing. Surface it instead.
            try {
                if (id === 'page-store-health') exportDashboardToExcel('health');
                else if (id === 'page-mapping') exportDashboardToExcel('mapping');
                else exportDashboardToExcel('alloc');
            } catch (err) {
                console.error('[export] failed:', err);
                alert('Export failed: ' + (err && err.message ? err.message : err) +
                      ' Nothing was written. See the browser console for details.');
            }
        });
    }
    const btnExportAlloc = document.getElementById('btn-export-alloc');
    if (btnExportAlloc) {
        btnExportAlloc.addEventListener('click', () => exportDashboardToExcel('alloc'));
    }
    const btnExportMapping = document.getElementById('btn-export-mapping');
    if (btnExportMapping) {
        btnExportMapping.addEventListener('click', () => exportDashboardToExcel('mapping'));
    }

    const btnRefreshData = document.getElementById('btn-refresh-data');
    if (btnRefreshData) {
        btnRefreshData.addEventListener('click', () => startDataRefresh(btnRefreshData));
    }
}

// A message that appears for 3 seconds and then fades out (2026-12-15). The frame fills
// the Store Health tab, so it is visible from the shell as well.
function showToast(text, tone) {
    let el = document.getElementById('sh-toast');
    if (!el) {
        el = document.createElement('div');
        el.id = 'sh-toast';
        el.setAttribute('role', 'status');
        document.body.appendChild(el);
    }
    el.textContent = text;
    el.className = 'sh-toast is-show' + (tone ? ' is-' + tone : '');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.className = 'sh-toast' + (tone ? ' is-' + tone : ''); }, 3000);
}

// Polls the Worker for the actual GitHub Actions run status instead of a fire-and-forget
// "started" message, so the button reflects reality: requesting -> refreshing (with an
// elapsed timer) -> done (auto-reload) or failed (with a reason, and a link to the run).
async function startDataRefresh(btn) {
    const label = document.getElementById('btn-refresh-data-label');
    const setLabel = (text, title) => {
        if (label) label.textContent = text;
        btn.title = title || 'Pull fresh Store Health numbers from Snowflake (takes a minute or two)';
    };

    btn.disabled = true;
    setLabel('Requesting…');
    showToast('Refresh started \u2014 pulling fresh numbers from Snowflake (a few minutes).');

    const triggeredAt = Date.now() - 5000; // 5s slack for clock skew between browser and GitHub
    try {
        const res = await fetch('/api/trigger-refresh', { method: 'POST' });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            setLabel('Refresh failed to start', `HTTP ${res.status}: ${detail}`);
            showToast(`Refresh failed to start (HTTP ${res.status}).`, 'bad');
            setTimeout(() => { btn.disabled = false; setLabel('Refresh Data'); }, 6000);
            return;
        }
    } catch (err) {
        console.error('Refresh trigger failed', err);
        setLabel('Refresh failed to start', 'Network error -- see browser console.');
        setTimeout(() => { btn.disabled = false; setLabel('Refresh Data'); }, 6000);
        return;
    }

    const startedPolling = Date.now();
    // FOUR MINUTES WAS SHORTER THAN THE JOB. refresh-data.yml checks out, installs
    // snowflake-connector + pandas + numpy + boto3 (a minute or two on its own), runs the
    // whole Snowflake build and then uploads to R2 -- comfortably past four minutes on a
    // normal day. The old cap turned that into "Still running…" and the page never
    // reloaded itself, so the only way to see the new numbers was to reload by hand.
    // Twenty minutes is past any run this workflow has needed; the cap exists to stop an
    // abandoned tab polling for ever, not to guess the duration.
    const maxPollMs = 20 * 60 * 1000;

    const poll = async () => {
        const elapsedMs = Date.now() - startedPolling;
        const elapsedS = Math.round(elapsedMs / 1000);
        setLabel(elapsedS < 90 ? `Refreshing… (${elapsedS}s)`
            : `Refreshing… (${Math.floor(elapsedS / 60)}m ${elapsedS % 60}s)`);

        // Poll every 5s while a fast run could still finish, then ease off: a 20-minute
        // watch at 5s is 240 requests through the Worker to GitHub for no added accuracy.
        const nextDelay = elapsedMs < 2 * 60 * 1000 ? 5000 : 10000;

        if (elapsedMs > maxPollMs) {
            setLabel('Still running…', 'Over 20 minutes -- check GitHub Actions for this run.');
            btn.disabled = false;
            return;
        }

        let run;
        try {
            const res = await fetch('/api/refresh-status');
            run = await res.json();
        } catch (err) {
            console.error('Refresh status check failed', err);
            setTimeout(poll, nextDelay);
            return;
        }

        if (run.error) {
            setLabel('Refresh failed to start', run.error === 'not_configured'
                ? 'GITHUB_PAT secret not set on the Worker yet.' : `GitHub API error (${run.status || ''})`);
            btn.disabled = false;
            return;
        }

        // Ignore a run that predates our own trigger (e.g. a previous manual run still
        // showing as the latest) -- keep polling until GitHub reflects the one we just fired.
        const isOurRun = run.created_at && new Date(run.created_at).getTime() >= triggeredAt;
        if (!isOurRun || run.status !== 'completed') {
            setTimeout(poll, nextDelay);
            return;
        }

        if (run.conclusion === 'success') {
            setLabel('Refreshed! Reloading…');
            // The page reloads, so the "done" message is shown by the NEW page (below).
            try { sessionStorage.setItem('sh-refreshed', String(Date.now())); } catch (e) { /* private mode */ }
            // NOT `location.reload()`. The Worker serves site assets with
            // `max-age=300`, so a plain reload inside that window can re-run the OLD
            // script.js against the new data. A fresh URL cannot hit that cache. The
            // data itself is `no-store` and was never the stale part.
            setTimeout(() => {
                const fresh = new URL(window.location.href);
                fresh.searchParams.set('refreshed', String(Date.now()));
                window.location.replace(fresh.toString());
            }, 1200);
        } else {
            setLabel('Refresh failed', `Run ${run.conclusion || 'did not succeed'} -- see ${run.html_url || 'GitHub Actions'}.`);
            showToast('Refresh failed \u2014 see GitHub Actions for the run.', 'bad');
            btn.disabled = false;
        }
    };

    poll();
}

// script.js is now injected dynamically by data-loader.js after the data fetch
// resolves, which usually happens after DOMContentLoaded has already fired --
// so run immediately if the document is already parsed, otherwise wait for it.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startScriptJs);
} else {
    startScriptJs();
}
