"""Diff a regenerated data.js / trousers_data.js against the previous copy, field by field.

The dashboard has no version control safety net, so the rewritten builder writes to a
staging copy first and this script proves parity on every shared field before the real file
is replaced. Run it BEFORE overwriting anything you cannot get back.

    python compare_build_output.py data.js data.js.new

Reports, per field: how many store-fit rows agree, how many differ, and the largest
difference. Fields that exist in only one side are listed separately -- a new field (such as
actualFullSizeGT16) is expected; a disappeared field is not.
"""

import json
import os
import re
import sys
from collections import defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))


def load_js(path):
    """Read a generated .js file and return the embedded JSON object."""
    with open(path, "r", encoding="utf-8") as fh:
        text = fh.read()
    match = re.match(r"\s*const\s+\w+\s*=\s*", text)
    if not match:
        raise ValueError(f"{path}: not a generated data file (no 'const NAME =' prefix)")
    body = text[match.end():].rstrip().rstrip(";")
    return json.loads(body)


def index_by_store_fit(data):
    rows = {}
    for store in data.get("stores", []):
        branch = str(store.get("branchCode", "")).strip()
        for key, value in store.items():
            if key != "fits":
                rows[(branch, "__store__", key)] = value
        for fit in store.get("fits", []):
            for key, value in fit.items():
                if key != "fit":
                    rows[(branch, str(fit.get("fit", "")), key)] = value
    return rows


def compare(old_path, new_path):
    old = load_js(old_path)
    new = load_js(new_path)

    old_rows = index_by_store_fit(old)
    new_rows = index_by_store_fit(new)

    old_stores = {str(s["branchCode"]).strip() for s in old.get("stores", [])}
    new_stores = {str(s["branchCode"]).strip() for s in new.get("stores", [])}

    print(f"stores: old {len(old_stores)}, new {len(new_stores)}")
    if old_stores - new_stores:
        print(f"  DROPPED branches: {sorted(old_stores - new_stores)}")
    if new_stores - old_stores:
        print(f"  ADDED branches:   {sorted(new_stores - old_stores)}")

    old_fields = {k[2] for k in old_rows}
    new_fields = {k[2] for k in new_rows}
    if new_fields - old_fields:
        print(f"  NEW fields:      {sorted(new_fields - old_fields)}")
    if old_fields - new_fields:
        print(f"  REMOVED fields:  {sorted(old_fields - new_fields)}  <-- investigate")

    stats = defaultdict(lambda: {"same": 0, "diff": 0, "max": 0.0, "example": None,
                                 "old_only": 0, "new_only": 0})

    for key in set(old_rows) | set(new_rows):
        field = key[2]
        s = stats[field]
        if key not in new_rows:
            s["old_only"] += 1
            continue
        if key not in old_rows:
            s["new_only"] += 1
            continue
        a, b = old_rows[key], new_rows[key]
        if a == b:
            s["same"] += 1
            continue
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            delta = abs(float(a) - float(b))
            # Emitted floats are rounded to 1dp, so ignore pure representation noise.
            if delta < 1e-9:
                s["same"] += 1
                continue
            s["diff"] += 1
            if delta > s["max"]:
                s["max"] = delta
                s["example"] = f"{key[0]}/{key[1]}: {a} -> {b}"
        else:
            s["diff"] += 1
            if s["example"] is None:
                s["example"] = f"{key[0]}/{key[1]}: {a!r} -> {b!r}"

    print(f"\n{'field':34} {'same':>7} {'diff':>7} {'maxdiff':>10}  example")
    print("-" * 100)
    clean = True
    for field in sorted(stats):
        s = stats[field]
        flag = "" if s["diff"] == 0 else "  <-- CHANGED"
        if s["diff"]:
            clean = False
        extra = ""
        if s["old_only"]:
            extra += f" old_only={s['old_only']}"
        if s["new_only"]:
            extra += f" new_only={s['new_only']}"
        print(f"{field:34} {s['same']:>7} {s['diff']:>7} {s['max']:>10.4g}  "
              f"{s['example'] or ''}{extra}{flag}")

    print()
    if clean and not (old_stores - new_stores):
        print("PARITY: every shared field matches on every shared store-fit row.")
    else:
        print("PARITY: differences found above. Review each before replacing the live file.")
    return 0 if clean else 1


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(2)
    sys.exit(compare(sys.argv[1], sys.argv[2]))
