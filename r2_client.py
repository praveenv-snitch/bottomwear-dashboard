"""A minimal S3/SigV4 client for R2, for when boto3 is not installed.

boto3 is NOT installed in the pinned interpreter on this machine and there is no copy of it
anywhere else on it (checked 2026-12-07). Both upload scripts used to import it at module
level, so both were one `ModuleNotFoundError` away from being unrunnable at exactly the
moment someone needed to publish. R2 speaks plain S3 over HTTPS and the three calls these
scripts make are about a hundred lines, so the dependency is simply gone now.

boto3 is still preferred when it IS present -- it retries and handles sockets better -- so
`client_for()` returns whichever is available and both have the same three methods.

ONE THING MATTERS MORE THAN THE REST HERE: `content_encoding`. The `.json.gz` payloads are
stored gzipped and the Worker copies the object's stored content-encoding onto the
response, which is what tells the browser to inflate them. Lose that header at upload time
and every payload arrives as gzip bytes labelled application/json, and `JSON.parse` dies on
byte one with "Unexpected token" and a line of mojibake. That failure looks like corrupt
data and is actually a missing header, so `verify()` checks the header, not just the size.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import urllib.parse
import urllib.request

try:
    import boto3
except ImportError:
    boto3 = None


class StdlibR2:
    """put_object / head_object / object_meta, signed by hand."""

    def __init__(self, endpoint: str, access_key: str, secret_key: str):
        self.host = urllib.parse.urlparse(endpoint).netloc
        self.ak = access_key
        self.sk = secret_key

    # ------------------------------------------------------------------ signing
    @staticmethod
    def _sign(key: bytes, msg: str) -> bytes:
        return hmac.new(key, msg.encode(), hashlib.sha256).digest()

    def _canon_uri(self, bucket: str, key: str) -> str:
        # Each segment quoted separately: a slash in a key is structure, not data.
        return "/" + bucket + "/" + "/".join(
            urllib.parse.quote(part, safe="") for part in key.split("/"))

    def _request(self, method, bucket, key, body, extra_headers, query=None):
        now = dt.datetime.now(dt.timezone.utc)
        amzdate = now.strftime("%Y%m%dT%H%M%SZ")
        datestamp = now.strftime("%Y%m%d")
        payload_hash = hashlib.sha256(body or b"").hexdigest()
        canon_uri = self._canon_uri(bucket, key) if key else "/" + bucket
        canon_query = "&".join(f"{urllib.parse.quote(k, safe='-_.~')}={urllib.parse.quote(str(v), safe='-_.~')}"
                               for k, v in sorted((query or {}).items()))

        headers = {
            "host": self.host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amzdate,
        }
        headers.update({k.lower(): v for k, v in (extra_headers or {}).items() if v})

        signed = ";".join(sorted(headers))
        canon_headers = "".join(f"{k}:{headers[k]}\n" for k in sorted(headers))
        canon_req = f"{method}\n{canon_uri}\n{canon_query}\n{canon_headers}\n{signed}\n{payload_hash}"

        scope = f"{datestamp}/auto/s3/aws4_request"
        to_sign = (f"AWS4-HMAC-SHA256\n{amzdate}\n{scope}\n"
                   + hashlib.sha256(canon_req.encode()).hexdigest())
        key_bytes = self._sign(("AWS4" + self.sk).encode(), datestamp)
        for part in ("auto", "s3", "aws4_request"):
            key_bytes = self._sign(key_bytes, part)
        signature = hmac.new(key_bytes, to_sign.encode(), hashlib.sha256).hexdigest()
        headers["Authorization"] = (f"AWS4-HMAC-SHA256 Credential={self.ak}/{scope}, "
                                    f"SignedHeaders={signed}, Signature={signature}")

        req = urllib.request.Request(f"https://{self.host}{canon_uri}" + (f"?{canon_query}" if canon_query else ""),
                                     data=body if method in ("PUT", "POST") else None,
                                     headers=headers, method=method)
        return urllib.request.urlopen(req, timeout=180)

    # ------------------------------------------------------------------ the calls
    def put_object(self, Bucket, Key, Body, ContentType,          # noqa: N803
                   ContentEncoding=None, CacheControl=None):
        extra = {"content-type": ContentType}
        if ContentEncoding:
            extra["content-encoding"] = ContentEncoding
        if CacheControl:
            extra["cache-control"] = CacheControl
        with self._request("PUT", Bucket, Key, Body, extra) as response:
            return response.status

    def object_meta(self, Bucket, Key):                           # noqa: N803
        """(size, content_encoding, content_type) as R2 actually holds them."""
        with self._request("HEAD", Bucket, Key, b"", None) as response:
            return (int(response.headers.get("content-length", -1)),
                    response.headers.get("content-encoding"),
                    response.headers.get("content-type"))

    def get_range(self, Bucket, Key, first, last):                # noqa: N803
        """The bytes `first`..`last` INCLUSIVE, as stored.

        For reading an object's magic number without pulling a 3 MB payload: metadata
        says what an uploader CLAIMED, the first two bytes say what is actually there,
        and when those two disagree only the bytes are evidence.
        """
        with self._request("GET", Bucket, Key, b"",
                           {"range": f"bytes={first}-{last}"}) as response:
            return response.read()


    def list_objects(self, Bucket, Prefix, Delimiter=None):      # noqa: N803
        """Yield (key, size, last_modified_iso) or, with Delimiter, ("PREFIX", common_prefix, None)."""
        import xml.etree.ElementTree as ET
        ns = "{http://s3.amazonaws.com/doc/2006-03-01/}"
        token = None
        while True:
            q = {"list-type": "2", "prefix": Prefix, "max-keys": "1000"}
            if Delimiter:
                q["delimiter"] = Delimiter
            if token:
                q["continuation-token"] = token
            with self._request("GET", Bucket, "", b"", None, query=q) as response:
                root = ET.fromstring(response.read())
            for c in root.iter(ns + "Contents"):
                yield (c.findtext(ns + "Key"), int(c.findtext(ns + "Size") or 0), c.findtext(ns + "LastModified"))
            for c in root.iter(ns + "CommonPrefixes"):
                yield ("PREFIX", c.findtext(ns + "Prefix"), None)
            if root.findtext(ns + "IsTruncated") != "true":
                return
            token = root.findtext(ns + "NextContinuationToken")

    def delete_object(self, Bucket, Key):                         # noqa: N803
        with self._request("DELETE", Bucket, Key, b"", None) as response:
            return response.status


class Boto3R2:
    """The same three methods, over boto3, so callers need no branch of their own."""

    def __init__(self, endpoint, access_key, secret_key):
        self.client = boto3.client(
            "s3", endpoint_url=endpoint,
            aws_access_key_id=access_key, aws_secret_access_key=secret_key,
            region_name="auto")

    def put_object(self, Bucket, Key, Body, ContentType,          # noqa: N803
                   ContentEncoding=None, CacheControl=None):
        kwargs = {"Bucket": Bucket, "Key": Key, "Body": Body, "ContentType": ContentType}
        if ContentEncoding:
            kwargs["ContentEncoding"] = ContentEncoding
        if CacheControl:
            kwargs["CacheControl"] = CacheControl
        self.client.put_object(**kwargs)
        return 200

    def object_meta(self, Bucket, Key):                           # noqa: N803
        head = self.client.head_object(Bucket=Bucket, Key=Key)
        return (head["ContentLength"], head.get("ContentEncoding"),
                head.get("ContentType"))

    def get_range(self, Bucket, Key, first, last):                # noqa: N803
        obj = self.client.get_object(Bucket=Bucket, Key=Key,
                                     Range=f"bytes={first}-{last}")
        return obj["Body"].read()


def _boto_list(self, Bucket, Prefix, Delimiter=None):          # noqa: N803
    kw = {"Bucket": Bucket, "Prefix": Prefix}
    if Delimiter:
        kw["Delimiter"] = Delimiter
    for page in self.client.get_paginator("list_objects_v2").paginate(**kw):
        for c in page.get("Contents", []):
            yield (c["Key"], c["Size"], c["LastModified"].isoformat())
        for c in page.get("CommonPrefixes", []):
            yield ("PREFIX", c["Prefix"], None)


def _boto_delete(self, Bucket, Key):                              # noqa: N803
    self.client.delete_object(Bucket=Bucket, Key=Key)
    return 204


Boto3R2.list_objects = _boto_list
Boto3R2.delete_object = _boto_delete


def client_for(account_id: str, access_key: str, secret_key: str):
    endpoint = f"https://{account_id}.r2.cloudflarestorage.com"
    if boto3 is not None:
        return Boto3R2(endpoint, access_key, secret_key)
    print("boto3 not installed -- using the built-in SigV4 client.")
    return StdlibR2(endpoint, access_key, secret_key)
