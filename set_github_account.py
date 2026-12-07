"""Point everything at the new GitHub account, in one step.

The 2026-12-03 migration moved both repos to a NEW account (confirmed by Kanishk,
2026-12-07). Nothing on this machine was re-pointed at the time, so five things still name
the old owner: two constants in the Worker and the `origin` URL of three working copies.

Missing one of them does not break the dashboard -- it breaks the two buttons, quietly: a
PAT for the wrong owner authenticates fine and then 404s on dispatch, which the Worker
surfaces as a 502 from /api/trigger-run. That is a bad thing to debug later, so all five
move together or none do.

Usage (dry run first -- it changes nothing without --apply):

    python set_github_account.py <new-account>
    python set_github_account.py <new-account> --apply

Safe to run twice: anything already on the new owner is reported as such and skipped.
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

OLD = "Kanishk-snitch"

HERE = Path(__file__).resolve().parent
ROOT = Path(r"C:\KANISHK\BOTTOMWEAR")

WORKER = HERE / "src" / "worker.js"

# Three separate git repositories, two of them in Kanishk's live tree. Only the remote URL
# is touched -- no fetch, no branch change, no commit.
REPOS = [
    (ROOT / "Code files", "bottomwear-engine"),
    (ROOT / "Code files" / "Bottomwear dashboard", "bottomwear-dashboard"),
    (ROOT / "Code files - REHAUL" / "Bottomwear dashboard", "bottomwear-dashboard"),
]


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    apply = "--apply" in sys.argv
    if not args:
        print(__doc__)
        return 2
    new = args[0].strip().strip("/")
    if not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?", new):
        print(f"'{new}' is not a GitHub account name.")
        return 2
    if new == OLD:
        print(f"'{new}' is the OLD account. Nothing to do.")
        return 2

    print(f"{OLD}  ->  {new}" + ("" if apply else "   (DRY RUN -- pass --apply)"))
    print()

    # ---------------------------------------------------------------- the Worker
    src = WORKER.read_text(encoding="utf-8")
    hits = re.findall(rf"^const (GITHUB_REPO|ENGINE_REPO) = '{OLD}/([a-z-]+)';",
                      src, flags=re.M)
    if hits:
        print(f"  {WORKER.name}")
        for const, repo in hits:
            print(f"    {const} -> '{new}/{repo}'")
        if apply:
            WORKER.write_text(src.replace(f"'{OLD}/", f"'{new}/"), encoding="utf-8")
    elif f"'{new}/" in src:
        print(f"  {WORKER.name}: already on {new}")
    else:
        print(f"  {WORKER.name}: NEITHER owner found -- check it by hand")

    # ---------------------------------------------------------------- the remotes
    for path, repo in REPOS:
        label = str(path).replace(str(ROOT) + "\\", "")
        if not (path / ".git").exists():
            print(f"  {label}: not a git repo -- skipped")
            continue
        try:
            url = subprocess.run(["git", "-C", str(path), "remote", "get-url", "origin"],
                                 capture_output=True, text=True, check=True).stdout.strip()
        except (subprocess.CalledProcessError, FileNotFoundError) as exc:
            print(f"  {label}: could not read origin ({exc.__class__.__name__}) -- skipped")
            continue
        if f"/{new}/" in url:
            print(f"  {label}: already on {new}")
            continue
        if f"/{OLD}/" not in url:
            print(f"  {label}: origin is {url} -- neither owner, left alone")
            continue
        target = f"https://github.com/{new}/{repo}.git"
        print(f"  {label}: origin -> {target}")
        if apply:
            subprocess.run(["git", "-C", str(path), "remote", "set-url", "origin", target],
                           check=True)

    print()
    if apply:
        print("Done. The Worker file changed, so it must be PASTED into Cloudflare again "
              "(GO_LIVE.md step 4) -- editing it here does not deploy it.")
        print("The Actions secrets go on the NEW account's repo. See GO_LIVE.md step 2.")
    else:
        print("Nothing was changed. Re-run with --apply.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
