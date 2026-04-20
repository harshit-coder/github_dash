// Detail pane renderer — exposes window.DETAIL
(function () {
  const detailCache = new Map(); // sha -> { commit, prs }
  const viewPrefs = {
    filesView: localStorage.getItem("gh_dash_filesView") || "tree",    // "tree" | "list"
    diffMode: localStorage.getItem("gh_dash_diffMode") || "inline",    // "inline" | "side"
  };

  function savePrefs() {
    localStorage.setItem("gh_dash_filesView", viewPrefs.filesView);
    localStorage.setItem("gh_dash_diffMode", viewPrefs.diffMode);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
  }

  async function showCommit(commit, token, paneEl) {
    paneEl.innerHTML = `<div class="empty"><div class="loader"></div>Loading commit…</div>`;

    let cached = detailCache.get(commit.sha);
    if (!cached) {
      try {
        const [detail, prs] = await Promise.all([
          GH.loadCommitDetail(token, commit.repoOwner, commit.repoName, commit.sha),
          GH.loadCommitPRs(token, commit.repoOwner, commit.repoName, commit.sha),
        ]);
        cached = { detail, prs };
        detailCache.set(commit.sha, cached);
      } catch (e) {
        paneEl.innerHTML = `<div class="error">Failed to load commit: ${escapeHtml(e.message)}</div>`;
        return;
      }
    }
    renderDetail(paneEl, commit, cached);
  }

  function renderDetail(pane, commit, { detail, prs }) {
    const files = detail.files || [];
    const adds = files.reduce((n, f) => n + (f.additions || 0), 0);
    const dels = files.reduce((n, f) => n + (f.deletions || 0), 0);

    const titleLine = (commit.fullMessage || commit.message || "").split("\n")[0];
    const body = (commit.fullMessage || "").split("\n").slice(1).join("\n").trim();

    const branchTags = Array.from(commit.branches || []).map(b =>
      `<span class="tag" title="${escapeHtml(b)}">${escapeHtml(b)}</span>`
    ).join(" ");

    const prBadges = prs.map(pr => {
      const state = pr.merged_at ? "merged" : pr.state;
      return `<span class="tag pr ${state}">PR #${pr.number} · ${escapeHtml(state)}</span>`;
    }).join(" ");

    pane.innerHTML = `
      <section class="detail-head">
        <h2>${escapeHtml(titleLine)}</h2>
        <div class="detail-meta">
          ${commit.avatar ? `<img src="${escapeHtml(commit.avatar)}" alt="">` : ""}
          <strong>${escapeHtml(commit.name)}</strong>
          <span class="muted">@${escapeHtml(commit.login)}</span>
          <span class="muted">·</span>
          <span>${commit.when.toLocaleString()}</span>
          <span class="muted">·</span>
          <a class="repo" href="${escapeHtml(commit.repoUrl)}" target="_blank" rel="noopener">${escapeHtml(commit.repoFullName)}</a>
          ${branchTags}
          <span class="muted">·</span>
          <a href="${escapeHtml(commit.url)}" target="_blank" rel="noopener"><code>${escapeHtml(commit.short)}</code></a>
          ${prBadges}
        </div>
      </section>

      ${body ? `<div class="detail-body">${escapeHtml(body)}</div>` : ""}

      ${renderPRs(prs)}

      <div class="section-head">
        <h3>Files changed</h3>
        <span class="files-summary">${files.length} file${files.length === 1 ? "" : "s"} · <span class="stat-add">+${adds}</span> <span class="stat-del">−${dels}</span></span>
        <span class="spacer"></span>
        <div class="toggle-group" id="filesViewToggle">
          <button class="btn" data-view="tree" aria-pressed="${viewPrefs.filesView === "tree"}">Tree</button>
          <button class="btn" data-view="list" aria-pressed="${viewPrefs.filesView === "list"}">List</button>
        </div>
        <div class="toggle-group" id="diffModeToggle">
          <button class="btn" data-diff="inline" aria-pressed="${viewPrefs.diffMode === "inline"}">Inline</button>
          <button class="btn" data-diff="side" aria-pressed="${viewPrefs.diffMode === "side"}">Side-by-side</button>
        </div>
      </div>

      <div id="filesContainer"></div>
      <div id="diffContainer"></div>
    `;

    // State for this commit view
    const state = {
      files,
      selectedFile: null,
    };

    const renderFiles = () => {
      const container = pane.querySelector("#filesContainer");
      if (viewPrefs.filesView === "tree") {
        const tree = TREE.buildTree(files);
        container.innerHTML = TREE.renderTree(tree, { selectedFile: state.selectedFile });
        TREE.attachTreeHandlers(container, onFileClick);
      } else {
        container.innerHTML = TREE.renderList(files, { selectedFile: state.selectedFile });
        TREE.attachListHandlers(container, onFileClick);
      }
    };

    const renderDiffs = () => {
      const diffContainer = pane.querySelector("#diffContainer");
      const toShow = state.selectedFile
        ? files.filter(f => f.filename === state.selectedFile)
        : files;
      if (!toShow.length) { diffContainer.innerHTML = ""; return; }
      diffContainer.innerHTML = toShow.map(f => `
        <div class="diff-container">
          <div class="diff-header">
            <span class="status ${f.status || "modified"}">${(f.status || "M")[0].toUpperCase()}</span>
            <span class="fname">${escapeHtml(f.filename)}</span>
            <span class="files-summary"><span class="stat-add">+${f.additions||0}</span> <span class="stat-del">−${f.deletions||0}</span></span>
          </div>
          ${DIFF.render(f.patch, viewPrefs.diffMode)}
        </div>
      `).join("");
    };

    const onFileClick = (filename) => {
      state.selectedFile = state.selectedFile === filename ? null : filename;
      renderFiles();
      renderDiffs();
    };

    renderFiles();
    renderDiffs();

    // Toggles
    pane.querySelector("#filesViewToggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-view]");
      if (!btn) return;
      viewPrefs.filesView = btn.dataset.view;
      savePrefs();
      pane.querySelectorAll("#filesViewToggle button").forEach(b => {
        b.setAttribute("aria-pressed", String(b.dataset.view === viewPrefs.filesView));
      });
      renderFiles();
    });
    pane.querySelector("#diffModeToggle").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-diff]");
      if (!btn) return;
      viewPrefs.diffMode = btn.dataset.diff;
      savePrefs();
      pane.querySelectorAll("#diffModeToggle button").forEach(b => {
        b.setAttribute("aria-pressed", String(b.dataset.diff === viewPrefs.diffMode));
      });
      renderDiffs();
    });
  }

  function renderPRs(prs) {
    if (!prs.length) return "";
    return `<div class="section-head"><h3>Linked Pull Requests (${prs.length})</h3></div>` +
      prs.map(pr => {
        const state = pr.merged_at ? "merged" : pr.state;
        const body = (pr.body || "").trim();
        return `<div class="pr-card">
          <div class="pr-title">
            <span class="tag pr ${state}">${escapeHtml(state)}</span>
            <a href="${escapeHtml(pr.html_url)}" target="_blank" rel="noopener">#${pr.number}</a>
            <span>${escapeHtml(pr.title || "")}</span>
          </div>
          <div class="pr-meta">
            by <strong>${escapeHtml(pr.user?.login || "unknown")}</strong>
            · ${escapeHtml(pr.head?.ref || "?")} → ${escapeHtml(pr.base?.ref || "?")}
            · opened ${new Date(pr.created_at).toLocaleString()}
            ${pr.merged_at ? ` · merged ${new Date(pr.merged_at).toLocaleString()}` : ""}
            ${pr.closed_at && !pr.merged_at ? ` · closed ${new Date(pr.closed_at).toLocaleString()}` : ""}
          </div>
          ${body ? `<div class="pr-body">${escapeHtml(body)}</div>` : ""}
        </div>`;
      }).join("");
  }

  window.DETAIL = { showCommit };
})();
