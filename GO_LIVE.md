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

Expect **34 files**, `public/v2/` included.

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
