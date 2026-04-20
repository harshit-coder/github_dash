#!/usr/bin/env python3
"""
pr_audit.py — scan every PR in an org and classify against the branch-flow policy.

Policy:
  critical : dev|dev/* -> main ; uat|uat/* -> main ; main -> uat (direct)
  warning  : dev|dev/* -> uat (bypasses release/bugfix)
  compliant: release/hotfix/* -> main ; release/bugfix/* or release/* -> uat ;
             sync_dev -> uat|dev
  neutral  : everything else

Usage:
  set GH_DASH_TOKEN=ghp_xxx
  python pr_audit.py --org Tower-Cloud --since-days 60 --out pr_audit

Outputs:
  pr_audit.json
  pr_audit.md
"""
import argparse, json, os, sys, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
import urllib.request, urllib.error

API = "https://api.github.com"


def gh(path, token, params=None):
    url = path if path.startswith("http") else API + path
    if params:
        url += ("&" if "?" in url else "?") + urlencode(params)
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "tower-pr-audit",
    })
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read().decode("utf-8"))
                link = r.headers.get("Link", "")
                return data, link
        except urllib.error.HTTPError as e:
            if e.code == 403 and "rate limit" in e.read().decode("utf-8", "ignore").lower():
                time.sleep(5 * (attempt + 1))
                continue
            if e.code >= 500 and attempt < 3:
                time.sleep(2 ** attempt)
                continue
            raise
        except Exception:
            if attempt < 3:
                time.sleep(2 ** attempt)
                continue
            raise
    raise RuntimeError(f"exhausted retries: {path}")


def next_link(link_header):
    if not link_header:
        return None
    for part in link_header.split(","):
        seg = part.strip()
        if seg.endswith('rel="next"'):
            return seg.split(";")[0].strip()[1:-1]
    return None


def paginate(path, token, max_pages=50):
    out, url, pages = [], path, 0
    while url and pages < max_pages:
        data, link = gh(url, token)
        if not isinstance(data, list):
            return data
        out.extend(data)
        url = next_link(link)
        pages += 1
    return out


def list_repos(token, org):
    return paginate(f"/orgs/{org}/repos?per_page=100&type=all&sort=pushed", token)


def list_prs(token, owner, name, since):
    url = f"/repos/{owner}/{name}/pulls?state=all&sort=updated&direction=desc&per_page=100"
    out, pages = [], 0
    while url and pages < 20:
        data, link = gh(url, token)
        if not isinstance(data, list):
            break
        stop = False
        for pr in data:
            when = datetime.fromisoformat(pr["updated_at"].replace("Z", "+00:00"))
            if since and when < since:
                stop = True
                break
            out.append(pr)
        if stop:
            break
        url = next_link(link)
        pages += 1
    return out


def classify(pr):
    base = (pr.get("base") or {}).get("ref") or ""
    head = (pr.get("head") or {}).get("ref") or ""
    b, h = base.lower(), head.lower()
    is_dev = h == "dev" or h.startswith("dev/")
    is_uat = h == "uat" or h.startswith("uat/")
    is_main = h in ("main", "master")
    is_hotfix = h.startswith("release/hotfix") or h.startswith("hotfix/")
    is_bugfix_rel = h.startswith("release/bugfix") or h.startswith("release/")
    is_sync = h == "sync_dev" or h.startswith("sync_dev/") or h.startswith("sync/")

    if b in ("main", "master"):
        if is_hotfix or is_sync: return "compliant", "hotfix->main"
        if is_dev: return "critical", "dev->main (direct)"
        if is_uat: return "critical", "uat->main (no release/hotfix)"
        return "neutral", f"{head}->main"
    if b == "uat":
        if is_bugfix_rel or is_sync: return "compliant", "release/bugfix->uat"
        if is_dev: return "warning", "dev->uat (no release branch)"
        if is_main: return "critical", "main->uat (direct)"
        return "neutral", f"{head}->uat"
    if b == "dev":
        if is_sync: return "compliant", "sync_dev->dev"
        return "neutral", f"{head}->dev"
    return "neutral", f"{head}->{base}"


def scan_repo(token, repo, since):
    owner = repo["owner"]["login"]
    name = repo["name"]
    try:
        prs = list_prs(token, owner, name, since)
    except Exception as e:
        return {"repo": repo["full_name"], "archived": repo.get("archived", False), "error": str(e), "prs": []}
    rows = []
    for pr in prs:
        level, reason = classify(pr)
        rows.append({
            "number": pr["number"],
            "url": pr["html_url"],
            "title": pr["title"],
            "state": pr["state"],
            "draft": pr.get("draft", False),
            "merged_at": pr.get("merged_at"),
            "closed_at": pr.get("closed_at"),
            "updated_at": pr["updated_at"],
            "created_at": pr["created_at"],
            "author": (pr.get("user") or {}).get("login"),
            "head": (pr.get("head") or {}).get("ref"),
            "base": (pr.get("base") or {}).get("ref"),
            "level": level,
            "reason": reason,
        })
    return {
        "repo": repo["full_name"],
        "url": repo.get("html_url"),
        "archived": repo.get("archived", False),
        "prs": rows,
    }


def render_md(result, org, since_days):
    rows = []
    for r in result["results"]:
        for pr in r["prs"]:
            rows.append({**pr, "repo": r["repo"], "archived": r["archived"]})

    merged = [r for r in rows if r["merged_at"]]
    crit = [r for r in merged if r["level"] == "critical"]
    warn = [r for r in merged if r["level"] == "warning"]
    comp = [r for r in merged if r["level"] in ("compliant", "neutral")]
    open_prs = [r for r in rows if r["state"] == "open"]

    def esc(s): return str(s or "").replace("|", "\\|").replace("\n", " ")

    lines = []
    lines.append(f"# PR Audit — {org}")
    lines.append(f"_Window: last {since_days} days · Generated {result['generated_at']} · {result['elapsed_seconds']:.1f}s_")
    lines.append("")
    lines.append("**Policy:** `dev->main` / `uat->main` = CRITICAL · `dev->uat` = WARNING. "
                 "Use `release/bugfix/*->uat`, `release/hotfix/*->main`, and `sync_dev` for post-release sync.")
    lines.append("")
    lines.append("| Bucket | Count |")
    lines.append("|---|---|")
    lines.append(f"| Critical violations | {len(crit)} |")
    lines.append(f"| Warnings | {len(warn)} |")
    lines.append(f"| Compliant / neutral merges | {len(comp)} |")
    lines.append(f"| Open PRs | {len(open_prs)} |")
    lines.append(f"| Repos scanned | {len(result['results'])} |")
    lines.append("")

    def block(title, items):
        lines.append(f"## {title} ({len(items)})")
        if not items:
            lines.append("_None._"); lines.append(""); return
        lines.append("| Repo | PR | Title | Author | Flow | Reason | When |")
        lines.append("|---|---|---|---|---|---|---|")
        items.sort(key=lambda r: r.get("merged_at") or r.get("updated_at") or "", reverse=True)
        for r in items:
            when = (r["merged_at"] or r["closed_at"] or r["updated_at"] or "")[:10]
            lines.append(f"| {r['repo']} | [#{r['number']}]({r['url']}) | {esc(r['title'])} | {r['author'] or ''} | `{r['head']}`→`{r['base']}` | {r['reason']} | {when} |")
        lines.append("")

    block("Critical policy violations", crit)
    block("Warnings (dev -> uat direct)", warn)
    block("Open PRs", open_prs)
    block("Compliant / neutral merges", comp)
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--org", required=True)
    ap.add_argument("--since-days", type=int, default=60)
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--out", default="pr_audit")
    ap.add_argument("--token", default=os.environ.get("GH_DASH_TOKEN") or os.environ.get("GITHUB_TOKEN"))
    args = ap.parse_args()

    if not args.token:
        sys.exit("Set GH_DASH_TOKEN env var or pass --token")

    since = datetime.now(timezone.utc) - timedelta(days=args.since_days)
    t0 = time.time()

    print(f"[pr_audit] Listing repos in {args.org}…", flush=True)
    repos = list_repos(args.token, args.org)
    active = [r for r in repos if not r.get("disabled") and (not r.get("pushed_at") or
              datetime.fromisoformat(r["pushed_at"].replace("Z", "+00:00")) >= since)]
    print(f"[pr_audit] {len(active)}/{len(repos)} repos active in window (since {since.date()})", flush=True)

    results = []
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(scan_repo, args.token, r, since): r for r in active}
        for i, fut in enumerate(as_completed(futs), 1):
            r = fut.result()
            results.append(r)
            tag = "ERR" if r.get("error") else f"{len(r['prs'])} PRs"
            print(f"  [{i}/{len(active)}] {r['repo']:<50} {tag}", flush=True)

    results.sort(key=lambda r: r["repo"])
    payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "org": args.org,
        "since_days": args.since_days,
        "elapsed_seconds": time.time() - t0,
        "results": results,
    }

    json_path = args.out + ".json"
    md_path = args.out + ".md"
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(render_md(payload, args.org, args.since_days))

    crit = sum(1 for r in results for p in r["prs"] if p["merged_at"] and p["level"] == "critical")
    warn = sum(1 for r in results for p in r["prs"] if p["merged_at"] and p["level"] == "warning")
    print(f"\n[pr_audit] Done in {payload['elapsed_seconds']:.1f}s · "
          f"{crit} critical · {warn} warning · wrote {json_path} + {md_path}")


if __name__ == "__main__":
    main()
