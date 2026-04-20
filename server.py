#!/usr/bin/env python3
"""
server.py - tiny local backend for the dashboard.

Serves static files from this directory AND exposes JSON endpoints that run
the Python scanners (pr_audit, conflict_check) in-process - much faster than
the browser hitting GitHub directly.

Run:
  set GH_DASH_TOKEN=ghp_xxx
  python server.py [--port 8765]

Then open http://localhost:8765/pr-audit.html

Endpoints:
  GET /api/pr-audit?org=X&days=60         -> pr_audit.json payload
  GET /api/conflicts?org=X&branches=dev,uat,main
                                           -> stub: hits GitHub compare API (no git needed)
  GET /api/health                          -> {"ok": true}

Token resolution order:
  1. X-GH-Token request header (sent by UI from localStorage)
  2. GH_DASH_TOKEN env var
  3. GITHUB_TOKEN env var
"""
import argparse, json, os, sys, threading
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
from concurrent.futures import ThreadPoolExecutor, as_completed

# Reuse the scanner functions from the CLI script
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pr_audit import list_repos, scan_repo  # noqa: E402


def resolve_token(headers):
    t = headers.get("X-GH-Token")
    if t:
        return t.strip()
    return os.environ.get("GH_DASH_TOKEN") or os.environ.get("GITHUB_TOKEN")


def run_pr_audit(token, org, days, workers=16):
    import time
    since = datetime.now(timezone.utc) - timedelta(days=days)
    t0 = time.time()
    repos = list_repos(token, org)
    active = [
        r for r in repos
        if not r.get("disabled")
        and (not r.get("pushed_at")
             or datetime.fromisoformat(r["pushed_at"].replace("Z", "+00:00")) >= since)
    ]
    results = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(scan_repo, token, r, since) for r in active]
        for fut in as_completed(futs):
            results.append(fut.result())
    results.sort(key=lambda r: r["repo"])
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "org": org,
        "since_days": days,
        "elapsed_seconds": time.time() - t0,
        "repos_total": len(repos),
        "repos_scanned": len(active),
        "results": results,
    }


class Handler(SimpleHTTPRequestHandler):
    # Quieter logs
    def log_message(self, fmt, *args):
        sys.stderr.write(f"[{self.log_date_time_string()}] {fmt % args}\n")

    def _json(self, code, body):
        raw = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "X-GH-Token, Content-Type")
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "X-GH-Token, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/"):
            return self._api(parsed)
        return super().do_GET()

    def _api(self, parsed):
        q = {k: v[0] for k, v in parse_qs(parsed.query).items()}
        path = parsed.path

        if path == "/api/health":
            return self._json(200, {"ok": True})

        token = resolve_token(self.headers)
        if not token:
            return self._json(401, {"error": "No token. Send X-GH-Token header or set GH_DASH_TOKEN env."})

        try:
            if path == "/api/pr-audit":
                org = q.get("org")
                days = int(q.get("days", "60"))
                if not org:
                    return self._json(400, {"error": "missing ?org="})
                sys.stderr.write(f"[server] pr-audit org={org} days={days}\n")
                payload = run_pr_audit(token, org, days)
                sys.stderr.write(f"[server] pr-audit done in {payload['elapsed_seconds']:.1f}s "
                                 f"({payload['repos_scanned']}/{payload['repos_total']} repos)\n")
                return self._json(200, payload)

            return self._json(404, {"error": f"unknown endpoint {path}"})
        except Exception as e:
            sys.stderr.write(f"[server] ERROR on {path}: {e}\n")
            return self._json(500, {"error": str(e)})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()

    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"[server] Dashboard + API at http://{args.host}:{args.port}/")
    print(f"[server] Open http://{args.host}:{args.port}/pr-audit.html")
    print(f"[server] Ctrl+C to stop")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[server] bye")


if __name__ == "__main__":
    main()
