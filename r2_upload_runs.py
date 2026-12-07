"""Publish the backfilled run payloads to R2.

`dev/runs-local/` is already in R2's key shape -- `runs_index.json` beside `runs/<category>/
<run-id>/<payload>.json.gz` -- because that is what P3's backfill wrote. So this is a
straight copy of that tree to the bucket root, not a transformation.

WHY IT EXISTS AT ALL. P3 backfilled 21 runs locally and nothing ever uploaded them, so the
live dashboard answered "No published run in this category yet" on every tab that reads a
run: Allocation Run, Fulfilment Diagnostics, Warehouse Dispatch and Run Configuration. The
site code and the Worker were both fine. The data was simply never published.

CONTENT-ENCODING IS NOT OPTIONAL on the `.json.gz` objects -- see r2_client.py. The Worker
inflates them itself now, and it decides to by reading the encoding R2 stored.

`latest.json` is the one object that must never be cached: it is how a client discovers the
newest run id, and every URL after that is immutable. It is uploaded with no-store.

Usage, through the credential launcher so no keys land in your shell history:

    python deploy_with_creds.py r2_upload_runs.py --dry-run
    python deploy_with_creds.py r2_upload_runs.py
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCAL = HERE / "dev" / "runs-local"

sys.path.insert(0, str(HERE))
from r2_client import client_for                                   # noqa: E402


def planned() -> list[tuple[Path, str]]:
    """Every (local file, R2 key). The key IS the path relative to runs-local/."""
    out: list[tuple[Path, str]] = []
    for path in sorted(LOCAL.rglob("*")):
        if not path.is_file():
            continue
        out.append((path, path.relative_to(LOCAL).as_posix()))
    return out


def main() -> int:
    dry = "--dry-run" in sys.argv
    if not LOCAL.is_dir():
        print(f"{LOCAL} does not exist -- nothing to publish.")
        return 1

    files = planned()
    if not files:
        print(f"no files under {LOCAL}")
        return 1

    total = sum(p.stat().st_size for p, _ in files)
    runs = len({k.split("/")[2] for _, k in files
                if k.startswith("runs/") and len(k.split("/")) > 2})
    print(f"{len(files):,} objects, {total / 1024 / 1024:.1f} MB, {runs} run(s)")
    for _, key in files[:4]:
        print(f"  {key}")
    print(f"  ... and {len(files) - 4:,} more")

    if dry:
        print("\nDRY RUN -- nothing uploaded.")
        return 0

    missing = [v for v in ("CLOUDFLARE_ACCOUNT_ID", "R2_ACCESS_KEY_ID",
                           "R2_SECRET_ACCESS_KEY") if not os.environ.get(v)]
    if missing:
        print(f"\nmissing environment variables: {missing}")
        print("Run this through deploy_with_creds.py. Nothing uploaded.")
        return 2

    bucket = os.environ.get("R2_BUCKET_NAME", "bottomwear-allocation").strip()
    client = client_for(os.environ["CLOUDFLARE_ACCOUNT_ID"].strip(),
                        os.environ["R2_ACCESS_KEY_ID"].strip(),
                        os.environ["R2_SECRET_ACCESS_KEY"].strip())

    print()
    for i, (path, key) in enumerate(files, 1):
        body = path.read_bytes()
        client.put_object(
            Bucket=bucket, Key=key, Body=body,
            ContentType="application/json",
            ContentEncoding="gzip" if key.endswith(".gz") else None,
            # A run id is in its own URL and its payloads never change, so they cache
            # forever. latest.json and the index are how you FIND a run, so they must not.
            CacheControl=("no-store" if key.endswith("latest.json")
                          else "no-cache" if key == "runs_index.json"
                          else "public, max-age=31536000, immutable"),
        )
        if i % 200 == 0 or i == len(files):
            print(f"  {i:,}/{len(files):,}")

    # Read back the three that decide whether the tabs find anything at all: the index,
    # one latest pointer, and one real payload behind it.
    print()
    sample = [k for _, k in files if k == "runs_index.json"]
    sample += [k for _, k in files if k.endswith("/latest.json")][:1]
    sample += [k for _, k in files if k.endswith("summary.json.gz")][:1]
    sizes = {k: p.stat().st_size for p, k in files}
    bad = 0
    for key in sample:
        try:
            size, encoding, _ = client.object_meta(bucket, key)
        except Exception as exc:                                   # noqa: BLE001
            print(f"  VERIFY {key}: could not read back -- {type(exc).__name__}")
            bad += 1
            continue
        problems = []
        if size != sizes[key]:
            problems.append(f"size {size:,} != local {sizes[key]:,}")
        if key.endswith(".gz") and (encoding or "").lower() != "gzip":
            problems.append(f"content-encoding is {encoding!r}, must be 'gzip'")
        if problems:
            bad += 1
            print(f"  VERIFY {key}: " + "; ".join(problems))
        else:
            print(f"  verify {key}: {size:,} bytes, encoding {encoding or 'none'}  OK")

    if bad:
        print(f"\n{bad} object(s) did not verify.")
        return 1
    print(f"\n{len(files):,} objects published; {len(sample)} verified.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
