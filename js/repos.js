// Repositories overview page
(function () {
  const LS_TOKEN = "gh_dash_token";
  const LS_ORG = "gh_dash_org";
  const CONCURRENCY = 8;
  const STANDARD_BRANCHES = ["dev", "uat", "main"];

  const $ = (s) => document.querySelector(s);
  const els = {
    orgInput: $("#orgInput"),
    scanBtn: $("#scanBtn"),
    settingsBtn: $("#settingsBtn"),
    settingsDialog: $("#settingsDialog"),
    settingsForm: $("#settingsForm"),
    tokenInput: $("#tokenInput"),
    searchInput: $("#searchInput"),
    content: $("#content"),
    progress: $("#progress"),
    progressFill: $("#progressFill"),
    progressLabel: $("#progressLabel"),
    statTotal: $("#statTotal"),
    statActive: $("#statActive"),
    statArchived: $("#statArchived"),
    statPrivate: $("#statPrivate"),
  };

  const state = { repos: [], filter: "", labelFilter: "", runId: 0, sorts: {} };
  // sorts: { [sectionKey]: { key, dir } }  dir: "asc" | "desc"

  function init() {
    els.orgInput.value = localStorage.getItem(LS_ORG) || "Tower-Cloud";
    els.scanBtn.addEventListener("click", runScan);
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
    const labelFilterEl = document.getElementById("labelFilter");
    if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; render(); });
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

      state.repos = repos.map(r => ({
        full_name: r.full_name,
        name: r.name,
        owner: r.owner.login,
        url: r.html_url,
        private: r.private,
        archived: r.archived,
        default_branch: r.default_branch,
        description: r.description || "",
        pushed_at: r.pushed_at,
        updated_at: r.updated_at,
        language: r.language || "",
        topics: r.topics || [],
        branches: null,
        commits: null,
        loading: true,
      }));
      render();

      let done = 0;
      await GH.pool(state.repos, CONCURRENCY, async (repo) => {
        if (runId !== state.runId) return;
        try {
          const [branches, commits, workflows, missing] = await Promise.all([
            countViaPagination(token, `/repos/${repo.owner}/${repo.name}/branches?per_page=1`),
            countViaPagination(token, `/repos/${repo.owner}/${repo.name}/commits?per_page=1&sha=${encodeURIComponent(repo.default_branch || "")}`),
            countWorkflows(token, repo.owner, repo.name),
            findMissingStandardBranches(token, repo.owner, repo.name),
          ]);
          repo.branches = branches;
          repo.commits = commits;
          repo.workflows = workflows;
          repo.missingBranches = missing;
        } catch (e) {
          repo.error = e.message;
        } finally {
          repo.loading = false;
          done++;
          setProgress(done / state.repos.length, `${done}/${state.repos.length} repos`);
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

  async function findMissingStandardBranches(token, owner, name) {
    const checks = await Promise.all(STANDARD_BRANCHES.map(async (b) => {
      try {
        await GH.gh(`/repos/${owner}/${name}/branches/${encodeURIComponent(b)}`, token);
        return { b, exists: true };
      } catch (_) { return { b, exists: false }; }
    }));
    return checks.filter(c => !c.exists).map(c => c.b);
  }

  async function countWorkflows(token, owner, name) {
    try {
      const { data } = await GH.gh(`/repos/${owner}/${name}/actions/workflows?per_page=1`, token);
      return typeof data.total_count === "number" ? data.total_count : 0;
    } catch (_) { return 0; }
  }

  // Uses the Link header's "last" page number as a cheap total count.
  async function countViaPagination(token, path) {
    const { data, link } = await GH.gh(path, token);
    if (!Array.isArray(data)) return 0;
    if (!link) return data.length;
    const m = link.match(/<([^>]+)>;\s*rel="last"/);
    if (!m) return data.length;
    const u = new URL(m[1]);
    const last = parseInt(u.searchParams.get("page") || "1", 10);
    return last;
  }

  function render() {
    els.content.innerHTML = "";
    const total = state.repos.length;
    const archived = state.repos.filter(r => r.archived).length;
    const priv = state.repos.filter(r => r.private).length;
    els.statTotal.textContent = total;
    els.statActive.textContent = total - archived;
    els.statArchived.textContent = archived;
    els.statPrivate.textContent = priv;

    if (!total) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = `<h2>No results</h2><p class="muted">Click Load to begin.</p>`;
      els.content.appendChild(empty);
      return;
    }

    // Populate label filter
    const labelSel = document.getElementById("labelFilter");
    if (labelSel) {
      const allTopics = new Set();
      for (const r of state.repos) for (const t of r.topics) allTopics.add(t);
      const sorted = Array.from(allTopics).sort();
      labelSel.innerHTML = `<option value="">All labels (${sorted.length})</option><option value="__none__">No label</option>` +
        sorted.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      labelSel.value = state.labelFilter;
    }

    const q = state.filter;
    const filtered = state.repos.filter(r => {
      if (state.labelFilter === "__none__" && (r.topics || []).length > 0) return false;
      if (state.labelFilter && state.labelFilter !== "__none__" && !(r.topics || []).includes(state.labelFilter)) return false;
      if (!q) return true;
      return (r.full_name + " " + r.description + " " + r.language + " " + (r.topics || []).join(" ")).toLowerCase().includes(q);
    });

    const active = filtered.filter(r => !r.archived);
    const pending = active.filter(r => r.workflows == null);
    const ready = active.filter(r => r.workflows != null);
    const missingBr = ready.filter(r => (r.missingBranches || []).length > 0);
    const rest = ready.filter(r => (r.missingBranches || []).length === 0);
    const noWf = rest.filter(r => r.workflows === 0);
    const withWf = rest.filter(r => (r.workflows ?? 0) > 0);
    const arch = filtered.filter(r => r.archived);

    if (missingBr.length) els.content.appendChild(renderSection("missingBr", `Active · Missing dev/uat/main (${missingBr.length})`, missingBr, false, "warn"));
    if (noWf.length) els.content.appendChild(renderSection("noWf", `Active · No workflows (${noWf.length})`, noWf, false, "warn"));
    if (withWf.length) els.content.appendChild(renderSection("withWf", `Active · With workflows (${withWf.length})`, withWf, false));
    if (pending.length) els.content.appendChild(renderSection("pending", `Active · Loading (${pending.length})`, pending, false));
    if (arch.length) els.content.appendChild(renderSection("arch", `Archived (${arch.length})`, arch, true));
  }

  const SORT_ACCESSORS = {
    name: r => r.full_name.toLowerCase(),
    commits: r => r.commits ?? -1,
    branches: r => r.branches ?? -1,
    workflows: r => r.workflows ?? -1,
    language: r => (r.language || "").toLowerCase(),
    pushed: r => new Date(r.pushed_at || 0).getTime(),
  };

  function sortRepos(repos, sort) {
    const key = sort?.key || "pushed";
    const dir = sort?.dir || "desc";
    const acc = SORT_ACCESSORS[key];
    const mul = dir === "asc" ? 1 : -1;
    return [...repos].sort((a, b) => {
      const av = acc(a), bv = acc(b);
      if (av < bv) return -1 * mul;
      if (av > bv) return  1 * mul;
      return 0;
    });
  }

  function renderSection(sectionKey, title, repos, isArchived, tone) {
    const sort = state.sorts[sectionKey] || { key: "pushed", dir: "desc" };
    repos = sortRepos(repos, sort);
    const sec = document.createElement("section");
    sec.className = "conflict-card";
    const head = document.createElement("div");
    head.className = "conflict-head";
    const badge = isArchived
      ? ' <span class="status-badge muted" style="margin-left:8px">archived</span>'
      : tone === "warn"
        ? ' <span class="status-badge warn" style="margin-left:8px">no CI</span>'
        : "";
    head.innerHTML = `<div class="conflict-title"><strong>${title}</strong>${badge}</div>`;
    sec.appendChild(head);

    const table = document.createElement("table");
    table.className = "repo-table";
    table.dataset.section = sectionKey;
    const th = (key, label, cls = "") => {
      const active = sort.key === key;
      const arrow = active ? (sort.dir === "asc" ? " ▲" : " ▼") : "";
      return `<th class="sortable ${cls} ${active ? "active" : ""}" data-sort="${key}">${label}${arrow}</th>`;
    };
    table.innerHTML = `<thead><tr>
      ${th("name", "Repository")}
      ${th("commits", "Commits", "num")}
      ${th("branches", "Branches", "num")}
      ${th("workflows", "Workflows", "num")}
      ${th("language", "Language")}
      ${th("pushed", "Last updated")}
    </tr></thead>`;
    table.querySelectorAll("th.sortable").forEach(el => {
      el.addEventListener("click", () => {
        const key = el.dataset.sort;
        const cur = state.sorts[sectionKey] || { key: "pushed", dir: "desc" };
        const dir = cur.key === key ? (cur.dir === "asc" ? "desc" : "asc") : (key === "name" || key === "language" ? "asc" : "desc");
        state.sorts[sectionKey] = { key, dir };
        render();
      });
    });
    const tbody = document.createElement("tbody");
    for (const r of repos) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>
          <a href="${r.url}" target="_blank" rel="noopener" class="mono">${escapeHtml(r.full_name)}</a>
          ${r.private ? '<span class="status-badge muted" style="margin-left:6px">private</span>' : ""}
          ${(r.topics || []).map(t => `<span class="topic-badge">${escapeHtml(t)}</span>`).join("")}
          ${r.description ? `<div class="muted small">${escapeHtml(r.description)}</div>` : ""}
          ${r.missingBranches && r.missingBranches.length ? `<div class="small" style="color:var(--warn,#d29922)">missing: ${escapeHtml(r.missingBranches.join(", "))}</div>` : ""}
          ${r.error ? `<div class="small" style="color:var(--danger)">${escapeHtml(r.error)}</div>` : ""}
        </td>
        <td class="num">${r.loading ? '<span class="muted small">…</span>' : (r.commits ?? "—")}</td>
        <td class="num">${r.loading ? '<span class="muted small">…</span>' : (r.branches ?? "—")}</td>
        <td class="num">${r.loading ? '<span class="muted small">…</span>' : (r.workflows === 0 ? '<span style="color:var(--danger)">0</span>' : (r.workflows ?? "—"))}</td>
        <td>${escapeHtml(r.language || "—")}</td>
        <td title="${escapeHtml(r.pushed_at || "")}">${formatRelative(r.pushed_at)}</td>
      `;
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    sec.appendChild(table);
    return sec;
  }

  function formatRelative(iso) {
    if (!iso) return "—";
    const then = new Date(iso);
    const diffMs = Date.now() - then.getTime();
    const sec = Math.floor(diffMs / 1000);
    if (sec < 60) return "just now";
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const d = Math.floor(hr / 24);
    if (d < 30) return `${d}d ago`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return `${mo}mo ago`;
    return `${Math.floor(mo / 12)}y ago`;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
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
