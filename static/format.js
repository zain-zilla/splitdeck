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

      // Bullet list: - item or * item
      if (/^\s*[-*]\s+/.test(line)) {
        const ul = doc.createElement("ul");
        ul.className = "md-list";
        while (idx < lines.length && /^\s*[-*]\s+/.test(lines[idx])) {
          const li = doc.createElement("li");
          appendInlineNodes(doc, li, lines[idx].replace(/^\s*[-*]\s+/, ""));
          ul.appendChild(li);
          idx += 1;
        }
        frag.appendChild(ul);
        continue;
      }

      // Numbered list: 1. item
      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = doc.createElement("ol");
        ol.className = "md-list";
        while (idx < lines.length && /^\s*\d+\.\s+/.test(lines[idx])) {
          const li = doc.createElement("li");
          appendInlineNodes(doc, li, lines[idx].replace(/^\s*\d+\.\s+/, ""));
          ol.appendChild(li);
          idx += 1;
        }
        frag.appendChild(ol);
        continue;
      }

      // Regular paragraph (consume consecutive non-blank, non-block lines)
      const p = doc.createElement("p");
      p.className = "md-p";
      let firstLine = true;
      while (
        idx < lines.length &&
        lines[idx].trim() &&
        !/^\s*```/.test(lines[idx]) &&
        !/^\s*[-*]\s+/.test(lines[idx]) &&
        !/^\s*\d+\.\s+/.test(lines[idx])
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

  const api = { renderFormattedText: renderFormattedText };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SplitDeckFormat = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
