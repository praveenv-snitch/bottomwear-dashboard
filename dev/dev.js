// Development harness. Boots the real shell against fixtures, then benches the handful
// of states the live tabs cannot show on this run.
//
// Nothing here ships. The fixture source is the only substitution -- chrome, router,
// hash state, fetcher, columnar parse, the components and every tab module are the
// production files, imported from public/v2/.

import { boot } from '../public/v2/app.js';
import { FixtureSource } from '../public/v2/fetcher.js';
import { needBar } from '../public/v2/components/needbar.js';
import { skeletonBar, skeletonCards, skeletonTable } from '../public/v2/components/skeleton.js';
import { sparkline } from '../public/v2/components/sparkline.js';

const source = new FixtureSource('fixtures');

const { store } = await boot({ root: document.getElementById('v2-root'), source });

const index = await store.loadIndex();
const record = index.runs[0];

document.getElementById('bench-source').textContent =
    `fixtures · ${record.run_id} · ${record.category} · ${record.run_status} `
    + `· gates ${record.gates.passed}/${record.gates.total} · ${index.runs.length} run(s) indexed`;

document.getElementById('bench-needbar-zero').appendChild(needBar({
    need: 0, allocated: 0, unfilled: 0,
}));

// Twelve points with a deliberate gap: a run that published no fill rate must break the
// line, not be interpolated across.
document.getElementById('bench-sparkline').appendChild(sparkline(
    [71.2, 73.0, 72.4, 75.1, null, 76.8, 74.9, 77.3, 76.1, 75.4, 76.9, record.headline.fill_pct],
    { label: 'fill rate, 12 runs with a gap' },
));

document.getElementById('bench-sparkline-single').appendChild(sparkline(
    [record.headline.fill_pct], { label: 'fill rate, one run' },
));

const skel = document.getElementById('bench-skeleton');
skel.appendChild(skeletonCards(3));
skel.appendChild(skeletonBar());
skel.appendChild(skeletonTable(4, 5));
