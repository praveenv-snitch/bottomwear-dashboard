# Run the dashboard locally

One command. Nothing is uploaded, nothing touches Cloudflare, no credentials needed.

```powershell
$py = "C:\Users\Yash\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
cd "C:\KANISHK\BOTTOMWEAR\Code files - REHAUL\Bottomwear dashboard"
& $py dev\serve.py
```

Then open:

| URL | What it is |
|---|---|
| **http://127.0.0.1:8791/v2/** | **the rehauled dashboard** — Allocation Run, Warehouse Dispatch, Fulfilment Diagnostics |
| http://127.0.0.1:8791/ | the legacy page — Store Health, unchanged |
| http://127.0.0.1:8791/dev/dev.html | component bench — edge cases only, dev scaffolding |

`Ctrl-C` stops it. Another port: `& $py dev\serve.py 9000`.

---

## What you are looking at

**The URLs are the ones Cloudflare serves.** `dev/serve.py` stands in for `src/worker.js` —
it answers `/api/runs/*`, `/api/run/*` and `/api/data/*` by reading the same shapes off
disk that the Worker reads out of R2. `/v2/` here is the deployed page, not a mock of it.

**Two real runs are loaded**, from `dev/runs-local/` — a genuine R2-shaped tree built by
`promote_run.py`, indexes and all:

| Run | Date | Fill | Need |
|---|---|---|---|
| `TRLIVE-20261119-173945-3a5e2699` | 2026-11-19 | 63.7% | 1,271 opt |
| `BWV2-20261007-174616-38da1c4d` | 2026-10-07 | 76.4% | 1,732 opt |

Both trousers, both PASS. The newer one is `latest`, so that is what opens.

---

## Where to look first

1. **`/v2/` opens on Allocation Run.** Under the KPI row: `NEED 1,271 = 810 ALLOC + 461
   UNFILLED ✓`. That tick is a live assertion, not a label — the three numbers are read
   from the payload and compared on render.
2. **The run picker, top right.** Two runs. Pick the other one and every figure on the
   page changes; the URL changes with it, so the link is shareable and stable.
3. **The fit dot strip**, left of Fit Performance. The dashed "overall" line sits in the
   empty middle *where no fit actually is*. That gap is the argument against the headline.
4. **Fulfilment Diagnostics → the colour section.** Colours outside their band read
   **CAPPED BY WAREHOUSE / Buyer** where the warehouse misses on the same side — a buying
   signal, not an engine fault. Both bullets are drawn so you can check the call yourself.
5. **Diagnostics → click `◆ CURVE`.** The fit × size choke matrix: a red-bordered `0` is a
   structural zero, and the ladder beneath shows which of the six approved windows it
   kills and why.
6. **Allocation Run → Store Performance → `list` on any row.** The pick list loads that
   one branch on demand, about 1 KB.

---

## Limits — none of these are bugs

- **Trousers only.** Both runs are trousers; there is no real published jeans run yet, so
  switching category empties the picker. That is also why "clean console in both
  categories" is still an open exit criterion.
- **Trends and ⚙ Run Configuration are placeholders** — P10 and P8.
- **Store Health inside `/v2/` is a placeholder.** The working one is the legacy page at
  `/`; it moves into the shell at P11.
- **Store Health's numbers read 2026-09-24**, the last time `data.js` was generated. Run
  `server_build.py` to refresh it — unrelated to the rehaul.
- **No caching, gzip or 304s.** The Worker does those; they are checked after deploy.

---

## Adding more runs

Every allocation now writes `v2_publish_bundle.json` (since P0c). To get a run on screen:

```powershell
& $py "..\publish_run.py" --run-dir "<the run's output dir>" --out "<that dir>\published"
& $py "..\promote_run.py" --published "<that dir>\published" --dry-run dev\runs-local
```

`promote_run.py` maintains the indexes, refuses a run whose own identities do not hold,
and never lets a gate-failing run become `latest`. Restart the server and it is there.

Five runs unlock the Trends tab (P10).

---

## Troubleshooting

**Empty run picker** — `dev/runs-local/` is missing or empty. Rebuild it with the two
commands above, or fall back to the single-run fixture set by deleting `dev/runs-local`
(the server then uses `dev/fixtures/`).

**Store Health at `/` is empty** — `data.js` / `trousers_data.js` /
`allocation_data_*.js` are git-ignored and may be absent. `server_build.py` generates
them. The V2 shell does not need them.

The server prints what it found at startup — run id, category, status, fill — so a
missing run is visible before you open a browser.

---

## Deploying, when you are ready

**Two steps, and only the second happens in Cloudflare.**

1. **On your machine**, with the R2 credentials in the environment:
   ```powershell
   & $py r2_upload_site.py                                   # public/ -> R2, recursively
   & $py "..\promote_run.py" --published "<dir>\published"   # the run itself -> R2
   ```
2. **In the Cloudflare dashboard**, paste `src/worker.js` into the Worker editor. It
   changed this cycle — a directory request now resolves to its index, which is what makes
   `/v2/` work without typing `/v2/index.html`.

Drop `--dry-run` and `promote_run.py` writes to the real bucket. Everything it would send
can be previewed first with `--dry-run <dir>` plus `serve.py --runs <dir>`.
