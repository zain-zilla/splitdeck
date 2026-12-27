/* Safe DOM-only Markdown formatter for SplitDeck chat replies.
 * Never uses HTML string parsing: every piece of AI text enters strictly via createTextNode.
 */
(function (root) {
  function appendInlineNodes(doc, parent, text) {
    let i = 0;
    const n = text.length;
    let buf = "";

    const flush = () => {
      if (buf) {
        parent.appendChild(doc.createTextNode(buf));
        buf = "";
      }
    };

    while (i < n) {
      // Inline code: `...` (only when a matching closing backtick exists on this line)
      if (text[i] === "`") {
        const end = text.indexOf("`", i + 1);
        if (end > i + 1) {
          flush();
          const codeEl = doc.createElement("code");
          codeEl.className = "md-inline-code";
          codeEl.appendChild(doc.createTextNode(text.slice(i + 1, end)));
          parent.appendChild(codeEl);
          i = end + 1;
          continue;
        }
      }

      // Bold: **...** (only when a matching closing ** exists with non-empty inner text)
      if (text[i] === "*" && text[i + 1] === "*") {
        const end = text.indexOf("**", i + 2);
        if (end > i + 2) {
          flush();
          const strongEl = doc.createElement("strong");
          appendInlineNodes(doc, strongEl, text.slice(i + 2, end));
          parent.appendChild(strongEl);
          i = end + 2;
          continue;
        }
      }

      buf += text[i];
      i += 1;
    }

    flush();
  }

  function renderFormattedText(container, rawText, opts) {
    const options = opts || {};
    const doc = options.doc || (container && container.ownerDocument) || document;
    const text = String(rawText == null ? "" : rawText).replace(/\r\n/g, "\n");
    const frag = doc.createDocumentFragment();

    if (!text) {
      container.replaceChildren(frag);
      return;
    }

    const lines = text.split("\n");
    let idx = 0;

    while (idx < lines.length) {
      const line = lines[idx];

      // Blank separator line
      if (!line.trim()) {
        idx += 1;
        continue;
      }

      // Fenced code block: ```lang ... ``` (handles unclosed fences gracefully while streaming)
      const fenceMatch = line.match(/^\s*```(.*)$/);
      if (fenceMatch) {
        const codeLines = [];
        idx += 1;
        while (idx < lines.length && !/^\s*```\s*$/.test(lines[idx])) {
          codeLines.push(lines[idx]);
          idx += 1;
        }
        if (idx < lines.length && /^\s*```\s*$/.test(lines[idx])) {
          idx += 1;
        }
        const pre = doc.createElement("pre");
        pre.className = "md-pre";
        const code = doc.createElement("code");
        code.className = "md-code";
        code.appendChild(doc.createTextNode(codeLines.join("\n")));
        pre.appendChild(code);
        frag.appendChild(pre);
        continue;
      }

      const heading = /^\s*(#{1,6})\s+(.+)$/;
      const marker = /^(\s*)(?:(\d+)\.|[-*+])\s+(.+)$/;
      const cells = row => row.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
      function startsTable(i) {
        const separator = lines[i + 1];
        if (!lines[i].includes("|") || !separator?.includes("|")) return false;
        const columns = cells(separator);
        return columns.every(c => /^:?-{3,}:?$/.test(c)) && cells(lines[i]).length === columns.length;
      }

      const title = line.match(heading);
      if (title) {
        const h = doc.createElement("h" + title[1].length);
        h.className = "md-heading";
        appendInlineNodes(doc, h, title[2]);
        frag.appendChild(h);
        idx++;
        continue;
      }

      if (startsTable(idx)) {
        const table = doc.createElement("table");
        table.className = "md-table";
        function row(text, tag) {
          const tr = doc.createElement("tr");
          for (const value of cells(text)) {
            const cell = doc.createElement(tag);
            appendInlineNodes(doc, cell, value);
            tr.appendChild(cell);
          }
          table.appendChild(tr);
        }
        row(line, "th");
        idx += 2;
        while (idx < lines.length && lines[idx].includes("|") && !marker.test(lines[idx]) &&
               !heading.test(lines[idx]) && !/^\s*```/.test(lines[idx])) {
          row(lines[idx++], "td");
        }
        frag.appendChild(table);
        continue;
      }

      if (marker.test(line)) {
        const stack = [];
        while (idx < lines.length) {
          if (!lines[idx].trim()) {
            idx++;
            continue;
          }
          const match = lines[idx].match(marker);
          if (!match) break;
          const [, spaces, number, content] = match;
          const indent = spaces.replace(/\t/g, "    ").length;
          const tag = number ? "ol" : "ul";
          while (stack.length && stack.at(-1).indent > indent) stack.pop();
          if (stack.at(-1)?.indent === indent && stack.at(-1).tag !== tag) stack.pop();
          if (stack.at(-1)?.indent !== indent) {
            const list = doc.createElement(tag);
            list.className = "md-list";
            (stack.at(-1)?.item || frag).appendChild(list);
            stack.push({ indent, tag, list });
          }
          const level = stack.at(-1);
          level.item = doc.createElement("li");
          if (number) level.item.value = Number(number);
          appendInlineNodes(doc, level.item, content);
          level.list.appendChild(level.item);
          idx++;
        }
        continue;
      }

      const p = doc.createElement("p");
      p.className = "md-p";
      let firstLine = true;
      while (
        idx < lines.length &&
        lines[idx].trim() &&
        !/^\s*```/.test(lines[idx]) &&
        !marker.test(lines[idx]) && !heading.test(lines[idx]) && !startsTable(idx)
      ) {
        if (!firstLine) p.appendChild(doc.createElement("br"));
        appendInlineNodes(doc, p, lines[idx]);
        firstLine = false;
        idx += 1;
      }
      frag.appendChild(p);
    }

    container.replaceChildren(frag);
  }

  const MISSING_LINE_PREFIX_RE =
    /^([ \t]*(?:>\s*)?(?:(?:[-*+]|\d+[.)])[ \t]+)?)(?:(?:\*\*|__)\s*MISSING\s*:\s*(?:\*\*|__)|(?:\*\*|__)\s*MISSING\s*(?:\*\*|__)\s*:|`\s*MISSING\s*:`|MISSING\s*:)[ \t]*/;
  const MISSING_WRAPPED_BOLD_RE =
    /^([ \t]*(?:>\s*)?(?:(?:[-*+]|\d+[.)])[ \t]+)?)(\*\*|__)MISSING\s*:\s*(?=.+\2)/;
  const MISSING_INLINE_UPPER_RE =
    /([\s([\u2014-])(?:\*\*MISSING:\*\*|\*\*MISSING\*\*:|`MISSING:`|MISSING:)[ \t]*/g;

  function stripMissingPrefix(rawText) {
    const raw = String(rawText == null ? "" : rawText);
    if (!raw || !raw.includes("MISSING")) return raw;
    const parts = raw.split(/(\r?\n)/);
    let inFence = false;
    let fenceChar = "";
    for (let i = 0; i < parts.length; i += 2) {
      const line = parts[i];
      const trimmed = line.trimStart();
      if (!inFence && (trimmed.startsWith("```") || trimmed.startsWith("~~~"))) {
        inFence = true;
        fenceChar = trimmed.slice(0, 3);
        continue;
      }
      if (inFence) {
        if (trimmed.startsWith(fenceChar)) {
          inFence = false;
          fenceChar = "";
        }
        continue;
      }
      let cleaned = line.replace(MISSING_LINE_PREFIX_RE, "$1");
      if (cleaned === line) {
        cleaned = cleaned.replace(MISSING_WRAPPED_BOLD_RE, "$1$2");
      }
      cleaned = cleaned.replace(MISSING_INLINE_UPPER_RE, "$1");
      parts[i] = cleaned;
    }
    return parts.join("");
  }

  function appendDetails(container, text) {
    if (!text) return;
    const details = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = "Details";
    details.append(title, document.createTextNode(text));
    container.append(details);
  }

  function appendSources(parent, sources, ms, id, seat, fileLabel, requestedFile) {
    if (requestedFile) {
      const request = document.createElement("div");
      request.className = "file-request";
      request.textContent = requestedFile + " ";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "d pearl";
      button.textContent = "Send this file too";
      button.onclick = event => {
        event.stopPropagation();
        sendRequestedFile(requestedFile, seat, id);
      };
      request.append(button);
      parent.append(request);
    }
    if (fileLabel) {
      const line = document.createElement("small");
      line.className = "file-label";
      line.style.display = "block";
      line.style.overflowWrap = "anywhere";
      line.textContent = fileLabel;
      parent.append(line);
    }
    if (!sources) return;
    const row = document.createElement("div");
    row.className = "web-sources";
    for (const {url, site} of sources.slice(0, 3)) {
      const link = document.createElement("a");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.title = site;
      link.setAttribute("aria-label", site);
      link.textContent = site;
      link.onclick = e => e.stopPropagation();
      row.append(link);
    }
    if (!row.childElementCount) row.append("No sources given");
    if (ms != null) {
      const time = document.createElement("span");
      time.textContent = (ms / 1000).toFixed(1) + "s";
      row.append(time);
    }
    if (sources.length && id) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "Use with my files";
      button.onclick = e => {
        e.stopPropagation();
        selectWebAnswer(id, seat);
      };
      row.append(button);
    }
    parent.append(row);
  }

  const api = {
    appendSources,
    appendDetails,
    renderFormattedText: renderFormattedText,
    stripMissingPrefix: stripMissingPrefix,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SplitDeckFormat = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
