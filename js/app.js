// Orchestration + list rendering
(function () {
  const LS_TOKEN = "gh_dash_token";
  const LS_ORG = "gh_dash_org";
  const REPO_TIMEOUT_MS = 60000;

  const $ = (s) => document.querySelector(s);
  const els = {
    dateLabel: $("#dateLabel"),
    datePicker: $("#datePicker"),
    orgInput: $("#orgInput"),
    refreshBtn: $("#refreshBtn"),
    settingsBtn: $("#settingsBtn"),
    exportBtn: $("#exportBtn"),
    settingsDialog: $("#settingsDialog"),
    settingsForm: $("#settingsForm"),
    tokenInput: $("#tokenInput"),
    listPane: $("#listPane"),
    detailPane: $("#detailPane"),
    emptyState: $("#emptyState"),
    detailEmpty: $("#detailEmpty"),
    statCommits: $("#statCommits"),
    statDevs: $("#statDevs"),
    statRepos: $("#statRepos"),
    statBranches: $("#statBranches"),
    progress: $("#progress"),
    progressFill: $("#progressFill"),
    progressLabel: $("#progressLabel"),
  };

  let currentRunId = 0;
  const state = {
    commits: [],
    skipped: [],
    selectedSha: null,
    groupBy: localStorage.getItem("gh_dash_groupBy") || "developer", // developer|repo|branch|timeline
    filter: "",
    labelFilter: "",
    repoTopics: new Map(), // repo full_name -> topics[]
  };

  function todayIsoDate() {
    const d = new Date();
    const tz = d.getTimezoneOffset() * 60000;
    return new Date(d - tz).toISOString().slice(0, 10);
  }

  function updateDateLabel() {
    const d = new Date(els.datePicker.value + "T00:00:00");
    els.dateLabel.textContent = d.toLocaleDateString(undefined, {
      weekday: "long", year: "numeric", month: "long", day: "numeric"
    });
  }

  function init() {
    els.datePicker.value = todayIsoDate();
    els.orgInput.value = localStorage.getItem(LS_ORG) || "Tower-Cloud";
    updateDateLabel();

    els.refreshBtn.addEventListener("click", runRefresh);
    els.exportBtn.addEventListener("click", runExport);
    els.settingsBtn.addEventListener("click", () => {
      els.tokenInput.value = localStorage.getItem(LS_TOKEN) || "";
      els.settingsDialog.showModal();
    });
    els.settingsForm.addEventListener("submit", (e) => {
      if (e.submitter && e.submitter.value === "save") {
        localStorage.setItem(LS_TOKEN, els.tokenInput.value.trim());
      }
    });
    // Menubar: grouping tabs
    document.querySelectorAll(".menu-item[data-view]").forEach(btn => {
      if (btn.dataset.view === state.groupBy) {
        document.querySelectorAll(".menu-item[data-view]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
      }
      btn.addEventListener("click", async () => {
        document.querySelectorAll(".menu-item[data-view]").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        state.groupBy = btn.dataset.view;
        localStorage.setItem("gh_dash_groupBy", state.groupBy);
        if (state.groupBy === "pr" || state.groupBy === "orphan") {
          await ensurePRData();
        }
        renderList();
      });
    });

    // Label filter
    const labelFilterEl = document.getElementById("labelFilter");
    if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; renderList(); });

    // Filter box
    const searchInput = document.getElementById("searchInput");
    searchInput.addEventListener("input", (e) => {
      state.filter = e.target.value.trim().toLowerCase();
      renderList();
    });

    els.datePicker.addEventListener("change", updateDateLabel);
    els.orgInput.addEventListener("change", () => {
      localStorage.setItem(LS_ORG, els.orgInput.value.trim());
    });

    // Keyboard nav: j/k moves selection; / focuses filter; Esc clears
    document.addEventListener("keydown", (e) => {
      const inField = e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA");
      if (e.key === "/" && !inField) {
        e.preventDefault();
        searchInput.focus();
        return;
      }
      if (e.key === "Escape" && e.target === searchInput) {
        searchInput.value = "";
        state.filter = "";
        renderList();
        return;
      }
      if (inField) return;
      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        moveSelection(e.key === "j" ? 1 : -1);
      }
    });

    if (localStorage.getItem(LS_TOKEN)) runRefresh();
  }

  async function runRefresh() {
    const token = localStorage.getItem(LS_TOKEN);
    if (!token) {
      showListError("No token saved. Click Settings to add your GitHub token.");
      return;
    }
    const runId = ++currentRunId;
    const org = els.orgInput.value.trim();
    const dateStr = els.datePicker.value;
    const since = new Date(dateStr + "T00:00:00");
    const until = new Date(dateStr + "T23:59:59.999");

    state.commits = [];
    state.skipped = [];
    state.selectedSha = null;
    state.repoTopics = new Map();
    els.listPane.innerHTML = "";
    els.detailPane.innerHTML = `<div class="empty"><h2>Select a commit</h2><p class="muted">Click any commit on the left to see files, diff, and linked PRs.</p></div>`;
    showProgress("Loading repositories…", 0);

    try {
      const repos = await GH.loadRepos(token, org);
      if (runId !== currentRunId) return;
      if (!repos.length) {
        hideProgress();
        showListError(`No repos accessible for "${org}". Check token scope or org name.`);
        return;
      }

      let done = 0;
      const inflight = new Set();
      const updateProgress = () => {
        const active = Array.from(inflight).slice(0, 2).join(", ");
        const extra = inflight.size > 2 ? ` +${inflight.size - 2}` : "";
        setProgress(done / repos.length,
          `Scanned ${done}/${repos.length} · ${state.commits.length} commits` +
          (active ? ` · scanning: ${active}${extra}` : ""));
      };

      // Store topics per repo for label filtering
      for (const repo of repos) state.repoTopics.set(repo.full_name, repo.topics || []);

      let pendingRender = false;
      const scheduleRender = () => {
        if (pendingRender) return;
        pendingRender = true;
        requestAnimationFrame(() => {
          pendingRender = false;
          if (runId !== currentRunId) return;
          renderList();
        });
      };

      await GH.pool(repos, 6, async (repo) => {
        if (runId !== currentRunId) return;
        inflight.add(repo.name);
        updateProgress();
        try {
          await GH.withTimeout(
            GH.loadRepoCommits(token, repo, since, until, (batch) => {
              if (runId !== currentRunId) return;
              state.commits.push(...batch);
              updateProgress();
              scheduleRender();
            }),
            REPO_TIMEOUT_MS,
            repo.full_name
          );
          if (runId !== currentRunId) return;
        } catch (e) {
          state.skipped.push({ repo: repo.full_name, error: e.message });
          scheduleRender();
        } finally {
          inflight.delete(repo.name);
          done++;
          updateProgress();
        }
      });

      if (runId !== currentRunId) return;
      hideProgress();
      if (state.groupBy === "pr" || state.groupBy === "orphan") {
        await ensurePRData();
      }
      renderList();
    } catch (err) {
      hideProgress();
      showListError(err.message);
    }
  }

  async function ensurePRData() {
    const token = localStorage.getItem(LS_TOKEN);
    if (!token) { showListError("No token saved."); return; }
    const need = state.commits.filter(c => !c.linkedPRsFetched);
    if (!need.length) return;

    showProgress(`Fetching PR links for ${need.length} commits…`, 0);
    let done = 0;
    await GH.pool(need, 8, async (c) => {
      try {
        const prs = await GH.loadCommitPRs(token, c.repoOwner, c.repoName, c.sha);
        c.linkedPRs = prs.map(pr => ({
          number: pr.number,
          title: pr.title || "",
          state: pr.merged_at ? "merged" : pr.state,
          url: pr.html_url,
          author: pr.user?.login,
          head: pr.head?.ref,
          base: pr.base?.ref,
        }));
      } catch (_) {
        c.linkedPRs = [];
      } finally {
        c.linkedPRsFetched = true;
        done++;
        setProgress(done / need.length, `Fetching PR links ${done}/${need.length}`);
      }
    });
    hideProgress();
  }

  async function runExport() {
    const token = localStorage.getItem(LS_TOKEN);
    if (!token) { showListError("No token saved. Click Settings first."); return; }
    if (!state.commits.length) { showListError("Nothing to export. Run Refresh first."); return; }

    const origLabel = els.exportBtn.textContent;
    els.exportBtn.disabled = true;
    els.exportBtn.textContent = "Exporting…";
    showProgress("Fetching commit details…", 0);
    try {
      const result = await EXPORT.exportDay(
        {
          commits: state.commits,
          date: els.datePicker.value,
          org: els.orgInput.value.trim(),
          skipped: state.skipped,
        },
        token,
        (done, total) => setProgress(done / total, `Exporting ${done}/${total} commits`)
      );
      setProgress(1, `Exported ${result.commitsExported} commits — check your Downloads folder.`);
      setTimeout(hideProgress, 3500);
    } catch (e) {
      hideProgress();
      showListError("Export failed: " + e.message);
    } finally {
      els.exportBtn.disabled = false;
      els.exportBtn.textContent = origLabel;
    }
  }

  // -------- list render --------

  function renderList() {
    els.listPane.innerHTML = "";

    if (state.skipped.length) {
      const warn = document.createElement("div");
      warn.className = "warn";
      warn.textContent = `Skipped ${state.skipped.length} repo(s): ` +
        state.skipped.slice(0, 5).map(s => s.repo).join(", ") +
        (state.skipped.length > 5 ? ` +${state.skipped.length - 5} more` : "");
      els.listPane.appendChild(warn);
    }

    // Populate label filter dropdown
    const labelFilterEl = document.getElementById("labelFilter");
    if (labelFilterEl) {
      const allTopics = new Set();
      for (const topics of state.repoTopics.values()) for (const t of topics) allTopics.add(t);
      const sorted = Array.from(allTopics).sort();
      const prev = labelFilterEl.value;
      labelFilterEl.innerHTML = `<option value="">All labels</option><option value="__none__">No label</option>` +
        sorted.map(t => `<option value="${escapeAttr(t)}">${escapeAttr(t)}</option>`).join("");
      labelFilterEl.value = prev;
    }

    // Apply filter
    const q = state.filter;
    let filtered = state.commits;
    if (state.labelFilter) {
      filtered = filtered.filter(c => {
        const topics = state.repoTopics.get(c.repoFullName) || [];
        if (state.labelFilter === "__none__") return topics.length === 0;
        return topics.includes(state.labelFilter);
      });
    }
    if (q) {
      filtered = filtered.filter(c => {
        const hay = [
          c.message, c.repoFullName, c.login, c.name, c.short, c.sha,
          ...Array.from(c.branches || []),
        ].join(" ").toLowerCase();
        return hay.includes(q);
      });
    }

    // Always show global stats for the full dataset (not filtered)
    const all = state.commits;
    const globalDevs = new Set(all.map(c => c.devKey || c.login));
    const globalRepos = new Set(all.map(c => c.repoFullName));
    const globalBranches = new Set();
    for (const c of all) for (const b of c.branches) globalBranches.add(`${c.repoFullName}@${b}`);
    setStats(all.length, globalDevs.size, globalRepos.size, globalBranches.size);

    if (!filtered.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = all.length
        ? `<h2>No matches</h2><p class="muted">No commits match "${escapeAttr(q)}".</p>`
        : `<h2>No commits yet</h2><p class="muted">Waiting on scan or no commits today.</p>`;
      els.listPane.appendChild(empty);
      return;
    }

    const sorted = filtered.slice().sort((a, b) => b.when - a.when);

    if (state.groupBy === "developer") renderGroupedByDev(sorted);
    else if (state.groupBy === "repo") renderGroupedByKey(sorted, c => c.repoFullName, "repo");
    else if (state.groupBy === "branch") renderGroupedByBranch(sorted);
    else if (state.groupBy === "pr") renderGroupedByPR(sorted);
    else if (state.groupBy === "orphan") renderOrphans(sorted);
    else renderTimeline(sorted);

    if (state.selectedSha) highlightSelected();
  }

  function renderGroupedByDev(commits) {
    const map = new Map();
    for (const c of commits) {
      const key = c.devKey || c.login;
      let dev = map.get(key);
      if (!dev) {
        dev = { login: c.login, name: c.name, avatar: c.avatar, items: [] };
        map.set(key, dev);
      } else {
        if (!dev.avatar && c.avatar) dev.avatar = c.avatar;
        if ((!dev.login || !isGithubLogin(dev.login)) && isGithubLogin(c.login)) {
          dev.login = c.login;
          dev.name = c.name;
        }
      }
      dev.items.push(c);
    }
    const devs = Array.from(map.values()).sort((a, b) => b.items.length - a.items.length);
    for (const dev of devs) els.listPane.appendChild(renderDev(dev));
  }

  function isGithubLogin(s) {
    return !!s && !s.includes("@") && !s.includes(" ");
  }

  function renderGroupedByKey(commits, keyFn, kind) {
    const map = new Map();
    for (const c of commits) {
      const k = keyFn(c);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(c);
    }
    const entries = Array.from(map.entries()).sort((a, b) => b[1].length - a[1].length);
    for (const [k, items] of entries) els.listPane.appendChild(renderGroup(k, items, kind));
  }

  function renderGroupedByBranch(commits) {
    const map = new Map();
    for (const c of commits) {
      for (const b of c.branches) {
        const k = `${c.repoFullName}@${b}`;
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(c);
      }
    }
    const entries = Array.from(map.entries()).sort((a, b) => b[1].length - a[1].length);
    for (const [k, items] of entries) els.listPane.appendChild(renderGroup(k, items, "branch"));
  }

  function renderGroupedByPR(commits) {
    const map = new Map(); // prKey -> { pr, items }
    const noPR = [];
    for (const c of commits) {
      const prs = c.linkedPRs || [];
      if (!prs.length) { noPR.push(c); continue; }
      for (const pr of prs) {
        const key = `${c.repoFullName}#${pr.number}`;
        if (!map.has(key)) map.set(key, { pr, repo: c.repoFullName, items: [] });
        map.get(key).items.push(c);
      }
    }
    const entries = Array.from(map.entries()).sort((a, b) => b[1].items.length - a[1].items.length);
    for (const [key, { pr, repo, items }] of entries) {
      const card = document.createElement("section");
      card.className = "group-card";
      const head = document.createElement("div");
      head.className = "group-head";
      const stateCls = pr.state === "merged" ? "merged" : (pr.state === "closed" ? "closed" : "");
      head.innerHTML = `
        <span class="tag pr ${stateCls}">${escapeAttr(pr.state)}</span>
        <span class="name">${escapeAttr(repo)} #${pr.number}</span>
        <span class="muted small" style="margin-left:8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:50%">${escapeAttr(pr.title)}</span>
        <span class="summary">${items.length} commits · @${escapeAttr(pr.author || "?")} · ${escapeAttr(pr.head || "?")} → ${escapeAttr(pr.base || "?")}</span>
      `;
      const list = document.createElement("ul");
      list.className = "commits";
      for (const c of items) list.appendChild(renderCommitRow(c));
      card.append(head, list);
      els.listPane.appendChild(card);
    }
    if (noPR.length) {
      const info = document.createElement("div");
      info.className = "warn";
      info.textContent = `${noPR.length} commit(s) are not linked to any PR. Switch to "Without PR" to see them.`;
      els.listPane.appendChild(info);
    }
  }

  function renderOrphans(commits) {
    const orphans = commits.filter(c => !(c.linkedPRs && c.linkedPRs.length));
    if (!orphans.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.innerHTML = `<h2>No orphan commits</h2><p class="muted">Every commit in scope is linked to at least one PR.</p>`;
      els.listPane.appendChild(empty);
      return;
    }
    const card = document.createElement("section");
    card.className = "group-card";
    const head = document.createElement("div");
    head.className = "group-head";
    const repoCount = new Set(orphans.map(c => c.repoFullName)).size;
    const devCount = new Set(orphans.map(c => c.devKey || c.login)).size;
    head.innerHTML = `<span class="name">Commits without a PR</span><span class="summary">${orphans.length} commits · ${devCount} devs · ${repoCount} repos</span>`;
    const list = document.createElement("ul");
    list.className = "commits";
    for (const c of orphans) list.appendChild(renderCommitRow(c));
    card.append(head, list);
    els.listPane.appendChild(card);
  }

  function renderTimeline(commits) {
    // Single flat list sorted by time desc
    const card = document.createElement("section");
    card.className = "group-card";
    const head = document.createElement("div");
    head.className = "group-head";
    head.innerHTML = `<span class="name">Timeline</span><span class="summary">${commits.length} commits</span>`;
    const list = document.createElement("ul");
    list.className = "commits";
    for (const c of commits) list.appendChild(renderCommitRow(c));
    card.append(head, list);
    els.listPane.appendChild(card);
  }

  function renderGroup(title, items, kind) {
    const card = document.createElement("section");
    card.className = "group-card";
    const head = document.createElement("div");
    head.className = "group-head";
    const repoCount = new Set(items.map(c => c.repoFullName)).size;
    const devCount = new Set(items.map(c => c.devKey || c.login)).size;
    let summary = `${items.length} commits`;
    if (kind === "repo") summary += ` · ${devCount} dev${devCount === 1 ? "" : "s"}`;
    if (kind === "branch") summary += ` · ${devCount} dev${devCount === 1 ? "" : "s"}`;
    head.innerHTML = `<span class="name">${escapeAttr(title)}</span><span class="summary">${summary}</span>`;
    const list = document.createElement("ul");
    list.className = "commits";
    for (const c of items) list.appendChild(renderCommitRow(c));
    card.append(head, list);
    return card;
  }

  function escapeAttr(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
  }

  function renderDev(dev) {
    const card = document.createElement("section");
    card.className = "dev-card";

    const head = document.createElement("div");
    head.className = "dev-head";
    const img = document.createElement("img");
    img.src = dev.avatar || `https://avatars.githubusercontent.com/u/0?v=4`;
    img.alt = "";
    img.onerror = () => { img.style.visibility = "hidden"; };
    const nameEl = document.createElement("div");
    nameEl.className = "name";
    nameEl.textContent = `${dev.name} (@${dev.login})`;
    const summary = document.createElement("div");
    summary.className = "summary";
    const repoCount = new Set(dev.items.map(c => c.repoFullName)).size;
    summary.textContent = `${dev.items.length} commits · ${repoCount} repo${repoCount === 1 ? "" : "s"}`;
    head.append(img, nameEl, summary);

    const list = document.createElement("ul");
    list.className = "commits";
    for (const c of dev.items) list.appendChild(renderCommitRow(c));

    card.append(head, list);
    return card;
  }

  function renderCommitRow(c) {
    const li = document.createElement("li");
    li.className = "commit";
    li.dataset.sha = c.sha;

    const time = document.createElement("div");
    time.className = "time";
    time.textContent = c.when.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

    const body = document.createElement("div");
    body.className = "body";
    const msg = document.createElement("div");
    msg.className = "msg";
    msg.title = c.message;
    msg.textContent = c.message;
    const meta = document.createElement("div");
    meta.className = "meta";

    // Show author when we're NOT grouping by developer (avoids redundancy)
    if (state.groupBy !== "developer") {
      const author = document.createElement("span");
      author.className = "author";
      author.title = `${c.name} <${c.email || ""}>`;
      author.textContent = `@${c.login}`;
      meta.append(author);
    }

    const repoEl = document.createElement("span");
    repoEl.className = "repo";
    repoEl.textContent = c.repoFullName.split("/")[1] || c.repoFullName;
    meta.append(repoEl);
    const repoTopics = state.repoTopics.get(c.repoFullName) || [];
    for (const t of repoTopics) {
      const badge = document.createElement("span");
      badge.className = "topic-badge";
      badge.textContent = t;
      meta.append(badge);
    }
    for (const b of c.branches) {
      const t = document.createElement("span");
      t.className = "tag";
      t.title = b;
      t.textContent = b;
      meta.append(t);
    }
    body.append(msg, meta);

    const sha = document.createElement("div");
    sha.className = "sha";
    sha.textContent = c.short;

    li.append(time, body, sha);
    li.addEventListener("click", () => selectCommit(c));
    return li;
  }

  function selectCommit(commit) {
    state.selectedSha = commit.sha;
    highlightSelected();
    const token = localStorage.getItem(LS_TOKEN);
    DETAIL.showCommit(commit, token, els.detailPane);
  }

  function highlightSelected() {
    els.listPane.querySelectorAll(".commit.selected").forEach(el => el.classList.remove("selected"));
    if (!state.selectedSha) return;
    const el = els.listPane.querySelector(`.commit[data-sha="${state.selectedSha}"]`);
    if (el) el.classList.add("selected");
  }

  function moveSelection(dir) {
    const all = Array.from(els.listPane.querySelectorAll(".commit"));
    if (!all.length) return;
    let idx = all.findIndex(el => el.dataset.sha === state.selectedSha);
    idx = (idx < 0) ? 0 : Math.max(0, Math.min(all.length - 1, idx + dir));
    all[idx].click();
    all[idx].scrollIntoView({ block: "nearest" });
  }

  // -------- UI helpers --------

  function setStats(commits, devs, repos, branches) {
    els.statCommits.textContent = commits;
    els.statDevs.textContent = devs;
    els.statRepos.textContent = repos;
    els.statBranches.textContent = branches;
  }

  function showListError(msg) {
    const div = document.createElement("div");
    div.className = "error";
    div.textContent = msg;
    els.listPane.prepend(div);
  }

  function showProgress(label, frac) {
    els.progress.hidden = false;
    setProgress(frac, label);
  }
  function setProgress(frac, label) {
    els.progressFill.style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
    if (label) els.progressLabel.textContent = label;
  }
  function hideProgress() { els.progress.hidden = true; }

  init();
})();
