// Open Pull Requests across the org, bucketed by repo category
(function () {
  const LS_TOKEN = "gh_dash_token";
  const LS_ORG = "gh_dash_org";
  const STANDARD_BRANCHES = ["dev", "uat", "main"];
  const REPO_CONCURRENCY = 8;

  const $ = (s) => document.querySelector(s);
  const els = {
    orgInput: $("#orgInput"),
    scanBtn: $("#scanBtn"),
    exportBtn: $("#exportBtn"),
    settingsBtn: $("#settingsBtn"),
    settingsDialog: $("#settingsDialog"),
    settingsForm: $("#settingsForm"),
    tokenInput: $("#tokenInput"),
    searchInput: $("#searchInput"),
    includeDraft: $("#includeDraft"),
    content: $("#content"),
    progress: $("#progress"),
    progressFill: $("#progressFill"),
    progressLabel: $("#progressLabel"),
    statPrs: $("#statPrs"),
    statRepos: $("#statRepos"),
    statAuthors: $("#statAuthors"),
    statDrafts: $("#statDrafts"),
  };

  const state = {
    repos: [], // { full_name, owner, name, url, archived, workflows, missingBranches, prs: [] }
    filter: "",
    repoFilter: "",
    labelFilter: "",
    includeDraft: true,
    runId: 0,
    sortKey: "age", // age | count | name
    sortDir: "desc",
  };

  function init() {
    els.orgInput.value = localStorage.getItem(LS_ORG) || "Tower-Cloud";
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
    els.searchInput.addEventListener("input", (e) => { state.filter = e.target.value.trim().toLowerCase(); render(); });
    const repoFilterEl = document.getElementById("repoFilter");
    if (repoFilterEl) repoFilterEl.addEventListener("change", () => { state.repoFilter = repoFilterEl.value; render(); });
    const labelFilterEl = document.getElementById("labelFilter");
    if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; render(); });
    els.includeDraft.addEventListener("change", (e) => { state.includeDraft = e.target.checked; render(); });
  }

  async function runScan() {
    const token = localStorage.getItem(LS_TOKEN);
    if (!token) { showError("No token saved. Click Settings to add your GitHub token."); return; }
    const org = els.orgInput.value.trim();
    const runId = ++state.runId;
    state.repos = [];
    els.content.innerHTML = "";
    showProgress("Loading repositories…", 0);

    try {
      const repos = await GH.loadRepos(token, org);
      if (runId !== state.runId) return;
      if (!repos.length) { hideProgress(); showError(`No repos accessible for "${org}".`); return; }

      let done = 0;
      await GH.pool(repos, REPO_CONCURRENCY, async (repo) => {
        if (runId !== state.runId) return;
        try {
          const prs = await fetchOpenPRs(token, repo);
          if (!prs.length) return; // skip repos without open PRs
          // Enrich only repos with PRs — saves on rate limit
          const [workflows, missing] = await Promise.all([
            countWorkflows(token, repo.owner.login, repo.name),
            findMissingStandardBranches(token, repo.owner.login, repo.name),
          ]);
          state.repos.push({
            full_name: repo.full_name,
            owner: repo.owner.login,
            name: repo.name,
            url: repo.html_url,
            archived: !!repo.archived,
            topics: repo.topics || [],
            workflows,
            missingBranches: missing,
            prs,
          });
        } catch (_) { /* per-repo best effort */ }
        finally {
          done++;
          setProgress(done / repos.length, `${done}/${repos.length} repos`);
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

  async function fetchOpenPRs(token, repo) {
    const owner = repo.owner.login;
    const name = repo.name;
    const list = await GH.ghPaginate(
      `/repos/${owner}/${name}/pulls?state=open&sort=updated&direction=desc&per_page=100`,
      token, { max: 300 }
    ).catch(() => []);
    return list.map(pr => ({
      number: pr.number,
      title: pr.title,
      draft: !!pr.draft,
      url: pr.html_url,
      author: pr.user ? pr.user.login : "unknown",
      authorUrl: pr.user ? pr.user.html_url : "",
      head: pr.head ? pr.head.ref : "",
      base: pr.base ? pr.base.ref : "",
      createdAt: new Date(pr.created_at),
      updatedAt: new Date(pr.updated_at),
      labels: (pr.labels || []).map(l => l.name),
      reviewers: (pr.requested_reviewers || []).map(u => u.login),
    }));
  }

  async function countWorkflows(token, owner, name) {
    try {
      const { data } = await GH.gh(`/repos/${owner}/${name}/actions/workflows?per_page=1`, token);
      return typeof data.total_count === "number" ? data.total_count : 0;
    } catch (_) { return 0; }
  }

  async function findMissingStandardBranches(token, owner, name) {
    const checks = await Promise.all(STANDARD_BRANCHES.map(async (b) => {
      try {
        await GH.gh(`/repos/${owner}/${name}/branches/${encodeURIComponent(b)}`, token);
        return { b, exists: true };
      } catch (_) { return { b, exists: false }; }
    }));
    return checks.filter(c => !c.exists).map(c => c.b);
  }

  function render() {
    els.content.innerHTML = "";

    // Populate repo dropdown
    const repoSel = document.getElementById("repoFilter");
    if (repoSel) {
      const names = state.repos.map(r => r.full_name).sort();
      repoSel.innerHTML = `<option value="">All repos (${names.length})</option>` +
        names.map(n => `<option value="${n}">${n}</option>`).join("");
      repoSel.value = state.repoFilter;
    }

    // Populate label filter
    const labelSel = document.getElementById("labelFilter");
    if (labelSel) {
      const allTopics = new Set();
      for (const r of state.repos) for (const t of (r.topics || [])) allTopics.add(t);
      const sorted = Array.from(allTopics).sort();
      labelSel.innerHTML = `<option value="">All labels (${sorted.length})</option><option value="__none__">No label</option>` +
        sorted.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      labelSel.value = state.labelFilter;
    }

    // Filter PRs first, drop repos that now have none
    const q = state.filter;
    const reposFiltered = state.repos.filter(r => {
      if (state.repoFilter && r.full_name !== state.repoFilter) return false;
      if (state.labelFilter === "__none__" && (r.topics || []).length > 0) return false;
      if (state.labelFilter && state.labelFilter !== "__none__" && !(r.topics || []).includes(state.labelFilter)) return false;
      return true;
    }).map(r => {
      const prs = r.prs.filter(pr => {
        if (!state.includeDraft && pr.draft) return false;
        if (!q) return true;
        const hay = `${r.full_name} ${pr.title} ${pr.author} ${pr.head} ${pr.base} ${pr.labels.join(" ")}`.toLowerCase();
        return hay.includes(q);
      });
      return { ...r, prs };
    }).filter(r => r.prs.length > 0);

    // Stats
    const allPrs = reposFiltered.flatMap(r => r.prs);
    els.statPrs.textContent = allPrs.length;
    els.statRepos.textContent = reposFiltered.length;
    els.statAuthors.textContent = new Set(allPrs.map(p => p.author)).size;
    els.statDrafts.textContent = allPrs.filter(p => p.draft).length;

    if (!reposFiltered.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = state.repos.length
        ? `<h2>No matches</h2><p class="muted">Adjust the filter.</p>`
        : `<h2>No open PRs</h2><p class="muted">Nothing waiting — click Load to re-check.</p>`;
      els.content.appendChild(empty);
      return;
    }

    // Categorize repos
    const buckets = { missing: [], noCi: [], active: [], archived: [] };
    for (const r of reposFiltered) {
      if (r.archived) buckets.archived.push(r);
      else if ((r.missingBranches || []).length) buckets.missing.push(r);
      else if (r.workflows === 0) buckets.noCi.push(r);
      else buckets.active.push(r);
    }

    els.content.appendChild(renderSortBar());

    const order = [
      ["missing",  "⚠ Missing standard branches", "Missing one of dev / uat / main — review with care", "warn"],
      ["noCi",     "⚠ No CI/CD workflows",        "No GitHub Actions workflows configured", "warn"],
      ["active",   "Active",                      "Healthy repos with open PRs", "ok"],
      ["archived", "Archived",                    "Open PRs in archived repos — usually stale", "muted"],
    ];
    for (const [key, title, desc, tone] of order) {
      const list = buckets[key];
      if (!list.length) continue;
      sortRepoList(list);
      els.content.appendChild(renderCategory(title, desc, tone, list));
    }
  }

  function sortRepoList(list) {
    const { sortKey, sortDir } = state;
    const mul = sortDir === "asc" ? 1 : -1;
    const metric = (r) => {
      if (sortKey === "count") return r.prs.length;
      if (sortKey === "age") {
        // oldest PR age in ms; bigger means older — treat as "most stale first" when desc
        return r.prs.reduce((oldest, p) => Math.min(oldest, p.createdAt.getTime()), Infinity);
      }
      return r.full_name.toLowerCase();
    };
    list.sort((a, b) => {
      const av = metric(a), bv = metric(b);
      // For "age" smaller created time = older = should come first on desc. Invert.
      if (sortKey === "age") {
        if (av < bv) return -1 * mul;
        if (av > bv) return  1 * mul;
      } else {
        if (av < bv) return -1 * mul;
        if (av > bv) return  1 * mul;
      }
      return a.full_name.localeCompare(b.full_name);
    });
  }

  function renderSortBar() {
    const bar = document.createElement("div");
    bar.className = "sort-bar";
    const opts = [
      ["age",   "Oldest PR"],
      ["count", "PR count"],
      ["name",  "Repo name"],
    ];
    bar.innerHTML = `<span class="muted small">Sort by</span>` + opts.map(([k, label]) => {
      const active = state.sortKey === k;
      const arrow = active ? (state.sortDir === "asc" ? " ▲" : " ▼") : "";
      return `<button class="chip ${active ? "active" : ""}" data-key="${k}">${label}${arrow}</button>`;
    }).join("");
    bar.querySelectorAll("button.chip").forEach(btn => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.key;
        if (state.sortKey === key) state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
        else { state.sortKey = key; state.sortDir = key === "name" ? "asc" : "desc"; }
        render();
      });
    });
    return bar;
  }

  function renderCategory(title, desc, tone, repos) {
    const sec = document.createElement("section");
    sec.className = "conflict-card";
    const head = document.createElement("div");
    head.className = "conflict-head";
    const prCount = repos.reduce((s, r) => s + r.prs.length, 0);
    head.innerHTML = `
      <div class="conflict-title">
        <span class="status-badge ${tone}">${title}</span>
        <span class="muted small" style="margin-left:8px">${repos.length} repo${repos.length === 1 ? "" : "s"} · ${prCount} PR${prCount === 1 ? "" : "s"}</span>
        <div class="muted small" style="margin-top:2px">${escapeHtml(desc)}</div>
      </div>`;
    sec.appendChild(head);

    const table = document.createElement("table");
    table.className = "repo-table";
    table.innerHTML = `<thead><tr>
      <th>Repo / PR</th>
      <th>Author</th>
      <th>Branch</th>
      <th class="num">Opened</th>
      <th class="num">Updated</th>
      <th>Flags</th>
    </tr></thead>`;
    const tbody = document.createElement("tbody");
    for (const r of repos) {
      const flags = [];
      if (r.archived) flags.push(`<span class="status-badge muted">archived</span>`);
      if (r.workflows === 0) flags.push(`<span class="status-badge warn">no CI</span>`);
      if (r.missingBranches && r.missingBranches.length) flags.push(`<span class="status-badge warn">missing: ${escapeHtml(r.missingBranches.join(", "))}</span>`);
      const flagsHtml = flags.join(" ") || '<span class="muted small">—</span>';

      // Repo header row
      const repoRow = document.createElement("tr");
      repoRow.className = "repo-row";
      repoRow.innerHTML = `
        <td colspan="5"><a href="${r.url}" target="_blank" rel="noopener" class="mono"><strong>${escapeHtml(r.full_name)}</strong></a>${(r.topics || []).map(t => ` <span class="topic-badge">${escapeHtml(t)}</span>`).join("")} <span class="muted small">· ${r.prs.length} open PR${r.prs.length === 1 ? "" : "s"}</span></td>
        <td>${flagsHtml}</td>
      `;
      tbody.appendChild(repoRow);

      for (const pr of r.prs) {
        const tr = document.createElement("tr");
        const draftBadge = pr.draft ? `<span class="status-badge muted" style="margin-right:6px">draft</span>` : "";
        const labelsHtml = pr.labels.slice(0, 4).map(l => `<span class="status-badge muted" style="margin-left:4px">${escapeHtml(l)}</span>`).join("");
        tr.innerHTML = `
          <td style="padding-left:24px">${draftBadge}<a href="${pr.url}" target="_blank" rel="noopener">#${pr.number} ${escapeHtml(pr.title)}</a>${labelsHtml}</td>
          <td>${pr.authorUrl ? `<a href="${pr.authorUrl}" target="_blank" rel="noopener">@${escapeHtml(pr.author)}</a>` : `@${escapeHtml(pr.author)}`}</td>
          <td class="small"><span class="branch-tag">${escapeHtml(pr.head)}</span> → <span class="branch-tag">${escapeHtml(pr.base)}</span></td>
          <td class="num small" title="${escapeHtml(pr.createdAt.toISOString())}">${formatRelative(pr.createdAt)}</td>
          <td class="num small" title="${escapeHtml(pr.updatedAt.toISOString())}">${formatRelative(pr.updatedAt)}</td>
          <td></td>
        `;
        tbody.appendChild(tr);
      }
    }
    table.appendChild(tbody);
    sec.appendChild(table);
    return sec;
  }

  function exportMarkdown() {
    if (!state.repos.length) { showError("Nothing to export. Run a scan first."); return; }
    const q = state.filter;
    const reposFiltered = state.repos.map(r => {
      const prs = r.prs.filter(pr => {
        if (!state.includeDraft && pr.draft) return false;
        if (!q) return true;
        return `${r.full_name} ${pr.title} ${pr.author}`.toLowerCase().includes(q);
      });
      return { ...r, prs };
    }).filter(r => r.prs.length > 0);

    const buckets = { missing: [], noCi: [], active: [], archived: [] };
    for (const r of reposFiltered) {
      if (r.archived) buckets.archived.push(r);
      else if ((r.missingBranches || []).length) buckets.missing.push(r);
      else if (r.workflows === 0) buckets.noCi.push(r);
      else buckets.active.push(r);
    }

    const org = els.orgInput.value.trim();
    const total = reposFiltered.reduce((s, r) => s + r.prs.length, 0);
    const lines = [];
    lines.push(`# Open Pull Requests — ${org}`);
    lines.push("");
    lines.push(`_Generated ${new Date().toLocaleString()} · ${total} open PR${total === 1 ? "" : "s"} across ${reposFiltered.length} repo${reposFiltered.length === 1 ? "" : "s"}_`);
    lines.push("");

    const sections = [
      ["missing",  "⚠ Missing Standard Branches"],
      ["noCi",     "⚠ No CI/CD Workflows"],
      ["active",   "Active"],
      ["archived", "Archived"],
    ];
    for (const [key, title] of sections) {
      const list = buckets[key];
      if (!list.length) continue;
      sortRepoList(list);
      const count = list.reduce((s, r) => s + r.prs.length, 0);
      lines.push(`## ${title} (${list.length} repo${list.length === 1 ? "" : "s"} · ${count} PR${count === 1 ? "" : "s"})`);
      lines.push("");
      for (const r of list) {
        const flags = [];
        if (r.archived) flags.push("`archived`");
        if (r.workflows === 0) flags.push("`no-ci`");
        if (r.missingBranches && r.missingBranches.length) flags.push(`\`missing: ${r.missingBranches.join(",")}\``);
        lines.push(`### \`${r.full_name}\` ${flags.join(" ") ? "— " + flags.join(" ") : ""}`);
        lines.push("");
        lines.push(`| # | Title | Author | Branch | Opened | Updated |`);
        lines.push(`|---|---|---|---|---|---|`);
        for (const pr of r.prs) {
          const title = (pr.draft ? "_draft_ " : "") + escapeMd(pr.title);
          lines.push(`| [#${pr.number}](${pr.url}) | ${title} | @${pr.author} | \`${pr.head}\` → \`${pr.base}\` | ${formatRelative(pr.createdAt)} | ${formatRelative(pr.updatedAt)} |`);
        }
        lines.push("");
      }
    }

    const iso = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    downloadFile(`open-prs-${org}-${iso}.md`, lines.join("\n"), "text/markdown");
  }

  function formatRelative(d) {
    const diffMs = Date.now() - d.getTime();
    const sec = Math.floor(diffMs / 1000);
    if (sec < 60) return "just now";
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    if (day < 30) return `${day}d ago`;
    const mo = Math.floor(day / 30);
    if (mo < 12) return `${mo}mo ago`;
    return `${Math.floor(mo / 12)}y ago`;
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
