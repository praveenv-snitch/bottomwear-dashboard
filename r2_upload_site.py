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

import datetime as _dt
import hashlib as _hashlib
import hmac as _hmac
import mimetypes
import os
import sys
import urllib.parse as _urlparse
import urllib.request as _urlrequest

# BOTO3 IS OPTIONAL. It is not installed in the pinned interpreter on Kanishk's machine
# (checked again 2026-12-07) and there is no copy anywhere else on it, so a deploy that
# needs it is a deploy that stops to ask permission to install something. R2 speaks plain
# S3 SigV4 over HTTPS and a PUT is about forty lines, so the fallback below removes that
# dependency from the critical path entirely.
#
# boto3 is still preferred when present: it retries, it handles sockets better on a flaky
# connection, and it is the path that has been exercised the longest.
try:
    import boto3
except ImportError:
    boto3 = None


class _StdlibR2:
    """The two calls this script makes from boto3's S3 client, over urllib.

    Deliberately NOT a general S3 client. It signs one PUT at a time with the payload
    already in memory, which is exactly what uploading a static site is, and nothing else.
    """

    def __init__(self, endpoint, access_key, secret_key):
        self.host = _urlparse.urlparse(endpoint).netloc
        self.ak = access_key
        self.sk = secret_key

    @staticmethod
    def _sign(key, msg):
        return _hmac.new(key, msg.encode(), _hashlib.sha256).digest()

    def put_object(self, Bucket, Key, Body, ContentType):   # noqa: N803 -- boto3's names
        now = _dt.datetime.now(_dt.timezone.utc)
        amzdate = now.strftime("%Y%m%dT%H%M%SZ")
        datestamp = now.strftime("%Y%m%d")
        payload_hash = _hashlib.sha256(Body).hexdigest()

        # Each path segment is quoted separately: a key may contain a slash and those
        # slashes are structure, not data.
        canon_uri = "/" + Bucket + "/" + "/".join(
            _urlparse.quote(part, safe="") for part in Key.split("/"))

        headers = {
            "host": self.host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amzdate,
            "content-type": ContentType,
        }
        signed = ";".join(sorted(headers))
        canon_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
        canon_req = f"PUT\n{canon_uri}\n\n{canon_headers}\n{signed}\n{payload_hash}"

        scope = f"{datestamp}/auto/s3/aws4_request"
        to_sign = ("AWS4-HMAC-SHA256\n" + amzdate + "\n" + scope + "\n"
                   + _hashlib.sha256(canon_req.encode()).hexdigest())
        key = self._sign(("AWS4" + self.sk).encode(), datestamp)
        for part in ("auto", "s3", "aws4_request"):
            key = self._sign(key, part)
        signature = _hmac.new(key, to_sign.encode(), _hashlib.sha256).hexdigest()

        headers["Authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self.ak}/{scope}, "
            f"SignedHeaders={signed}, Signature={signature}")

        req = _urlrequest.Request(f"https://{self.host}{canon_uri}", data=Body,
                                  headers=headers, method="PUT")
        with _urlrequest.urlopen(req, timeout=120) as response:
            return response.status

    def object_size(self, Bucket, Key):   # noqa: N803 -- boto3's names
        """Bytes R2 actually holds at this key. Raises if it holds nothing."""
        now = _dt.datetime.now(_dt.timezone.utc)
        amzdate = now.strftime("%Y%m%dT%H%M%SZ")
        datestamp = now.strftime("%Y%m%d")
        empty = _hashlib.sha256(b"").hexdigest()

        canon_uri = "/" + Bucket + "/" + "/".join(
            _urlparse.quote(part, safe="") for part in Key.split("/"))
        headers = {"host": self.host, "x-amz-content-sha256": empty, "x-amz-date": amzdate}
        signed = ";".join(sorted(headers))
        canon_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
        canon_req = f"HEAD\n{canon_uri}\n\n{canon_headers}\n{signed}\n{empty}"

        scope = f"{datestamp}/auto/s3/aws4_request"
        to_sign = ("AWS4-HMAC-SHA256\n" + amzdate + "\n" + scope + "\n"
                   + _hashlib.sha256(canon_req.encode()).hexdigest())
        key = self._sign(("AWS4" + self.sk).encode(), datestamp)
        for part in ("auto", "s3", "aws4_request"):
            key = self._sign(key, part)
        signature = _hmac.new(key, to_sign.encode(), _hashlib.sha256).hexdigest()
        headers["Authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self.ak}/{scope}, "
            f"SignedHeaders={signed}, Signature={signature}")

        req = _urlrequest.Request(f"https://{self.host}{canon_uri}",
                                  headers=headers, method="HEAD")
        with _urlrequest.urlopen(req, timeout=60) as response:
            return int(response.headers.get("content-length", -1))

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

    endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    access_key = os.environ["R2_ACCESS_KEY_ID"].strip()
    secret_key = os.environ["R2_SECRET_ACCESS_KEY"].strip()

    if boto3 is not None:
        client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
        )
    else:
        print("boto3 not installed -- using the built-in SigV4 uploader.")
        client = _StdlibR2(endpoint, access_key, secret_key)

    # --dry-run was ADVERTISED and never implemented (deploy_with_creds.py's docstring
    # offers `r2_upload_site.py --dry-run` as the safe preview). argv was not read at all,
    # so the flag was silently ignored and the "preview" published the site. A documented
    # safe flag that quietly performs the unsafe action is worse than no flag at all.
    dry_run = "--dry-run" in sys.argv[1:]
    if dry_run:
        print("DRY RUN -- nothing is uploaded.")
        print()

    uploaded = 0
    keys = []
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
        if dry_run:
            print(f"  would upload {rel} -> r2://{bucket}/{key} "
                  f"({len(body)} bytes, {content_type})")
            uploaded += 1
            continue
        client.put_object(Bucket=bucket, Key=key, Body=body, ContentType=content_type)
        print(f"  uploaded {rel} -> r2://{bucket}/{key} ({len(body)} bytes, {content_type})")
        keys.append((key, local_path))
        uploaded += 1

    if uploaded == 0:
        raise SystemExit(f"No files found in {PUBLIC_DIR}")
    if dry_run:
        print()
        print(f"{uploaded} file(s) would be uploaded. Nothing was written.")
        return

    # READ BACK EVERYTHING THAT WAS JUST WRITTEN. Every PUT above returned 2xx, but "the
    # request succeeded" and "the bytes are there" are different claims, and the gap
    # between them is a live site serving a truncated module with no error anywhere.
    #
    # This used to check a fixed four -- the entry documents, the stylesheet, the boot
    # script -- reasoning that everything else fails loudly on its own. It does not. A
    # deploy exists to ship the files that CHANGED, and that fixed list is made of the
    # files least likely to have changed: on 2026-12-07 the only changed file was
    # v2/tabs/config.js, and it was precisely the one not verified. A HEAD is cheap; a
    # tab that silently keeps the previous behaviour is not.
    print()
    bad = 0
    for key, local in keys:
        expected = os.path.getsize(local)
        try:
            if hasattr(client, "object_size"):
                actual = client.object_size(bucket, key)
            else:
                actual = client.head_object(Bucket=bucket, Key=key)["ContentLength"]
        except Exception as exc:                                       # noqa: BLE001
            print(f"  VERIFY {key}: could not read back -- {type(exc).__name__}")
            bad += 1
            continue
        ok = actual == expected
        bad += 0 if ok else 1
        print(f"  verify {key}: {actual:,} bytes  "
              f"{'MATCH' if ok else f'MISMATCH (local {expected:,})'}")
    if bad:
        raise SystemExit(f"{bad} of {len(keys)} object(s) did not verify -- "
                         f"DO NOT deploy the Worker yet.")
    print(f"\n{uploaded} files uploaded and verified.")


if __name__ == "__main__":
    main()
