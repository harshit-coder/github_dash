// Merge conflict alerts page
(function () {
  const LS_TOKEN = "gh_dash_token";
  const LS_ORG = "gh_dash_org";
  const LS_BRANCHES = "gh_dash_conflict_branches";
  const REPO_TIMEOUT_MS = 45000;
  const PAIR_CONCURRENCY = 3;
  const REPO_CONCURRENCY = 5;

  const $ = (s) => document.querySelector(s);
  const els = {
    orgInput: $("#orgInput"),
    branchesInput: $("#branchesInput"),
    scanBtn: $("#scanBtn"),
    exportBtn: $("#exportBtn"),
    deepCheckInput: $("#deepCheckInput"),
    settingsBtn: $("#settingsBtn"),
    settingsDialog: $("#settingsDialog"),
    settingsForm: $("#settingsForm"),
    tokenInput: $("#tokenInput"),
    content: $("#content"),
    searchInput: $("#searchInput"),
    onlyConflictsChk: $("#onlyConflictsChk"),
    progress: $("#progress"),
    progressFill: $("#progressFill"),
    progressLabel: $("#progressLabel"),
    statRepos: $("#statRepos"),
    statPairs: $("#statPairs"),
    statConflicts: $("#statConflicts"),
    statClean: $("#statClean"),
  };

  const state = {
    results: [],      // [{ repo, pairs: [{a,b,status,files,ahead,behind,mergeBase,error}] }]
    filter: "",
    labelFilter: "",
    onlyConflicts: false,
    runId: 0,
    sortKey: "conflicts", // conflicts | files | pairs | name
    sortDir: "desc",
    deep: null, // { generatedAt, byRepo: { "owner/name": { pairsByKey: { "a|b": {status, conflicted_files} } } } }
  };

  function init() {
    els.orgInput.value = localStorage.getItem(LS_ORG) || "Tower-Cloud";
    els.branchesInput.value = localStorage.getItem(LS_BRANCHES) || "dev,uat,main";

    els.scanBtn.addEventListener("click", runScan);
    els.exportBtn.addEventListener("click", exportMarkdown);
    els.deepCheckInput.addEventListener("change", loadDeepCheck);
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
    els.branchesInput.addEventListener("change", () => localStorage.setItem(LS_BRANCHES, els.branchesInput.value.trim()));
    els.searchInput.addEventListener("input", (e) => { state.filter = e.target.value.trim().toLowerCase(); render(); });
    els.onlyConflictsChk.addEventListener("change", (e) => { state.onlyConflicts = e.target.checked; render(); });
    const labelFilterEl = document.getElementById("labelFilter");
    if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; render(); });
  }

  function parseBranches() {
    return els.branchesInput.value.split(",").map(s => s.trim()).filter(Boolean);
  }

  function allPairs(branches) {
    const out = [];
    for (let i = 0; i < branches.length; i++) {
      for (let j = i + 1; j < branches.length; j++) out.push([branches[i], branches[j]]);
    }
    return out;
  }

  async function runScan() {
    const token = localStorage.getItem(LS_TOKEN);
    if (!token) { showError("No token saved. Click Settings to add your GitHub token."); return; }
    const org = els.orgInput.value.trim();
    const branches = parseBranches();
    if (!branches.length) { showError("No branches specified."); return; }
    const pairs = allPairs(branches);

    const runId = ++state.runId;
    state.results = [];
    els.content.innerHTML = "";
    showProgress("Loading repositories…", 0);

    try {
      const repos = await GH.loadRepos(token, org);
      if (runId !== state.runId) return;
      if (!repos.length) { hideProgress(); showError(`No repos accessible for "${org}".`); return; }

      let done = 0;
      const inflight = new Set();
      const tick = () => {
        const active = Array.from(inflight).slice(0, 2).join(", ");
        const extra = inflight.size > 2 ? ` +${inflight.size - 2}` : "";
        setProgress(done / repos.length,
          `${done}/${repos.length} repos scanned` + (active ? ` · ${active}${extra}` : ""));
      };

      await GH.pool(repos, REPO_CONCURRENCY, async (repo) => {
        if (runId !== state.runId) return;
        inflight.add(repo.name); tick();
        try {
          const result = await GH.withTimeout(
            scanRepo(token, repo, branches, pairs), REPO_TIMEOUT_MS, repo.full_name
          );
          if (runId !== state.runId) return;
          if (result) {
            state.results.push(result);
            render();
          }
        } catch (e) {
          state.results.push({ repo: repo.full_name, error: e.message, pairs: [], archived: !!repo.archived, topics: repo.topics || [] });
          render();
        } finally {
          inflight.delete(repo.name); done++; tick();
        }
      });

      if (runId !== state.runId) return;
      hideProgress();
      render();
    } catch (err) {
      hideProgress();
      showError(err.message);
    }
  }

  async function scanRepo(token, repo, wantedBranches, pairs) {
    const owner = repo.owner.login;
    const name = repo.name;
    const meta = { archived: !!repo.archived };

    // Fetch branches + workflow count in parallel
    const [allBranches, workflows] = await Promise.all([
      GH.ghPaginate(`/repos/${owner}/${name}/branches?per_page=100`, token, { max: 500 }).catch(() => []),
      GH.gh(`/repos/${owner}/${name}/actions/workflows?per_page=1`, token)
        .then(r => (typeof r.data.total_count === "number" ? r.data.total_count : 0))
        .catch(() => 0),
    ]);
    meta.workflows = workflows;

    const existing = new Set(allBranches.map(b => b.name));
    const presentWanted = wantedBranches.filter(b => existing.has(b));
    const missingWanted = wantedBranches.filter(b => !existing.has(b));
    meta.missingBranches = missingWanted;
    if (presentWanted.length < 2) {
      return { repo: repo.full_name, pairs: [], skippedReason: `Only has branches: ${presentWanted.join(", ") || "(none of the tracked)"}`, ...meta };
    }

    const results = [];
    await GH.pool(pairs, PAIR_CONCURRENCY, async ([a, b]) => {
      if (!existing.has(a) || !existing.has(b)) {
        results.push({ a, b, status: "missing", reason: `Missing branch: ${!existing.has(a) ? a : b}` });
        return;
      }
      try {
        results.push(await analyzePair(token, owner, name, a, b));
      } catch (e) {
        results.push({ a, b, status: "error", error: e.message });
      }
    });
    return { repo: repo.full_name, owner, name, url: repo.html_url, topics: repo.topics || [], pairs: results, ...meta };
  }

  async function analyzePair(token, owner, name, a, b) {
    // Step 1: compare a..b to find merge base + high-level status
    const { data: cmp } = await GH.gh(`/repos/${owner}/${name}/compare/${encodeURIComponent(a)}...${encodeURIComponent(b)}`, token);
    const ahead = cmp.ahead_by;      // commits b has that a doesn't
    const behind = cmp.behind_by;    // commits a has that b doesn't
    const mergeBase = cmp.merge_base_commit?.sha;
    if (ahead === 0 && behind === 0) {
      return { a, b, status: "identical", ahead, behind, mergeBase, files: [] };
    }
    if (ahead === 0 || behind === 0) {
      return { a, b, status: "fastforward", ahead, behind, mergeBase, files: [] };
    }
    // Both diverged — fetch files changed on each side since merge base
    if (!mergeBase) {
      return { a, b, status: "error", error: "no merge base (unrelated histories?)", ahead, behind };
    }
    const [{ data: sideA }, { data: sideB }] = await Promise.all([
      GH.gh(`/repos/${owner}/${name}/compare/${encodeURIComponent(mergeBase)}...${encodeURIComponent(a)}?per_page=100`, token),
      GH.gh(`/repos/${owner}/${name}/compare/${encodeURIComponent(mergeBase)}...${encodeURIComponent(b)}?per_page=100`, token),
    ]);
    const filesA = new Map((sideA.files || []).map(f => [f.filename, f]));
    const filesB = new Map((sideB.files || []).map(f => [f.filename, f]));
    const overlap = [];
    let hunkConflictCount = 0;
    for (const [fn, fA] of filesA) {
      if (filesB.has(fn)) {
        const fB = filesB.get(fn);
        const verdict = hunkVerdict(fA, fB);
        if (verdict === "conflict") hunkConflictCount++;
        overlap.push({
          filename: fn,
          a: { status: fA.status, additions: fA.additions, deletions: fA.deletions },
          b: { status: fB.status, additions: fB.additions, deletions: fB.deletions },
          hunkVerdict: verdict, // "conflict" | "clean" | "unknown"
        });
      }
    }
    overlap.sort((x, y) => {
      const r = rank(x.hunkVerdict) - rank(y.hunkVerdict);
      return r !== 0 ? r : x.filename.localeCompare(y.filename);
    });
    // New status:
    //  - conflict_risk: at least one file has overlapping hunks (or unresolvable, e.g. add/add, rename, binary)
    //  - file_overlap_clean: files overlap but every hunk is non-overlapping
    //  - diverged_clean: no file overlap at all
    let status;
    if (!overlap.length) status = "diverged_clean";
    else if (hunkConflictCount > 0) status = "conflict_risk";
    else status = "file_overlap_clean";
    return {
      a, b,
      status,
      ahead, behind, mergeBase,
      filesChangedA: filesA.size,
      filesChangedB: filesB.size,
      files: overlap,
      hunkConflictCount,
    };
  }

  // ----- Hunk-range overlap detection (Option A) -----
  function hunkVerdict(fA, fB) {
    // Structural conflicts — can't judge via hunks
    if (fA.status === "added" && fB.status === "added") return "conflict";
    if ((fA.status === "removed") !== (fB.status === "removed")) return "conflict";
    if (fA.status === "renamed" || fB.status === "renamed") return "conflict";
    const rA = parseOldRanges(fA.patch);
    const rB = parseOldRanges(fB.patch);
    if (rA == null || rB == null) return "unknown"; // binary / patch truncated
    if (!rA.length || !rB.length) return "clean";
    return rangesOverlap(rA, rB) ? "conflict" : "clean";
  }
  function parseOldRanges(patch) {
    if (!patch || typeof patch !== "string") return null;
    const out = [];
    const re = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/gm;
    let m;
    while ((m = re.exec(patch))) {
      const start = parseInt(m[1], 10);
      const count = m[2] != null ? parseInt(m[2], 10) : 1;
      if (count <= 0) continue; // pure insertion, doesn't touch existing lines
      out.push([start, start + count - 1]);
    }
    return out;
  }
  function rangesOverlap(rA, rB) {
    // Treat touching/adjacent ranges (within 1 line) as conflicting — matches git's behaviour
    for (const [a1, a2] of rA) {
      for (const [b1, b2] of rB) {
        if (a1 - 1 <= b2 && b1 - 1 <= a2) return true;
      }
    }
    return false;
  }
  function rank(v) { return v === "conflict" ? 0 : v === "unknown" ? 1 : 2; }

  // -------------- render --------------

  function render() {
    els.content.innerHTML = "";

    let totalPairs = 0, conflicts = 0, clean = 0, withError = 0;
    for (const r of state.results) {
      for (const p of r.pairs) {
        totalPairs++;
        if (p.status === "conflict_risk") conflicts++;
        else if (p.status === "diverged_clean" || p.status === "identical" || p.status === "fastforward") clean++;
        else if (p.status === "error") withError++;
      }
    }
    els.statRepos.textContent = state.results.length;
    els.statPairs.textContent = totalPairs;
    els.statConflicts.textContent = conflicts;
    els.statClean.textContent = clean;

    // Populate label filter
    const labelSel = document.getElementById("labelFilter");
    if (labelSel) {
      const allTopics = new Set();
      for (const r of state.results) for (const t of (r.topics || [])) allTopics.add(t);
      const sorted = Array.from(allTopics).sort();
      labelSel.innerHTML = `<option value="">All labels (${sorted.length})</option><option value="__none__">No label</option>` +
        sorted.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      labelSel.value = state.labelFilter;
    }

    const q = state.filter;
    const filtered = state.results.filter(r => {
      if (state.labelFilter === "__none__" && (r.topics || []).length > 0) return false;
      if (state.labelFilter && state.labelFilter !== "__none__" && !(r.topics || []).includes(state.labelFilter)) return false;
      if (q) {
        const hay = [r.repo, ...(r.topics || []), ...(r.pairs || []).flatMap(p => [p.a, p.b, ...(p.files || []).map(f => f.filename)])].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (state.onlyConflicts) {
        return (r.pairs || []).some(p => p.status === "conflict_risk");
      }
      return true;
    });

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = state.results.length
        ? `<h2>No matches</h2><p class="muted">Adjust the filter or uncheck "Only conflicts".</p>`
        : `<h2>No results yet</h2><p class="muted">Click Scan to begin.</p>`;
      els.content.appendChild(empty);
      return;
    }

    // Categorize: archived first (separated), then by severity. "No CI" is called out.
    // Derive per-repo metrics
    for (const r of filtered) computeMetrics(r);

    const buckets = { archived: [], conflict: [], behindMain: [], missing: [], noCi: [], diverged: [], clean: [], errored: [] };
    for (const r of filtered) {
      const pairs = r.pairs || [];
      if (r.archived) { buckets.archived.push(r); continue; }
      if (r.error || pairs.some(p => p.status === "error")) { buckets.errored.push(r); continue; }
      if (pairs.some(p => p.status === "conflict_risk")) { buckets.conflict.push(r); continue; }
      if (r.behindMain && r.behindMain.length) { buckets.behindMain.push(r); continue; }
      if (r.missingBranches && r.missingBranches.length) { buckets.missing.push(r); continue; }
      if (r.workflows === 0) { buckets.noCi.push(r); continue; }
      if (pairs.some(p => p.status === "diverged_clean")) { buckets.diverged.push(r); continue; }
      buckets.clean.push(r);
    }

    if (state.deep) {
      const banner = document.createElement("div");
      banner.className = "sort-bar";
      banner.innerHTML = `<span class="status-badge ok">deep check loaded</span> <span class="muted small">from ${escapeHtml(state.deep.generatedAt || "")} · verdicts shown per pair</span>`;
      els.content.appendChild(banner);
    }
    els.content.appendChild(renderSortBar());

    const order = [
      ["conflict",   "⚠ Potential conflicts",       "Repos with overlapping file changes between pairs", "danger"],
      ["behindMain", "⚠ Behind main",               "dev or uat has unmerged commits from main — needs catch-up", "danger"],
      ["missing",    "Missing standard branches",   "Missing one of dev / uat / main", "warn"],
      ["noCi",       "No CI/CD workflows",          "No GitHub Actions workflows configured", "warn"],
      ["diverged",   "Diverged · clean",            "Branches diverged but changed different files", "warn"],
      ["clean",      "All pairs clean",             "Identical or fast-forward — nothing to worry about", "ok"],
      ["errored",    "Errors / skipped",            "Scan failed or nothing to compare", "muted"],
      ["archived",   "Archived",                    "Archived repositories", "muted"],
    ];
    for (const [key, title, desc, tone] of order) {
      const list = buckets[key];
      if (!list.length) continue;
      sortRepoList(list);
      els.content.appendChild(renderCategory(title, desc, tone, list));
    }
  }

  function computeMetrics(r) {
    const pairs = r.pairs || [];
    r.conflictCount = pairs.filter(p => p.status === "conflict_risk").length;
    r.overlapCount = pairs.reduce((s, p) => s + (p.files ? p.files.length : 0), 0);
    // Detect branches behind main. Pair order is [branches[i], branches[j]] with i<j from ["dev","uat","main"],
    // so pairs involving main are (dev,main) and (uat,main): ahead = commits main has that x doesn't → x is behind main by `ahead`.
    const behind = [];
    for (const p of pairs) {
      if (p.b === "main" && p.a !== "main" && p.ahead > 0) behind.push({ branch: p.a, by: p.ahead });
      else if (p.a === "main" && p.b !== "main" && p.behind > 0) behind.push({ branch: p.b, by: p.behind });
    }
    r.behindMain = behind;
  }

  function sortRepoList(list) {
    const { sortKey, sortDir } = state;
    const mul = sortDir === "asc" ? 1 : -1;
    const metric = (r) => {
      const pairs = r.pairs || [];
      if (sortKey === "conflicts") return pairs.filter(p => p.status === "conflict_risk").length;
      if (sortKey === "files") return pairs.reduce((s, p) => s + (p.files ? p.files.length : 0), 0);
      if (sortKey === "pairs") return pairs.length;
      return r.repo.toLowerCase();
    };
    list.sort((a, b) => {
      const av = metric(a), bv = metric(b);
      if (av < bv) return -1 * mul;
      if (av > bv) return  1 * mul;
      return a.repo.localeCompare(b.repo);
    });
  }

  function renderSortBar() {
    const bar = document.createElement("div");
    bar.className = "sort-bar";
    const opts = [
      ["conflicts", "Conflict count"],
      ["files",     "Overlapping files"],
      ["pairs",     "Pair count"],
      ["name",      "Repo name"],
    ];
    bar.innerHTML = `<span class="muted small">Sort by</span>` + opts.map(([k, label]) => {
      const active = state.sortKey === k;
      const arrow = active ? (state.sortDir === "asc" ? " ▲" : " ▼") : "";
      return `<button class="chip ${active ? "active" : ""}" data-key="${k}">${label}${arrow}</button>`;
    }).join("");
    bar.querySelectorAll("button.chip").forEach(btn => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.key;
        if (state.sortKey === key) {
          state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
        } else {
          state.sortKey = key;
          state.sortDir = key === "name" ? "asc" : "desc";
        }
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
    head.innerHTML = `
      <div class="conflict-title">
        <span class="status-badge ${tone}">${title}</span>
        <span class="muted small" style="margin-left:8px">${repos.length} repo${repos.length === 1 ? "" : "s"}</span>
        <div class="muted small" style="margin-top:2px">${escapeHtml(desc)}</div>
      </div>
    `;
    sec.appendChild(head);

    const table = document.createElement("table");
    table.className = "repo-table";
    table.innerHTML = `<thead><tr>
      <th>Repository</th>
      <th class="num">Pairs</th>
      <th class="num">Conflicts</th>
      <th class="num">Overlap files</th>
      <th>Flags</th>
      <th></th>
    </tr></thead>`;
    const tbody = document.createElement("tbody");
    for (const r of repos) {
      const pairs = r.pairs || [];
      const tr = document.createElement("tr");
      tr.className = "repo-row";
      const flags = [];
      if (r.archived) flags.push(`<span class="status-badge muted">archived</span>`);
      if (r.workflows === 0) flags.push(`<span class="status-badge warn">no CI</span>`);
      if (r.missingBranches && r.missingBranches.length) flags.push(`<span class="status-badge warn">missing: ${escapeHtml(r.missingBranches.join(", "))}</span>`);
      if (r.behindMain && r.behindMain.length) flags.push(`<span class="status-badge danger">behind main: ${escapeHtml(r.behindMain.map(x => `${x.branch} (-${x.by})`).join(", "))}</span>`);
      if (r.error) flags.push(`<span class="status-badge danger">error</span>`);

      tr.innerHTML = `
        <td><span class="mono">${escapeHtml(r.repo)}</span>${(r.topics || []).map(t => ` <span class="topic-badge">${escapeHtml(t)}</span>`).join("")}${r.skippedReason ? `<div class="muted small">${escapeHtml(r.skippedReason)}</div>` : ""}${r.error ? `<div class="small" style="color:var(--danger)">${escapeHtml(r.error)}</div>` : ""}</td>
        <td class="num">${pairs.length}</td>
        <td class="num">${r.conflictCount > 0 ? `<span style="color:var(--danger);font-weight:600">${r.conflictCount}</span>` : "0"}</td>
        <td class="num">${r.overlapCount || 0}</td>
        <td>${flags.join(" ") || '<span class="muted small">—</span>'}</td>
        <td class="num">${pairs.length ? `<button class="btn small toggle-pairs">Show pairs</button>` : ""}</td>
      `;
      tbody.appendChild(tr);

      if (pairs.length) {
        const detailTr = document.createElement("tr");
        detailTr.className = "repo-detail-row";
        detailTr.hidden = true;
        const detailTd = document.createElement("td");
        detailTd.colSpan = 6;
        const list = document.createElement("div");
        list.className = "pair-list";
        for (const p of pairs) list.appendChild(renderPair(p, r));
        detailTd.appendChild(list);
        detailTr.appendChild(detailTd);
        tbody.appendChild(detailTr);

        const btn = tr.querySelector(".toggle-pairs");
        btn.addEventListener("click", () => {
          detailTr.hidden = !detailTr.hidden;
          btn.textContent = detailTr.hidden ? "Show pairs" : "Hide pairs";
        });
      }
    }
    table.appendChild(tbody);
    sec.appendChild(table);
    return sec;
  }

  function renderPair(p, r) {
    const row = document.createElement("div");
    row.className = `pair pair-${p.status}`;

    const repoUrl = r && r.url ? r.url : `https://github.com/${r?.repo || ""}`;
    const compareUrl = `${repoUrl}/compare/${encodeURIComponent(p.a)}...${encodeURIComponent(p.b)}`;
    const mergeBaseUrl = p.mergeBase ? `${repoUrl}/commit/${p.mergeBase}` : null;

    let badge = "", summary = "";
    if (p.status === "conflict_risk") {
      badge = `<span class="status-badge danger">⚠ CONFLICT RISK</span>`;
      summary = `${p.hunkConflictCount}/${p.files.length} file${p.files.length === 1 ? "" : "s"} with overlapping hunks · ${p.ahead} on ${p.b}, ${p.behind} on ${p.a}`;
    } else if (p.status === "file_overlap_clean") {
      badge = `<span class="status-badge warn">same files · different lines</span>`;
      summary = `${p.files.length} shared file${p.files.length === 1 ? "" : "s"} but no hunk overlap · likely merges cleanly`;
    } else if (p.status === "diverged_clean") {
      badge = `<span class="status-badge warn">diverged · clean</span>`;
      summary = `No overlapping files · ${p.filesChangedA} changed on ${p.a}, ${p.filesChangedB} on ${p.b}`;
    } else if (p.status === "identical") {
      badge = `<span class="status-badge ok">identical</span>`;
      summary = `Both branches point at the same commit`;
    } else if (p.status === "fastforward") {
      badge = `<span class="status-badge ok">fast-forward</span>`;
      const leader = p.ahead === 0 ? p.a : p.b;
      const follower = p.ahead === 0 ? p.b : p.a;
      summary = `${leader} is ahead · ${follower} can fast-forward`;
    } else if (p.status === "missing") {
      badge = `<span class="status-badge muted">missing branch</span>`;
      summary = p.reason || "";
    } else {
      badge = `<span class="status-badge danger">error</span>`;
      summary = p.error || "unknown error";
    }

    const metaBits = [];
    if (typeof p.ahead === "number" || typeof p.behind === "number") {
      metaBits.push(`<span><strong>${p.behind ?? 0}</strong> commits on <span class="branch-tag">${escapeHtml(p.a)}</span></span>`);
      metaBits.push(`<span><strong>${p.ahead ?? 0}</strong> commits on <span class="branch-tag">${escapeHtml(p.b)}</span></span>`);
    }
    if (typeof p.filesChangedA === "number") metaBits.push(`<span>${p.filesChangedA} files changed on <span class="branch-tag">${escapeHtml(p.a)}</span></span>`);
    if (typeof p.filesChangedB === "number") metaBits.push(`<span>${p.filesChangedB} files changed on <span class="branch-tag">${escapeHtml(p.b)}</span></span>`);
    if (mergeBaseUrl) metaBits.push(`<span>merge-base <a href="${mergeBaseUrl}" target="_blank" rel="noopener" class="mono">${p.mergeBase.slice(0, 7)}</a></span>`);
    metaBits.push(`<a href="${compareUrl}" target="_blank" rel="noopener">View compare on GitHub →</a>`);

    const deep = r ? deepVerdictFor(r.repo, p.a, p.b) : null;
    if (deep) {
      const tone = deep.status === "conflict" ? "danger" : deep.status === "clean" ? "ok" : "muted";
      const label = deep.status === "conflict"
        ? `deep: CONFLICT (${(deep.conflicted_files || []).length} file${(deep.conflicted_files || []).length === 1 ? "" : "s"})`
        : `deep: ${deep.status}`;
      metaBits.push(`<span class="status-badge ${tone}">${escapeHtml(label)}</span>`);
    }

    row.innerHTML = `
      <div class="pair-row">
        <div class="pair-label"><span class="branch-tag">${escapeHtml(p.a)}</span> <span class="muted">↔</span> <span class="branch-tag">${escapeHtml(p.b)}</span></div>
        <div class="pair-badge">${badge}</div>
        <div class="pair-summary muted small">${escapeHtml(summary)}</div>
      </div>
      <div class="pair-meta small muted">${metaBits.join(" · ")}</div>
    `;

    if ((p.status === "conflict_risk" || p.status === "file_overlap_clean") && p.files?.length) {
      const details = document.createElement("details");
      details.className = "pair-details";
      const count = p.files.length;
      details.innerHTML = `<summary>${count} potentially conflicting file${count === 1 ? "" : "s"}</summary>`;
      const table = document.createElement("table");
      table.className = "conflict-files";
      table.innerHTML = `<thead><tr>
        <th>File</th>
        <th>Hunks</th>
        <th>${escapeHtml(p.a)} (status · +/−)</th>
        <th>${escapeHtml(p.b)} (status · +/−)</th>
        <th></th>
      </tr></thead>`;
      const tbody = document.createElement("tbody");
      for (const f of p.files) {
        const urlA = `${repoUrl}/blob/${encodeURIComponent(p.a)}/${f.filename.split("/").map(encodeURIComponent).join("/")}`;
        const urlB = `${repoUrl}/blob/${encodeURIComponent(p.b)}/${f.filename.split("/").map(encodeURIComponent).join("/")}`;
        const urlBlame = `${repoUrl}/blame/${encodeURIComponent(p.b)}/${f.filename.split("/").map(encodeURIComponent).join("/")}`;
        const tr = document.createElement("tr");
        const vBadge = f.hunkVerdict === "conflict"
          ? `<span class="status-badge danger" title="Overlapping line ranges">overlap</span>`
          : f.hunkVerdict === "clean"
            ? `<span class="status-badge ok" title="Different lines — likely merges cleanly">clean</span>`
            : `<span class="status-badge muted" title="Binary or unparsable patch">?</span>`;
        tr.innerHTML = `
          <td class="mono">${escapeHtml(f.filename)}</td>
          <td>${vBadge}</td>
          <td><a href="${urlA}" target="_blank" rel="noopener"><span class="status ${f.a.status || 'modified'}">${statusAbbr(f.a.status)}</span> +${f.a.additions || 0} −${f.a.deletions || 0}</a></td>
          <td><a href="${urlB}" target="_blank" rel="noopener"><span class="status ${f.b.status || 'modified'}">${statusAbbr(f.b.status)}</span> +${f.b.additions || 0} −${f.b.deletions || 0}</a></td>
          <td class="num"><a href="${urlBlame}" target="_blank" rel="noopener" class="small">blame</a></td>
        `;
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      details.appendChild(table);
      row.appendChild(details);
    }

    // "Load commits" button — lazy fetches commits on each side since merge base.
    if (p.mergeBase && r && r.owner && r.name && (p.ahead > 0 || p.behind > 0)) {
      const commitsDetails = document.createElement("details");
      commitsDetails.className = "pair-details";
      commitsDetails.innerHTML = `<summary>Load commits on each side</summary>`;
      let loaded = false;
      commitsDetails.addEventListener("toggle", async () => {
        if (!commitsDetails.open || loaded) return;
        loaded = true;
        const container = document.createElement("div");
        container.className = "muted small";
        container.textContent = "Loading…";
        commitsDetails.appendChild(container);
        try {
          const token = localStorage.getItem(LS_TOKEN);
          const [sideA, sideB] = await Promise.all([
            GH.gh(`/repos/${r.owner}/${r.name}/compare/${encodeURIComponent(p.mergeBase)}...${encodeURIComponent(p.a)}?per_page=100`, token).then(x => x.data),
            GH.gh(`/repos/${r.owner}/${r.name}/compare/${encodeURIComponent(p.mergeBase)}...${encodeURIComponent(p.b)}?per_page=100`, token).then(x => x.data),
          ]);
          container.innerHTML = "";
          container.appendChild(renderCommitList(p.a, sideA.commits || []));
          container.appendChild(renderCommitList(p.b, sideB.commits || []));
        } catch (e) {
          container.textContent = "Failed to load commits: " + e.message;
        }
      });
      row.appendChild(commitsDetails);
    }
    return row;
  }

  function renderCommitList(branch, commits) {
    const wrap = document.createElement("div");
    wrap.className = "commit-group";
    const h = document.createElement("div");
    h.innerHTML = `<strong>${commits.length}</strong> commit${commits.length === 1 ? "" : "s"} on <span class="branch-tag">${escapeHtml(branch)}</span>`;
    wrap.appendChild(h);
    if (!commits.length) return wrap;
    const ul = document.createElement("ul");
    ul.className = "commit-list";
    for (const c of commits.slice(0, 50)) {
      const msg = (c.commit?.message || "").split("\n")[0];
      const author = c.commit?.author?.name || c.author?.login || "unknown";
      const when = c.commit?.author?.date ? new Date(c.commit.author.date).toLocaleString() : "";
      const li = document.createElement("li");
      li.innerHTML = `<a href="${c.html_url}" target="_blank" rel="noopener" class="mono">${c.sha.slice(0, 7)}</a> ${escapeHtml(msg)} <span class="muted small">— ${escapeHtml(author)} · ${escapeHtml(when)}</span>`;
      ul.appendChild(li);
    }
    if (commits.length > 50) {
      const li = document.createElement("li");
      li.className = "muted small";
      li.textContent = `… ${commits.length - 50} more`;
      ul.appendChild(li);
    }
    wrap.appendChild(ul);
    return wrap;
  }

  function statusAbbr(s) {
    return ({ added: "A", modified: "M", removed: "D", renamed: "R" })[s] || "M";
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
  }

  async function loadDeepCheck(ev) {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      const payload = JSON.parse(text);
      const byRepo = {};
      for (const r of payload.results || []) {
        const key = r.repo;
        const pairsByKey = {};
        for (const p of r.pairs || []) pairsByKey[`${p.a}|${p.b}`] = p;
        byRepo[key] = { pairsByKey, archived: r.archived, error: r.error };
      }
      state.deep = { generatedAt: payload.generated_at, byRepo };
      render();
    } catch (e) {
      showError("Failed to load deep check: " + e.message);
    } finally {
      ev.target.value = "";
    }
  }

  function deepVerdictFor(repoFullName, a, b) {
    if (!state.deep) return null;
    const repo = state.deep.byRepo[repoFullName];
    if (!repo) return null;
    return repo.pairsByKey[`${a}|${b}`] || repo.pairsByKey[`${b}|${a}`] || null;
  }

  function exportMarkdown() {
    if (!state.results.length) { showError("Nothing to export. Run a scan first."); return; }
    const org = els.orgInput.value.trim();
    const branches = parseBranches();
    const now = new Date();
    const iso = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);

    for (const r of state.results) computeMetrics(r);

    const buckets = { conflict: [], behindMain: [], missing: [], noCi: [], diverged: [], clean: [], errored: [], archived: [] };
    for (const r of state.results) {
      const pairs = r.pairs || [];
      if (r.archived) { buckets.archived.push(r); continue; }
      if (r.error || pairs.some(p => p.status === "error")) { buckets.errored.push(r); continue; }
      if (pairs.some(p => p.status === "conflict_risk")) { buckets.conflict.push(r); continue; }
      if (r.behindMain && r.behindMain.length) { buckets.behindMain.push(r); continue; }
      if (r.missingBranches && r.missingBranches.length) { buckets.missing.push(r); continue; }
      if (r.workflows === 0) { buckets.noCi.push(r); continue; }
      if (pairs.some(p => p.status === "diverged_clean")) { buckets.diverged.push(r); continue; }
      buckets.clean.push(r);
    }

    const totals = {
      repos: state.results.length,
      pairs: state.results.reduce((s, r) => s + (r.pairs || []).length, 0),
      conflicts: state.results.reduce((s, r) => s + r.conflictCount, 0),
      overlap: state.results.reduce((s, r) => s + r.overlapCount, 0),
    };

    const lines = [];
    lines.push(`# Merge Conflict Report — ${escapeMd(org)}`);
    lines.push("");
    lines.push(`_Generated ${now.toLocaleString()} · branches scanned: ${branches.map(b => "`" + b + "`").join(", ")}_`);
    lines.push("");
    lines.push(`## Summary`);
    lines.push("");
    lines.push(`| Metric | Count |`);
    lines.push(`|---|---:|`);
    lines.push(`| Repos scanned | ${totals.repos} |`);
    lines.push(`| Branch pairs checked | ${totals.pairs} |`);
    lines.push(`| Pairs with potential conflicts | ${totals.conflicts} |`);
    lines.push(`| Total overlapping files | ${totals.overlap} |`);
    lines.push(`| Repos behind main | ${buckets.behindMain.length + buckets.conflict.filter(r => r.behindMain?.length).length} |`);
    lines.push(`| Repos missing dev/uat/main | ${buckets.missing.length} |`);
    lines.push(`| Repos with no CI workflows | ${buckets.noCi.length} |`);
    lines.push(`| Archived | ${buckets.archived.length} |`);
    lines.push("");

    const sections = [
      ["conflict",   "⚠ Potential Conflicts",     "Overlapping file changes between diverged branches."],
      ["behindMain", "⚠ Behind Main",             "`dev` or `uat` is missing commits from `main` (needs back-merge)."],
      ["missing",    "Missing Standard Branches", "Missing one of dev / uat / main."],
      ["noCi",       "No CI/CD Workflows",        "No GitHub Actions workflows configured."],
      ["diverged",   "Diverged · Clean",          "Branches diverged but changed different files."],
      ["clean",      "All Pairs Clean",           "Identical or fast-forward."],
      ["errored",    "Errors / Skipped",          "Scan failed or nothing to compare."],
      ["archived",   "Archived",                  "Archived repositories."],
    ];

    for (const [key, title, desc] of sections) {
      const list = buckets[key];
      if (!list.length) continue;
      sortRepoList(list);
      lines.push(`## ${title} (${list.length})`);
      lines.push("");
      lines.push(`_${desc}_`);
      lines.push("");

      if (key === "conflict") {
        for (const r of list) {
          lines.push(`### \`${r.repo}\``);
          lines.push("");
          const flags = repoFlags(r);
          if (flags.length) { lines.push(flags.join(" · ")); lines.push(""); }
          for (const p of r.pairs) {
            if (p.status !== "conflict_risk") continue;
            lines.push(`**\`${p.a}\` ↔ \`${p.b}\`** — ${p.files.length} overlapping file${p.files.length === 1 ? "" : "s"} · ${p.ahead} on \`${p.b}\`, ${p.behind} on \`${p.a}\``);
            lines.push("");
            lines.push(`| File | \`${p.a}\` | \`${p.b}\` |`);
            lines.push(`|---|---|---|`);
            for (const f of p.files.slice(0, 40)) {
              lines.push(`| \`${f.filename}\` | ${statusAbbr(f.a.status)} +${f.a.additions || 0}/-${f.a.deletions || 0} | ${statusAbbr(f.b.status)} +${f.b.additions || 0}/-${f.b.deletions || 0} |`);
            }
            if (p.files.length > 40) lines.push(`| _… ${p.files.length - 40} more_ | | |`);
            lines.push("");
          }
        }
      } else {
        lines.push(`| Repo | Pairs | Conflicts | Overlap | Flags |`);
        lines.push(`|---|---:|---:|---:|---|`);
        for (const r of list) {
          lines.push(`| \`${r.repo}\` | ${(r.pairs || []).length} | ${r.conflictCount} | ${r.overlapCount} | ${repoFlags(r).join(" ") || "—"} |`);
        }
        lines.push("");
      }
    }

    const md = lines.join("\n");
    downloadFile(`conflict-report-${org}-${iso}.md`, md, "text/markdown");
  }

  function repoFlags(r) {
    const flags = [];
    if (r.archived) flags.push("`archived`");
    if (r.workflows === 0) flags.push("`no-ci`");
    if (r.missingBranches && r.missingBranches.length) flags.push(`\`missing: ${r.missingBranches.join(",")}\``);
    if (r.behindMain && r.behindMain.length) flags.push(`\`behind-main: ${r.behindMain.map(x => `${x.branch}(-${x.by})`).join(",")}\``);
    if (r.error) flags.push(`\`error\``);
    return flags;
  }

  function escapeMd(s) { return String(s).replace(/[|]/g, "\\|"); }

  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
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
