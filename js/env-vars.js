// Env Vars — browser-only. Lists GitHub Actions variables (values) + secrets
// (names only — GitHub never exposes values). Renders as KEY=VALUE tables with
// per-env .env download. Bulk ZIP download packages repo/env.env files.
(function () {
  const TOKEN_KEY = "ghdash.token";
  const state = {
    repos: [],
    filter: "",
    repoFilter: "",
    labelFilter: "",
    envFilter: "",
    showSecrets: true,
    runId: 0,
  };

  const els = {
    scanBtn: document.getElementById("scanBtn"),
    exportBtn: document.getElementById("exportBtn"),
    downloadAllBtn: document.getElementById("downloadAllBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    orgInput: document.getElementById("orgInput"),
    searchInput: document.getElementById("searchInput"),
    repoFilter: document.getElementById("repoFilter"),
    envFilter: document.getElementById("envFilter"),
    showSecretsChk: document.getElementById("showSecrets"),
    content: document.getElementById("content"),
    progress: document.getElementById("progress"),
    progressFill: document.getElementById("progressFill"),
    progressLabel: document.getElementById("progressLabel"),
    statRepos: document.getElementById("statRepos"),
    statEnvs: document.getElementById("statEnvs"),
    statVars: document.getElementById("statVars"),
    statSecrets: document.getElementById("statSecrets"),
    settingsDialog: document.getElementById("settingsDialog"),
    tokenInput: document.getElementById("tokenInput"),
    settingsForm: document.getElementById("settingsForm"),
  };

  async function safeList(path, token) {
    try { const { data } = await GH.gh(path, token); return data; }
    catch (e) { return { __error: e.message }; }
  }

  async function scanRepo(token, repo) {
    const owner = repo.owner.login;
    const name = repo.name;
    const base = `/repos/${owner}/${name}`;
    const [envResp, repoVarsResp, repoSecretsResp] = await Promise.all([
      safeList(`${base}/environments?per_page=100`, token),
      safeList(`${base}/actions/variables?per_page=100`, token),
      safeList(`${base}/actions/secrets?per_page=100`, token),
    ]);
    // Fetch all environments in parallel (not sequentially)
    let environments = [];
    if (envResp && envResp.environments) {
      environments = await Promise.all(envResp.environments.map(async (env) => {
        const enc = encodeURIComponent(env.name);
        const [vars, secrets] = await Promise.all([
          safeList(`${base}/environments/${enc}/variables?per_page=100`, token),
          safeList(`${base}/environments/${enc}/secrets?per_page=100`, token),
        ]);
        return {
          name: env.name,
          url: `https://github.com/${owner}/${name}/settings/environments/${env.id}/edit`,
          protection_rules: env.protection_rules || [],
          variables: (vars && vars.variables) || [],
          secrets: (secrets && secrets.secrets) || [],
          error: (vars && vars.__error) || (secrets && secrets.__error) || null,
        };
      }));
    }
    return {
      repo: repo.full_name,
      repoName: repo.name,
      url: repo.html_url,
      archived: repo.archived,
      repoVars: (repoVarsResp && repoVarsResp.variables) || [],
      repoSecrets: (repoSecretsResp && repoSecretsResp.secrets) || [],
      environments,
      error: envResp && envResp.__error,
    };
  }

  async function scan() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) { openSettings(); return; }
    const org = els.orgInput.value.trim();
    if (!org) return;
    const runId = ++state.runId;
    setProgress(true, "Loading repos…", 0);
    state.repos = [];
    const repos = await GH.loadRepos(token, org);
    if (runId !== state.runId) return;
    const active = repos.filter(r => !r.disabled);
    els.statRepos.textContent = String(active.length);
    let done = 0;
    const results = await GH.pool(active, 12, async (repo) => {
      if (runId !== state.runId) return null;
      try {
        const r = await scanRepo(token, repo);
        r.topics = repo.topics || [];
        done++;
        setProgress(true, `${done}/${active.length} · ${repo.name}`, done / active.length * 100);
        return r;
      } catch (e) {
        done++;
        return { repo: repo.full_name, repoName: repo.name, url: repo.html_url, archived: repo.archived, topics: repo.topics || [], environments: [], repoVars: [], repoSecrets: [], error: e.message };
      }
    });
    if (runId !== state.runId) return;
    state.repos = results.filter(Boolean).sort((a, b) => a.repo.localeCompare(b.repo));
    updateStats();
    populateFilters();
    setProgress(false);
    render();
  }

  function updateStats() {
    let envs = 0, vars = 0, secrets = 0;
    for (const r of state.repos) {
      envs += r.environments.length;
      vars += r.repoVars.length;
      secrets += r.repoSecrets.length;
      for (const e of r.environments) { vars += e.variables.length; secrets += e.secrets.length; }
    }
    els.statEnvs.textContent = String(envs);
    els.statVars.textContent = String(vars);
    els.statSecrets.textContent = String(secrets);
  }

  function populateFilters() {
    // Repo dropdown — only repos that have any env/var/secret
    const repos = state.repos.filter(hasAny).map(r => r.repo).sort();
    els.repoFilter.innerHTML = `<option value="">All repos (${repos.length})</option>` +
      repos.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    // Env dropdown — union of env names
    const envSet = new Set();
    for (const r of state.repos) for (const e of r.environments) envSet.add(e.name);
    const envs = Array.from(envSet).sort();
    els.envFilter.innerHTML = `<option value="">All environments</option>` +
      envs.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    // Label filter
    const labelSel = document.getElementById("labelFilter");
    if (labelSel) {
      const allTopics = new Set();
      for (const r of state.repos) for (const t of (r.topics || [])) allTopics.add(t);
      const sorted = Array.from(allTopics).sort();
      labelSel.innerHTML = `<option value="">All labels (${sorted.length})</option><option value="__none__">No label</option>` +
        sorted.map(t => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join("");
      labelSel.value = state.labelFilter;
    }
  }

  function hasAny(r) {
    if (r.repoVars.length || r.repoSecrets.length) return true;
    for (const e of r.environments) if (e.variables.length || e.secrets.length) return true;
    return false;
  }

  // Some repos store an entire .env blob as ONE variable value (multi-line
  // KEY=VALUE text). Detect and split it so each key renders as its own row.
  function parseDotenvBlob(text) {
    if (!text || typeof text !== "string") return null;
    if (!/\n/.test(text) && !/;\s*[A-Z_]+\s*=/.test(text)) return null;
    const lines = text.split(/\r?\n|(?<=\S);\s*(?=[A-Z_][A-Z0-9_]*\s*=)/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith("#"));
    const parsed = [];
    for (const line of lines) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      let val = m[2];
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      parsed.push({ name: m[1], value: val });
    }
    return parsed.length >= 2 ? parsed : null;
  }

  function expandVariables(vars) {
    const out = [];
    for (const v of vars) {
      const parsed = parseDotenvBlob(v.value);
      if (parsed) {
        for (const p of parsed) {
          out.push({ name: p.name, value: p.value, _from: v.name, updated_at: v.updated_at, created_at: v.created_at });
        }
      } else {
        out.push(v);
      }
    }
    return out;
  }

  function matchesSearch(text) {
    const f = state.filter.toLowerCase();
    if (!f) return true;
    return String(text || "").toLowerCase().includes(f);
  }

  function filterVariables(vars) {
    const expanded = expandVariables(vars);
    if (!state.filter) return expanded;
    return expanded.filter(v => matchesSearch(v.name + " " + (v.value || "")));
  }

  function filterSecrets(secrets) {
    if (!state.filter) return secrets;
    return secrets.filter(s => matchesSearch(s.name));
  }

  function render() {
    els.content.innerHTML = "";
    let repos = state.repos.filter(hasAny);
    if (state.repoFilter) repos = repos.filter(r => r.repo === state.repoFilter);
    if (state.labelFilter === "__none__") repos = repos.filter(r => (r.topics || []).length === 0);
    else if (state.labelFilter) repos = repos.filter(r => (r.topics || []).includes(state.labelFilter));
    if (!repos.length) {
      els.content.innerHTML = `<div class="empty"><h2>Nothing to show</h2></div>`;
      return;
    }
    let shown = 0;
    for (const r of repos) {
      const sec = renderRepo(r);
      if (sec) { els.content.appendChild(sec); shown++; }
    }
    if (!shown) els.content.innerHTML = `<div class="empty"><h2>Nothing matches the current filters</h2></div>`;
  }

  function renderRepo(r) {
    const sec = document.createElement("section");
    sec.className = "category-section";
    const archivedTag = r.archived ? ' <span class="muted small">[archived]</span>' : "";
    const errTag = r.error ? ` <span style="color:var(--danger)" class="small">· ${escapeHtml(r.error)}</span>` : "";
    const topicsHtml = (r.topics || []).map(t => ` <span class="topic-badge">${escapeHtml(t)}</span>`).join("");
    sec.innerHTML = `<h2 class="section-header">
      <a href="${r.url}" target="_blank" rel="noopener" class="mono">${escapeHtml(r.repo)}</a>${archivedTag}${topicsHtml}${errTag}
    </h2>`;

    let any = false;

    // Repo-level scope — always shown (these vars apply to all workflows).
    if (r.repoVars.length || r.repoSecrets.length) {
      const block = renderScope(r, "_repo", "Repository (all workflows)",
        `${r.url}/settings/variables/actions`, r.repoVars, r.repoSecrets, []);
      if (block) { sec.appendChild(block); any = true; }
    }

    for (const e of r.environments) {
      if (state.envFilter && e.name !== state.envFilter) continue;
      const block = renderScope(r, e.name, `Environment: ${e.name}`, e.url,
        e.variables, e.secrets, e.protection_rules, e.error);
      if (block) { sec.appendChild(block); any = true; }
    }

    return any ? sec : null;
  }

  function renderScope(repo, envKey, title, url, variables, secrets, protection, error) {
    const fVars = filterVariables(variables);
    const fSecrets = state.showSecrets ? filterSecrets(secrets) : [];
    if (!fVars.length && !fSecrets.length && !error) return null;

    // Color-code environments for clear visual separation
    const envColors = {
      _repo: { bg: "rgba(128,128,128,0.06)", border: "var(--border)", badge: "#6b7280", badgeText: "#fff" },
      dev: { bg: "rgba(34,197,94,0.06)", border: "#22c55e", badge: "#16a34a", badgeText: "#fff" },
      development: { bg: "rgba(34,197,94,0.06)", border: "#22c55e", badge: "#16a34a", badgeText: "#fff" },
      uat: { bg: "rgba(234,179,8,0.08)", border: "#eab308", badge: "#ca8a04", badgeText: "#fff" },
      staging: { bg: "rgba(234,179,8,0.08)", border: "#eab308", badge: "#ca8a04", badgeText: "#fff" },
      production: { bg: "rgba(239,68,68,0.06)", border: "#ef4444", badge: "#dc2626", badgeText: "#fff" },
      prod: { bg: "rgba(239,68,68,0.06)", border: "#ef4444", badge: "#dc2626", badgeText: "#fff" },
    };
    const ek = envKey.toLowerCase();
    const colors = envColors[ek] || { bg: "rgba(91,140,255,0.06)", border: "var(--accent)", badge: "var(--accent)", badgeText: "#fff" };

    const div = document.createElement("div");
    div.style.marginLeft = "12px";
    div.style.marginBottom = "20px";
    div.style.border = `2px solid ${colors.border}`;
    div.style.borderRadius = "8px";
    div.style.padding = "12px 16px";
    div.style.background = colors.bg;

    const protTag = (protection && protection.length)
      ? ` <span class="muted small">· ${protection.map(p => p.type).join(", ")}</span>` : "";
    const errTag = error ? ` <span style="color:var(--danger)" class="small">· ${escapeHtml(error)}</span>` : "";

    const envLabel = envKey === "_repo" ? "Repository-level" : envKey;
    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.alignItems = "center";
    header.style.gap = "10px";
    header.style.margin = "0 0 10px 0";
    header.style.flexWrap = "wrap";
    header.innerHTML = `
      <span style="display:inline-block;padding:4px 14px;border-radius:4px;font-weight:800;font-size:0.95rem;letter-spacing:0.03em;background:${colors.badge};color:${colors.badgeText};text-transform:uppercase">${escapeHtml(envLabel)}</span>
      <a href="${url}" target="_blank" rel="noopener" class="muted small" style="text-decoration:underline">${escapeHtml(title)}</a>${protTag}${errTag}
      <span class="muted small">· ${fVars.length} var${fVars.length === 1 ? "" : "s"} · ${fSecrets.length} secret${fSecrets.length === 1 ? "" : "s"}</span>
    `;

    div.appendChild(header);

    // Group variables by _from source (e.g. DEV, UAT) for clear separation
    if (fVars.length) {
      const groups = new Map(); // _from label -> vars[]
      for (const v of fVars) {
        const key = v._from || "";
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(v);
      }

      for (const [fromKey, groupVars] of groups.entries()) {
        const subLabel = fromKey || "Direct variables";
        const subColors = {
          dev: { bg: "rgba(34,197,94,0.05)", border: "#22c55e", badge: "#16a34a" },
          development: { bg: "rgba(34,197,94,0.05)", border: "#22c55e", badge: "#16a34a" },
          uat: { bg: "rgba(234,179,8,0.06)", border: "#eab308", badge: "#ca8a04" },
          staging: { bg: "rgba(234,179,8,0.06)", border: "#eab308", badge: "#ca8a04" },
          production: { bg: "rgba(239,68,68,0.05)", border: "#ef4444", badge: "#dc2626" },
          prod: { bg: "rgba(239,68,68,0.05)", border: "#ef4444", badge: "#dc2626" },
        };
        const sc = subColors[fromKey.toLowerCase()] || { bg: "transparent", border: "var(--border)", badge: "#6b7280" };
        const isBlob = fromKey !== "";

        const subDiv = document.createElement("div");
        if (isBlob) {
          subDiv.style.border = `1px solid ${sc.border}`;
          subDiv.style.borderRadius = "6px";
          subDiv.style.padding = "8px 12px";
          subDiv.style.margin = "8px 0";
          subDiv.style.background = sc.bg;
        }

        // Sub-header with label, copy, download
        const subHeader = document.createElement("div");
        subHeader.style.display = "flex";
        subHeader.style.alignItems = "center";
        subHeader.style.gap = "8px";
        subHeader.style.margin = isBlob ? "0 0 6px 0" : "4px 0 6px 0";
        subHeader.style.flexWrap = "wrap";

        if (isBlob) {
          subHeader.innerHTML = `<span style="display:inline-block;padding:3px 10px;border-radius:4px;font-weight:700;font-size:0.8rem;letter-spacing:0.03em;text-transform:uppercase;background:${sc.badge};color:#fff">${escapeHtml(fromKey)}</span>
            <span class="muted small">${groupVars.length} var${groupVars.length === 1 ? "" : "s"} (parsed from blob variable)</span>`;
        }

        const dlBtn = document.createElement("button");
        dlBtn.className = "btn small";
        dlBtn.textContent = ".env";
        const dlLabel = isBlob ? `${envLabel}/${fromKey}` : envLabel;
        dlBtn.title = `Download ${dlLabel}.env for ${repo.repo}`;
        dlBtn.addEventListener("click", () => {
          const envTag = isBlob ? fromKey : envKey;
          downloadEnvFile(repo, envTag, groupVars);
        });
        subHeader.appendChild(dlBtn);

        const copyBtn = document.createElement("button");
        copyBtn.className = "btn small";
        copyBtn.textContent = "Copy";
        copyBtn.title = `Copy ${dlLabel} KEY=VALUE pairs`;
        copyBtn.addEventListener("click", () => {
          const heading = `# ${repo.repo} · Environment: ${dlLabel}\n# Copied ${new Date().toISOString().slice(0, 19)}\n\n`;
          navigator.clipboard.writeText(heading + buildEnvContent(groupVars));
          copyBtn.textContent = "Copied!";
          setTimeout(() => (copyBtn.textContent = "Copy"), 1500);
        });
        subHeader.appendChild(copyBtn);

        subDiv.appendChild(subHeader);

        // Table for this group
        const table = document.createElement("table");
        table.className = "repo-table";
        table.innerHTML = `<thead><tr>
          <th style="width:32%">KEY</th><th>VALUE</th><th style="width:100px">Updated</th>
        </tr></thead><tbody></tbody>`;
        const tbody = table.querySelector("tbody");
        for (const v of groupVars) {
          const tr = document.createElement("tr");
          tr.innerHTML = `
            <td class="mono"><strong>${escapeHtml(v.name)}</strong></td>
            <td class="mono small" style="word-break:break-all">${escapeHtml(v.value || "")}</td>
            <td class="mono small">${(v.updated_at || "").slice(0, 10)}</td>`;
          tbody.appendChild(tr);
        }
        subDiv.appendChild(table);
        div.appendChild(subDiv);
      }
    }

    // Secrets (names only)
    if (fSecrets.length) {
      const st = document.createElement("table");
      st.className = "repo-table";
      st.style.marginTop = "6px";
      st.innerHTML = `<thead><tr>
        <th style="width:32%">SECRET NAME</th><th>VALUE</th><th style="width:100px">Updated</th>
      </tr></thead><tbody></tbody>`;
      const tbody = st.querySelector("tbody");
      for (const s of fSecrets) {
        const tr = document.createElement("tr");
        tr.style.opacity = "0.85";
        tr.innerHTML = `
          <td class="mono"><strong style="color:#d29922">${escapeHtml(s.name)}</strong></td>
          <td class="muted mono small">••••••••  <span style="opacity:0.6">(never exposed)</span></td>
          <td class="mono small">${(s.updated_at || "").slice(0, 10)}</td>`;
        tbody.appendChild(tr);
      }
      div.appendChild(st);
    }

    return div;
  }

  // ---- .env content builders ----
  function buildEnvContent(variables) {
    return variables.map(v => `${v.name}=${v.value ?? ""}`).join("\n") + "\n";
  }

  function downloadEnvFile(repo, envKey, variables) {
    const envLabel = envKey === "_repo" ? "Repository" : envKey;
    const content = `# ${repo.repo} · Environment: ${envLabel}\n# Generated ${new Date().toISOString()}\n# Secret values are NOT included (GitHub never exposes them).\n\n${buildEnvContent(variables)}`;
    const blob = new Blob([content], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const safe = envKey.replace(/[^a-zA-Z0-9._-]/g, "_");
    a.download = `${repo.repoName}-${safe}.env`;
    a.click();
  }

  // ---- bulk ZIP ----
  function downloadAllZip() {
    if (!state.repos.length) { alert("Load data first."); return; }
    const files = [];
    let repos = state.repos.filter(hasAny);
    if (state.repoFilter) repos = repos.filter(r => r.repo === state.repoFilter);

    for (const r of repos) {
      const pushFile = (envKey, vars) => {
        const filtered = filterVariables(vars);
        if (!filtered.length) return;
        const safe = envKey.replace(/[^a-zA-Z0-9._-]/g, "_");
        const envLabel = envKey === "_repo" ? "Repository" : envKey;
        const header = `# ${r.repo} · Environment: ${envLabel}\n# Generated ${new Date().toISOString()}\n\n`;
        files.push({ name: `${r.repoName}/${safe}.env`, content: header + buildEnvContent(filtered) });
      };
      pushFile("_repo", r.repoVars);
      for (const e of r.environments) {
        if (state.envFilter && e.name !== state.envFilter) continue;
        pushFile(e.name, e.variables);
      }
      // Include a secrets.txt listing (names only) per repo for reference
      const allSecrets = [];
      for (const s of r.repoSecrets) allSecrets.push(`_repo\t${s.name}\t${(s.updated_at || "").slice(0, 10)}`);
      for (const e of r.environments) {
        if (state.envFilter && e.name !== state.envFilter) continue;
        for (const s of e.secrets) allSecrets.push(`${e.name}\t${s.name}\t${(s.updated_at || "").slice(0, 10)}`);
      }
      if (allSecrets.length) {
        files.push({
          name: `${r.repoName}/_SECRETS_NAMES.txt`,
          content: `# ${r.repo} · secret names (values never exposed by GitHub)\n# scope\tname\tupdated\n${allSecrets.join("\n")}\n`,
        });
      }
    }
    if (!files.length) { alert("No .env files to include with current filters."); return; }
    const blob = ZIP.make(files);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const scope = state.repoFilter ? state.repoFilter.replace("/", "-") : els.orgInput.value.trim();
    a.download = `env-vars-${scope}-${new Date().toISOString().slice(0, 10)}.zip`;
    a.click();
  }

  // ---- MD export (same as before) ----
  function exportMarkdown() {
    let repos = state.repos.filter(hasAny);
    if (state.repoFilter) repos = repos.filter(r => r.repo === state.repoFilter);
    const lines = [];
    lines.push(`# Env Vars & Secrets — ${els.orgInput.value.trim()}`);
    lines.push(`_Generated ${new Date().toISOString()}_`);
    lines.push("");
    lines.push(`> Secret values are never returned by GitHub — only names are listed.`);
    lines.push("");
    for (const r of repos) {
      lines.push(`## ${r.repo}${r.archived ? " _(archived)_" : ""}`);
      const scopes = [];
      if (r.repoVars.length || r.repoSecrets.length) scopes.push({ title: "Repository", vars: r.repoVars, secrets: r.repoSecrets });
      for (const e of r.environments) {
        if (state.envFilter && e.name !== state.envFilter) continue;
        scopes.push({ title: `Environment: ${e.name}`, vars: e.variables, secrets: e.secrets });
      }
      if (!scopes.length) { lines.push("_None._"); lines.push(""); continue; }
      for (const s of scopes) {
        lines.push(`### ${s.title}`);
        const fv = filterVariables(s.vars);
        const fs = state.showSecrets ? filterSecrets(s.secrets) : [];
        if (!fv.length && !fs.length) { lines.push("_empty_"); lines.push(""); continue; }
        lines.push("```env");
        for (const v of fv) lines.push(`${v.name}=${v.value ?? ""}`);
        lines.push("```");
        if (fs.length) {
          lines.push("Secrets (names only):");
          for (const sc of fs) lines.push(`- \`${sc.name}\``);
        }
        lines.push("");
      }
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `env-vars-${els.orgInput.value.trim()}-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
  }

  function escapeHtml(s) { return String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  function setProgress(show, label = "", pct = 0) {
    els.progress.hidden = !show;
    els.progressFill.style.width = `${pct}%`;
    els.progressLabel.textContent = label;
  }
  function openSettings() {
    els.tokenInput.value = localStorage.getItem(TOKEN_KEY) || "";
    els.settingsDialog.showModal();
  }

  els.scanBtn.addEventListener("click", scan);
  els.exportBtn.addEventListener("click", exportMarkdown);
  els.downloadAllBtn.addEventListener("click", downloadAllZip);
  els.settingsBtn.addEventListener("click", openSettings);
  els.settingsForm.addEventListener("submit", (e) => {
    if (e.submitter && e.submitter.value === "save") {
      const v = els.tokenInput.value.trim();
      if (v) localStorage.setItem(TOKEN_KEY, v);
    }
  });
  els.searchInput.addEventListener("input", () => { state.filter = els.searchInput.value; render(); });
  els.repoFilter.addEventListener("change", () => { state.repoFilter = els.repoFilter.value; render(); });
  const labelFilterEl = document.getElementById("labelFilter");
  if (labelFilterEl) labelFilterEl.addEventListener("change", () => { state.labelFilter = labelFilterEl.value; render(); });
  els.envFilter.addEventListener("change", () => { state.envFilter = els.envFilter.value; render(); });
  els.showSecretsChk.addEventListener("change", () => { state.showSecrets = els.showSecretsChk.checked; render(); });
})();
