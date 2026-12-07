"""Run the whole dashboard locally, at the same URLs Cloudflare serves.

WHY THIS EXISTS: `src/worker.js` is the only thing that knows how to turn a request into
an R2 key. Without it, a plain static server gives you the HTML but every `/api/...`
call 404s, so the V2 shell boots to an empty run picker. This stands in for the Worker,
reading the same shapes off disk.

URLs match production exactly, so what you see here is what deploys:

    http://127.0.0.1:8791/           the legacy page  (Store Health)
    http://127.0.0.1:8791/v2/        the V2 shell     (Allocation Run, Dispatch, Diagnostics)
    http://127.0.0.1:8791/dev/dev.html   the component bench (fixtures, dev only)

WHAT IT SERVES

  public/            as the web root, so /v2/ and / resolve exactly as the Worker does
  /api/runs/*        and /api/run/*   from dev/fixtures/   (the published run)
  /api/data/*        from the local data.js / trousers_data.js / allocation_data_*.js,
                     unwrapped from their `const X = {...}` assignment into plain JSON

WHAT IT IS NOT: a Worker. There is no caching, no etag, no gzip, no GitHub dispatch.
Those are verified after deploy. This is for looking at screens.

Caching is OFF. `python -m http.server` sends Last-Modified and browsers then serve ES
modules from memory without revalidating, so an edited module appears not to have
changed -- that cost a debugging round trip on 2026-10-23.

Usage:  python dev/serve.py [port] [--runs DIR]    (from "Bottomwear dashboard/")

  --runs DIR  read run payloads from a tree written by promote_run.py --dry-run,
              instead of dev/fixtures. Lets you look at exactly what would be
              uploaded to R2 before uploading it.
"""

import gzip
import json
import os
import re
import time
from datetime import datetime
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
PUBLIC = os.path.join(REPO, "public")
FIXTURES = os.path.join(HERE, "fixtures")
# Where run payloads are read from.
#
# Prefers dev/runs-local, a real R2-shaped tree written by promote_run.py --dry-run: it
# holds whole runs with proper indexes, so the picker and run-vs-run comparison work.
# Falls back to dev/fixtures, the single-run P4 stopgap. --runs overrides both, which is
# how you preview any other promoted tree before uploading it.
RUNS_LOCAL = os.path.join(HERE, "runs-local")
RUNS_ROOT = RUNS_LOCAL if os.path.isdir(RUNS_LOCAL) else FIXTURES

# The saved-orders store (2026-12-02). The Worker keeps these in R2 under `saved_runs/`;
# here they are files under dev/saved-runs/, which is git-ignored. It is a REAL store,
# not a mock: saving twice really does 409, and deleting the folder really does reset it,
# which is what makes the button checkable before any deploy.
SAVED_ROOT = os.path.join(HERE, "saved-runs")

# The Worker's DATA_KEYS, pointed at the local files server_build.py produces instead of
# at R2. These are git-ignored and may be absent; the route says so rather than 500ing.
DATA_FILES = {
    "denims": "data.js",
    "trousers": "trousers_data.js",
    "allocation-denims": "allocation_data_denims.js",
    "allocation-trousers": "allocation_data_trousers.js",
}

# The daily trends payloads, written by BOTTOMWEAR/daily_trends/build_trends_payloads.py.
# They live outside this repo because they are built from the ledgers, not from a run --
# the dashboard consumes them, it does not produce them. Override with --trends DIR.
TRENDS_ROOT = os.path.abspath(os.path.join(
    REPO, "..", "..", "daily_trends", "outputs", "payloads"))
TREND_SCOPES = {"meta", "company", "cluster", "store", "insights", "panels",
                "funnel"}
TREND_SHARDED = {"cluster", "store"}

RUN_ID = r"[A-Za-z0-9_.-]{1,80}"
CATEGORY = r"(jeans|trousers)"

ROUTES = [
    ("runs_index", re.compile(r"^/api/runs/index$")),
    ("latest", re.compile(rf"^/api/runs/{CATEGORY}/latest$")),
    ("mapping", re.compile(rf"^/api/run/{CATEGORY}/({RUN_ID})/mapping$")),
    ("payload", re.compile(rf"^/api/run/{CATEGORY}/({RUN_ID})/([a-z_]{{1,24}})$")),
    ("data", re.compile(r"^/api/data/([a-z-]+)$")),
    ("trends", re.compile(r"^/api/trends/([a-z_]{1,16})(?:/([A-Za-z0-9_.-]{1,64}))?$")),
]


def read_json_file(path):
    """Bytes of a payload, gunzipping a `.json.gz` on the way out.

    `dev/fixtures/` holds plain JSON; a tree written by `promote_run.py --dry-run` holds
    the gzipped objects exactly as they would land in R2. Handling both means the same
    server can preview either, so you can look at what WOULD be uploaded before
    uploading it. The real Worker passes the gzip through with a content-encoding
    header instead; that is a transport difference, not a data one.
    """
    if str(path).endswith(".gz"):
        with gzip.open(path, "rb") as fh:
            return fh.read()
    with open(path, "rb") as fh:
        return fh.read()


def resolve_payload(*parts):
    """A payload path, accepting either spelling."""
    plain = os.path.join(*parts)
    if os.path.exists(plain):
        return plain
    return plain + ".gz" if os.path.exists(plain + ".gz") else plain


ASSIGNMENT = re.compile(r"=\s*\{")


def unwrap_assignment(path):
    """`... = { ... };` -> the JSON object inside.

    server_build.py writes these as JavaScript because the legacy page loads them with a
    <script> tag; the Worker serves the R2 copies as plain JSON. Unwrapping here keeps
    one source of truth on disk instead of asking anyone to maintain a second copy.

    The LAST assignment, not the first `{`. allocation_data_denims.js opens with
    `window.ALLOCATION_DATA = window.ALLOCATION_DATA || {};` before the real one, so
    taking the first brace yields `{}` followed by the rest of the file -- invalid JSON
    two characters in.
    """
    text = open(path, "r", encoding="utf-8").read()
    matches = list(ASSIGNMENT.finditer(text))
    if not matches:
        raise ValueError(f"{os.path.basename(path)} is not an assignment of an object")
    start = matches[-1].end() - 1
    end = text.rindex("}")
    return text[start:end + 1].encode("utf-8")


# ---------------------------------------------------------------- dispatch mock
#
# The real /api/trigger-run reaches GitHub and needs a PAT, an engine repo and a workflow
# on main -- none of which exist locally. Without a stand-in, the Run button cannot be
# exercised at all until every one of those is in place, which is how a button ships
# having never been clicked.
#
# So this fakes ONLY the transport. It runs the same phase ladder run_progress.py writes,
# at the same shape, so the panel is driven by the real contract rather than a bespoke
# one. It is dev-only: the Worker is the thing that ships.
#
# Drive the outcomes with ?mock= on the dispatch:  ok | invalid | inflight | retry | fail
# and the run's ending with ?end=  done | failed | rejected | blocked

DISPATCH_PHASES = ["validating", "fetching_snapshot", "engine", "gates", "publishing"]
MOCK_STATE = {"token": None, "category": None, "started": 0.0, "end": "done",
              # Sticky, set by GET /api/_mock?mode=&end=. The dashboard POSTs a plain
              # /api/trigger-run with no query, and the Runner binds fetch at
              # construction, so a query param on the POST is not something the UI can
              # carry -- the outcome has to be selectable from outside it.
              "mode": "ok"}
MOCK_PHASE_SECONDS = 2.0


def mock_dispatch(body, query):
    mode = (query.get("mock") or [MOCK_STATE["mode"]])[0]
    if mode == "invalid":
        return 400, {"error": "invalid_request",
                     "errors": ["exclude.branch_code: bad value 99999",
                                "priority_method must be one of FIT_NEED, TOTAL_NEED, MTD_TARGET"]}
    if mode == "inflight":
        return 409, {"error": "run_in_flight",
                     "html_url": "https://github.com/Kanishk-snitch/bottomwear-engine/actions/runs/1",
                     "display_title": "alloc JEANS - tok-already-going"}
    if mode == "retry":
        return 503, {"error": "in_flight_check_failed",
                     "detail": "could not reach the GitHub API to check for a running "
                               "allocation; not dispatching. Try again."}
    if mode == "fail":
        return 502, {"error": "dispatch_failed", "status": 404}

    MOCK_STATE["token"] = f"mock-{int(time.time())}"
    MOCK_STATE["category"] = str(body.get("category") or "jeans")
    MOCK_STATE["started"] = time.time()
    MOCK_STATE["end"] = (query.get("end") or [MOCK_STATE["end"]])[0]
    return 202, {"client_run_token": MOCK_STATE["token"], "category": MOCK_STATE["category"]}


def mock_progress(token):
    """The same JSON run_progress.py writes, walked one phase every MOCK_PHASE_SECONDS."""
    if not token or token != MOCK_STATE["token"]:
        return None
    elapsed = time.time() - MOCK_STATE["started"]
    step = int(elapsed // MOCK_PHASE_SECONDS)
    payload = {"client_run_token": token, "phase_order": DISPATCH_PHASES,
               "updated_at": datetime.now().isoformat()}
    if step < len(DISPATCH_PHASES):
        payload["phase"] = DISPATCH_PHASES[step]
        payload["status"] = "running"
        return payload

    ending = MOCK_STATE["end"]
    if ending == "rejected":
        payload.update({"phase": "rejected", "status": "rejected", "reasons": [
            "exclude.branch_code: 1 code(s) are not in the store universe: 99999",
            "run_day 2099-01-01 is in the future (today is 2026-11-23 IST)"]})
    elif ending == "failed":
        payload.update({"phase": "failed", "status": "failed",
                        "detail": "the workflow failed; the log is the authority",
                        "log_url": "https://github.com/Kanishk-snitch/bottomwear-engine/actions/runs/2"})
    elif ending == "blocked":
        payload.update({"phase": "done", "status": "done", "run_status": "BLOCKED_BY_VALIDATION",
                        "run_id": "BWV2-20261123-120000-mockblkd",
                        "log_url": "https://github.com/Kanishk-snitch/bottomwear-engine/actions/runs/3"})
    else:
        payload.update({"phase": "done", "status": "done", "run_status": "PASS",
                        "run_id": "BWV2-20261123-120000-mockpass",
                        "log_url": "https://github.com/Kanishk-snitch/bottomwear-engine/actions/runs/4"})
    return payload


# ---------------------------------------------------------------- saved runs
#
# The same contract src/worker.js serves, against the filesystem instead of R2:
#
#   POST /api/saved-runs              201 the record | 409 already | 404 not published
#   GET  /api/saved-runs              the index, newest first
#   GET  /api/saved-runs/{cat}/{run}  one record | 404
#
# Mirrored rather than mocked, including the 404-on-unpublished guard, because the whole
# reason the button exists is the phase that comes after it -- and a dev store that
# accepts anything would let a record pointing at nothing look fine here and fail there.

SAVED_STAGE = "SAVED"
SAVED_RUN_ID = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
RESERVED_RUN_IDS = {"latest", "index", "_inflight", "mapping", "exports"}


def saved_path(category, run_id):
    return os.path.join(SAVED_ROOT, category, f"{run_id}.json")


def saved_index_path():
    return os.path.join(SAVED_ROOT, "_index.json")


def read_saved_json(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def run_is_published(category, run_id):
    """The Worker heads runs/{cat}/{run}/meta.json.gz; here either spelling will do."""
    base = os.path.join(RUNS_ROOT, "runs", category, run_id, "meta.json")
    return os.path.exists(base) or os.path.exists(base + ".gz")


def save_run(body):
    errors = []
    category = str(body.get("category") or "").lower()
    if category not in ("jeans", "trousers"):
        errors.append("category must be jeans or trousers")
    run_id = str(body.get("run_id") or "")
    if not run_id:
        errors.append("run_id is required")
    elif not SAVED_RUN_ID.match(run_id):
        errors.append("run_id has characters that are not allowed")
    elif run_id in RESERVED_RUN_IDS:
        errors.append(f"run_id {run_id} is reserved, not a run")
    if len(str(body.get("label") or "")) > 120:
        errors.append("label must be 120 characters or fewer")
    if len(str(body.get("note") or "")) > 500:
        errors.append("note must be 500 characters or fewer")
    if errors:
        return 400, {"error": "invalid", "errors": errors}

    if not run_is_published(category, run_id):
        return 404, {"error": "not_published", "category": category, "run_id": run_id}

    path = saved_path(category, run_id)
    existing = read_saved_json(path)
    if existing is not None:
        return 409, {"error": "already_saved", "record": existing}

    saved_at = datetime.utcnow().replace(microsecond=0).isoformat() + "Z"
    record = {
        "category": category,
        "run_id": run_id,
        "saved_at": saved_at,
        "stage": SAVED_STAGE,
        "stage_history": [{"stage": SAVED_STAGE, "at": saved_at}],
        "label": str(body.get("label") or "").strip()[:120],
        "note": str(body.get("note") or "").strip()[:500],
        "headline": body.get("headline"),
        "run_status": body.get("run_status"),
        "as_of_ts": body.get("as_of_ts"),
    }
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(record, fh, indent=1)

    index = read_saved_json(saved_index_path()) or {"saved": []}
    rows = [r for r in index.get("saved", [])
            if not (r.get("category") == category and r.get("run_id") == run_id)]
    rows.insert(0, {k: record[k] for k in
                    ("category", "run_id", "saved_at", "stage", "label",
                     "run_status", "as_of_ts", "headline")})
    with open(saved_index_path(), "w", encoding="utf-8") as fh:
        json.dump({"saved": rows[:500]}, fh, indent=1)
    return 201, {"record": record}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=PUBLIC, **kwargs)

    # ---------------------------------------------------------------- routing

    def do_POST(self):
        """Dev stand-ins for the Worker's two POST routes."""
        parsed = urlparse(self.path)
        if parsed.path not in ("/api/trigger-run", "/api/saved-runs"):
            return self.send_json({"error": "not_found", "path": parsed.path}, 404)
        length = int(self.headers.get("content-length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self.send_json({"error": "bad_json"}, 400)
        if parsed.path == "/api/saved-runs":
            status, payload = save_run(body)
            return self.send_json(payload, status)
        status, payload = mock_dispatch(body, parse_qs(parsed.query))
        return self.send_json(payload, status)

    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        # The two polling routes answer from the dispatch mock, not from a file: there is
        # no R2 and no GitHub here, and the progress panel must still be drivable.
        if parsed.path == "/api/_mock":
            MOCK_STATE["mode"] = (query.get("mode") or [MOCK_STATE["mode"]])[0]
            MOCK_STATE["end"] = (query.get("end") or [MOCK_STATE["end"]])[0]
            return self.send_json({"mode": MOCK_STATE["mode"], "end": MOCK_STATE["end"]})
        if parsed.path == "/api/run-progress":
            payload = mock_progress((query.get("token") or [None])[0])
            if payload is None:
                return self.send_json({"phase": None}, 404)
            return self.send_json(payload)
        if parsed.path == "/api/saved-runs":
            index = read_saved_json(saved_index_path()) or {"saved": []}
            return self.send_json({"saved": index.get("saved", [])})
        saved_one = re.match(rf"^/api/saved-runs/(jeans|trousers)/({RUN_ID})$", parsed.path)
        if saved_one:
            # 200 with saved:false, not a 404 -- "is this saved?" is a question, and the
            # config tab asks it on every load. See handleSavedRunGet in worker.js.
            record = read_saved_json(saved_path(saved_one.group(1), saved_one.group(2)))
            return self.send_json({"saved": record is not None, "record": record})
        if parsed.path == "/api/run-status":
            # The GitHub fallback. The mock always has an in-flight record, so the UI
            # only reaches this when polling a token the mock has forgotten.
            return self.send_json({"status": None})

        for name, pattern in ROUTES:
            match = pattern.match(parsed.path)
            if match:
                return self.serve_api(name, match, parse_qs(parsed.query))
        # /dev/* lives outside the web root on purpose: it is never published to R2, so
        # it must not be reachable by the same path mapping as the site.
        #
        # /public/* is served too, because dev/dev.html imports the real modules as
        # ../public/v2/app.js -- it deliberately exercises the shipping code rather than
        # a copy. Those URLs exist only here; the deployed site has no /public prefix.
        if parsed.path.startswith("/dev/") or parsed.path.startswith("/public/"):
            relative = parsed.path.lstrip("/").split("?")[0]
            if ".." in relative:
                return self.send_json({"error": "not_found"}, 404)
            return self.serve_file(os.path.join(REPO, relative))

        # THE SAME REWRITE handleSiteRequest DOES, so "/" is the v2 shell here too and the
        # legacy page keeps its own address for the Store Health frame to load. Mirrored
        # rather than shared because this file is a stand-in for the Worker, not an import
        # of it -- if the two drift, local stops predicting production, which is the one
        # job this server has. The query string is dropped on purpose: embed=1 is read by
        # the browser from location.search, never by the server.
        if parsed.path in ("/", "/index.html"):
            self.path = "/v2/index.html"
        elif parsed.path == "/legacy.html":
            self.path = "/index.html"
        return super().do_GET()

    def serve_api(self, name, match, query):
        try:
            path = self.resolve_api(name, match, query)
        except KeyError as exc:
            return self.send_json({"error": "unknown_key", "detail": str(exc)}, 404)
        if path is None or not os.path.exists(path):
            hint = ""
            if name == "data":
                hint = ("This file is produced by server_build.py and is git-ignored. "
                        "Store Health needs it; the V2 shell does not.")
            elif name in ("runs_index", "latest", "payload", "mapping"):
                hint = ("No published run in dev/fixtures. Run "
                        "dev/make_v2_fixtures.py <published_dir> --mapping")
            return self.send_json({"error": "not_found", "path": path, "hint": hint}, 404)
        body = unwrap_assignment(path) if name == "data" else read_json_file(path)
        return self.send_json_bytes(body)

    def resolve_api(self, name, match, query):
        if name == "runs_index":
            return os.path.join(RUNS_ROOT, "runs_index.json")
        if name == "latest":
            return resolve_payload(RUNS_ROOT, "runs", match.group(1), "latest.json")
        if name == "mapping":
            category, run = match.group(1), match.group(2)
            branch = (query.get("branch") or [None])[0]
            # No branch param means the index -- the Worker's own contract, and in
            # dev/fixtures the index is the one file there that is not gzipped.
            leaf = "_index.json" if branch is None else f"{branch}.json"
            if branch is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,20}", branch):
                raise KeyError(f"bad branch {branch!r}")
            return resolve_payload(RUNS_ROOT, "runs", category, run, "mapping", leaf)
        if name == "payload":
            category, run, payload = match.group(1), match.group(2), match.group(3)
            return resolve_payload(RUNS_ROOT, "runs", category, run, f"{payload}.json")
        if name == "data":
            key = match.group(1)
            if key not in DATA_FILES:
                raise KeyError(key)
            return os.path.join(REPO, DATA_FILES[key])
        if name == "trends":
            scope, shard = match.group(1), match.group(2)
            if scope not in TREND_SCOPES:
                raise KeyError(scope)
            if (scope in TREND_SHARDED) != bool(shard):
                raise KeyError(f"{scope} shard mismatch")
            if shard is not None and not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", shard):
                raise KeyError(f"bad shard {shard!r}")
            leaf = f"{shard}.json.gz" if shard else (
                "meta.json" if scope == "meta" else f"{scope}.json.gz")
            parts = [TRENDS_ROOT, f"trends_{scope}", leaf] if shard else [
                TRENDS_ROOT, f"trends_{leaf}"]
            return os.path.join(*parts)
        return None

    def serve_file(self, path):
        if not os.path.isfile(path):
            return self.send_json({"error": "not_found", "path": path}, 404)
        ctype = self.guess_type(path)
        with open(path, "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return None

    # ---------------------------------------------------------------- plumbing

    def send_json(self, obj, status=200):
        return self.send_json_bytes(json.dumps(obj).encode("utf-8"), status)

    def send_json_bytes(self, body, status=200):
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return None

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, must-revalidate")
        super().end_headers()

    def send_head(self):
        # Belt and braces with the no-store header above: a conditional request would
        # still let the browser keep a stale module.
        for header in ("If-Modified-Since", "If-None-Match"):
            if header in self.headers:
                del self.headers[header]
        return super().send_head()

    def log_message(self, fmt, *args):
        line = fmt % args
        if " 404 " in line or " 500 " in line:
            sys.stderr.write(f"  {line}\n")


def preflight():
    """Say up front what is and is not available, instead of leaving it to a 404."""
    print(f"  web root : {PUBLIC}")
    index = os.path.join(RUNS_ROOT, "runs_index.json")
    if os.path.exists(index):
        runs = json.load(open(index, encoding="utf-8")).get("runs", [])
        for run in runs:
            head = run.get("headline") or {}
            print(f"  run      : {run['run_id']}  {run['category']}  {run['run_status']}"
                  f"  fill {head.get('fill_pct')}%")
        if not runs:
            print("  run      : runs_index.json has no runs")
    else:
        print("  run      : NONE -- python dev/make_v2_fixtures.py <published_dir> --mapping")
    missing = [f for f in DATA_FILES.values() if not os.path.exists(os.path.join(REPO, f))]
    if missing:
        print(f"  note     : Store Health data absent ({', '.join(missing)}); "
              f"the legacy page at / will be empty. The V2 shell does not need it.")


def main():
    global RUNS_ROOT
    args = [a for a in sys.argv[1:]]
    if "--runs" in args:
        i = args.index("--runs")
        RUNS_ROOT = os.path.abspath(args[i + 1])
        del args[i:i + 2]
    port = int(args[0]) if args else 8791
    if RUNS_ROOT != FIXTURES:
        print(f"  runs     : {RUNS_ROOT}  (promoted tree, not dev/fixtures)")
    preflight()
    print()
    print(f"  legacy   : http://127.0.0.1:{port}/")
    print(f"  V2 shell : http://127.0.0.1:{port}/v2/")
    print(f"  bench    : http://127.0.0.1:{port}/dev/dev.html")
    print("\n  Ctrl-C to stop.\n")
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
