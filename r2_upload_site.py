"""Uploads the static dashboard (public/) to R2 under the "site/" prefix.

Run this after any change to anything under public/ -- src/worker.js serves the site
straight from these R2 objects, not from a wrangler assets binding, so a code change only
takes effect once this has re-run.

Walks public/ RECURSIVELY and preserves the relative path in the key, so public/v2/app.js
is served at site/v2/app.js. It was flat until the V2 rehaul added public/v2/; a flat walk
would have published nothing from that directory while reporting success, and every ES
module import on the live site would have 404ed.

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

# Nothing under public/ is secret -- it is served to every visitor by definition -- but a
# stray editor backup or OS artifact should not become a live URL.
SKIP_NAMES = {".DS_Store", "Thumbs.db"}
SKIP_SUFFIXES = (".prev", ".bak", ".orig", "~")


def walk_public():
    """Every file under public/, at any depth, in a stable order."""
    for dirpath, dirnames, filenames in os.walk(PUBLIC_DIR):
        dirnames.sort()
        dirnames[:] = [d for d in dirnames if not d.startswith((".", "__"))]
        for filename in sorted(filenames):
            if filename in SKIP_NAMES or filename.endswith(SKIP_SUFFIXES):
                continue
            yield os.path.join(dirpath, filename)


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
    for local_path in walk_public():
        # Key is the path RELATIVE to public/, with forward slashes, so public/v2/app.js
        # is served at site/v2/app.js. src/worker.js already serves nested keys -- only
        # this walk was flat, which would have silently published nothing for the v2
        # module tree and left the live site 404ing on every import.
        rel = os.path.relpath(local_path, PUBLIC_DIR).replace(os.sep, "/")
        content_type, _ = mimetypes.guess_type(local_path)
        content_type = content_type or "application/octet-stream"
        key = f"site/{rel}"
        with open(local_path, "rb") as fh:
            body = fh.read()
        client.put_object(Bucket=bucket, Key=key, Body=body, ContentType=content_type)
        print(f"  uploaded {rel} -> r2://{bucket}/{key} ({len(body)} bytes, {content_type})")
        uploaded += 1

    if uploaded == 0:
        raise SystemExit(f"No files found in {PUBLIC_DIR}")


if __name__ == "__main__":
    main()
