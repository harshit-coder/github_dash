# Tower Cloud — Daily Commit Dashboard

Local static dashboard + Python report generator for monitoring daily developer activity across all repos in a GitHub org.

## Quick start

1. Open `index.html` in your browser (double-click).
2. Click **Settings** → paste a GitHub PAT with `contents:read`, `metadata:read`, `pull_requests:read` → Save.
3. Click **Refresh** to scan all repos for today's commits across all branches.
4. Click any commit in the left list to see full detail: title, full message, files changed, inline/side-by-side diff, and linked PRs.
5. Click **Export** to download `tower-report-YYYY-MM-DD.md` and `tower-report-YYYY-MM-DD.json` into your Downloads folder.

## Generating Word reports

### One-time setup

```bash
pip install -r requirements.txt
```

### Daily report

```bash
python generate_docx.py tower-report-2026-04-16.json
# → tower-daily-2026-04-16.docx
```

### Weekly / multi-day report

Put the daily JSONs in one folder (e.g. `reports/`):

```bash
python generate_docx.py reports/
# → tower-weekly-2026-04-10_to_2026-04-16.docx
```

Or pass them explicitly:

```bash
python generate_docx.py \
  tower-report-2026-04-14.json \
  tower-report-2026-04-15.json \
  tower-report-2026-04-16.json \
  -o my-week.docx
```

Weekly reports include:
- Aggregate metrics (total commits, +adds/−dels, branches, repos)
- Developer leaderboard (commits, active days, repos touched)
- Day-by-day breakdown with every commit's files, PRs, and messages

## Feeding reports to an AI tool

Both `.md` and `.json` exports are designed for this:

- `.md` — human-readable, fine for pasting into chat prompts.
- `.json` — structured, stable schema, best when the AI needs to compute summaries, filter by developer, compare days, etc.

Example prompt: *"Here's a weekly JSON export. Summarize what each developer worked on and flag any commits that look risky."*

## Files

```
github_dash/
├── index.html           Dashboard UI
├── styles.css           Theme + diff styling
├── js/
│   ├── github.js        REST client (repos, branches, commits, PRs)
│   ├── diff.js          Patch parser + inline/side-by-side renderers
│   ├── tree.js          File tree + list views
│   ├── detail.js        Detail pane renderer
│   ├── export.js        .md / .json exporter
│   └── app.js           Orchestration, list render, keyboard nav
├── generate_docx.py     JSON → .docx (daily + weekly)
├── requirements.txt     python-docx
└── README.md
```

## Keyboard shortcuts

- `j` / `k` — move selection down/up in the commit list
