#!/usr/bin/env python3
"""
Generate a Word .docx report from one or more Tower dashboard JSON exports.

Usage:
  # Daily report (single JSON file)
  python generate_docx.py tower-report-2026-04-16.json

  # Weekly / multi-day report (folder of JSON files OR multiple files)
  python generate_docx.py reports/
  python generate_docx.py tower-report-2026-04-14.json tower-report-2026-04-15.json tower-report-2026-04-16.json

  # Custom output path
  python generate_docx.py reports/ -o weekly-report.docx

Requires:
  pip install python-docx
"""

import argparse
import json
import os
import sys
from collections import defaultdict
from datetime import datetime
from pathlib import Path

try:
    from docx import Document
    from docx.shared import Pt, RGBColor, Inches
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml.ns import qn
    from docx.oxml import OxmlElement
except ImportError:
    sys.stderr.write("Missing dependency: pip install python-docx\n")
    sys.exit(1)


# ---------- styling helpers ----------

COLOR_MUTED = RGBColor(0x6A, 0x73, 0x7D)
COLOR_ACCENT = RGBColor(0x24, 0x5C, 0xCC)
COLOR_ADD = RGBColor(0x1F, 0x83, 0x3D)
COLOR_DEL = RGBColor(0xB3, 0x1D, 0x28)
COLOR_CODE = RGBColor(0x24, 0x29, 0x2F)


def set_cell_bg(cell, hex_color):
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), hex_color)
    tc_pr.append(shd)


def add_run(p, text, *, bold=False, italic=False, color=None, mono=False, size=None):
    run = p.add_run(text)
    run.bold = bold
    run.italic = italic
    if color is not None:
        run.font.color.rgb = color
    if mono:
        run.font.name = "Consolas"
    if size is not None:
        run.font.size = Pt(size)
    return run


def add_h(doc, text, level=1):
    doc.add_heading(text, level=level)


# ---------- loading ----------

def load_reports(inputs):
    """Return list of report dicts, sorted by date."""
    files = []
    for inp in inputs:
        p = Path(inp)
        if p.is_dir():
            files.extend(sorted(p.glob("tower-report-*.json")))
        elif p.is_file():
            files.append(p)
        else:
            sys.stderr.write(f"Warning: not found: {inp}\n")
    reports = []
    for f in files:
        try:
            with open(f, "r", encoding="utf-8") as fh:
                reports.append(json.load(fh))
        except Exception as e:
            sys.stderr.write(f"Warning: could not read {f}: {e}\n")
    reports.sort(key=lambda r: r.get("date", ""))
    return reports


# ---------- rendering ----------

def render_commit(doc, commit):
    # Heading: short SHA — repo [branches]
    p = doc.add_paragraph()
    add_run(p, f"[{commit['short']}] ", bold=True, mono=True, color=COLOR_ACCENT)
    add_run(p, commit["repo"], bold=True)
    add_run(p, "  ", size=10)
    for b in commit.get("branches", []):
        add_run(p, f" {b} ", mono=True, color=COLOR_MUTED, size=9)

    # Time + title
    p = doc.add_paragraph()
    add_run(p, "Time: ", bold=True, color=COLOR_MUTED, size=10)
    add_run(p, commit["time"], size=10)
    p = doc.add_paragraph()
    add_run(p, "Title: ", bold=True, color=COLOR_MUTED, size=10)
    add_run(p, commit["title"], size=11)
    p = doc.add_paragraph()
    add_run(p, "URL: ", bold=True, color=COLOR_MUTED, size=10)
    add_run(p, commit["url"], color=COLOR_ACCENT, size=10)

    # Full message body (beyond title)
    msg = commit.get("message") or ""
    body = "\n".join(msg.split("\n")[1:]).strip()
    if body:
        p = doc.add_paragraph()
        add_run(p, "Full message:", bold=True, color=COLOR_MUTED, size=10)
        p = doc.add_paragraph()
        add_run(p, body, mono=True, size=9, color=COLOR_CODE)

    # Files changed table
    files = commit.get("files") or []
    stats = commit.get("stats") or {}
    p = doc.add_paragraph()
    add_run(p, f"Files changed ({stats.get('files', len(files))}) — ", bold=True, size=10)
    add_run(p, f"+{stats.get('additions', 0)} ", color=COLOR_ADD, bold=True, size=10)
    add_run(p, f"-{stats.get('deletions', 0)}", color=COLOR_DEL, bold=True, size=10)

    if files:
        table = doc.add_table(rows=1, cols=4)
        table.style = "Light Grid Accent 1"
        hdr = table.rows[0].cells
        hdr[0].text = "Status"
        hdr[1].text = "File"
        hdr[2].text = "Added"
        hdr[3].text = "Removed"
        for f in files:
            row = table.add_row().cells
            row[0].text = (f.get("status") or "")[:1].upper() or "M"
            row[1].text = f.get("filename", "")
            row[2].text = f"+{f.get('additions', 0)}"
            row[3].text = f"-{f.get('deletions', 0)}"
            # tint file col monospace-ish
            for para in row[1].paragraphs:
                for run in para.runs:
                    run.font.name = "Consolas"
                    run.font.size = Pt(9)

    # Linked PRs
    prs = commit.get("pull_requests") or []
    if prs:
        p = doc.add_paragraph()
        add_run(p, "Linked Pull Requests:", bold=True, color=COLOR_MUTED, size=10)
        for pr in prs:
            p = doc.add_paragraph(style="List Bullet")
            add_run(p, f"#{pr['number']} ", bold=True, mono=True, color=COLOR_ACCENT)
            add_run(p, f"[{pr.get('state', '?')}] ", bold=True,
                    color=COLOR_ADD if pr.get('state') == 'merged'
                    else (COLOR_DEL if pr.get('state') == 'closed' else COLOR_ACCENT))
            add_run(p, pr.get("title", ""), bold=True)
            add_run(p, f"  by @{pr.get('author', '?')}  ({pr.get('head', '?')} → {pr.get('base', '?')})",
                    color=COLOR_MUTED, size=10)
            if pr.get("body"):
                p = doc.add_paragraph()
                add_run(p, pr["body"].strip(), italic=True, size=9, color=COLOR_MUTED)

    if commit.get("fetch_error"):
        p = doc.add_paragraph()
        add_run(p, f"Detail fetch error: {commit['fetch_error']}", color=COLOR_DEL, italic=True, size=9)


def render_developer(doc, dev, *, date_label=None):
    header = f"{dev.get('name') or dev.get('login')} (@{dev.get('login')})"
    if date_label:
        header = f"{date_label} — {header}"
    add_h(doc, header, level=2)

    commits = dev.get("commits", [])
    repos = sorted({c.get("repo") for c in commits})
    p = doc.add_paragraph()
    add_run(p, f"{len(commits)} commits across {len(repos)} repo{'' if len(repos) == 1 else 's'}",
            bold=True, color=COLOR_MUTED)
    if dev.get("email"):
        p = doc.add_paragraph()
        add_run(p, f"Email: {dev['email']}", color=COLOR_MUTED, size=10)

    for c in commits:
        doc.add_paragraph()  # spacer
        render_commit(doc, c)


def render_daily(doc, report):
    add_h(doc, f"{report.get('org', '?')} — Daily Commit Report", level=0)

    p = doc.add_paragraph()
    add_run(p, "Date: ", bold=True)
    add_run(p, report.get("date", "?"))
    p = doc.add_paragraph()
    add_run(p, "Generated: ", bold=True)
    add_run(p, report.get("generated_at", "?"))

    summary = report.get("summary", {})
    p = doc.add_paragraph()
    add_run(p, "Summary: ", bold=True)
    add_run(p, f"{summary.get('commits', 0)} commits · "
               f"{summary.get('developers', 0)} developers · "
               f"{summary.get('repos', 0)} repos · "
               f"{summary.get('branches_touched', 0)} branches touched")

    if report.get("skipped_repos"):
        p = doc.add_paragraph()
        add_run(p, f"Skipped repos: ", bold=True, color=COLOR_DEL)
        add_run(p, ", ".join(s.get("repo", "?") for s in report["skipped_repos"]),
                color=COLOR_MUTED, size=10)

    doc.add_paragraph().add_run("—" * 30)

    for dev in report.get("developers", []):
        render_developer(doc, dev)
        doc.add_paragraph().add_run("─" * 30).font.color.rgb = COLOR_MUTED


def render_weekly(doc, reports):
    org = reports[0].get("org", "?") if reports else "?"
    dates = [r.get("date", "?") for r in reports]
    add_h(doc, f"{org} — Multi-day Report", level=0)

    p = doc.add_paragraph()
    add_run(p, "Date range: ", bold=True)
    add_run(p, f"{dates[0]} → {dates[-1]}  ({len(dates)} days)")
    p = doc.add_paragraph()
    add_run(p, "Generated: ", bold=True)
    add_run(p, datetime.now().isoformat(timespec="seconds"))

    # ---- Aggregate metrics ----
    total_commits = 0
    total_adds = 0
    total_dels = 0
    repos_touched = set()
    branches_touched = set()
    by_dev = defaultdict(lambda: {"name": None, "login": None, "email": None,
                                   "commits": 0, "adds": 0, "dels": 0,
                                   "repos": set(), "per_day": defaultdict(int)})

    for r in reports:
        date = r.get("date")
        for dev in r.get("developers", []):
            bucket = by_dev[dev.get("login") or dev.get("name")]
            bucket["login"] = dev.get("login") or bucket["login"]
            bucket["name"] = dev.get("name") or bucket["name"]
            bucket["email"] = dev.get("email") or bucket["email"]
            for c in dev.get("commits", []):
                total_commits += 1
                bucket["commits"] += 1
                bucket["per_day"][date] += 1
                bucket["adds"] += (c.get("stats", {}).get("additions", 0))
                bucket["dels"] += (c.get("stats", {}).get("deletions", 0))
                total_adds += c.get("stats", {}).get("additions", 0)
                total_dels += c.get("stats", {}).get("deletions", 0)
                bucket["repos"].add(c.get("repo"))
                repos_touched.add(c.get("repo"))
                for b in c.get("branches", []):
                    branches_touched.add(f"{c.get('repo')}@{b}")

    add_h(doc, "Overview", level=1)
    tbl = doc.add_table(rows=1, cols=2)
    tbl.style = "Light Grid Accent 1"
    tbl.rows[0].cells[0].text = "Metric"
    tbl.rows[0].cells[1].text = "Value"
    for k, v in [
        ("Total commits", total_commits),
        ("Unique developers", len(by_dev)),
        ("Repos touched", len(repos_touched)),
        ("Branches touched", len(branches_touched)),
        ("Lines added", f"+{total_adds}"),
        ("Lines removed", f"-{total_dels}"),
    ]:
        row = tbl.add_row().cells
        row[0].text = str(k); row[1].text = str(v)

    # ---- Per-developer leaderboard ----
    add_h(doc, "Developer leaderboard", level=1)
    tbl = doc.add_table(rows=1, cols=6)
    tbl.style = "Light Grid Accent 1"
    hdr = tbl.rows[0].cells
    for i, h in enumerate(["Developer", "Commits", "+Adds", "-Dels", "Repos", "Active days"]):
        hdr[i].text = h
    for login, b in sorted(by_dev.items(), key=lambda kv: -kv[1]["commits"]):
        row = tbl.add_row().cells
        row[0].text = f"{b['name'] or login} (@{login})"
        row[1].text = str(b["commits"])
        row[2].text = f"+{b['adds']}"
        row[3].text = f"-{b['dels']}"
        row[4].text = str(len(b["repos"]))
        row[5].text = str(len(b["per_day"]))

    # ---- Day-by-day detail ----
    add_h(doc, "Day-by-day detail", level=1)
    for r in reports:
        add_h(doc, f"{r.get('date')}  —  {r.get('summary', {}).get('commits', 0)} commits", level=2)
        p = doc.add_paragraph()
        s = r.get("summary", {})
        add_run(p, f"{s.get('developers', 0)} developers · {s.get('repos', 0)} repos · "
                   f"{s.get('branches_touched', 0)} branches touched",
                color=COLOR_MUTED, size=10)
        for dev in r.get("developers", []):
            render_developer(doc, dev, date_label=r.get("date"))


# ---------- main ----------

def main():
    ap = argparse.ArgumentParser(description="Generate .docx from Tower dashboard JSON export(s).")
    ap.add_argument("inputs", nargs="+", help="One or more JSON files, or a folder containing tower-report-*.json")
    ap.add_argument("-o", "--output", help="Output .docx path (default: derived from inputs)")
    args = ap.parse_args()

    reports = load_reports(args.inputs)
    if not reports:
        sys.stderr.write("No reports loaded.\n"); sys.exit(2)

    doc = Document()
    # base style
    style = doc.styles["Normal"]
    style.font.name = "Calibri"
    style.font.size = Pt(11)

    if len(reports) == 1:
        render_daily(doc, reports[0])
        default_out = f"tower-daily-{reports[0].get('date', 'report')}.docx"
    else:
        render_weekly(doc, reports)
        default_out = f"tower-weekly-{reports[0].get('date')}_to_{reports[-1].get('date')}.docx"

    out_path = args.output or default_out
    out_path = os.path.abspath(out_path)
    doc.save(out_path)
    print(f"Wrote {out_path}")


if __name__ == "__main__":
    main()
