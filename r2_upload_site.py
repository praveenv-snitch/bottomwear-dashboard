"""Uploads the static dashboard (public/) to R2 under the "site/" prefix.

Run this after any change to public/index.html, styles.css, script.js,
allocation_script.js, eligible_stores.js, or data-loader.js -- src/worker.js serves the
site straight from these R2 objects, not from a wrangler assets binding, so a code change
only takes effect once this has re-run.

Needs (env vars -- never hardcode these):
  CLOUDFLARE_ACCOUNT_ID
  R2_ACCESS_KEY_ID
  R2_SECRET_ACCESS_KEY
  R2_BUCKET_NAME (optional, defaults to "bottomwear-allocation")
"""

import mimetypes
import os

import boto3

HERE = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(HERE, "public")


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
    for filename in sorted(os.listdir(PUBLIC_DIR)):
        local_path = os.path.join(PUBLIC_DIR, filename)
        if not os.path.isfile(local_path):
            continue
        content_type, _ = mimetypes.guess_type(filename)
        content_type = content_type or "application/octet-stream"
        key = f"site/{filename}"
        with open(local_path, "rb") as fh:
            body = fh.read()
        client.put_object(Bucket=bucket, Key=key, Body=body, ContentType=content_type)
        print(f"  uploaded {filename} -> r2://{bucket}/{key} ({len(body)} bytes, {content_type})")
        uploaded += 1

    if uploaded == 0:
        raise SystemExit(f"No files found in {PUBLIC_DIR}")


if __name__ == "__main__":
    main()
