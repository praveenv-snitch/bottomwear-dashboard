# Go live — one site on the existing link

**Written 2026-12-07.** This is the whole procedure for putting the V2 dashboard on
`https://bottomwearallocation.snitch-offline.com`, with Store Health and the new tabs as
**one site**, on the link that is already live. Follow it top to bottom.

---

## What changes for a viewer

| Before | After |
|---|---|
| `/` was the legacy page: Store Health, plus links that **jumped** to `/v2/` | `/` is the V2 shell. Store Health is its first tab |
| Two documents, two navs, a full page load between them | One nav, one URL, no jump |
| `/v2/` was the new dashboard | `/v2/` still works — same document, so old bookmarks keep working |
| — | `/legacy.html` is the legacy page on its own, for side-by-side checking |

**The address bar keeps saying `/`.** The Worker *rewrites* rather than redirects, so
nobody gets bounced and no bookmark breaks.

### How Store Health is one site

The Store Health tab hosts the **existing legacy page in a frame**, with that page's own
nav and category toggle hidden; the shell's Jeans/Trousers buttons drive it by
`postMessage`. Its data path (`server_build.py` → `r2_upload.py` → `/api/data/*`) is
untouched end to end, so **its numbers cannot have moved** — nothing about them passes
through the new code.

This is a seam, not the port. The real port (rendering Store Health natively in V2) stays
worth doing; it needs its figures proven number-for-number against the live page first,
which is why it is not in this deployment. When it lands, only
`public/v2/tabs/store-health.js` changes — the tab id, the route and the URL do not move.

---

## Order matters

Do these in order. Step 3 is safe to run early because the site files sit in R2 unused
until step 4 points at them; doing step 4 first would give you a 404 on `/` for however
long step 3 takes.

---

### 1 · Commit and push

```powershell
cd "C:\KANISHK\BOTTOMWEAR\Code files - REHAUL\Bottomwear dashboard"
```

```powershell
git add -A; git commit -m "V2 shell at the site root; Store Health hosted in the shell"
```

```powershell
git push origin rehaul-part2
```

Branch `rehaul-part2` is **19 commits ahead of `origin/main` and 0 behind**, so there is
nothing to merge in first. Merging `rehaul-part2` into `main` is optional for this
deployment — the live site is served from R2, not from GitHub, and nothing in the
procedure below reads `main`.

> `git push` **does not change the live site.** It never has. R2 does.

> ⚠ **Run `set_github_account.py` first** (step 4, "move everything to the new account").
> Done on 2026-12-07 — all five places now say `praveenv-snitch`. Re-run it only if a
> working copy turns up that still says `Kanishk-snitch`.

**Expect a credential prompt on this push, and watch which account it uses.** The remotes
were re-pointed but the stored credentials were not: Git Credential Manager still holds
whatever it cached for `github.com`, which is the **old** account. If it reuses that
silently you get `remote: Invalid username or token` or a 403 on push — not a hang, so it
is easy to miss in a scroll-back. Clear the old entry first if it does:

```powershell
cmdkey /list:git:https://github.com
```

```powershell
cmdkey /delete:git:https://github.com
```

Then push again and sign in as `praveenv-snitch` in the browser window it opens.

> I could not verify from here that the two repos exist on the new account and are
> writable — `git ls-remote` blocks on that same credential prompt, and the prompt is
> yours to answer. **This push is the first real test of the migration.**

---

### 2 · GitHub — Actions secrets on the new account

Repo → **Settings → Secrets and variables → Actions → New repository secret**.

`refresh-data.yml` is what the dashboard's **Refresh Data** button fires, and it needs
exactly these **11**:

| | Secret |
|---|---|
| Cloudflare / R2 | `CLOUDFLARE_ACCOUNT_ID` |
| | `R2_ACCESS_KEY_ID` |
| | `R2_SECRET_ACCESS_KEY` |
| Snowflake | `SNOWFLAKE_ACCOUNT` |
| | `SNOWFLAKE_USER` |
| | `SNOWFLAKE_ROLE` |
| | `SNOWFLAKE_WAREHOUSE` |
| | `SNOWFLAKE_DATABASE` |
| | `SNOWFLAKE_SCHEMA` |
| | `SNOWFLAKE_PRIVATE_KEY` |
| | `SNOWFLAKE_PRIVATE_KEY_PASSPHRASE` |

Until these exist, everything else on the site works and **Refresh Data fails** — it is
the only thing that depends on them. That is a fine state to go live in if the secrets are
not ready; the button reports the failure rather than hanging.

`deploy.yml` also references `CLOUDFLARE_API_TOKEN` and `WORKER_GITHUB_PAT`. **Skip them.**
That workflow has never worked (the token's Workers Scripts permission was never resolved)
and the Worker is deployed by hand in step 4.

---

### 3 · R2 — upload the site

This publishes `public/` to the `site/` prefix, nested paths included, so `public/v2/app.js`
lands at `site/v2/app.js`.

```powershell
cd "C:\KANISHK\BOTTOMWEAR\Code files - REHAUL\Bottomwear dashboard"; & "C:\Users\Yash\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" deploy_with_creds.py r2_upload_site.py
```

That is the whole command — no environment to set up first. `deploy_with_creds.py` reads
the keys out of `Kanishk_Creds.xlsx` at run time, hands them to the upload script's
process, and never prints them, so nothing lands in your PowerShell history. It is
git-ignored (the `*creds*` rule) and refuses to run anything but the two upload scripts.

Expect **34 files**, `public/v2/` included, then four `verify … MATCH` lines and
`34 files uploaded and verified.`

It reads four objects back and compares them to the local file — the two entry documents,
the stylesheet and the shell's boot script. Every PUT returning 2xx and the bytes actually
being there are different claims, and the gap between them is a live site serving a
truncated module with no error anywhere. **If any line says MISMATCH the script stops and
tells you not to deploy the Worker.**

> **Done 2026-12-07.** 34 files uploaded, all four verified. The live site is unchanged
> until step 4.

Two traps that used to live here, both now removed:

- **boto3 is not installed** on this machine and there is no copy of it anywhere on it.
  `r2_upload_site.py` now falls back to a built-in SigV4 uploader when boto3 is missing,
  so the deploy no longer stops to ask permission to install a package. It prints
  `boto3 not installed -- using the built-in SigV4 uploader.` when it takes that path;
  that line is normal.
- **Setting four environment variables by hand** was the step most likely to go wrong, and
  the way it went wrong was a trailing newline copied out of Excel ending up inside the
  auth header. The launcher strips them.

**The Trends data is already uploaded** (184 objects, 2026-12-07, verified by reading three
objects back). Nothing to do for it here.

After this step the live site is **unchanged** — the new files are in R2 but `/` still
serves the legacy page, because the Worker has not been updated yet.

---

### 3b · R2 — publish the backfilled runs

```powershell
cd "C:\KANISHK\BOTTOMWEAR\Code files - REHAUL\Bottomwear dashboard"; & "C:\Users\Yash\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" deploy_with_creds.py r2_upload_runs.py
```

1,371 objects, 6 MB, 21 runs — `dev/runs-local/` copied to the bucket root, which is
already the shape R2 wants.

**This was the missing piece behind "No published run in this category yet."** P3
backfilled the runs locally and nothing ever uploaded them, so four tabs — Allocation Run,
Fulfilment Diagnostics, Warehouse Dispatch and Run Configuration — had nothing to read.
The site code and the Worker were both fine; the data had simply never been published.

> **Done 2026-12-07.**

---

### 4 · Cloudflare — the Worker

This is the step that flips the site over.

1. Cloudflare dashboard → **Workers & Pages** → the bottomwear dashboard Worker → **Edit code**.
2. Select all in the editor and replace it with the **entire contents of `src/worker.js`**
   from this folder. Do not hand-edit it afterwards.
3. **Save and Deploy.**

**Check these are present before deploying** (Worker → **Settings**). Both persist across a
re-paste, so they should already be there — confirm rather than re-create:

| Where | Name | Value |
|---|---|---|
| Settings → Bindings | `DASHBOARD_DATA` | R2 bucket `bottomwear-allocation` |
| Settings → Variables and Secrets | `GITHUB_PAT` | a PAT on the **new** account with `repo` + `workflow` scope |

`GITHUB_PAT` is what the Refresh Data and Run Allocation buttons use to dispatch
workflows. **If the account moved, this token moved with it** — a PAT from the old account
will authenticate and then 404 on the new repo, which surfaces as a 502 from
`/api/trigger-run`. Re-create it on the new account if you have not already.

#### The account move — already done

The migration went to a **different** account, `praveenv-snitch`. Five places named the old
owner and all five were moved on **2026-12-07** by `set_github_account.py`:

| Where | Now |
|---|---|
| `src/worker.js:57` | `praveenv-snitch/bottomwear-dashboard` |
| `src/worker.js:65` | `praveenv-snitch/bottomwear-engine` |
| `Code files` → `origin` | `praveenv-snitch/bottomwear-engine.git` |
| `Code files\Bottomwear dashboard` → `origin` | `praveenv-snitch/bottomwear-dashboard.git` |
| `Code files - REHAUL\Bottomwear dashboard` → `origin` | `praveenv-snitch/bottomwear-dashboard.git` |

Nothing to do here — **but the Worker file changed, so it must be pasted again**, which is
step 4 anyway. Re-run the script only if another working copy turns up still naming
`Kanishk-snitch`:

```powershell
cd "C:\KANISHK\BOTTOMWEAR\Code files - REHAUL\Bottomwear dashboard"; & "C:\Users\Yash\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" set_github_account.py praveenv-snitch --apply
```

They had to move together. Missing one would not break the dashboard, it would break the
two buttons *quietly*: a PAT for the wrong owner authenticates and then 404s on dispatch,
surfacing as a 502 from `/api/trigger-run` or `/api/trigger-refresh` — a bad thing to be
debugging a week later.

**The `GITHUB_PAT` secret below must be a token on `praveenv-snitch`.** An old-account
token is exactly the failure described above.

#### What actually changed in the Worker

One block, in `handleSiteRequest`:

```js
if (raw === '/index.html') {
    raw = '/v2/index.html';      // "/" now serves the V2 shell
} else if (raw === '/legacy.html') {
    raw = '/index.html';         // the legacy page keeps an address of its own
}
```

Rewrites, not redirects. `site/index.html` is the same single R2 object either way — the
file is not duplicated, only addressed twice. Nothing else in the Worker moved.

---

### 5 · Verify live

In order; each one takes a few seconds.

| Open | Expect |
|---|---|
| `/` | V2 shell, **Store Health** tab, the full store table. No run picker, no scoped-run banner |
| `/` → Trousers | the table swaps to trousers. Totals change; the hash becomes `cat=trousers` |
| `/` → Allocation Run | run picker appears, run data loads |
| `/` → Trends | charts draw |
| `/v2/` | the same shell — old bookmarks still work |
| `/legacy.html` | the legacy page on its own, **with** its own nav |

If `/` 404s, step 3 did not finish — re-run it. The Worker is fine.

---

### 6 · Rollback

Paste the previous `src/worker.js` back and Save and Deploy. That is the whole rollback:
the R2 objects are additive, so the old Worker finds everything it had before and `/`
serves the legacy page again. Nothing needs deleting and no data is at risk.

---

## Checked before writing this

All of the below was verified locally against `dev/serve.py`, which performs the same
rewrite as the Worker so local predicts production:

- `/` serves the shell; Store Health renders the real page, 136 stores (jeans) / 138 (trousers)
- the shell's Trousers button switches the embedded page — totals move 7,285 → 7,392 MOC
- no run picker and no scoped-run banner on Store Health; both return on Allocation Run
- `/v2/` and `/legacy.html` both still serve
- no console errors on any of the above

**Not checked:** `dev/v2.test.mjs` — Node is not on PATH on this machine, so the JS unit
suite did not run. The behaviour above was verified in a browser instead.

---

## What the first live deploy found — 2026-12-07

Three things broke that local testing could not have caught. All three are fixed; the
Worker must be **pasted again** and the site was re-uploaded.

### 1 · Trends: "Unexpected token" and a line of mojibake

The Worker set `content-encoding: gzip` and handed back R2's stored bytes. The edge does
its own content negotiation on a Worker response, and what reached the browser was gzip
bytes **without** the header, so `JSON.parse` died on byte one. It reads like corrupt data
and is a transport problem.

**Nothing caught it because `dev/serve.py` gunzips on the way out** — see `read_json_file`,
whose own comment calls the difference "a transport difference, not a data one". Every
local test served plain JSON, so the one path that mattered was the one path nothing
exercised until the site was live.

Fixed in `r2Response`: the Worker now inflates with `DecompressionStream('gzip')` and
returns plain JSON. R2 still stores the payloads gzipped and the edge still compresses the
response, so nothing gets bigger on the wire. **This affected every gzipped payload, not
just Trends** — the run payloads go through the same function.

### 2 · "No published run in this category yet" on four tabs

Not a bug. The runs were never uploaded. See step 3b.

### 3 · Store Health: a band of white, and a missing date badge

Hiding the legacy page's whole `<nav class="top-nav">` in embed mode was wrong twice:

- It hid **Export Excel**, **Refresh Data** and the run-date badge, which live in
  `.nav-right-controls` inside that nav. Refresh Data is the button the eleven Actions
  secrets exist for.
- `.page-wrapper` is `position: absolute; top: 52px` — a hard-coded offset for that nav's
  height. Remove the nav and the content still starts 52px down, leaving the empty band.

Now only `.nav-logo` and `.nav-links` are hidden, so the bar keeps its height and its
controls.

Fixing that exposed a fourth: **the category chip and the table could disagree.** The
shell sent the category on the iframe's `load` event, which fires *before* the embedded
page has fetched its data or loaded `script.js` — so the message landed on a page with no
button handlers and was silently lost, leaving the table on denims while the chip said
Trousers. The page now announces itself with `snitch:ready` once `script.js` has run, and
the shell replays the category then.

---

## Second deploy, 2026-12-07 — tab order, renames, Saved Allocations

**No Worker paste.** Nothing in this round touches `src/worker.js`. The Worker already
serves any `site/*` key, so a brand-new module file (`v2/tabs/saved.js`) needs only an
R2 upload, and `GET /api/saved-runs` has existed since 2026-12-02. The only step is:

```
python deploy_with_creds.py r2_upload_site.py
```

Site assets are served with `cache-control: public, max-age=300`, so the edge picks the
new files up within five minutes. `v2/index.html` carries `?v=20261207a` on `app.css`
and `app.js`, which forces the two entry files immediately.

### What changed

**Tab order is the reading order** (`public/v2/hashstate.js`):

| # | id | label |
|---|---|---|
| 1 | `store-health` | Store Health |
| 2 | `trends` | Trends |
| 3 | `config` | **Run Allocation** (was "Run Configuration") |
| 4 | `run` | **Allocation Results** (was "Allocation Run") |
| 5 | `diagnostics` | Fulfilment Diagnostics |
| 6 | `dispatch` | Warehouse Dispatch |
| — | `saved` | Saved Allocations — routed, **not in the bar** |

The ids are untouched. They are in saved URLs, in the Worker's routes and in the R2 key
layout; renaming a label is a caption change, renaming an id is a migration.

"Allocation Results" rather than "Allocation Diagnostics": tab 5 is already called
Fulfilment Diagnostics, and two Diagnostics tabs would be the same ambiguity the rename
was meant to remove. The pair now reads as a verb and a noun — where you start a run,
and what came out of one.

### Saved Allocations

The save path has existed since 2026-12-02 and **nothing read it back** — `POST
/api/saved-runs` wrote the record, the Worker kept the index, and no screen listed it.
`public/v2/tabs/saved.js` is that reader.

- Reached from **Saved allocations →** at the top right of Run Allocation, and again
  beside Save output. It is not in the tab bar: it is where you go after saving.
- Its own route, `#/saved`, so it is linkable and the back button works.
- Lists **both categories at once** — "what have we saved" is a question about the
  estate. The chrome's category chip is hidden there rather than left as a control with
  nothing to do.
- Each row shows the label (or the run id), category, stage, saved time, the headline
  recorded at save time, and links into Allocation Results and Warehouse Dispatch. A
  non-PASS run carries an amber chip: it is saveable evidence, not a dispatchable order.

### Verified locally, 2026-12-07

- Tab bar order and the two new labels, as the table above.
- `#/saved` lists the one real saved record: TRLIVE-20261119-173945-3a5e2699, Trousers,
  SAVED, 810 options · 12,939 units · of 1,271 needed · 63.7% fill.
- **Download CSV** on Run Allocation: jeans latest run reported "173 allocated lines
  downloaded"; the trousers run rebuilt to 86,522 bytes, byte-for-byte the size of the
  file the same button produced on 2026-12-02. Header and first rows:
  `BRANCH_CODE,STORE_NAME,FIT,SKU_GROUP,COLOUR,CANDIDATE_CLASS,PASS,SIZE_WINDOW,DEPTH,TOTAL_UNITS,UNITS_XS..XXL`,
  store names resolved.
- No console errors on config, saved or store-health.

**Not verified: the live site.** `bottomwearallocation.snitch-offline.com` sits behind
Cloudflare Access and asks for an email login, which is Kanishk's to give. The R2 upload
read back `site/index.html`, `site/v2/index.html`, `site/v2/app.js` and
`site/v2/app.css` and all four matched; `site/v2/tabs/saved.js` uploaded at 8,334 bytes.

**No live allocation was fired.** Hard rule 1 allows one Snowflake attempt with no retry,
and a run from this copy competes with the original. The run path was checked as far as
the form, the validation panel and the published-run output block.

---

## Third deploy, 2026-12-07 — one header, not two

**No Worker paste.** `python deploy_with_creds.py r2_upload_site.py` is the whole deploy
again; `v2/index.html` now carries `?v=20261207b`.

### Store Health: the embedded page's nav is gone

Export Excel, Refresh Data and the run-date badge used to force the legacy nav to stay
visible, which put a second full-height header strip under the shell's own. They are now
rendered in the shell's header (`.chrome-rightslot`, new) and the embedded nav is hidden
outright, with `.page-wrapper { top: 0 }` to close the 52px gap it left behind.

The shell's buttons **click the originals** rather than re-implementing them. Refresh
Data POSTs to `/api/trigger-refresh`, polls the Actions run for up to twenty minutes and
reloads the page when it lands; a second copy of that state machine in the shell would
disagree with the first the moment either changed. A `MutationObserver` on
`.nav-right-controls` copies the originals' label text and `disabled` onto the proxies,
so the twenty-minute progress states show through without the shell knowing what any of
them mean. Same-origin is what makes this legal, and `display: none` stops neither
`.click()` nor reading `textContent`.

### Run Allocation: Saved allocations moved to the header

Out of its own strip at the top of the page, into `.chrome-rightslot` beside the run-date
badge. It also survives `renderEmpty()` there, which clears every `.cfg-section` — the
in-page link used to vanish in the "no published run in this category yet" state, which
is where someone is most likely to want it.

**Trap, for whoever adds the next header control:** two `margin-left: auto` flex siblings
**split** the free space; they do not queue. The slot and the run badge landed either
side of the gap with the slot stranded mid-bar until
`.chrome-rightslot:not(:empty) + .chrome-runref { margin-left: 0 }` was added.

`Router.deactivate` now hands `unmount` the full context, not `{ el }` alone, so a tab
that puts a control in the chrome can take it back out.

### Verified locally, 2026-12-07

- Store Health: one header — title, Jeans/Trousers, Export Excel, Refresh Data,
  `Run: 2026-09-24`. No second bar, no white band.
- Category still drives the frame: Trousers 136 stores / MOC 7,392, Jeans 138 / 7,285.
- Run Allocation: `Saved allocations →` sits against `2026-11-19 17:39`.
- Allocation Results keeps its run picker; Trends keeps its own left slot; Store Health's
  controls come back on re-entry. No console errors on any of them.

---

## 2026-12-07 — three dead buttons, and what each one actually is

Reported: Run Allocation confirms then shows no progress; Refresh Data does nothing;
the date badges never move. **Three symptoms, three different causes.** None of them is
the dashboard code.

### 1. Trends mojibake — the Worker at the edge is not the one in this repo

`check_r2_encoding.py` (new, read-only) HEADs each trends object and reads its first two
bytes, because metadata says what an uploader *claimed* and the bytes say what is *there*:

```
trends/meta.json          19,559  None   gzip bytes? False     <- ungzipped by design
trends/company.json.gz   158,678  gzip   gzip bytes? True
trends/insights.json.gz   66,155  gzip   gzip bytes? True
trends/panels.json.gz     33,106  gzip   gzip bytes? True
trends/funnel.json.gz    395,354  gzip   gzip bytes? True
```

Metadata and bytes agree on every one, so **R2 is innocent** — the Worker has everything
it needs to know to inflate. The only remaining explanation is that the deployed Worker
has no `DecompressionStream`, i.e. the second paste did not take effect.

**A live page that LOOKS new is not evidence the Worker moved.** The root rewrite works,
which is why this was nearly misread again: the tab bar, the labels and the whole Saved
Allocations page come from `site/*` in R2 and appear on an upload alone. Only routing,
gzip and the API routes come from the Worker. Press **Deploy**, not Save.

### 2. Run Allocation — `allocation-run.yml` is not in the engine repo

```
C:\KANISHK\BOTTOMWEAR\Code files          -> praveenv-snitch/bottomwear-engine
    git ls-files .github/workflows        -> (nothing)

C:\KANISHK\BOTTOMWEAR\Code files - REHAUL -> local repo, NO remote
    .github/workflows/allocation-run.yml  -> ?? UNTRACKED
```

The workflow exists only in the rehaul copy, untracked, in a repo with no remote. It has
never been on `main` in the engine repo, so GitHub 404s the dispatch and the Worker
returns 502. `worker.js:60` predicted exactly this; `ENGINE_REPO_READY = true` records
that the repo exists, which is not the same as the workflow being in it.

Its inputs do match what the Worker sends (`category`, `allocation_type`, `input_mode`,
`rpl_json`, `snapshot_hash`, `run_day`, `legacy_label`, `freshness_verified`,
`config_json`, `client_run_token`), so committing it should be all that is needed.
**Not done here** — it is an engine-repo change and those go back with Kanishk's approval.

### 3. Refresh Data — `refresh-data.yml` IS in the dashboard repo

So this one is not a missing workflow. It is the `GITHUB_PAT` secret: absent gives 501,
present-but-wrong-account gives 502. `dev/live_diagnose.js` tells them apart.

### 4. The badges are not clocks

`Run: 2026-12-03 05:53` on Store Health is when that payload was BUILT; `2026-11-19
17:39` on Run Allocation is the latest published run. Neither is "now", and neither can
move until (2) and (3) work. Not a separate bug — the same two buttons.

### The probe

`dev/live_diagnose.js`, pasted into the console on the live site. Read-only: three GETs,
nothing dispatched. It separates which Worker is at the edge, whether the PAT reaches the
dashboard repo, and whether it reaches the engine repo — the PAT can succeed at one and
fail at the other, so they are asked separately.

### Fixed 2026-12-07 — the dispatch layer is now in the engine repo

`praveenv-snitch/bottomwear-engine` commit **e58d967**, 7 files, +2,625, additive only
— no existing file modified.

Committing `allocation-run.yml` alone would have been **worse than leaving it**: the
dispatch would start succeeding and the job would die on its first step, because six of
the seven programs the workflow runs were missing from that repo as well. All of them
had only ever existed in the rehaul working copy, untracked, in a local repo with no
remote. The whole closure went together:

| file | what it does |
|---|---|
| `.github/workflows/allocation-run.yml` | the `workflow_dispatch` entry point |
| `run_progress.py` | writes the in-flight record the dashboard polls |
| `snapshot_transfer.py` | pulls the frozen snapshot by SHA-256 |
| `validate_run_request.py` | first gate — config shape, snapshot hash, branch codes |
| `run_allocation.py` | the CI entry point into the V2 engine |
| `publish_run.py` | builds the published payload tree |
| `promote_run.py` | decides whether a run becomes `latest` |

Checked before pushing: all six parse; the workflow's YAML parses (15 steps); its inputs
match what `handleTriggerRun` dispatches; and every symbol the scripts import —
`RunConfig`, `run_v2_heuristic`, `PUBLISH_BUNDLE_FILENAME`, `SIZE_WINDOWS` and the rest —
exists in **that repo's own** `bottomwear_v2_engine.py` / `_io.py` / `_rpl_engine.py`,
not the rehaul copies. That distinction matters: `bottomwear_v2_engine.py` differs by 753
lines between the two trees, and CI imports the engine repo's.

**Two things still stand between this and a finished run**, neither of them code:

1. `GITHUB_PAT` on the Worker, or the dispatch never reaches GitHub (`dev/live_diagnose.js`
   says which).
2. `CLOUDFLARE_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` as **Actions
   secrets on the engine repo** — `publish_run.py` and `promote_run.py` write to R2 and
   the workflow passes them through `env:`. Without them a run executes and then fails to
   publish, which is the most confusing failure available.

### Probe result, 2026-12-07

```
1. WORKER   OLD — re-paste src/worker.js and press Deploy
2. REFRESH  HTTP 200  OK — the Worker can reach bottomwear-dashboard
3. RUN      HTTP 200  OK — the Worker can reach bottomwear-engine
```

**`GITHUB_PAT` is set and works for both repos.** That rules the PAT out of every
remaining symptom, and it also confirms commit `e58d967` landed: `/api/run-status` asks
GitHub for `allocation-run.yml`'s runs, and GitHub 404s a workflow file that is not on
main — which would have come back 502. A 200 means the workflow is there now.

So one thing is left, and it is the Worker deploy.

### DO NOT fix this by pushing to `main` (yet)

`deploy.yml` deploys the Worker on any push to `main`, which looks like the obvious
escape from re-pasting. It is a trap in the current state:

```yaml
secrets: |
  GITHUB_PAT
env:
  GITHUB_PAT: ${{ secrets.WORKER_GITHUB_PAT }}
```

It runs `wrangler secret put GITHUB_PAT` **on every deploy**, from the repo secret
`WORKER_GITHUB_PAT`. That secret was deliberately skipped during go-live (see step 3
above). Pushing to main today would therefore overwrite the Worker's working
`GITHUB_PAT` with an empty value and break the one thing the probe just proved is fine —
turning two green lines red to fix one.

**Before `deploy.yml` is usable, set on `praveenv-snitch/bottomwear-dashboard`:**
`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `WORKER_GITHUB_PAT` (the same token
already working on the Worker). It also only fires on push to `main`, and the work is on
`rehaul-part2` — and `src/worker.js` is **not committed at all** (25 uncommitted
insertions), so a deploy from git today would ship the pre-gzip-fix Worker anyway.

### Why a paste can silently not take

Three causes, in the order worth checking:

1. **Save is not Deploy.** The quick editor keeps an undeployed draft. After Deploy, the
   Worker's **Deployments** list shows a new version with today's timestamp — if it does
   not, nothing shipped.
2. **The wrong Worker.** More than one can exist. The right one is whichever has
   `bottomwearallocation.snitch-offline.com` under **Settings → Domains & Routes**.
3. **Workers Builds is connected.** If the Worker is wired to a Git repo, the dashboard
   editor is not the source of truth and a build overwrites a manual paste.

Confirm either way by re-running `dev/live_diagnose.js`: line 1 flips to `current`.
