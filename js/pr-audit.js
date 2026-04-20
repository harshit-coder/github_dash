// PR Audit — classify every PR against the branch-flow policy
// Policy:
//   critical: merged to main from dev, dev/*, uat, or uat/* (except release/hotfix/* or sync_dev)
//   critical: merged to uat from main (rare; normally sync_dev only)
//   warning : merged to uat from dev or dev/* (except release/bugfix/* or sync_dev)
//   compliant: release/hotfix/*->main, release/bugfix/*->uat, sync_dev->uat|dev, feature/*->dev, bugfix/*->dev
//   neutral : everything else
(function () {
  const TOKEN_KEY = "ghdash.token";
  const state = {
    repos: [],
    rows: [],
    filter: "",
    repoFilter: "",
    labelFilter: "",
    stateFilter: "all",
    fromDate: "",
    toDate: "",
    runId: 0,
  };

  const els = {
    scanBtn: document.getElementById("scanBtn"),
    exportBtn: document.getElementById("exportBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    orgInput: document.getElementById("orgInput"),
    sinceInput: document.getElementById("sinceInput"),
    fromDate: document.getElementById("fromDate"),
    toDate: document.getElementById("toDate"),
    searchInput: document.getElementById("searchInput"),
    stateFilter: document.getElementById("stateFilter"),
    content: document.getElementById("content"),
    progress: document.getElementById("progress"),
    progressFill: document.getElementById("progressFill"),
    progressLabel: document.getElementById("progressLabel"),
    statCritical: document.getElementById("statCritical"),
    statWarn: document.getElementById("statWarn"),
    statMerged: document.getElementById("statMerged"),
    statOpen: document.getElementById("statOpen"),
    statRepos: document.getElementById("statRepos"),
    settingsDialog: document.getElementById("settingsDialog"),
    tokenInput: document.getElementById("tokenInput"),
    settingsForm: document.getElementById("settingsForm"),
  };

  // ---- policy classifier ----
  function classifyPR(pr) {
    const base = (pr.base && pr.base.ref) || "";
    const head = (pr.head && pr.head.ref) || "";
    const merged = !!pr.merged_at;
    const b = base.toLowerCase();
    const h = head.toLowerCase();
    const isDevHead = h === "dev" || h.startsWith("dev/");
    const isUatHead = h === "uat" || h.startsWith("uat/");
    const isMainHead = h === "main" || h === "master";
    const isHotfix = h.startsWith("release/hotfix") || h.startsWith("hotfix/");
    const isBugfixRel = h.startsWith("release/bugfix") || h.startsWith("release/");
    const isSyncDev = h === "sync_dev" || h.startsWith("sync_dev/") || h.startsWith("sync/");

    // base = main
    if (b === "main" || b === "master") {
      if (isHotfix || isSyncDev) return { level: "compliant", reason: "hotfix→main" };
      if (isDevHead) return { level: "critical", reason: "dev→main (direct)" };
      if (isUatHead) return { level: "critical", reason: "uat→main (no release/hotfix)" };
      return { level: "neutral", reason: `${head}→main` };
    }
    // base = uat
    if (b === "uat") {
      if (isBugfixRel || isSyncDev) return { level: "compliant", reason: "release/bugfix→uat" };
      if (isDevHead) return { level: "warning", reason: "dev→uat (no release branch)" };
      if (isMainHead) return { level: "critical", reason: "main→uat (direct)" };
      return { level: "neutral", reason: `${head}→uat` };
    }
    // base = dev
    if (b === "dev") {
      if (isSyncDev) return { level: "compliant", reason: "sync_dev→dev" };
      return { level: "neutral", reason: `${head}→dev` };
    }
    return { level: "neutral", reason: `${head}→${base}` };
  }

  // ---- API ----
  async function fetchPRs(token, repo, since) {
    const owner = repo.owner.login;
    const name = repo.name;
    const out = [];
    let url = `/repos/${owner}/${name}/pulls?state=all&sort=updated&direction=desc&per_page=100`;
    let pages = 0;
    while (url && pages < 20) {
      const { data, link } = await GH.gh(url, token);
      if (!Array.isArray(data)) break;
      let stop = false;
      for (const pr of data) {
        const when = new Date(pr.updated_at);
        if (since && when < since) { stop = true; break; }
        out.push(pr);
      }
      if (stop) break;
      const m = link && link.match(/<([^>]+)>;\s*rel="next"/);
      url = m ? m[1] : null;
      pages++;
    }
    return out;
  }

  // ---- GraphQL fast path: one query pulls every repo + every PR at once ----
  async function graphql(token, query, variables) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    });
    if (res.status === 401) {
      const err = new Error("401 Unauthorized");
      err.status = 401;
      throw err;
    }
    if (!res.ok) throw new Error(`GraphQL ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    if (json.errors && json.errors.length) throw new Error(json.errors.map(e => e.message).join("; "));
    return json.data;
  }

  const GQL_QUERY = `
    query($org: String!, $after: String) {
      rateLimit { remaining resetAt }
      organization(login: $org) {
        repositories(first: 50, after: $after, orderBy: {field: PUSHED_AT, direction: DESC}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            name nameWithOwner url isArchived pushedAt
            repositoryTopics(first: 20) { nodes { topic { name } } }
            pullRequests(first: 100, orderBy: {field: UPDATED_AT, direction: DESC}) {
              nodes {
                number url title state isDraft
                createdAt updatedAt mergedAt closedAt
                author { login ... on User { url } }
                baseRefName headRefName
              }
            }
          }
        }
      }
    }`;

  async function scan() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) { openSettings(); return; }
    const org = els.orgInput.value.trim();
    if (!org) return;
    const days = parseInt(els.sinceInput.value, 10) || 60;
    const since = new Date(Date.now() - days * 86400000);

    const runId = ++state.runId;
    state.repos = [];
    state.rows = [];
    setProgress(true, "GraphQL: fetching org…", 5);

    let after = null;
    let repoCount = 0, prCount = 0, page = 0;
    const t0 = performance.now();

    try {
      while (true) {
        if (runId !== state.runId) return;
        page++;
        const data = await graphql(token, GQL_QUERY, { org, after });
        const o = data.organization;
        if (!o) throw new Error(`Org "${org}" not visible with this token`);
        for (const repo of o.repositories.nodes) {
          repoCount++;
          const repoTopics = (repo.repositoryTopics?.nodes || []).map(n => n.topic.name);
          // Window prefilter — skip if last push is older than since
          if (repo.pushedAt && new Date(repo.pushedAt) < since) continue;
          for (const pr of repo.pullRequests.nodes) {
            if (new Date(pr.updatedAt) < since) continue;
            prCount++;
            const shaped = {
              number: pr.number,
              html_url: pr.url,
              title: pr.title,
              state: pr.state.toLowerCase() === "merged" ? "closed" : pr.state.toLowerCase(),
              draft: pr.isDraft,
              merged_at: pr.mergedAt,
              closed_at: pr.closedAt,
              updated_at: pr.updatedAt,
              user: pr.author ? { login: pr.author.login, html_url: pr.author.url || `https://github.com/${pr.author.login}` } : null,
              head: { ref: pr.headRefName },
              base: { ref: pr.baseRefName },
            };
            state.rows.push({
              repo_full: repo.nameWithOwner,
              repo_url: repo.url,
              archived: repo.isArchived,
              topics: repoTopics,
              pr: shaped,
              cls: classifyPR(shaped),
            });
          }
        }
        setProgress(true, `Page ${page} · ${repoCount} repos · ${prCount} PRs · rate=${data.rateLimit.remaining}`, Math.min(95, 10 + page * 15));
        if (!o.repositories.pageInfo.hasNextPage) break;
        after = o.repositories.pageInfo.endCursor;
      }
      const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
      els.statRepos.textContent = String(repoCount);
      setProgress(true, `Done in ${elapsed}s · ${repoCount} repos · ${prCount} PRs`, 100);
      setTimeout(() => setProgress(false), 1500);
      render();
    } catch (e) {
      setProgress(false);
      if (e.status === 401) {
        setProgress(true, "GraphQL 401 — falling back to REST…", 5);
        console.warn("GraphQL 401. Token likely lacks read:org (classic) or org access (fine-grained). Falling back to REST.");
        return scanRest();
      }
      alert(`GraphQL scan failed: ${e.message}\n\nClick REST for the slower fallback.`);
    }
  }

  async function scanRest() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) { openSettings(); return; }
    const org = els.orgInput.value.trim();
    if (!org) return;
    const days = parseInt(els.sinceInput.value, 10) || 60;
    const since = new Date(Date.now() - days * 86400000);

    const runId = ++state.runId;
    setProgress(true, "REST: loading repos…", 0);
    state.repos = [];
    state.rows = [];

    const repos = await GH.loadRepos(token, org);
    if (runId !== state.runId) return;
    const active = repos.filter(r => !r.disabled && (!r.pushed_at || new Date(r.pushed_at) >= since));
    state.repos = active;
    els.statRepos.textContent = String(active.length);

    let done = 0;
    await GH.pool(active, 12, async (repo) => {
      if (runId !== state.runId) return;
      try {
        const prs = await fetchPRs(token, repo, since);
        for (const pr of prs) {
          const cls = classifyPR(pr);
          state.rows.push({ repo_full: repo.full_name, repo_url: repo.html_url, archived: repo.archived, topics: repo.topics || [], pr, cls });
        }
      } catch (e) {
        state.rows.push({ repo_full: repo.full_name, repo_url: repo.html_url, archived: repo.archived, topics: repo.topics || [], pr: null, cls: null, error: e.message });
      }
      done++;
      setProgress(true, `${done}/${active.length} repos · ${state.rows.length} PRs`, done / active.length * 100);
    });

    if (runId !== state.runId) return;
    setProgress(false);
    render();
  }

  // ---- render ----
  function matchesFilter(row) {
    if (state.repoFilter && row.repo_full !== state.repoFilter) return false;
    if (state.labelFilter === "__none__" && (row.topics || []).length > 0) return false;
    if (state.labelFilter && state.labelFilter !== "__none__" && !(row.topics || []).includes(state.labelFilter)) return false;
    const f = state.filter.toLowerCase();
    if (f) {
      const pr = row.pr;
      const hay = [
        row.repo_full,
        pr?.title,
        pr?.user?.login,
        pr?.head?.ref,
        pr?.base?.ref,
        String(pr?.number || ""),
      ].join(" ").toLowerCase();
      if (!hay.includes(f)) return false;
    }
    if (state.stateFilter !== "all") {
      const pr = row.pr;
      if (!pr) return false;
      const isMerged = !!pr.merged_at;
      const isOpen = pr.state === "open";
      if (state.stateFilter === "merged" && !isMerged) return false;
      if (state.stateFilter === "open" && !isOpen) return false;
      if (state.stateFilter === "closed" && (isOpen || isMerged)) return false;
    }
    if (state.fromDate || state.toDate) {
      const pr = row.pr;
      if (!pr) return false;
      const when = pr.merged_at || pr.closed_at || pr.updated_at;
      const day = when ? when.slice(0, 10) : "";
      if (state.fromDate && day < state.fromDate) return false;
      if (state.toDate && day > state.toDate) return false;
    }
    return true;
  }

  function bucketRow(row) {
    if (!row.pr) return null;
    if (row.pr.merged_at) {
      if (row.cls.level === "critical") return "critical";
      if (row.cls.level === "warning") return "warning";
      return "compliant";
    }
    return row.pr.state === "open" ? "open" : "closed";
  }

  function populateRepoFilter() {
    const sel = document.getElementById("repoFilter");
    if (!sel) return;
    const names = Array.from(new Set(state.rows.map(r => r.repo_full))).sort();
    sel.innerHTML = `<option value="">All repos (${names.length})</option>` +
      names.map(n => `<option value="${n}">${n}</option>`).join("");
    sel.value = state.repoFilter;
  }

  function populateLabelFilter() {
    const sel = document.getElementById("labelFilter");
    if (!sel) return;
    const allTopics = new Set();
    for (const r of state.rows) for (const t of (r.topics || [])) allTopics.add(t);
    const sorted = Array.from(allTopics).sort();
    sel.innerHTML = `<option value="">All labels (${sorted.length})</option><option value="__none__">No label</option>` +
      sorted.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
    sel.value = state.labelFilter;
  }

  function render() {
    populateRepoFilter();
    populateLabelFilter();
    const rows = state.rows.filter(matchesFilter);
    const groups = { critical: [], warning: [], compliant: [], open: [], closed: [] };
    for (const r of rows) {
      const b = bucketRow(r);
      if (b) groups[b].push(r);
    }
    // stats
    const mergedAll = state.rows.filter(r => r.pr && r.pr.merged_at);
    els.statCritical.textContent = String(mergedAll.filter(r => r.cls.level === "critical").length);
    els.statWarn.textContent = String(mergedAll.filter(r => r.cls.level === "warning").length);
    els.statMerged.textContent = String(mergedAll.length);
    els.statOpen.textContent = String(state.rows.filter(r => r.pr && r.pr.state === "open").length);

    els.content.innerHTML = "";
    if (!rows.length) {
      els.content.innerHTML = `<div class="empty"><h2>No PRs match</h2></div>`;
      return;
    }

    els.content.appendChild(renderAlertBanner(groups.critical, groups.warning));
    els.content.appendChild(renderCategory("🚨 Critical policy violations", "critical", groups.critical, "danger"));
    els.content.appendChild(renderCategory("⚠ Warnings (dev → uat direct)", "warning", groups.warning, "warn"));
    els.content.appendChild(renderCategoryGroupedByDate("✓ Compliant merges", "compliant", groups.compliant));
    els.content.appendChild(renderCategory("Open PRs", "open", groups.open, ""));
    els.content.appendChild(renderCategory("Closed (unmerged)", "closed", groups.closed, ""));
  }

  function renderAlertBanner(critical, warning) {
    const div = document.createElement("section");
    div.className = "category-section";
    if (!critical.length && !warning.length) {
      div.innerHTML = `<div class="stat" style="border-color:rgba(63,185,80,0.4);padding:14px">
        <strong style="color:var(--success)">✓ All merges compliant</strong>
        <span class="muted small"> — no dev→main, uat→main, or dev→uat direct merges in this window.</span>
      </div>`;
      return div;
    }
    const c = critical.length;
    const w = warning.length;
    div.innerHTML = `<div class="stat" style="border-color:rgba(248,81,73,0.5);padding:14px">
      <strong style="color:var(--danger)">Policy violations detected</strong><br>
      <span class="muted small">${c} critical · ${w} warning · New policy: PRs must go through <code>release/bugfix/*→uat</code> and <code>release/hotfix/*→main</code>. Post-release sync via <code>sync_dev</code> branch.</span>
    </div>`;
    return div;
  }

  function renderCategory(title, key, rows, severity) {
    const sec = document.createElement("section");
    sec.className = "category-section";
    const count = rows.length;
    const color = severity === "danger" ? "var(--danger)" : severity === "warn" ? "#d29922" : "inherit";
    sec.innerHTML = `<h2 class="section-header" style="color:${color}">${title} <span class="muted small">(${count})</span></h2>`;
    if (!count) {
      sec.innerHTML += `<p class="muted small">None.</p>`;
      return sec;
    }
    const table = document.createElement("table");
    table.className = "repo-table";
    table.innerHTML = `<thead><tr>
      <th>Repository</th><th>PR</th><th>Title</th><th>Author</th>
      <th>Head → Base</th><th>State</th><th>Reason</th><th>When</th>
    </tr></thead><tbody></tbody>`;
    const tbody = table.querySelector("tbody");
    rows.sort((a, b) => prDate(b) - prDate(a));
    for (const r of rows) tbody.appendChild(renderRow(r));
    sec.appendChild(table);
    return sec;
  }

  function renderCategoryGroupedByDate(title, key, rows) {
    const sec = document.createElement("section");
    sec.className = "category-section";
    sec.innerHTML = `<h2 class="section-header">${title} <span class="muted small">(${rows.length})</span></h2>`;
    if (!rows.length) {
      sec.innerHTML += `<p class="muted small">None.</p>`;
      return sec;
    }
    const byDay = new Map();
    for (const r of rows) {
      const day = (r.pr.merged_at || r.pr.updated_at || "").slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(r);
    }
    const days = Array.from(byDay.keys()).sort().reverse();
    for (const day of days) {
      const h3 = document.createElement("h3");
      h3.className = "muted small";
      h3.style.marginTop = "14px";
      h3.textContent = `${day} · ${byDay.get(day).length} PR${byDay.get(day).length === 1 ? "" : "s"}`;
      sec.appendChild(h3);
      const table = document.createElement("table");
      table.className = "repo-table";
      table.innerHTML = `<thead><tr>
        <th>Repository</th><th>PR</th><th>Title</th><th>Author</th>
        <th>Head → Base</th><th>State</th><th>Reason</th><th>When</th>
      </tr></thead><tbody></tbody>`;
      const tbody = table.querySelector("tbody");
      for (const r of byDay.get(day).sort((a,b)=>prDate(b)-prDate(a))) tbody.appendChild(renderRow(r));
      sec.appendChild(table);
    }
    return sec;
  }

  function prDate(r) {
    const pr = r.pr;
    return new Date(pr?.merged_at || pr?.closed_at || pr?.updated_at || 0).getTime();
  }

  function renderRow(r) {
    const tr = document.createElement("tr");
    const pr = r.pr;
    if (!pr) {
      tr.innerHTML = `<td>${escapeHtml(r.repo_full)}</td><td colspan="7" class="muted small">Error: ${escapeHtml(r.error || "unknown")}</td>`;
      return tr;
    }
    const stateLbl = pr.merged_at ? `<span style="color:#a371f7">merged</span>`
      : pr.state === "open" ? `<span style="color:var(--success)">open</span>${pr.draft ? " · draft" : ""}`
      : `<span class="muted">closed</span>`;
    const when = pr.merged_at || pr.closed_at || pr.updated_at;
    const whenStr = when ? new Date(when).toISOString().slice(0, 16).replace("T", " ") : "";
    const levelColor = r.cls.level === "critical" ? "var(--danger)"
      : r.cls.level === "warning" ? "#d29922"
      : r.cls.level === "compliant" ? "var(--success)" : "inherit";
    tr.innerHTML = `
      <td><a href="${r.repo_url}" target="_blank" rel="noopener" class="mono">${escapeHtml(r.repo_full)}</a>${r.archived ? ' <span class="muted small">[archived]</span>' : ""}${(r.topics || []).map(t => ` <span class="topic-badge">${escapeHtml(t)}</span>`).join("")}</td>
      <td><a href="${pr.html_url}" target="_blank" rel="noopener" class="mono">#${pr.number}</a></td>
      <td>${escapeHtml(pr.title || "")}</td>
      <td>${pr.user ? `<a href="${pr.user.html_url}" target="_blank" rel="noopener">${escapeHtml(pr.user.login)}</a>` : ""}</td>
      <td class="mono small"><span>${escapeHtml(pr.head?.ref || "")}</span> → <span>${escapeHtml(pr.base?.ref || "")}</span></td>
      <td>${stateLbl}</td>
      <td style="color:${levelColor}">${escapeHtml(r.cls.reason)}</td>
      <td class="mono small">${whenStr}</td>
    `;
    return tr;
  }

  function exportMarkdown() {
    const rows = state.rows.filter(matchesFilter);
    const merged = rows.filter(r => r.pr && r.pr.merged_at);
    const crit = merged.filter(r => r.cls.level === "critical");
    const warn = merged.filter(r => r.cls.level === "warning");
    const comp = merged.filter(r => r.cls.level === "compliant" || r.cls.level === "neutral");
    const open = rows.filter(r => r.pr && r.pr.state === "open");

    const lines = [];
    lines.push(`# PR Audit — ${els.orgInput.value.trim()}`);
    lines.push(`Generated ${new Date().toISOString()}`);
    lines.push("");
    lines.push(`**Policy:** \`dev→main\` / \`uat→main\` = CRITICAL · \`dev→uat\` = WARNING. Use \`release/bugfix/*→uat\`, \`release/hotfix/*→main\`, and \`sync_dev\` for post-release sync.`);
    lines.push("");
    lines.push(`| | Count |`);
    lines.push(`|---|---|`);
    lines.push(`| 🚨 Critical violations | ${crit.length} |`);
    lines.push(`| ⚠ Warnings | ${warn.length} |`);
    lines.push(`| ✓ Compliant merges | ${comp.length} |`);
    lines.push(`| Open PRs | ${open.length} |`);
    lines.push("");

    const block = (title, list) => {
      lines.push(`## ${title} (${list.length})`);
      if (!list.length) { lines.push("_None._"); lines.push(""); return; }
      lines.push(`| Repo | PR | Title | Author | Flow | Reason | When |`);
      lines.push(`|---|---|---|---|---|---|---|`);
      list.sort((a,b)=>prDate(b)-prDate(a));
      for (const r of list) {
        const pr = r.pr;
        const when = (pr.merged_at || pr.closed_at || pr.updated_at || "").slice(0, 10);
        lines.push(`| ${r.repo_full} | [#${pr.number}](${pr.html_url}) | ${mdEscape(pr.title)} | ${pr.user?.login || ""} | \`${pr.head?.ref}\`→\`${pr.base?.ref}\` | ${r.cls.reason} | ${when} |`);
      }
      lines.push("");
    };
    block("🚨 Critical policy violations", crit);
    block("⚠ Warnings (dev → uat direct)", warn);
    block("Open PRs", open);
    block("✓ Compliant / neutral merges", comp);

    const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `pr-audit-${els.orgInput.value.trim()}-${new Date().toISOString().slice(0,10)}.md`;
    a.click();
  }

  function mdEscape(s) { return String(s || "").replace(/\|/g, "\\|").replace(/\n/g, " "); }
  function escapeHtml(s) { return String(s || "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }

  function setProgress(show, label = "", pct = 0) {
    els.progress.hidden = !show;
    els.progressFill.style.width = `${pct}%`;
    els.progressLabel.textContent = label;
  }

  function openSettings() {
    els.tokenInput.value = localStorage.getItem(TOKEN_KEY) || "";
    els.settingsDialog.showModal();
  }

  function loadFromJson(payload) {
    state.runId++;
    state.rows = [];
    state.repos = [];
    const repos = Array.isArray(payload.results) ? payload.results : [];
    state.repos = repos;
    for (const r of repos) {
      if (r.error) {
        state.rows.push({ repo_full: r.repo, repo_url: r.url || `https://github.com/${r.repo}`, archived: r.archived, pr: null, cls: null, error: r.error });
        continue;
      }
      for (const pr of r.prs || []) {
        // Reshape to the GitHub-API-like object renderRow expects
        const shaped = {
          number: pr.number,
          html_url: pr.url,
          title: pr.title,
          state: pr.state,
          draft: pr.draft,
          merged_at: pr.merged_at,
          closed_at: pr.closed_at,
          updated_at: pr.updated_at,
          user: pr.author ? { login: pr.author, html_url: `https://github.com/${pr.author}` } : null,
          head: { ref: pr.head },
          base: { ref: pr.base },
        };
        state.rows.push({
          repo_full: r.repo,
          repo_url: r.url || `https://github.com/${r.repo}`,
          archived: r.archived,
          pr: shaped,
          cls: { level: pr.level, reason: pr.reason },
        });
      }
    }
    els.statRepos.textContent = String(repos.length);
    const meta = `${repos.length} repos · ${state.rows.length} PRs · from ${payload.generated_at || "JSON"}`;
    setProgress(true, meta, 100);
    setTimeout(() => setProgress(false), 1500);
    render();
  }

  const jsonInput = document.getElementById("jsonInput");
  if (jsonInput) {
    jsonInput.addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const payload = JSON.parse(reader.result);
          loadFromJson(payload);
        } catch (err) {
          alert("Could not parse JSON: " + err.message);
        }
      };
      reader.readAsText(file);
      e.target.value = "";
    });
  }

  const restBtn = document.getElementById("restScanBtn");
  if (restBtn) restBtn.addEventListener("click", scanRest);

  els.scanBtn.addEventListener("click", scan);
  els.exportBtn.addEventListener("click", exportMarkdown);
  els.settingsBtn.addEventListener("click", openSettings);
  els.settingsForm.addEventListener("submit", (e) => {
    if (e.submitter && e.submitter.value === "save") {
      const v = els.tokenInput.value.trim();
      if (v) localStorage.setItem(TOKEN_KEY, v);
    }
  });
  els.searchInput.addEventListener("input", () => { state.filter = els.searchInput.value; render(); });
  const repoFilterEl = document.getElementById("repoFilter");
  if (repoFilterEl) repoFilterEl.addEventListener("change", () => { state.repoFilter = repoFilterEl.value; render(); });
  const labelFilterEl = document.getElementById("labelFilter");
  if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; render(); });
  els.stateFilter.addEventListener("change", () => { state.stateFilter = els.stateFilter.value; render(); });
  els.fromDate.addEventListener("change", () => { state.fromDate = els.fromDate.value; render(); });
  els.toDate.addEventListener("change", () => { state.toDate = els.toDate.value; render(); });
})();
