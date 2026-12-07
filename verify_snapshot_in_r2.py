"""Read-only: does R2 hold the whole snapshot, byte for byte, as it is on disk?

WHY THIS EXISTS. `snapshot_transfer.py upload` prints "uploaded <name>" per file and
that is the only evidence anyone has. A truncated or missing object does not announce
itself -- it announces itself in CI, at the download step, eight minutes into a run, as
a manifest hash mismatch. That is an expensive place to find out.

This compares what is on disk with what R2 reports, per object. It is a HEAD per file:
no bodies are transferred, so it costs nothing to run after every upload.

It does NOT re-verify the SHA-256 manifest -- that needs the bytes, and CI does it on
download by design (`load_frozen_snapshot` raises on mismatch). Sizes catch the failure
this is actually for: a PUT that silently did not finish.

    python deploy_with_creds.py verify_snapshot_in_r2.py --snapshot-dir <DIR>
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from r2_client import client_for

BUCKET = os.environ.get("R2_BUCKET_NAME", "bottomwear-allocation")
PREFIX = "snapshots"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--snapshot-dir", required=True)
    args = ap.parse_args()

    snapshot_dir = Path(args.snapshot_dir)
    manifest_path = snapshot_dir / "manifest.json"
    if not manifest_path.exists():
        print(f"FAIL: no manifest.json in {snapshot_dir} -- not a frozen snapshot.")
        return 2
    snapshot_hash = json.loads(manifest_path.read_text(encoding="utf-8"))["snapshot_hash"]

    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    key_id = os.environ.get("R2_ACCESS_KEY_ID")
    secret = os.environ.get("R2_SECRET_ACCESS_KEY")
    if not (account and key_id and secret):
        print("R2 credentials are not in the environment; run via deploy_with_creds.py.")
        return 2
    client = client_for(account, key_id, secret)

    print(f"r2://{BUCKET}/{PREFIX}/{snapshot_hash}/\n")
    print(f"{'file':<28} {'local':>14} {'in R2':>14}  verdict")
    print("-" * 76)

    bad = []
    for path in sorted(p for p in snapshot_dir.iterdir() if p.is_file()):
        local = path.stat().st_size
        key = f"{PREFIX}/{snapshot_hash}/{path.name}"
        try:
            remote, _encoding, _ctype = client.object_meta(BUCKET, key)
        except Exception as err:                                   # noqa: BLE001
            print(f"{path.name:<28} {local:>14,} {'--':>14}  MISSING ({err})")
            bad.append(path.name)
            continue
        ok = remote == local
        print(f"{path.name:<28} {local:>14,} {remote:>14,}  {'ok' if ok else 'SIZE MISMATCH'}")
        if not ok:
            bad.append(path.name)

    print()
    if bad:
        print(f"FAIL: {len(bad)} object(s) wrong in R2 -- re-run the upload: {', '.join(bad)}")
        return 1
    print("Every object is present and the right size. CI can fetch this snapshot.")
    print(f"snapshot_hash: {snapshot_hash}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
