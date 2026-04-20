// File tree builder + renderer — exposes window.TREE
(function () {
  function buildTree(files) {
    // files: [{ filename, additions, deletions, status, patch, ... }]
    const root = { name: "", children: new Map(), file: null };
    for (const f of files) {
      const parts = f.filename.split("/");
      let node = root;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!node.children.has(part)) {
          node.children.set(part, { name: part, children: new Map(), file: null });
        }
        node = node.children.get(part);
        if (i === parts.length - 1) node.file = f;
      }
    }
    collapseSingleChildFolders(root);
    return root;
  }

  // Collapse chains like src/foo/bar/ -> src/foo/bar/ shown as one line
  function collapseSingleChildFolders(node) {
    for (const [key, child] of Array.from(node.children.entries())) {
      // Only collapse pure-folder nodes with exactly one child folder.
      while (child.children.size === 1 && !child.file) {
        const [onlyKey, onlyChild] = Array.from(child.children.entries())[0];
        if (onlyChild.file) break;
        child.name = child.name + "/" + onlyKey;
        child.children = onlyChild.children;
      }
      collapseSingleChildFolders(child);
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
  }

  function statusAbbrev(s) {
    if (s === "added") return "A";
    if (s === "modified") return "M";
    if (s === "removed") return "D";
    if (s === "renamed") return "R";
    return s ? s[0].toUpperCase() : "?";
  }

  function renderTree(root, opts = {}) {
    const { selectedFile = null } = opts;
    return renderNode(root, true, selectedFile);
  }

  function renderNode(node, isRoot, selectedFile) {
    const kids = Array.from(node.children.values());
    kids.sort((a, b) => {
      const aFile = !!a.file, bFile = !!b.file;
      if (aFile !== bFile) return aFile ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

    let html = "";
    for (const child of kids) {
      if (child.file) {
        const sel = selectedFile === child.file.filename ? " selected" : "";
        const st = child.file.status || "modified";
        html += `<div class="node">
          <div class="file${sel}" data-file="${escapeHtml(child.file.filename)}" title="${escapeHtml(child.file.filename)}">
            <span>📄</span>
            <span>${escapeHtml(child.name)}</span>
            <span class="status ${st}">${statusAbbrev(st)}</span>
            <span class="stats">
              <span class="stat-add">+${child.file.additions||0}</span>
              <span class="stat-del">−${child.file.deletions||0}</span>
            </span>
          </div>
        </div>`;
      } else {
        html += `<div class="node">
          <div class="folder" data-folder>
            <span class="caret">▾</span>
            <span>📁</span>
            <span>${escapeHtml(child.name)}</span>
          </div>
          <div class="children">${renderNode(child, false, selectedFile)}</div>
        </div>`;
      }
    }
    if (isRoot) return `<div class="tree">${html}</div>`;
    return html;
  }

  function attachTreeHandlers(container, onFileClick) {
    container.querySelectorAll(".folder").forEach(f => {
      f.addEventListener("click", (e) => {
        e.stopPropagation();
        const kids = f.nextElementSibling;
        if (!kids) return;
        const hidden = kids.style.display === "none";
        kids.style.display = hidden ? "" : "none";
        const caret = f.querySelector(".caret");
        if (caret) caret.textContent = hidden ? "▾" : "▸";
      });
    });
    container.querySelectorAll(".file").forEach(f => {
      f.addEventListener("click", () => onFileClick(f.dataset.file));
    });
  }

  function renderList(files, opts = {}) {
    const { selectedFile = null } = opts;
    const rows = files.map(f => {
      const sel = selectedFile === f.filename ? " selected" : "";
      const st = f.status || "modified";
      return `<li class="${sel.trim()}" data-file="${escapeHtml(f.filename)}" title="${escapeHtml(f.filename)}">
        <span class="status ${st}">${statusAbbrev(st)}</span>
        <span class="fname">${escapeHtml(f.filename)}</span>
        <span class="stats">
          <span class="stat-add">+${f.additions||0}</span>
          <span class="stat-del">−${f.deletions||0}</span>
        </span>
      </li>`;
    }).join("");
    return `<ul class="files-list">${rows}</ul>`;
  }

  function attachListHandlers(container, onFileClick) {
    container.querySelectorAll("li[data-file]").forEach(li => {
      li.addEventListener("click", () => onFileClick(li.dataset.file));
    });
  }

  window.TREE = { buildTree, renderTree, renderList, attachTreeHandlers, attachListHandlers };
})();
