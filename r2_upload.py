"""Uploads the dashboard's data files to Cloudflare R2 as plain JSON.

The dashboard's Worker (src/worker.js) reads plain JSON objects from R2 -- not the
"const X = {...};" wrapped format these files are written in locally. This script strips
that wrapper and PUTs each object via R2's S3-compatible API.

Two ways this runs:
  - Automated (GitHub Actions, refresh-data.yml): after server_build.py regenerates
    data.js/trousers_data.js from Snowflake, only those two files exist -- this script
    uploads just those two and skips the rest.
  - Manual (local, after re-running the allocation notebooks): run this directly from
    this folder. All four files that exist locally get uploaded, including the
    Store Health payloads. (The allocation_data_*.js files were retired in P11.)

Needs (env vars -- never hardcode these):
  CLOUDFLARE_ACCOUNT_ID
  R2_ACCESS_KEY_ID
  R2_SECRET_ACCESS_KEY
  R2_BUCKET_NAME (optional, defaults to "bottomwear-allocation")
"""

import json
import os

import boto3

HERE = os.path.dirname(os.path.abspath(__file__))

# (local filename, the JS assignment that precedes the JSON payload, R2 object key)
FILES = [
    ("data.js", "const STORE_HEALTH_DATA_DENIMS", "denims.json"),
    ("trousers_data.js", "const STORE_HEALTH_DATA_TROUSERS", "trousers.json"),
    # P11: allocation_data_denims.js / allocation_data_trousers.js are no longer
    # uploaded. Nothing reads them -- /api/data/allocation-* is retired and the two pages
    # that used them live on /v2/ now, reading per-run payloads. Uploading ~6.5 MB on
    # every Store Health refresh for data no screen opens is the whole cost this removes.
]


def _strip_js_wrapper(js_text: str, assignment_marker: str) -> str:
    """`<assignment_marker> = {...};` (optionally preceded by other lines) -> JSON text.

    Round-trips through json.loads/dumps so a malformed build fails loudly here instead
    of uploading garbage the dashboard would silently render.
    """
    idx = js_text.index(assignment_marker)
    payload = js_text[idx + len(assignment_marker):].strip()
    if payload.startswith("="):
        payload = payload[1:].strip()
    if payload.endswith(";"):
        payload = payload[:-1].strip()
    return json.dumps(json.loads(payload))


def main():
    # .strip() everywhere -- a trailing newline pasted into a GitHub secret (a common
    # clipboard artifact, e.g. copying a cell out of Excel) otherwise ends up inside the
    # SigV4 auth header and breaks every request with a cryptic "Invalid header value".
    account_id = os.environ["CLOUDFLARE_ACCOUNT_ID"].strip()
    bucket = os.environ.get("R2_BUCKET_NAME", "bottomwear-allocation").strip()

    client = boto3.client(
        "s3",
        endpoint_url=f"https://{account_id}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"].strip(),
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"].strip(),
        region_name="auto",
    )

    uploaded = 0
    for local_name, assignment_marker, r2_key in FILES:
        local_path = os.path.join(HERE, local_name)
        if not os.path.exists(local_path):
            print(f"  skip {local_name} (not present locally)")
            continue
        with open(local_path, "r", encoding="utf-8") as fh:
            js_text = fh.read()
        json_payload = _strip_js_wrapper(js_text, assignment_marker)
        client.put_object(
            Bucket=bucket,
            Key=r2_key,
            Body=json_payload.encode("utf-8"),
            ContentType="application/json",
        )
        print(f"  uploaded {local_name} -> r2://{bucket}/{r2_key} ({len(json_payload)} bytes)")
        uploaded += 1

    if uploaded == 0:
        raise SystemExit("No data files found to upload -- run server_build.py (or the "
                          "allocation notebooks) first.")


if __name__ == "__main__":
    main()
