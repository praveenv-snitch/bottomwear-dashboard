"""One-off (or on-demand) R2 cleanup for the bottomwear-allocation bucket.

DRY RUN by default: lists what would go and how many bytes. --apply deletes.

    CLOUDFLARE_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \\
        python cleanup_r2.py                     # report only
        python cleanup_r2.py --only snapshots    # report only, just the 8 GB of snapshots
        python cleanup_r2.py --apply             # delete

What it removes (same rules as the Worker's hourly cron, src/worker.js runRetention):
  snapshots/                    everything -- the engine stopped writing them 2026-12-15
  runs/{cat}/{run_id}/          NOT saved and older than 3 days (by newest object)
  runs/{cat}/{run_id}/          SAVED more than 30 days ago (+ its saved record and hold)
Never removed: the runs latest.json / latest_any.json point to, site/,
saved_runs/_index.json, denims.json / trousers.json (Store Health data).
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor

from r2_client import client_for

CATEGORIES = ("jeans", "trousers")
RESERVED = {"latest", "index", "_inflight", "mapping", "exports"}
UNSAVED_TTL = dt.timedelta(days=3)
SAVED_TTL = dt.timedelta(days=30)


def _ts(value) -> dt.datetime:
    return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def _get_json(client, bucket, key):
    try:
        return json.loads(client.get_range(bucket, key, 0, 50_000_000).decode("utf-8-sig"))
    except Exception:                                    # absent or unreadable = none
        return None


def plan(client, bucket, now, only=None):
    """-> list of (reason, prefix, [keys], bytes)."""
    out = []
    snap = [(k, s) for k, s, _ in client.list_objects(bucket, "snapshots/")]
    if snap:
        out.append(("snapshot", "snapshots/", [k for k, _ in snap], sum(s for _, s in snap)))
    if only == "snapshots":
        return out
    saved_index = (_get_json(client, bucket, "saved_runs/_index.json") or {}).get("saved", [])
    for cat in CATEGORIES:
        keep = {(_get_json(client, bucket, f"runs/{cat}/{name}.json") or {}).get("run_id")
                for name in ("latest", "latest_any")}
        saved = {r["run_id"]: r for r in saved_index if r.get("category") == cat}
        for kind, pfx, _ in client.list_objects(bucket, f"runs/{cat}/", Delimiter="/"):
            if kind != "PREFIX":
                continue
            run_id = pfx[len(f"runs/{cat}/"):-1]
            if run_id in RESERVED or run_id in keep:
                continue
            objs = list(client.list_objects(bucket, pfx))
            if not objs:
                continue
            size = sum(s for _, s, _ in objs)
            keys = [k for k, _, _ in objs]
            if run_id in saved:
                at = saved[run_id].get("saved_at")
                if at and now - _ts(at) > SAVED_TTL:
                    keys += [f"saved_runs/{cat}/{run_id}.json", f"saved_runs/blocks/{cat}/{run_id}.json"]
                    out.append(("saved>30d", pfx, keys, size))
            elif now - max(_ts(m) for _, _, m in objs) > UNSAVED_TTL:
                out.append(("unsaved>3d", pfx, keys, size))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="actually delete (default: dry run)")
    ap.add_argument("--only", choices=("snapshots",), default=None)
    args = ap.parse_args(argv)
    bucket = os.environ.get("R2_BUCKET_NAME", "bottomwear-allocation").strip()
    client = client_for(os.environ["CLOUDFLARE_ACCOUNT_ID"].strip(),
                        os.environ["R2_ACCESS_KEY_ID"].strip(), os.environ["R2_SECRET_ACCESS_KEY"].strip())
    items = plan(client, bucket, dt.datetime.now(dt.timezone.utc), args.only)
    for reason, pfx, keys, size in items:
        print(f"  {reason:11s} {size / 1e6:>10.1f} MB  {len(keys):>6d} objects  {pfx}")
    total_keys = sum(len(k) for _, _, k, _ in items)
    total_bytes = sum(b for *_, b in items)
    print(f"\n{'DELETING' if args.apply else 'Would delete'}: {total_keys} objects, {total_bytes / 1e9:.2f} GB")
    if not args.apply:
        print("Dry run. Re-run with --apply to delete.")
        return 0
    with ThreadPoolExecutor(16) as pool:
        list(pool.map(lambda k: client.delete_object(bucket, k), [k for _, _, ks, _ in items for k in ks]))
    # Drop deleted runs from the saved index and each category's run index.
    gone = {p.rstrip("/").split("/")[-1] for _, p, _, _ in items if p.startswith("runs/")}
    if gone:
        idx = _get_json(client, bucket, "saved_runs/_index.json")
        if idx:
            idx["saved"] = [r for r in idx.get("saved", []) if r.get("run_id") not in gone]
            client.put_object(bucket, "saved_runs/_index.json", json.dumps(idx).encode(), "application/json")
        for cat in CATEGORIES:
            idx = _get_json(client, bucket, f"runs/{cat}/index.json")
            if idx and isinstance(idx.get("runs"), list):
                idx["runs"] = [r for r in idx["runs"] if r.get("run_id") not in gone]
                client.put_object(bucket, f"runs/{cat}/index.json", json.dumps(idx).encode(), "application/json")
    print("Done.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
