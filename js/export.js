// Export: pulls full details for all commits currently in state, writes .md + .json
(function () {
  const CONCURRENCY = 6;

  async function exportDay({ commits, date, org, skipped }, token, onProgress) {
    if (!commits.length) throw new Error("No commits to export.");

    const enriched = [];
    let done = 0;
    await GH.pool(commits, CONCURRENCY, async (c) => {
      try {
        const [detail, prs] = await Promise.all([
          GH.loadCommitDetail(token, c.repoOwner, c.repoName, c.sha),
          GH.loadCommitPRs(token, c.repoOwner, c.repoName, c.sha),
        ]);
        enriched.push({ commit: c, detail, prs });
      } catch (e) {
        enriched.push({ commit: c, detail: null, prs: [], error: e.message });
      } finally {
        done++;
        onProgress && onProgress(done, commits.length);
      }
    });

    enriched.sort((a, b) => b.commit.when - a.commit.when);

    const json = buildJson({ date, org, skipped, enriched });
    const md = buildMarkdown(json);

    downloadFile(`tower-report-${date}.json`, JSON.stringify(json, null, 2), "application/json");
    downloadFile(`tower-report-${date}.md`, md, "text/markdown");

    return { commitsExported: enriched.length };
  }

  function buildJson({ date, org, skipped, enriched }) {
    const devs = new Map();
    const repoSet = new Set();
    const branchSet = new Set();

    for (const { commit: c, detail, prs, error } of enriched) {
      const devKey = c.devKey || c.login;
      if (!devs.has(devKey)) {
        devs.set(devKey, {
          login: c.login, name: c.name, email: c.email, avatar: c.avatar, commits: [],
        });
      }
      repoSet.add(c.repoFullName);
      for (const b of c.branches) branchSet.add(`${c.repoFullName}@${b}`);

      const files = (detail?.files || []).map(f => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions || 0,
        deletions: f.deletions || 0,
        changes: f.changes || 0,
        previous_filename: f.previous_filename || null,
        patch: f.patch || null,
      }));

      devs.get(devKey).commits.push({
        sha: c.sha,
        short: c.short,
        url: c.url,
        repo: c.repoFullName,
        branches: Array.from(c.branches),
        time: c.when.toISOString(),
        title: (c.fullMessage || c.message || "").split("\n")[0],
        message: c.fullMessage || c.message || "",
        stats: {
          files: files.length,
          additions: files.reduce((n, f) => n + f.additions, 0),
          deletions: files.reduce((n, f) => n + f.deletions, 0),
        },
        files,
        pull_requests: prs.map(pr => ({
          number: pr.number,
          title: pr.title,
          state: pr.merged_at ? "merged" : pr.state,
          url: pr.html_url,
          author: pr.user?.login,
          head: pr.head?.ref,
          base: pr.base?.ref,
          created_at: pr.created_at,
          merged_at: pr.merged_at || null,
          closed_at: pr.closed_at || null,
          body: pr.body || "",
        })),
        fetch_error: error || null,
      });
    }

    // Sort each dev's commits newest-first
    for (const d of devs.values()) d.commits.sort((a, b) => new Date(b.time) - new Date(a.time));

    // Sort devs by commit count desc
    const devList = Array.from(devs.values()).sort((a, b) => b.commits.length - a.commits.length);

    return {
      schema_version: 1,
      kind: "daily_report",
      generated_at: new Date().toISOString(),
      date,
      org,
      summary: {
        commits: enriched.length,
        developers: devList.length,
        repos: repoSet.size,
        branches_touched: branchSet.size,
      },
      skipped_repos: (skipped || []).map(s => ({ repo: s.repo, error: s.error })),
      developers: devList,
    };
  }

  function buildMarkdown(json) {
    const lines = [];
    lines.push(`# ${json.org} — Daily Commit Report`);
    lines.push("");
    lines.push(`**Date:** ${json.date}`);
    lines.push(`**Generated:** ${json.generated_at}`);
    lines.push(`**Summary:** ${json.summary.commits} commits · ${json.summary.developers} developers · ${json.summary.repos} repos · ${json.summary.branches_touched} branches touched`);
    if (json.skipped_repos?.length) {
      lines.push("");
      lines.push(`> Skipped ${json.skipped_repos.length} repo(s) during scan: ${json.skipped_repos.map(s => s.repo).join(", ")}`);
    }
    lines.push("");
    lines.push("---");

    for (const dev of json.developers) {
      lines.push("");
      lines.push(`## ${dev.name} (@${dev.login})`);
      const repoCount = new Set(dev.commits.map(c => c.repo)).size;
      lines.push(`**${dev.commits.length} commits across ${repoCount} repo${repoCount === 1 ? "" : "s"}**`);
      if (dev.email) lines.push(`Email: \`${dev.email}\``);
      lines.push("");

      for (const c of dev.commits) {
        lines.push(`### \`${c.short}\` — ${c.repo} · ${c.branches.map(b => "`" + b + "`").join(", ")}`);
        const t = new Date(c.time);
        lines.push(`**Time:** ${t.toLocaleString()}`);
        lines.push(`**Title:** ${c.title}`);
        lines.push(`**Link:** ${c.url}`);
        if (c.message && c.message.split("\n").length > 1) {
          const body = c.message.split("\n").slice(1).join("\n").trim();
          if (body) {
            lines.push("");
            lines.push("**Full message:**");
            lines.push("```");
            lines.push(body);
            lines.push("```");
          }
        }

        lines.push("");
        lines.push(`**Files changed (${c.stats.files})** — +${c.stats.additions} / −${c.stats.deletions}`);
        for (const f of c.files) {
          const rename = f.previous_filename ? ` (from \`${f.previous_filename}\`)` : "";
          lines.push(`- \`${f.filename}\` [${f.status}] +${f.additions} / −${f.deletions}${rename}`);
        }

        if (c.pull_requests.length) {
          lines.push("");
          lines.push(`**Linked Pull Requests:**`);
          for (const pr of c.pull_requests) {
            lines.push(`- [#${pr.number}](${pr.url}) \`${pr.state}\` **${escapeMd(pr.title || "")}** by @${pr.author} (${pr.head} → ${pr.base})`);
            if (pr.body) {
              const trimmed = pr.body.trim();
              if (trimmed) {
                lines.push("  <details><summary>PR description</summary>");
                lines.push("");
                for (const line of trimmed.split("\n")) lines.push(`  > ${line}`);
                lines.push("");
                lines.push("  </details>");
              }
            }
          }
        }

        if (c.fetch_error) {
          lines.push("");
          lines.push(`> ⚠️ Detail fetch error: ${c.fetch_error}`);
        }
        lines.push("");
        lines.push("---");
      }
    }
    return lines.join("\n");
  }

  function escapeMd(s) {
    return String(s).replace(/([*_`\[\]])/g, "\\$1");
  }

  function downloadFile(name, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  window.EXPORT = { exportDay };
})();
