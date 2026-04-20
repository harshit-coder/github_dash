// Patch parser + inline / side-by-side renderers — exposes window.DIFF
(function () {
  const MAX_LINES_PER_FILE = 1500;

  // Parse a unified patch string into hunks of {header, rows}
  // Each row is { type: 'hunk'|'context'|'add'|'del', text, oldLn, newLn }
  function parsePatch(patch) {
    if (!patch) return [];
    const lines = patch.split("\n");
    const hunks = [];
    let cur = null;
    let oldLn = 0, newLn = 0;
    for (const line of lines) {
      if (line.startsWith("@@")) {
        const m = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        oldLn = m ? parseInt(m[1], 10) : 0;
        newLn = m ? parseInt(m[2], 10) : 0;
        cur = { header: line, rows: [] };
        hunks.push(cur);
        continue;
      }
      if (!cur) continue;
      if (line.startsWith("+") && !line.startsWith("+++")) {
        cur.rows.push({ type: "add", text: line.slice(1), oldLn: null, newLn: newLn++ });
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        cur.rows.push({ type: "del", text: line.slice(1), oldLn: oldLn++, newLn: null });
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" marker — skip
      } else {
        cur.rows.push({ type: "context", text: line.startsWith(" ") ? line.slice(1) : line, oldLn: oldLn++, newLn: newLn++ });
      }
    }
    return hunks;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" })[c]);
  }

  function countLines(hunks) {
    return hunks.reduce((n, h) => n + h.rows.length + 1, 0);
  }

  function renderInline(patch) {
    const hunks = parsePatch(patch);
    if (!hunks.length) return `<div class="diff-truncate">Binary file or no patch available.</div>`;

    const total = countLines(hunks);
    const limit = total > MAX_LINES_PER_FILE ? MAX_LINES_PER_FILE : total;
    let rendered = 0;
    let html = `<table class="diff-table inline"><tbody>`;

    for (const hunk of hunks) {
      if (rendered >= limit) break;
      html += `<tr class="hunk"><td colspan="3">${escapeHtml(hunk.header)}</td></tr>`;
      rendered++;
      for (const row of hunk.rows) {
        if (rendered >= limit) break;
        const cls = row.type;
        const oldN = row.oldLn != null ? row.oldLn : "";
        const newN = row.newLn != null ? row.newLn : "";
        html += `<tr class="${cls}"><td class="ln">${oldN}</td><td class="ln">${newN}</td><td class="code">${escapeHtml(row.text)}</td></tr>`;
        rendered++;
      }
    }
    html += `</tbody></table>`;
    if (total > limit) {
      html += `<div class="diff-truncate">Truncated at ${limit} lines of ${total}. <a href="#" data-diff-expand>Show all</a></div>`;
    }
    return html;
  }

  // Side-by-side: pair consecutive del/add rows into (old, new) columns.
  function renderSideBySide(patch) {
    const hunks = parsePatch(patch);
    if (!hunks.length) return `<div class="diff-truncate">Binary file or no patch available.</div>`;

    const total = countLines(hunks);
    const limit = total > MAX_LINES_PER_FILE ? MAX_LINES_PER_FILE : total;
    let rendered = 0;
    let html = `<table class="diff-table side-by-side"><tbody>`;

    for (const hunk of hunks) {
      if (rendered >= limit) break;
      html += `<tr class="hunk"><td colspan="5">${escapeHtml(hunk.header)}</td></tr>`;
      rendered++;

      // Pair -/+ runs; leftover del -> left only, leftover add -> right only
      const rows = hunk.rows;
      let i = 0;
      while (i < rows.length && rendered < limit) {
        const r = rows[i];
        if (r.type === "context") {
          html += sbsRow("context", r.oldLn, escapeHtml(r.text), r.newLn, escapeHtml(r.text));
          rendered++;
          i++;
        } else if (r.type === "del" || r.type === "add") {
          // collect run of dels and run of adds
          const dels = [];
          while (i < rows.length && rows[i].type === "del") { dels.push(rows[i]); i++; }
          const adds = [];
          while (i < rows.length && rows[i].type === "add") { adds.push(rows[i]); i++; }
          const n = Math.max(dels.length, adds.length);
          for (let k = 0; k < n && rendered < limit; k++) {
            const d = dels[k]; const a = adds[k];
            const lType = d ? "del" : "empty";
            const rType = a ? "add" : "empty";
            const lLn = d ? d.oldLn : "";
            const rLn = a ? a.newLn : "";
            const lTxt = d ? escapeHtml(d.text) : "";
            const rTxt = a ? escapeHtml(a.text) : "";
            html += sbsRow2(lType, lLn, lTxt, rType, rLn, rTxt);
            rendered++;
          }
        } else {
          i++;
        }
      }
    }
    html += `</tbody></table>`;
    if (total > limit) {
      html += `<div class="diff-truncate">Truncated at ${limit} lines of ${total}. <a href="#" data-diff-expand>Show all</a></div>`;
    }
    return html;
  }

  function sbsRow(cls, lLn, lTxt, rLn, rTxt) {
    return `<tr class="${cls}">
      <td class="ln">${lLn}</td><td class="code">${lTxt}</td>
      <td class="sep"></td>
      <td class="ln">${rLn}</td><td class="code">${rTxt}</td>
    </tr>`;
  }
  function sbsRow2(lCls, lLn, lTxt, rCls, rLn, rTxt) {
    // trick: wrap each side in its own class for coloring via tr won't work for 2 sides,
    // so color via td by emitting separate tr rows? Simpler: color the td.code directly.
    const lStyle = lCls === "del" ? ' style="background:var(--diff-del-bg);border-left:2px solid var(--diff-del-border)"' : "";
    const rStyle = rCls === "add" ? ' style="background:var(--diff-add-bg);border-left:2px solid var(--diff-add-border)"' : "";
    return `<tr>
      <td class="ln">${lLn}</td><td class="code"${lStyle}>${lTxt}</td>
      <td class="sep"></td>
      <td class="ln">${rLn}</td><td class="code"${rStyle}>${rTxt}</td>
    </tr>`;
  }

  function render(patch, mode) {
    return mode === "side" ? renderSideBySide(patch) : renderInline(patch);
  }

  window.DIFF = { parsePatch, render, renderInline, renderSideBySide };
})();
