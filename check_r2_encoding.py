"""Read-only: what content-encoding does R2 actually hold for each object?

WHY THIS EXISTS. The Trends tab failed live with `Unexpected token ''` -- gzip bytes
reaching JSON.parse. There are exactly two ways that happens, and they need different
fixes, so guessing between them is wasted deploys:

  A. The Worker passes the gzip through under a header the Cloudflare edge drops.
     Fixed in src/worker.js by inflating in the Worker (DecompressionStream). Needs a
     Cloudflare paste.
  B. The object in R2 is gzipped but carries NO `content-encoding` metadata. Then the
     Worker has nothing to inflate on, serves the raw bytes as JSON, and the paste
     changes nothing. Needs a re-upload, not a paste.

This script answers which. It HEADs the objects the dashboard actually fetches and
prints what R2 says, plus the first two bytes of the body for the ones that matter --
`1f 8b` IS gzip, whatever the metadata claims.

Read-only: HEAD and a 2-byte ranged GET. It writes nothing.

Run it through deploy_with_creds.py, which supplies the R2 keys:
    python deploy_with_creds.py check_r2_encoding.py
"""

import os
import sys

from r2_client import client_for

BUCKET = os.environ.get("R2_BUCKET_NAME", "bottomwear-allocation")

# The keys handleTrends builds, plus one run payload and one site file as controls.
# `meta` is stored UNGZIPPED by design -- it is the only one that should say None.
KEYS = [
    "trends/meta.json",
    "trends/company.json.gz",
    "trends/insights.json.gz",
    "trends/panels.json.gz",
    "trends/funnel.json.gz",
    "runs_index.json",
    "site/v2/app.js",
]


def gzip_magic(client, key):
    """True when the body really starts `1f 8b`, whatever the metadata says."""
    try:
        head = client.get_range(BUCKET, key, 0, 1)
    except Exception as err:                                   # noqa: BLE001
        return f"unreadable ({err})"
    return head[:2] == b"\x1f\x8b"


def main() -> int:
    account = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    key_id = os.environ.get("R2_ACCESS_KEY_ID")
    secret = os.environ.get("R2_SECRET_ACCESS_KEY")
    if not (account and key_id and secret):
        print("R2 credentials are not in the environment; run via deploy_with_creds.py.")
        return 2

    client = client_for(account, key_id, secret)
    print(f"bucket {BUCKET}\n")
    print(f"{'key':<34} {'size':>10}  {'content-encoding':<18} {'gzip bytes?'}")
    print("-" * 80)

    verdict_mismatch = []
    for key in KEYS:
        try:
            size, encoding, _ctype = client.object_meta(BUCKET, key)
        except Exception as err:                               # noqa: BLE001
            print(f"{key:<34} {'--':>10}  MISSING / {err}")
            continue
        magic = gzip_magic(client, key)
        print(f"{key:<34} {size:>10,}  {str(encoding):<18} {magic}")
        # The failure mode: real gzip on the wire, nothing in the metadata to say so.
        if magic is True and not encoding:
            verdict_mismatch.append(key)

    print()
    if verdict_mismatch:
        print("CAUSE B. These are gzip but carry no content-encoding, so the Worker")
        print("cannot know to inflate them. Re-upload; a Worker paste will not help:")
        for key in verdict_mismatch:
            print(f"  {key}")
        return 1
    print("Metadata and bytes agree on every object checked.")
    print("So R2 is not the cause: if Trends still fails live, the Worker running at")
    print("the edge is not the one in src/worker.js (CAUSE A -- check the paste and")
    print("that Deploy was pressed, not just Save).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
