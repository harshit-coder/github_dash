// Releases page — merges to main across the org, grouped by date
(function () {
  const LS_TOKEN = "gh_dash_token";
  const LS_ORG = "gh_dash_org";
  const LS_RELEASE_BRANCH = "gh_dash_release_branch";
  const LS_RELEASE_SINCE = "gh_dash_release_since";
  const REPO_CONCURRENCY = 6;

  const $ = (s) => document.querySelector(s);
  const els = {
    orgInput: $("#orgInput"),
    branchInput: $("#branchInput"),
    sinceInput: $("#sinceInput"),
    fromDate: $("#fromDate"),
    toDate: $("#toDate"),
    scanBtn: $("#scanBtn"),
    exportBtn: $("#exportBtn"),
    settingsBtn: $("#settingsBtn"),
    settingsDialog: $("#settingsDialog"),
    settingsForm: $("#settingsForm"),
    tokenInput: $("#tokenInput"),
    searchInput: $("#searchInput"),
    prOnlyChk: $("#prOnlyChk"),
    content: $("#content"),
    progress: $("#progress"),
    progressFill: $("#progressFill"),
    progressLabel: $("#progressLabel"),
    statReleases: $("#statReleases"),
    statRepos: $("#statRepos"),
    statAuthors: $("#statAuthors"),
    statDays: $("#statDays"),
  };

  const state = {
    releases: [],     // { date, repo, kind: "pr"|"commit", title, author, when, url, number?, branch?, sha?, topics? }
    filter: "",
    labelFilter: "",
    fromDate: "",
    toDate: "",
    prOnly: true,
    runId: 0,
    branch: "main",
    since: null,
    org: "",
  };

  function init() {
    els.orgInput.value = localStorage.getItem(LS_ORG) || "Tower-Cloud";
    els.branchInput.value = localStorage.getItem(LS_RELEASE_BRANCH) || "main";
    els.sinceInput.value = localStorage.getItem(LS_RELEASE_SINCE) || "30";

    els.scanBtn.addEventListener("click", runScan);
    els.exportBtn.addEventListener("click", exportMarkdown);
    els.settingsBtn.addEventListener("click", () => {
      els.tokenInput.value = localStorage.getItem(LS_TOKEN) || "";
      els.settingsDialog.showModal();
    });
    els.settingsForm.addEventListener("submit", (e) => {
      if (e.submitter && e.submitter.value === "save") {
        localStorage.setItem(LS_TOKEN, els.tokenInput.value.trim());
      }
    });
    els.orgInput.addEventListener("change", () => localStorage.setItem(LS_ORG, els.orgInput.value.trim()));
    els.branchInput.addEventListener("change", () => localStorage.setItem(LS_RELEASE_BRANCH, els.branchInput.value.trim()));
    els.sinceInput.addEventListener("change", () => localStorage.setItem(LS_RELEASE_SINCE, els.sinceInput.value.trim()));
    els.searchInput.addEventListener("input", (e) => { state.filter = e.target.value.trim().toLowerCase(); render(); });
    els.prOnlyChk.addEventListener("change", (e) => { state.prOnly = e.target.checked; render(); });
    const labelFilterEl = document.getElementById("labelFilter");
    if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; render(); });
    if (els.fromDate) els.fromDate.addEventListener("change", (e) => { state.fromDate = e.target.value; render(); });
    if (els.toDate) els.toDate.addEventListener("change", (e) => { state.toDate = e.target.value; render(); });
  }

  async function runScan() {
    const token = localStorage.getItem(LS_TOKEN);
    if (!token) { showError("No token saved. Click Settings to add your GitHub token."); return; }
    const org = els.orgInput.value.trim();
    const branch = els.branchInput.value.trim() || "main";
    const days = Math.max(1, Math.min(365, parseInt(els.sinceInput.value, 10) || 30));
    const since = new Date(Date.now() - days * 24 * 3600 * 1000);

    state.org = org;
    state.branch = branch;
    state.since = since;
    const runId = ++state.runId;
    state.releases = [];
    els.content.innerHTML = "";
    showProgress("Loading repositories…", 0);

    try {
      const repos = await GH.loadRepos(token, org);
      if (runId !== state.runId) return;
      const active = repos.filter(r => !r.archived);
      if (!active.length) { hideProgress(); showError(`No repos accessible for "${org}".`); return; }

      let done = 0;
      await GH.pool(active, REPO_CONCURRENCY, async (repo) => {
        if (runId !== state.runId) return;
        try {
          const topics = repo.topics || [];
          const [prs, commits] = await Promise.all([
            fetchMergedPRs(token, repo, branch, since),
            fetchBranchCommits(token, repo, branch, since),
          ]);
          if (runId !== state.runId) return;
          for (const pr of prs) { pr.topics = topics; state.releases.push(pr); }
          // Only add commits that aren't already represented by a PR sha
          const prShas = new Set(prs.map(p => p.sha).filter(Boolean));
          for (const c of commits) if (!prShas.has(c.sha)) { c.topics = topics; state.releases.push(c); }
        } catch (e) {
          // swallow per-repo errors — surfaced in stats if nothing loads
        } finally {
          done++;
          setProgress(done / active.length, `${done}/${active.length} repos`);
          render();
        }
      });
      hideProgress();
      render();
    } catch (err) {
      hideProgress();
      showError(err.message);
    }
  }

  async function fetchMergedPRs(token, repo, branch, since) {
    const owner = repo.owner.login;
    const name = repo.name;
    const params = `state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=100`;
    const prs = await GH.ghPaginate(`/repos/${owner}/${name}/pulls?${params}`, token, { max: 300 }).catch(() => []);
    const out = [];
    for (const pr of prs) {
      if (!pr.merged_at) continue;
      const when = new Date(pr.merged_at);
      if (when < since) break; // list is sorted desc by updated; safe enough to stop
      out.push({
        kind: "pr",
        repo: repo.full_name,
        repoUrl: repo.html_url,
        title: pr.title,
        number: pr.number,
        author: pr.user ? pr.user.login : "unknown",
        authorUrl: pr.user ? pr.user.html_url : "",
        avatar: pr.user ? pr.user.avatar_url : "",
        when,
        date: when.toISOString().slice(0, 10),
        url: pr.html_url,
        branch,
        sourceBranch: pr.head ? pr.head.ref : "",
        sha: pr.merge_commit_sha || "",
      });
    }
    return out;
  }

  async function fetchBranchCommits(token, repo, branch, since) {
    const owner = repo.owner.login;
    const name = repo.name;
    // If pushed_at is older than since, skip entirely
    if (repo.pushed_at && new Date(repo.pushed_at) < since) return [];
    const params = new URLSearchParams({
      sha: branch,
      since: since.toISOString(),
      per_page: "100",
    });
    const commits = await GH.ghPaginate(`/repos/${owner}/${name}/commits?${params}`, token, { max: 300 }).catch(() => []);
    const out = [];
    for (const c of commits) {
      const when = new Date(c.commit?.committer?.date || c.commit?.author?.date || 0);
      if (when < since) continue;
      out.push({
        kind: "commit",
        repo: repo.full_name,
        repoUrl: repo.html_url,
        title: (c.commit?.message || "").split("\n")[0],
        number: null,
        author: c.author?.login || c.commit?.author?.name || "unknown",
        authorUrl: c.author?.html_url || "",
        avatar: c.author?.avatar_url || "",
        when,
        date: when.toISOString().slice(0, 10),
        url: c.html_url,
        branch,
        sha: c.sha,
        parents: (c.parents || []).length,
      });
    }
    return out;
  }

  function render() {
    els.content.innerHTML = "";

    // Populate label filter
    const labelSel = document.getElementById("labelFilter");
    if (labelSel) {
      const allTopics = new Set();
      for (const r of state.releases) for (const t of (r.topics || [])) allTopics.add(t);
      const sorted = Array.from(allTopics).sort();
      labelSel.innerHTML = `<option value="">All labels (${sorted.length})</option><option value="__none__">No label</option>` +
        sorted.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      labelSel.value = state.labelFilter;
    }

    const q = state.filter;
    const filtered = state.releases.filter(r => {
      if (state.labelFilter === "__none__" && (r.topics || []).length > 0) return false;
      if (state.labelFilter && state.labelFilter !== "__none__" && !(r.topics || []).includes(state.labelFilter)) return false;
      if (state.prOnly && r.kind !== "pr") return false;
      if (state.fromDate && r.date < state.fromDate) return false;
      if (state.toDate && r.date > state.toDate) return false;
      if (!q) return true;
      const hay = `${r.repo} ${r.title} ${r.author} ${r.sourceBranch || ""} ${(r.topics || []).join(" ")}`.toLowerCase();
      return hay.includes(q);
    });

    const authors = new Set(filtered.map(r => r.author));
    const repos = new Set(filtered.map(r => r.repo));
    const byDate = new Map();
    for (const r of filtered) {
      if (!byDate.has(r.date)) byDate.set(r.date, []);
      byDate.get(r.date).push(r);
    }

    els.statReleases.textContent = filtered.length;
    els.statRepos.textContent = repos.size;
    els.statAuthors.textContent = authors.size;
    els.statDays.textContent = byDate.size;

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = state.releases.length
        ? `<h2>No matches</h2><p class="muted">Adjust the filter.</p>`
        : `<h2>No releases in this window</h2><p class="muted">Try increasing the day range.</p>`;
      els.content.appendChild(empty);
      return;
    }

    const dates = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a));
    for (const d of dates) {
      const items = byDate.get(d).sort((a, b) => b.when - a.when);
      els.content.appendChild(renderDate(d, items));
    }
  }

  function renderDate(date, items) {
    const sec = document.createElement("section");
    sec.className = "conflict-card";
    const head = document.createElement("div");
    head.className = "conflict-head";
    head.innerHTML = `
      <div class="conflict-title">
        <strong>${formatDateHeader(date)}</strong>
        <span class="muted small" style="margin-left:8px">${items.length} release${items.length === 1 ? "" : "s"} · ${countDistinct(items, r => r.repo)} repo${countDistinct(items, r => r.repo) === 1 ? "" : "s"} · ${countDistinct(items, r => r.author)} author${countDistinct(items, r => r.author) === 1 ? "" : "s"}</span>
      </div>`;
    sec.appendChild(head);

    const table = document.createElement("table");
    table.className = "repo-table";
    table.innerHTML = `<thead><tr>
      <th>Time</th>
      <th>Repo</th>
      <th>Title</th>
      <th>Author</th>
      <th>Source → Target</th>
      <th></th>
    </tr></thead>`;
    const tbody = document.createElement("tbody");
    for (const r of items) {
      const tr = document.createElement("tr");
      const time = r.when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      const kindBadge = r.kind === "pr"
        ? `<span class="status-badge ok">PR #${r.number}</span>`
        : (r.parents >= 2 ? `<span class="status-badge warn">merge commit</span>` : `<span class="status-badge muted">direct commit</span>`);
      tr.innerHTML = `
        <td class="mono small">${escapeHtml(time)}</td>
        <td><a href="${r.repoUrl}" target="_blank" rel="noopener" class="mono">${escapeHtml(r.repo)}</a>${(r.topics || []).map(t => ` <span class="topic-badge">${escapeHtml(t)}</span>`).join("")}</td>
        <td>${kindBadge} <a href="${r.url}" target="_blank" rel="noopener">${escapeHtml(r.title)}</a></td>
        <td>${r.authorUrl ? `<a href="${r.authorUrl}" target="_blank" rel="noopener">@${escapeHtml(r.author)}</a>` : `@${escapeHtml(r.author)}`}</td>
        <td class="small">${r.sourceBranch ? `<span class="branch-tag">${escapeHtml(r.sourceBranch)}</span> → ` : ""}<span class="branch-tag">${escapeHtml(r.branch)}</span></td>
        <td class="num small">${r.sha ? `<a href="${r.repoUrl}/commit/${r.sha}" target="_blank" rel="noopener" class="mono">${r.sha.slice(0, 7)}</a>` : ""}</td>
      `;
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    sec.appendChild(table);
    return sec;
  }

  function exportMarkdown() {
    if (!state.releases.length) { showError("Nothing to export. Run a scan first."); return; }
    const q = state.filter;
    const items = state.releases.filter(r => {
      if (state.prOnly && r.kind !== "pr") return false;
      if (state.fromDate && r.date < state.fromDate) return false;
      if (state.toDate && r.date > state.toDate) return false;
      if (!q) return true;
      return `${r.repo} ${r.title} ${r.author}`.toLowerCase().includes(q);
    });

    const byDate = new Map();
    for (const r of items) { if (!byDate.has(r.date)) byDate.set(r.date, []); byDate.get(r.date).push(r); }
    const dates = Array.from(byDate.keys()).sort((a, b) => b.localeCompare(a));

    const lines = [];
    lines.push(`# Releases to \`${state.branch}\` — ${state.org}`);
    lines.push("");
    lines.push(`_Generated ${new Date().toLocaleString()} · since ${state.since.toISOString().slice(0, 10)} · ${items.length} release${items.length === 1 ? "" : "s"} across ${new Set(items.map(r => r.repo)).size} repo(s)_`);
    lines.push("");
    for (const d of dates) {
      const list = byDate.get(d).sort((a, b) => b.when - a.when);
      lines.push(`## ${formatDateHeader(d)} — ${list.length} release${list.length === 1 ? "" : "s"}`);
      lines.push("");
      lines.push(`| Time | Repo | Title | Author | Source → Target |`);
      lines.push(`|---|---|---|---|---|`);
      for (const r of list) {
        const time = r.when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const titleCell = r.kind === "pr"
          ? `[#${r.number}](${r.url}) ${escapeMd(r.title)}`
          : `[${r.sha ? r.sha.slice(0, 7) : "commit"}](${r.url}) ${escapeMd(r.title)}`;
        const srcDst = r.sourceBranch ? `\`${r.sourceBranch}\` → \`${r.branch}\`` : `→ \`${r.branch}\``;
        lines.push(`| ${time} | \`${r.repo}\` | ${titleCell} | @${r.author} | ${srcDst} |`);
      }
      lines.push("");
    }

    const iso = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    downloadFile(`releases-${state.org}-${iso}.md`, lines.join("\n"), "text/markdown");
  }

  function countDistinct(arr, fn) { return new Set(arr.map(fn)).size; }

  function formatDateHeader(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const today = new Date();
    const todayStr = today.toISOString().slice(0, 10);
    const yest = new Date(today.getTime() - 86400000).toISOString().slice(0, 10);
    const weekday = dt.toLocaleDateString(undefined, { weekday: "long", timeZone: "UTC" });
    const dateStr = dt.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
    if (ymd === todayStr) return `Today · ${dateStr}`;
    if (ymd === yest) return `Yesterday · ${dateStr}`;
    return `${weekday} · ${dateStr}`;
  }

  function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]); }
  function escapeMd(s) { return String(s).replace(/[|]/g, "\\|").replace(/\n/g, " "); }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function showError(msg) {
    const div = document.createElement("div");
    div.className = "error";
    div.textContent = msg;
    els.content.prepend(div);
  }
  function showProgress(label, frac) { els.progress.hidden = false; setProgress(frac, label); }
  function setProgress(frac, label) {
    els.progressFill.style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
    if (label) els.progressLabel.textContent = label;
  }
  function hideProgress() { els.progress.hidden = true; }

  init();
})();
