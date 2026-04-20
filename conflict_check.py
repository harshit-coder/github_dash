#!/usr/bin/env python3
"""
Definitive merge-conflict checker using `git merge-tree --write-tree`.

Performs zero remote writes — no branches, no PRs, no merge commits pushed.
Partial-clones each repo once, fetches the branches of interest, and runs
git's real 3-way merge in memory. Exit code 0 = clean, 1 = conflict.

Usage:
    python conflict_check.py --org Tower-Cloud --branches dev,uat,main
    python conflict_check.py --org Tower-Cloud --repos repo1,repo2 \
        --branches dev,uat,main --out conflict_check.json

The token is read from env var GH_DASH_TOKEN (or --token flag).
The output JSON is consumable by conflicts.html via the "Load deep check"
button.

Requires: Python 3.9+, git 2.38+ (for `merge-tree --write-tree`).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from itertools import combinations
from pathlib import Path

GH_API = "https://api.github.com"


def gh_get(path: str, token: str) -> list | dict:
    req = urllib.request.Request(
        GH_API + path,
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read())


def list_repos(org: str, token: str) -> list[dict]:
    out: list[dict] = []
    page = 1
    while True:
        chunk = gh_get(f"/orgs/{org}/repos?per_page=100&type=all&page={page}", token)
        if not chunk:
            break
        out.extend(chunk)
        if len(chunk) < 100:
            break
        page += 1
    return out


def run_git(args: list[str], cwd: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args], cwd=cwd, capture_output=True, text=True, check=False
    )


def clone_partial(repo_full: str, token: str, workdir: Path) -> Path | None:
    target = workdir / repo_full.replace("/", "__") + ".git"
    url = f"https://x-access-token:{token}@github.com/{repo_full}.git"
    r = subprocess.run(
        [
            "git", "clone", "--bare", "--filter=blob:none",
            "--no-tags", url, str(target),
        ],
        capture_output=True, text=True, check=False,
    )
    if r.returncode != 0:
        return None
    return target


def fetch_branch(repo_dir: Path, branch: str) -> bool:
    r = run_git(["fetch", "--depth=100", "origin", f"{branch}:refs/heads/{branch}"], repo_dir)
    return r.returncode == 0


def check_pair(repo_dir: Path, a: str, b: str) -> dict:
    # Resolve SHAs
    sha_a = run_git(["rev-parse", a], repo_dir).stdout.strip()
    sha_b = run_git(["rev-parse", b], repo_dir).stdout.strip()
    if not sha_a or not sha_b:
        return {"a": a, "b": b, "status": "missing_branch"}

    base = run_git(["merge-base", sha_a, sha_b], repo_dir).stdout.strip()
    if not base:
        return {"a": a, "b": b, "status": "no_merge_base"}

    if sha_a == sha_b:
        return {"a": a, "b": b, "status": "identical", "merge_base": base}
    if base == sha_a or base == sha_b:
        return {"a": a, "b": b, "status": "fastforward", "merge_base": base}

    # git merge-tree --write-tree: exit 0 = clean, 1 = conflicts, >=2 = error
    r = run_git(
        ["merge-tree", "--write-tree", "--name-only", "--messages", sha_a, sha_b],
        repo_dir,
    )
    if r.returncode == 0:
        return {"a": a, "b": b, "status": "clean", "merge_base": base}
    if r.returncode == 1:
        # stdout starts with the merged tree OID, then a blank line, then conflicted paths
        lines = [ln for ln in r.stdout.splitlines() if ln.strip()]
        # Drop the first line (tree OID) and keep the rest up to a blank-line separator
        conflicted = lines[1:] if lines else []
        # `--messages` adds informational lines after a blank separator — filter best-effort
        paths = [p for p in conflicted if "/" in p or "." in p]
        return {
            "a": a, "b": b,
            "status": "conflict",
            "merge_base": base,
            "conflicted_files": paths,
        }
    return {
        "a": a, "b": b,
        "status": "error",
        "error": (r.stderr or r.stdout or f"exit {r.returncode}").strip()[:500],
    }


def process_repo(repo: dict, branches: list[str], token: str, workdir: Path) -> dict:
    full = repo["full_name"]
    result: dict = {
        "repo": full,
        "archived": repo.get("archived", False),
        "pairs": [],
    }
    repo_dir = clone_partial(full, token, workdir)
    if repo_dir is None:
        result["error"] = "clone failed"
        return result
    try:
        ok_branches = [b for b in branches if fetch_branch(repo_dir, b)]
        result["branches_found"] = ok_branches
        result["branches_missing"] = [b for b in branches if b not in ok_branches]
        for a, b in combinations(ok_branches, 2):
            result["pairs"].append(check_pair(repo_dir, a, b))
    finally:
        shutil.rmtree(repo_dir, ignore_errors=True)
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--org", required=True)
    ap.add_argument("--branches", default="dev,uat,main", help="Comma-separated branches")
    ap.add_argument("--repos", default="", help="Optional comma-separated list to restrict scan")
    ap.add_argument("--token", default=os.environ.get("GH_DASH_TOKEN", ""))
    ap.add_argument("--out", default="conflict_check.json")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--include-archived", action="store_true")
    args = ap.parse_args()

    if not args.token:
        print("Missing token. Set GH_DASH_TOKEN env var or pass --token.", file=sys.stderr)
        return 2

    branches = [b.strip() for b in args.branches.split(",") if b.strip()]
    repo_filter = {r.strip() for r in args.repos.split(",") if r.strip()}

    print(f"[+] Listing repos in {args.org}…", file=sys.stderr)
    repos = list_repos(args.org, args.token)
    if not args.include_archived:
        repos = [r for r in repos if not r.get("archived")]
    if repo_filter:
        repos = [r for r in repos if r["name"] in repo_filter or r["full_name"] in repo_filter]
    print(f"[+] {len(repos)} repo(s) to scan", file=sys.stderr)

    results: list[dict] = []
    started = time.time()
    with tempfile.TemporaryDirectory(prefix="gh-conflict-") as tmp:
        tmp_path = Path(tmp)
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futures = {
                pool.submit(process_repo, r, branches, args.token, tmp_path): r["full_name"]
                for r in repos
            }
            for i, fut in enumerate(as_completed(futures), 1):
                name = futures[fut]
                try:
                    results.append(fut.result())
                except Exception as e:  # noqa: BLE001
                    results.append({"repo": name, "error": str(e), "pairs": []})
                print(f"  [{i}/{len(futures)}] {name}", file=sys.stderr)

    payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "org": args.org,
        "branches": branches,
        "elapsed_seconds": round(time.time() - started, 1),
        "results": results,
    }
    Path(args.out).write_text(json.dumps(payload, indent=2))
    conflicts = sum(1 for r in results for p in r.get("pairs", []) if p.get("status") == "conflict")
    print(f"[+] Wrote {args.out} · {conflicts} pair(s) with real conflicts", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
