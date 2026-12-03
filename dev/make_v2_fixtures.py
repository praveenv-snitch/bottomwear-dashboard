"""Builds the P4 development fixtures from a real published run.

The dashboard runs against these while P3 is deferred: there is no live `/api/runs/*` to
read, so the fixtures stand in for it -- same shapes, same field names, real numbers out
of a real run.

Writes TIERS 0 THROUGH 3 by default (all 14 payloads, ~544 KB on the 2026-10-07 trousers
run). `--tiers 0,1` writes the P4 landing set only. Tier 4 -- the per-branch `mapping/`
shards -- is written only with `--mapping`, because it is 123 files and 469 KB that
nothing before P6 reads.

A caveat to carry into P5: **this run's tier 3 is 196 KB, not the ~3 MB the plan budgets
for.** Trousers is the smaller category and this run allocated 1,323 options. The fixture
exercises the tier-3 code path but not its weight, so virtualisation and parse cost at
scale still need a jeans full-estate run or R2.

Deliberately UNCOMPRESSED. The payloads on disk are `.json.gz`, and a plain static file
server does not send `content-encoding: gzip` for them, so the browser would be handed
gzip bytes labelled JSON. The Worker sets that header from R2 metadata; a dev server does
not.

`runs_index.json` and `latest.json` are not written by `publish_run.py` -- P3 builds
them. Every field below is taken from the run's own `meta.json`; nothing is invented.

Usage:
    python make_v2_fixtures.py <published_dir> [--tiers 0,1,2,3] [--mapping]
"""

import argparse
import gzip
import json
import os
import shutil

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE_ROOT = os.path.join(HERE, "fixtures")

# Mirrors TIERS in public/v2/fetcher.js. Tier 0 is runs_index, which is built here rather
# than copied, so it has no entry.
TIERS = {
    1: ("meta", "summary", "stores", "store_fits", "validation"),
    2: ("unfulfilled", "colour", "flagged", "rules", "diagnosis"),
    3: ("options", "warehouses", "residual", "wms_blocked"),
}


def read_payload(published_dir, name):
    with gzip.open(os.path.join(published_dir, f"{name}.json.gz"), "rb") as fh:
        return json.load(fh)


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, separators=(",", ":"), sort_keys=True)
    return os.path.getsize(path)


def index_record(meta, payload_bytes):
    """One row of runs_index.json, per the plan's index-record spec.

    Everything here must be answerable without loading a run -- the picker and the
    comparison selector are populated from this alone on a cold page.
    """
    run = meta["run"]
    gates = meta["gates"]
    headline = None  # summary is a separate payload; headline is copied in by the caller
    return {
        "run_id": run["RUN_ID"],
        "category": run["SPEC_KEY"],
        "dashboard_key": "denims" if run["SPEC_KEY"] == "jeans" else "trousers",
        "run_date": run["RUN_DATE"],
        "as_of_ts": run["RUN_AS_OF_TS"],
        "run_status": run["RUN_STATUS"],
        "input_mode": run["INPUT_MODE"],
        "entry_point": run["ENTRY_POINT"],
        "auth_method": run["AUTH_METHOD"],
        "trigger_source": run["TRIGGER_SOURCE"],
        "snapshot_hash": run["SNAPSHOT_HASH"],
        "rule_version": run["RULE_VERSION"],
        "family_policy": run["FAMILY_POLICY"],
        "engine_git_sha": run["ENGINE_GIT_SHA"],
        "duration_seconds": round(run["DURATION_SECONDS"], 1),
        "config": json.loads(run["CONFIG_JSON"]),
        "gates": {
            "passed": gates["passed"],
            "failed": gates["failed"],
            "total": gates["total"],
            "failed_checks": gates["failed_checks"],
        },
        "headline": headline,
        "payload_bytes": payload_bytes,
        "tier": "full",
    }


def write_mapping(published_dir, run_dir):
    """Tier 4: the per-branch pick-list shards. Nothing before P6 reads these."""
    src = os.path.join(published_dir, "mapping")
    if not os.path.isdir(src):
        print("  mapping/     absent in this run, skipped")
        return 0
    dst = os.path.join(run_dir, "mapping")
    os.makedirs(dst, exist_ok=True)
    written = 0
    shards = 0
    for name in sorted(os.listdir(src)):
        # `_index.json` is written uncompressed by publish_run.py while the shards are
        # gzipped, so both spellings have to be handled -- copying only `*.json.gz`
        # silently left the drawer with no branch index to open from.
        if name.endswith(".json.gz"):
            with gzip.open(os.path.join(src, name), "rb") as fh:
                body = fh.read()
            out_name = name[:-3]
            shards += 1
        elif name.endswith(".json"):
            with open(os.path.join(src, name), "rb") as fh:
                body = fh.read()
            out_name = name
        else:
            continue
        with open(os.path.join(dst, out_name), "wb") as fh:
            fh.write(body)
        written += len(body)
    print(f"  mapping/     {written:>8,} bytes across {shards} shards + the branch index")
    return written


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("published_dir")
    ap.add_argument("--tiers", default="1,2,3",
                    help="comma-separated tiers to write (default: all of 1,2,3)")
    ap.add_argument("--mapping", action="store_true",
                    help="also write the tier-4 per-branch shards (123 files, ~469 KB)")
    args = ap.parse_args()
    published_dir = args.published_dir

    wanted = [int(t) for t in args.tiers.split(",") if t.strip()]
    unknown = [t for t in wanted if t not in TIERS]
    if unknown:
        raise SystemExit(f"unknown tier(s): {unknown}; known are {sorted(TIERS)}")

    meta = read_payload(published_dir, "meta")
    summary = read_payload(published_dir, "summary")
    run_id = meta["run"]["RUN_ID"]
    category = meta["run"]["SPEC_KEY"]

    run_dir = os.path.join(FIXTURE_ROOT, "runs", category, run_id)
    # Rebuilt from scratch, so dropping a tier actually removes its files. Leaving a
    # stale payload behind would make a tier look available that the run no longer
    # publishes -- the opposite of what this fixture set is for.
    if os.path.isdir(run_dir):
        shutil.rmtree(run_dir)

    payload_bytes = {}
    for tier in sorted(wanted):
        for name in TIERS[tier]:
            obj = meta if name == "meta" else read_payload(published_dir, name)
            size = write_json(os.path.join(run_dir, f"{name}.json"), obj)
            payload_bytes[name] = size
            print(f"  {name:<12} tier {tier}  {size:>8,} bytes")

    if args.mapping:
        write_mapping(published_dir, run_dir)

    record = index_record(meta, payload_bytes)
    record["headline"] = summary["headline"]

    write_json(
        os.path.join(FIXTURE_ROOT, "runs", category, "latest.json"),
        {"run_id": run_id, "category": category, "as_of_ts": meta["run"]["RUN_AS_OF_TS"]},
    )
    write_json(os.path.join(FIXTURE_ROOT, "runs_index.json"), {"schema": 1, "runs": [record]})

    total = sum(payload_bytes.values())
    print(f"\n  {len(payload_bytes)} payloads, tiers {sorted(wanted)}, "
          f"{total:,} bytes total -> {FIXTURE_ROOT}")
    print(f"  run {run_id} ({category}), status {meta['run']['RUN_STATUS']}")


if __name__ == "__main__":
    main()
