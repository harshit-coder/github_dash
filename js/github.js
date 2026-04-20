// GitHub REST client — exposes window.GH
(function () {
  const GH_API = "https://api.github.com";

  async function gh(path, token) {
    const url = path.startsWith("http") ? path : GH_API + path;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`GitHub ${res.status} on ${path}: ${body.slice(0, 160)}`);
    }
    return { data: await res.json(), link: res.headers.get("link") };
  }

  function parseNextLink(link) {
    if (!link) return null;
    const m = link.match(/<([^>]+)>;\s*rel="next"/);
    return m ? m[1] : null;
  }

  async function ghPaginate(path, token, { max = 1000 } = {}) {
    let url = path;
    const out = [];
    while (url && out.length < max) {
      const { data, link } = await gh(url, token);
      if (!Array.isArray(data)) return data;
      out.push(...data);
      url = parseNextLink(link);
    }
    return out;
  }

  async function pool(items, limit, worker) {
    const results = new Array(items.length);
    let idx = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const i = idx++;
        if (i >= items.length) return;
        try { results[i] = await worker(items[i], i); }
        catch (e) { results[i] = { __error: e.message }; }
      }
    });
    await Promise.all(runners);
    return results;
  }

  function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout after ${ms}ms (${label})`)), ms);
      promise.then(v => { clearTimeout(t); resolve(v); },
                   e => { clearTimeout(t); reject(e); });
    });
  }

  // ---- high-level ----

  async function loadRepos(token, org) {
    try {
      const data = await ghPaginate(
        `/orgs/${encodeURIComponent(org)}/repos?per_page=100&type=all&sort=pushed`,
        token
      );
      if (Array.isArray(data) && data.length) return data;
    } catch (_) { /* fall through */ }
    const all = await ghPaginate(`/user/repos?per_page=100&sort=pushed`, token);
    return all.filter(r => r.owner && r.owner.login.toLowerCase() === org.toLowerCase());
  }

  async function loadRepoCommits(token, repo, since, until, onBatch) {
    const owner = repo.owner.login;
    const name = repo.name;

    if (repo.pushed_at && new Date(repo.pushed_at) < since) return [];

    const branches = await ghPaginate(
      `/repos/${owner}/${name}/branches?per_page=100`, token, { max: 5000 }
    ).catch(() => []);

    const seen = new Map();
    const BRANCH_CONCURRENCY = 6;
    await pool(branches, BRANCH_CONCURRENCY, async (br) => {
      const params = new URLSearchParams({
        sha: br.name,
        since: since.toISOString(),
        until: until.toISOString(),
        per_page: "100",
      });
      const commits = await ghPaginate(
        `/repos/${owner}/${name}/commits?${params}`, token, { max: 300 }
      ).catch(() => []);
      const newly = [];
      for (const c of commits) {
        const added = mergeCommit(seen, c, br.name, repo);
        if (added) newly.push(added);
      }
      if (newly.length && onBatch) onBatch(newly);
    });
    return Array.from(seen.values());
  }

  function canonicalDevKey(login, email, name) {
    if (login) return `login:${login.toLowerCase()}`;
    if (email) {
      const lower = email.trim().toLowerCase();
      const noreply = lower.match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/);
      if (noreply) return `login:${noreply[1]}`;
      const [local, domain] = lower.split("@");
      const stripped = (local || "").split("+")[0];
      return `email:${stripped}@${domain || ""}`;
    }
    if (name) return `name:${name.trim().toLowerCase()}`;
    return "unknown";
  }

  function mergeCommit(seen, c, branchName, repo) {
    if (seen.has(c.sha)) {
      seen.get(c.sha).branches.add(branchName);
      return null;
    }
    const author = c.author || {};
    const commitAuthor = (c.commit && c.commit.author) || {};
    const login = author.login || commitAuthor.email || commitAuthor.name || "unknown";
    const entry = {
      sha: c.sha,
      short: c.sha.slice(0, 7),
      url: c.html_url,
      message: (c.commit && c.commit.message || "").split("\n")[0],
      fullMessage: (c.commit && c.commit.message) || "",
      when: new Date(commitAuthor.date || c.commit?.committer?.date || Date.now()),
      login,
      devKey: canonicalDevKey(author.login, commitAuthor.email, commitAuthor.name),
      name: commitAuthor.name || author.login || "Unknown",
      email: commitAuthor.email || "",
      avatar: author.avatar_url || "",
      repoFullName: repo.full_name,
      repoUrl: repo.html_url,
      repoOwner: repo.owner.login,
      repoName: repo.name,
      branches: new Set([branchName]),
    };
    seen.set(c.sha, entry);
    return entry;
  }

  async function loadCommitDetail(token, owner, name, sha) {
    const { data } = await gh(`/repos/${owner}/${name}/commits/${sha}`, token);
    return data;
  }

  async function loadCommitPRs(token, owner, name, sha) {
    try {
      const { data } = await gh(`/repos/${owner}/${name}/commits/${sha}/pulls`, token);
      return Array.isArray(data) ? data : [];
    } catch (e) { return []; }
  }

  window.GH = {
    gh, ghPaginate, pool, withTimeout,
    loadRepos, loadRepoCommits,
    loadCommitDetail, loadCommitPRs,
  };
})();
