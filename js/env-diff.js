// Env Diff — compares the set of KEY names across every environment of every
// repo. Values are ignored — only presence matters. Repo-level vars are
// treated as a baseline that exists in every env. Multi-line dotenv blobs are
// auto-parsed so individual keys are compared, not the wrapping variable.
(function () {
  const TOKEN_KEY = "ghdash.token";
  const state = {
    repos: [],        // per-repo { repo, url, archived, envs: { envName: Set<key> }, baseline: Set<key>, error }
    filter: "",
    repoFilter: "",
    labelFilter: "",
    onlyDrifted: true,
    includeSecrets: true,
    runId: 0,
  };

  const els = {
    scanBtn: document.getElementById("scanBtn"),
    exportBtn: document.getElementById("exportBtn"),
    settingsBtn: document.getElementById("settingsBtn"),
    orgInput: document.getElementById("orgInput"),
    searchInput: document.getElementById("searchInput"),
    repoFilter: document.getElementById("repoFilter"),
    onlyDriftedChk: document.getElementById("onlyDrifted"),
    includeSecretsChk: document.getElementById("includeSecrets"),
    content: document.getElementById("content"),
    progress: document.getElementById("progress"),
    progressFill: document.getElementById("progressFill"),
    progressLabel: document.getElementById("progressLabel"),
    statDrift: document.getElementById("statDrift"),
    statSync: document.getElementById("statSync"),
    statSingle: document.getElementById("statSingle"),
    statMissing: document.getElementById("statMissing"),
    settingsDialog: document.getElementById("settingsDialog"),
    tokenInput: document.getElementById("tokenInput"),
    settingsForm: document.getElementById("settingsForm"),
  };

  function parseDotenvBlob(text) {
    if (!text || typeof text !== "string") return null;
    if (!/\n/.test(text) && !/;\s*[A-Z_]+\s*=/.test(text)) return null;
    const lines = text.split(/\r?\n|(?<=\S);\s*(?=[A-Z_][A-Z0-9_]*\s*=)/)
      .map(l => l.trim()).filter(l => l && !l.startsWith("#"));
    const parsed = [];
    for (const line of lines) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m) continue;
      parsed.push(m[1]);
    }
    return parsed.length >= 2 ? parsed : null;
  }

  function keyNamesFromVars(vars) {
    const out = [];
    for (const v of vars) {
      const parsed = parseDotenvBlob(v.value);
      if (parsed) out.push(...parsed);
      else out.push(v.name);
    }
    return out;
  }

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

    const repoVarKeys = (repoVarsResp && repoVarsResp.variables) ? keyNamesFromVars(repoVarsResp.variables) : [];
    const repoSecretKeys = (repoSecretsResp && repoSecretsResp.secrets) ? repoSecretsResp.secrets.map(s => s.name) : [];

    // Fetch all environments in parallel
    const envs = {};
    const blobEnvs = {}; // blob-level sub-environments for drift within a single GH environment
    if (envResp && envResp.environments) {
      await Promise.all(envResp.environments.map(async (env) => {
        const enc = encodeURIComponent(env.name);
        const [vars, secrets] = await Promise.all([
          safeList(`${base}/environments/${enc}/variables?per_page=100`, token),
          safeList(`${base}/environments/${enc}/secrets?per_page=100`, token),
        ]);
        const keys = new Set();
        const blobGroups = {}; // blobVarName -> Set<key>
        if (vars && vars.variables) {
          for (const v of vars.variables) {
            const parsed = parseDotenvBlob(v.value);
            if (parsed) {
              // This variable is a dotenv blob — track its keys as a sub-environment
              blobGroups[v.name] = new Set();
              for (const k of parsed) {
                keys.add(k + "|var");
                blobGroups[v.name].add(k + "|var");
              }
            } else {
              keys.add(v.name + "|var");
            }
          }
        }
        if (secrets && secrets.secrets) for (const s of secrets.secrets) keys.add(s.name + "|secret");
        envs[env.name] = keys;
        // If multiple blobs found in this env, store them for blob-level drift
        const blobNames = Object.keys(blobGroups);
        if (blobNames.length >= 2) {
          blobEnvs[env.name] = blobGroups;
        }
      }));
    }

    const baseline = new Set();
    for (const k of repoVarKeys) baseline.add(k + "|var");
    for (const k of repoSecretKeys) baseline.add(k + "|secret");

    return {
      repo: repo.full_name,
      repoName: repo.name,
      url: repo.html_url,
      archived: repo.archived,
      topics: repo.topics || [],
      envs,
      blobEnvs, // { ghEnvName: { blobVarName: Set<key> } } for intra-env drift
      baseline,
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
    let done = 0;
    const results = await GH.pool(active, 12, async (repo) => {
      if (runId !== state.runId) return null;
      try {
        const r = await scanRepo(token, repo);
        done++;
        setProgress(true, `${done}/${active.length} · ${repo.name}`, done / active.length * 100);
        return r;
      } catch (e) {
        done++;
        return { repo: repo.full_name, repoName: repo.name, url: repo.html_url, archived: repo.archived, topics: repo.topics || [], envs: {}, baseline: new Set(), error: e.message };
      }
    });
    if (runId !== state.runId) return;
    state.repos = results.filter(Boolean).sort((a, b) => a.repo.localeCompare(b.repo));
    populateFilter();
    setProgress(false);
    render();
  }

  function populateFilter() {
    const names = state.repos.map(r => r.repo);
    els.repoFilter.innerHTML = `<option value="">All repos (${names.length})</option>` +
      names.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
    els.repoFilter.value = state.repoFilter;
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

  // Compute blob-level diff: compare key names between DEV/UAT blobs within a single GH environment
  function computeBlobDiff(blobGroups) {
    const blobNames = Object.keys(blobGroups).sort();
    const allKeys = new Set();
    const perKey = new Map();
    for (const bn of blobNames) {
      for (const k of blobGroups[bn]) {
        allKeys.add(k);
        if (!perKey.has(k)) perKey.set(k, new Set());
        perKey.get(k).add(bn);
      }
    }
    const drift = new Set();
    let missingCount = 0;
    for (const [k, blobs] of perKey.entries()) {
      if (blobs.size < blobNames.length) {
        drift.add(k);
        missingCount += blobNames.length - blobs.size;
      }
    }
    return { blobNames, allKeys, perKey, drift, missingCount };
  }

  // Compute diff for a repo: returns { envNames, allKeys: Set, perKey: Map<key, Set<envName>>, drift: Set<key>, missingCount }
  function computeDiff(r) {
    const envNames = Object.keys(r.envs).sort();
    const allKeys = new Set();
    const perKey = new Map(); // key -> Set of envs that have it
    for (const env of envNames) {
      for (const k of r.envs[env]) {
        if (!state.includeSecrets && k.endsWith("|secret")) continue;
        allKeys.add(k);
        if (!perKey.has(k)) perKey.set(k, new Set());
        perKey.get(k).add(env);
      }
    }
    // baseline keys exist in every env effectively
    for (const k of r.baseline) {
      if (!state.includeSecrets && k.endsWith("|secret")) continue;
      allKeys.add(k);
      if (!perKey.has(k)) perKey.set(k, new Set(envNames));
      else for (const e of envNames) perKey.get(k).add(e);
    }
    const drift = new Set();
    let missingCount = 0;
    for (const [k, envs] of perKey.entries()) {
      if (envs.size < envNames.length) {
        drift.add(k);
        missingCount += envNames.length - envs.size;
      }
    }
    return { envNames, allKeys, perKey, drift, missingCount };
  }

  function render() {
    els.content.innerHTML = "";
    let repos = state.repos;
    if (state.repoFilter) repos = repos.filter(r => r.repo === state.repoFilter);
    if (state.labelFilter === "__none__") repos = repos.filter(r => (r.topics || []).length === 0);
    else if (state.labelFilter) repos = repos.filter(r => (r.topics || []).includes(state.labelFilter));
    if (state.filter) {
      const q = state.filter.toLowerCase();
      repos = repos.filter(r => {
        if (r.repo.toLowerCase().includes(q)) return true;
        const diff = computeDiff(r);
        for (const k of diff.allKeys) if (k.toLowerCase().includes(q)) return true;
        return false;
      });
    }

    let driftCount = 0, syncCount = 0, singleCount = 0, missingSum = 0;
    let blobDriftCount = 0;
    const rows = repos.map(r => {
      const diff = computeDiff(r);
      // Compute blob-level diffs for repos with dotenv blobs
      const blobDiffs = {};
      if (r.blobEnvs) {
        for (const [ghEnv, groups] of Object.entries(r.blobEnvs)) {
          const bd = computeBlobDiff(groups);
          if (bd.drift.size) blobDiffs[ghEnv] = bd;
        }
      }
      const hasBlobDrift = Object.keys(blobDiffs).length > 0;
      const envN = diff.envNames.length;
      if (envN < 2 && !hasBlobDrift) singleCount++;
      else if (diff.drift.size || hasBlobDrift) {
        driftCount++;
        missingSum += diff.missingCount;
        for (const bd of Object.values(blobDiffs)) missingSum += bd.missingCount;
        if (hasBlobDrift) blobDriftCount++;
      }
      else syncCount++;
      return { r, diff, blobDiffs };
    });
    els.statDrift.textContent = String(driftCount);
    els.statSync.textContent = String(syncCount);
    els.statSingle.textContent = String(singleCount);
    els.statMissing.textContent = String(missingSum);

    const driftRows = rows.filter(x => x.diff.drift.size || Object.keys(x.blobDiffs).length > 0);
    const syncRows = rows.filter(x => {
      const envOk = x.diff.envNames.length >= 2 && !x.diff.drift.size;
      const blobOk = Object.keys(x.blobDiffs).length === 0;
      return (envOk || x.diff.envNames.length < 2) && blobOk && x.diff.envNames.length >= 2;
    });
    const singleRows = rows.filter(x => x.diff.envNames.length < 2 && Object.keys(x.blobDiffs).length === 0);

    if (!rows.length) {
      els.content.innerHTML = `<div class="empty"><h2>Nothing to show</h2></div>`;
      return;
    }

    els.content.appendChild(renderSection("🚨 Repos with env drift", driftRows, "danger", true));
    if (!state.onlyDrifted) {
      els.content.appendChild(renderSection("✓ In sync", syncRows, "success", false));
      els.content.appendChild(renderSection("Single-env repos (nothing to compare)", singleRows, "muted", false));
    }
  }

  function renderSection(title, rows, severity, showMatrix) {
    const sec = document.createElement("section");
    sec.className = "category-section";
    const color = severity === "danger" ? "var(--danger)"
      : severity === "success" ? "var(--success)" : "inherit";
    sec.innerHTML = `<h2 class="section-header" style="color:${color}">${title} <span class="muted small">(${rows.length})</span></h2>`;
    if (!rows.length) {
      sec.innerHTML += `<p class="muted small">None.</p>`;
      return sec;
    }
    for (const { r, diff, blobDiffs } of rows) sec.appendChild(renderRepoMatrix(r, diff, blobDiffs, showMatrix));
    return sec;
  }

  // Color-code environments for clear visual distinction
  const envColorMap = {
    dev: { badge: "#16a34a", badgeText: "#fff", colBg: "rgba(34,197,94,0.08)" },
    development: { badge: "#16a34a", badgeText: "#fff", colBg: "rgba(34,197,94,0.08)" },
    uat: { badge: "#ca8a04", badgeText: "#fff", colBg: "rgba(234,179,8,0.1)" },
    staging: { badge: "#ca8a04", badgeText: "#fff", colBg: "rgba(234,179,8,0.1)" },
    production: { badge: "#dc2626", badgeText: "#fff", colBg: "rgba(239,68,68,0.08)" },
    prod: { badge: "#dc2626", badgeText: "#fff", colBg: "rgba(239,68,68,0.08)" },
  };
  const defaultEnvColor = { badge: "var(--accent)", badgeText: "#fff", colBg: "rgba(91,140,255,0.08)" };

  function renderRepoMatrix(r, diff, blobDiffs, showMatrix) {
    const div = document.createElement("div");
    div.style.marginBottom = "20px";
    div.style.border = "1px solid var(--border)";
    div.style.borderRadius = "8px";
    div.style.padding = "14px 16px";
    const archived = r.archived ? ' <span class="muted small">[archived]</span>' : "";
    const topicsHtml = (r.topics || []).map(t => ` <span class="topic-badge">${escapeHtml(t)}</span>`).join("");

    const totalDrift = diff.drift.size + Object.values(blobDiffs || {}).reduce((s, bd) => s + bd.drift.size, 0);

    const envBadges = diff.envNames.map(e => {
      const c = envColorMap[e.toLowerCase()] || defaultEnvColor;
      return `<span style="display:inline-block;padding:4px 14px;border-radius:4px;font-weight:800;font-size:0.8rem;letter-spacing:0.03em;text-transform:uppercase;background:${c.badge};color:${c.badgeText};margin:0 3px">${escapeHtml(e)}</span>`;
    }).join("") || '<span class="muted small">(none)</span>';

    div.innerHTML = `<h3 style="margin:6px 0"><a href="${r.url}" target="_blank" rel="noopener" class="mono">${escapeHtml(r.repo)}</a>${archived}${topicsHtml}
      <span class="muted small">· ${totalDrift} drifted key${totalDrift === 1 ? "" : "s"}</span></h3>
      <div style="margin:6px 0 10px 0">Environments: ${envBadges}</div>`;

    if (!showMatrix) return div;

    // Environment-level drift table (across GH environments)
    if (diff.envNames.length >= 2 && diff.drift.size) {
      const label = document.createElement("h4");
      label.style.margin = "10px 0 6px 0";
      label.style.fontSize = "0.85rem";
      label.textContent = `Cross-environment drift (${diff.drift.size} keys)`;
      div.appendChild(label);
      div.appendChild(buildDriftTable(diff.envNames, diff.drift, diff.perKey));
    }

    // Blob-level drift tables (DEV vs UAT within a single GH environment)
    if (blobDiffs) {
      for (const [ghEnv, bd] of Object.entries(blobDiffs)) {
        if (!bd.drift.size) continue;
        const blobLabel = document.createElement("h4");
        blobLabel.style.margin = "14px 0 6px 0";
        blobLabel.style.fontSize = "0.85rem";
        const ghC = envColorMap[ghEnv.toLowerCase()] || defaultEnvColor;
        blobLabel.innerHTML = `Blob drift inside <span style="display:inline-block;padding:2px 8px;border-radius:3px;font-weight:700;font-size:0.75rem;text-transform:uppercase;background:${ghC.badge};color:${ghC.badgeText}">${escapeHtml(ghEnv)}</span> environment — comparing ${bd.blobNames.map(n => {
          const nc = envColorMap[n.toLowerCase()] || defaultEnvColor;
          return `<span style="display:inline-block;padding:2px 8px;border-radius:3px;font-weight:700;font-size:0.75rem;text-transform:uppercase;background:${nc.badge};color:${nc.badgeText}">${escapeHtml(n)}</span>`;
        }).join(" vs ")} <span class="muted small">(${bd.drift.size} keys)</span>`;
        div.appendChild(blobLabel);
        div.appendChild(buildDriftTable(bd.blobNames, bd.drift, bd.perKey));
      }
    }

    return div;
  }

  function buildDriftTable(colNames, drift, perKey) {
    const table = document.createElement("table");
    table.className = "repo-table";
    const keys = Array.from(drift).sort();
    const headerCells = colNames.map(e => {
      const c = envColorMap[e.toLowerCase()] || defaultEnvColor;
      return `<th style="text-align:center;background:${c.colBg};font-weight:800;text-transform:uppercase;letter-spacing:0.03em">${escapeHtml(e)}</th>`;
    }).join("");
    table.innerHTML = `<thead><tr><th style="width:40%">KEY</th><th style="width:70px">Kind</th>${headerCells}</tr></thead><tbody></tbody>`;
    const tbody = table.querySelector("tbody");
    for (const k of keys) {
      const [name, kind] = k.split("|");
      const tr = document.createElement("tr");
      const envs = perKey.get(k);
      const cells = colNames.map(e => {
        const c = envColorMap[e.toLowerCase()] || defaultEnvColor;
        return envs.has(e)
          ? `<td style="color:var(--success);text-align:center;font-weight:700;background:${c.colBg}">✓</td>`
          : `<td style="color:var(--danger);text-align:center;font-weight:700;background:${c.colBg}" title="missing in ${escapeHtml(e)}">✗</td>`;
      }).join("");
      tr.innerHTML = `
        <td class="mono"><strong>${escapeHtml(name)}</strong></td>
        <td class="mono small">${kind === "secret" ? '<span style="color:#d29922">secret</span>' : "var"}</td>
        ${cells}`;
      tbody.appendChild(tr);
    }
    return table;
  }

  function exportMarkdown() {
    let repos = state.repos;
    if (state.repoFilter) repos = repos.filter(r => r.repo === state.repoFilter);
    const lines = [];
    lines.push(`# Env Diff — ${els.orgInput.value.trim()}`);
    lines.push(`_Generated ${new Date().toISOString()} — missing KEYs across environments_`);
    lines.push("");
    for (const r of repos) {
      const diff = computeDiff(r);
      const blobDiffsExport = {};
      if (r.blobEnvs) {
        for (const [ghEnv, groups] of Object.entries(r.blobEnvs)) {
          const bd = computeBlobDiff(groups);
          if (bd.drift.size) blobDiffsExport[ghEnv] = bd;
        }
      }
      const hasDrift = diff.drift.size > 0 || Object.keys(blobDiffsExport).length > 0;
      if (!hasDrift) continue;

      lines.push(`## ${r.repo}`);

      // Cross-environment drift
      if (diff.envNames.length >= 2 && diff.drift.size) {
        lines.push(`### Cross-environment drift`);
        lines.push(`**Environments compared:** ${diff.envNames.join(" | ")} · ${diff.drift.size} drifted keys`);
        lines.push("");
        lines.push(`| KEY | Kind | ${diff.envNames.join(" | ")} |`);
        lines.push(`|---|---|${diff.envNames.map(() => "---").join("|")}|`);
        for (const k of Array.from(diff.drift).sort()) {
          const [name, kind] = k.split("|");
          const cells = diff.envNames.map(e => diff.perKey.get(k).has(e) ? "✓" : "**✗**").join(" | ");
          lines.push(`| \`${name}\` | ${kind} | ${cells} |`);
        }
        lines.push("");
      }

      // Blob-level drift
      for (const [ghEnv, bd] of Object.entries(blobDiffsExport)) {
        lines.push(`### Blob drift inside "${ghEnv}" environment`);
        lines.push(`**Blobs compared:** ${bd.blobNames.join(" | ")} · ${bd.drift.size} drifted keys`);
        lines.push("");
        lines.push(`| KEY | Kind | ${bd.blobNames.join(" | ")} |`);
        lines.push(`|---|---|${bd.blobNames.map(() => "---").join("|")}|`);
        for (const k of Array.from(bd.drift).sort()) {
          const [name, kind] = k.split("|");
          const cells = bd.blobNames.map(e => bd.perKey.get(k).has(e) ? "✓" : "**✗**").join(" | ");
          lines.push(`| \`${name}\` | ${kind} | ${cells} |`);
        }
        lines.push("");
      }
    }
    const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `env-diff-${els.orgInput.value.trim()}-${new Date().toISOString().slice(0,10)}.md`;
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
  els.onlyDriftedChk.addEventListener("change", () => { state.onlyDrifted = els.onlyDriftedChk.checked; render(); });
  els.includeSecretsChk.addEventListener("change", () => { state.includeSecrets = els.includeSecretsChk.checked; render(); });
})();
