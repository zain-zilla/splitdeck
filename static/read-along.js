(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SplitDeckReadAlong = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const SKIP_TAGS = new Set(["PRE", "CODE", "TABLE", "BUTTON", "SVG", "SCRIPT", "STYLE", "TEXTAREA", "INPUT"]);
  const BLOCK_TAGS = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "DIV"]);

  function sentenceEnds(text, limit = Infinity) {
    const src = String(text || "");
    const ends = [];
    for (const m of src.matchAll(/[.!?]+(?=\s|$)/g)) {
      const end = m.index + m[0].length;
      if (/(?:^|\s)(?:e\.g|i\.e|\d+)\.$/i.test(src.slice(0, end))) continue;
      ends.push(end);
      if (ends.length >= limit) break;
    }
    return ends;
  }

  function splitSentences(text) {
    const src = String(text || "");
    if (!src.trim()) return [];
    const ends = sentenceEnds(src, Infinity);
    if (!ends.length || ends[ends.length - 1] !== src.length) ends.push(src.length);
    const out = [];
    let prev = 0;
    for (const end of ends) {
      const slice = src.slice(prev, end);
      const leadWs = slice.length - slice.trimStart().length;
      const trailWs = slice.length - slice.trimEnd().length;
      const start = prev + leadWs;
      const cleanEnd = end - trailWs;
      const clean = src.slice(start, cleanEnd);
      if (clean) out.push({ text: clean, start, end: cleanEnd });
      prev = end;
    }
    return out;
  }

  function normalizeForMatch(s) {
    return String(s || "")
      .replace(/\[\s*[A-Za-z][^\[\]\r\n]*\]/g, " ")
      .toLowerCase()
      .replace(/[^a-z0-9$]+/g, " ")
      .trim();
  }

  function mapSpokenToDom(spokenSentences, domGroups) {
    const domNorms = domGroups.map((g) => normalizeForMatch(g.text));
    const result = new Array(spokenSentences.length).fill(null);
    let cursor = 0;

    for (let i = 0; i < spokenSentences.length; i++) {
      const spNorm = normalizeForMatch(spokenSentences[i].text);
      if (!spNorm) continue;
      let foundIdx = -1;
      for (let j = cursor; j < domNorms.length; j++) {
        const dn = domNorms[j];
        if (!dn) continue;
        if (dn === spNorm) {
          foundIdx = j;
          break;
        }
        // Handle inline code/links stripped from speech or minor punctuation differences
        if (spNorm.length >= 10 && (dn.includes(spNorm) || spNorm.includes(dn)) &&
            Math.min(dn.length, spNorm.length) / Math.max(dn.length, spNorm.length) >= 0.55) {
          foundIdx = j;
          break;
        }
      }
      if (foundIdx >= 0) {
        result[i] = domGroups[foundIdx];
        cursor = foundIdx + 1;
      } else {
        result[i] = null;
      }
    }
    return result;
  }

  function collectTextNodes(rootEl) {
    const nodes = [];
    const doc = rootEl.ownerDocument || document;
    const walker = doc.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
        let cur = node.parentElement;
        while (cur && cur !== rootEl) {
          if (SKIP_TAGS.has(cur.tagName)) return NodeFilter.FILTER_REJECT;
          cur = cur.parentElement;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let n;
    while ((n = walker.nextNode())) nodes.push(n);
    return nodes;
  }

  function wrapBlockTextNodes(blockEl, nextIdxBox, outGroups) {
    const doc = blockEl.ownerDocument || document;
    const nodes = collectTextNodes(blockEl);
    if (!nodes.length) return;

    const pieces = [];
    let full = "";
    for (const node of nodes) {
      const val = node.nodeValue || "";
      const start = full.length;
      full += val;
      pieces.push({ node, start, end: full.length, val });
    }
    const sentences = splitSentences(full);
    if (!sentences.length) return;

    const groupBySent = sentences.map((s) => ({
      idx: nextIdxBox.value++,
      text: s.text,
      spans: [],
    }));

    for (const piece of pieces) {
      const { node, start, end, val } = piece;
      const overlapping = [];
      for (let sIdx = 0; sIdx < sentences.length; sIdx++) {
        const s = sentences[sIdx];
        const a = Math.max(start, s.start);
        const b = Math.min(end, s.end);
        if (a < b) overlapping.push({ sIdx, a: a - start, b: b - start });
      }
      if (!overlapping.length) continue;

      const frag = doc.createDocumentFragment();
      let pos = 0;
      for (const seg of overlapping) {
        if (seg.a > pos) {
          frag.appendChild(doc.createTextNode(val.slice(pos, seg.a)));
        }
        const span = doc.createElement("span");
        span.className = "read-along-sent";
        span.dataset.sentIdx = String(groupBySent[seg.sIdx].idx);
        span.appendChild(doc.createTextNode(val.slice(seg.a, seg.b)));
        groupBySent[seg.sIdx].spans.push(span);
        frag.appendChild(span);
        pos = seg.b;
      }
      if (pos < val.length) {
        frag.appendChild(doc.createTextNode(val.slice(pos)));
      }
      if (node.parentNode) node.parentNode.replaceChild(frag, node);
    }

    for (const g of groupBySent) {
      if (g.spans.length) outGroups.push(g);
    }
  }

  function wrapContainerSentences(container) {
    if (!container) return [];
    const currentText = container.textContent || "";
    if (
      container._readAlongGroups &&
      container._readAlongText === currentText &&
      container._readAlongGroups.length > 0 &&
      container.contains(container._readAlongGroups[0].spans[0])
    ) {
      return container._readAlongGroups;
    }

    // If container already has stale spans from a different render, unwrap them safely as text
    const existing = container.querySelectorAll("span.read-along-sent");
    if (existing.length) {
      for (const sp of existing) {
        const parent = sp.parentNode;
        if (!parent) continue;
        while (sp.firstChild) parent.insertBefore(sp.firstChild, sp);
        parent.removeChild(sp);
      }
      container.normalize();
    }

    const groups = [];
    const nextIdxBox = { value: 0 };
    const blockChildren = [...container.children].filter(
      (child) => BLOCK_TAGS.has(child.tagName) && !SKIP_TAGS.has(child.tagName)
    );
    const hasBlocks = blockChildren.length > 0 && !blockChildren.some((c) => c.querySelector("p, li, blockquote"));
    if (hasBlocks) {
      for (const blk of blockChildren) wrapBlockTextNodes(blk, nextIdxBox, groups);
    } else {
      const deepBlocks = [...container.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, blockquote")].filter(
        (b) => !b.closest("pre, code, table")
      );
      if (deepBlocks.length) {
        for (const blk of deepBlocks) wrapBlockTextNodes(blk, nextIdxBox, groups);
      } else {
        wrapBlockTextNodes(container, nextIdxBox, groups);
      }
    }

    container._readAlongGroups = groups;
    container._readAlongText = container.textContent || "";
    return groups;
  }

  function computeSentenceTimings(spokenText, spokenSentences, alignChars, alignStarts, alignEnds) {
    if (!alignChars.length || !spokenSentences.length) return [];
    const n = Math.min(alignChars.length, alignStarts.length, alignEnds.length);
    const joined = alignChars.slice(0, n).join("");
    const timings = [];
    let searchFrom = 0;

    for (const sent of spokenSentences) {
      const needle = sent.text;
      let startIdx = joined.indexOf(needle, searchFrom);
      let endIdx = startIdx >= 0 ? startIdx + needle.length - 1 : -1;

      if (startIdx < 0) {
        // Fallback to direct offset clamped into received alignment chars
        if (sent.start < n) {
          startIdx = sent.start;
          endIdx = Math.min(n - 1, Math.max(startIdx, sent.end - 1));
        }
      }
      if (startIdx >= 0 && endIdx >= startIdx && endIdx < n) {
        timings.push({
          start: Number(alignStarts[startIdx]) || 0,
          end: Number(alignEnds[endIdx]) || Number(alignStarts[startIdx]) || 0,
        });
        searchFrom = endIdx + 1;
      } else {
        timings.push(null);
      }
    }
    return timings;
  }

  function createReadAlongController({ isEnabled, isCalm } = {}) {
    let activeContainer = null;
    let activeSpans = [];
    let activeIdx = -1;
    let spokenText = "";
    let spokenSentences = [];
    let domMap = [];
    let alignChars = [];
    let alignStarts = [];
    let alignEnds = [];
    let sentenceTimings = [];
    let rafId = 0;
    let fallbackTimer = 0;
    let boundAudio = null;
    let boundTimeUpdate = null;
    let lastUserScrollAt = 0;
    let ignoreScrollUntil = 0;

    function watchScrollTarget(node) {
      if (!node || node._readAlongScrollWatched) return;
      node._readAlongScrollWatched = true;
      const mark = () => { lastUserScrollAt = Date.now(); };
      node.addEventListener("wheel", mark, { passive: true });
      node.addEventListener("touchstart", mark, { passive: true });
      node.addEventListener("pointerdown", mark, { passive: true });
      node.addEventListener("scroll", () => {
        if (Date.now() > ignoreScrollUntil) lastUserScrollAt = Date.now();
      }, { passive: true });
    }

    function clearHighlight() {
      for (const sp of activeSpans) sp.classList.remove("is-spoken");
      activeSpans = [];
      activeIdx = -1;
    }

    function stop() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = 0;
      }
      if (boundAudio && boundTimeUpdate) {
        boundAudio.removeEventListener("timeupdate", boundTimeUpdate);
        boundAudio.removeEventListener("seeked", boundTimeUpdate);
      }
      boundAudio = null;
      boundTimeUpdate = null;
      clearHighlight();
      activeContainer = null;
      spokenText = "";
      spokenSentences = [];
      domMap = [];
      alignChars = [];
      alignStarts = [];
      alignEnds = [];
      sentenceTimings = [];
    }

    function highlightSpokenIndex(idx) {
      if (typeof isEnabled === "function" && !isEnabled()) {
        clearHighlight();
        return;
      }
      if (idx === activeIdx) return;
      clearHighlight();
      if (idx < 0 || idx >= domMap.length) return;
      const group = domMap[idx];
      if (!group || !group.spans.length) return;
      activeIdx = idx;
      activeSpans = group.spans;
      for (const sp of activeSpans) sp.classList.add("is-spoken");

      // Scroll slowly ONLY inside an open reader, and never within 5s of manual user scroll.
      const readerOpen = activeContainer && activeContainer.closest("#comicReader.open");
      if (readerOpen && Date.now() - lastUserScrollAt >= 5000) {
        const firstSpan = activeSpans[0];
        if (firstSpan && typeof firstSpan.scrollIntoView === "function") {
          ignoreScrollUntil = Date.now() + 700;
          try {
            firstSpan.scrollIntoView({
              block: "nearest",
              inline: "nearest",
              behavior: typeof isCalm === "function" && isCalm() ? "auto" : "smooth",
            });
          } catch {
            // ignore scroll errors in older environments
          }
        }
      }
    }

    function highlightByCharIndex(charIndex) {
      if (!spokenSentences.length) return;
      const pos = Math.max(0, Number(charIndex) || 0);
      for (let i = 0; i < spokenSentences.length; i++) {
        if (pos <= spokenSentences[i].end) {
          highlightSpokenIndex(i);
          return;
        }
      }
      highlightSpokenIndex(spokenSentences.length - 1);
    }

    function start({ container, spoken }) {
      stop();
      if (!container || !spoken) return;
      if (typeof isEnabled === "function" && !isEnabled()) return;
      const cleanSpoken = String(spoken)
        .replace(/\[\s*[A-Za-z][^\[\]\r\n]*\]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      if (!cleanSpoken) return;
      activeContainer = container;
      watchScrollTarget(container);
      spokenText = cleanSpoken;
      spokenSentences = splitSentences(cleanSpoken);
      const domGroups = wrapContainerSentences(container);
      domMap = mapSpokenToDom(spokenSentences, domGroups);
    }

    function pushAlignment(alignment) {
      if (!alignment || !spokenSentences.length) return;
      const chars = alignment.characters;
      const starts = alignment.character_start_times_seconds;
      const ends = alignment.character_end_times_seconds;
      if (!Array.isArray(chars) || !Array.isArray(starts) || !Array.isArray(ends)) return;
      const n = Math.min(chars.length, starts.length, ends.length);
      for (let i = 0; i < n; i++) {
        alignChars.push(String(chars[i]));
        alignStarts.push(Number(starts[i]) || 0);
        alignEnds.push(Number(ends[i]) || 0);
      }
      sentenceTimings = computeSentenceTimings(spokenText, spokenSentences, alignChars, alignStarts, alignEnds);
      if (boundTimeUpdate) boundTimeUpdate();
    }

    function pickSentenceAtTime(t, duration) {
      const hasAnyTiming = sentenceTimings.some(Boolean);
      if (hasAnyTiming) {
        let best = -1;
        for (let i = 0; i < sentenceTimings.length; i++) {
          const seg = sentenceTimings[i];
          if (!seg) continue;
          if (t >= seg.start - 0.03 && t <= seg.end + 0.08) {
            return i;
          }
          if (t >= seg.start) best = i;
        }
        return best;
      }
      // Fallback: estimate by character share when no alignment exists
      if (Number.isFinite(duration) && duration > 0 && spokenText.length > 0) {
        const ratio = Math.max(0, Math.min(0.9999, t / duration));
        const charPos = ratio * spokenText.length;
        for (let i = 0; i < spokenSentences.length; i++) {
          if (charPos <= spokenSentences[i].end) return i;
        }
        return spokenSentences.length - 1;
      }
      return -1;
    }

    function attachAudio(audio) {
      if (!audio || !activeContainer || !spokenSentences.length) return;
      boundAudio = audio;
      const update = () => {
        if (!boundAudio || boundAudio !== audio) return;
        if (typeof isEnabled === "function" && !isEnabled()) {
          clearHighlight();
          return;
        }
        if (audio.paused && audio.currentTime === 0) return;
        const idx = pickSentenceAtTime(audio.currentTime || 0, audio.duration);
        if (idx >= 0) highlightSpokenIndex(idx);
      };
      boundTimeUpdate = update;
      audio.addEventListener("timeupdate", update);
      audio.addEventListener("seeked", update);
      const tick = () => {
        if (boundAudio !== audio) return;
        update();
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    }

    function attachUtterance(utt, rate = 1.0) {
      if (!utt || !activeContainer || !spokenSentences.length) return;
      let sawBoundary = false;
      let startedAt = 0;
      const cps = Math.max(8, 14 * (Number(rate) || 1.0));
      utt.onboundary = (ev) => {
        sawBoundary = true;
        if (fallbackTimer) {
          clearInterval(fallbackTimer);
          fallbackTimer = 0;
        }
        if (ev && typeof ev.charIndex === "number") {
          highlightByCharIndex(ev.charIndex);
        }
      };
      utt.onstart = () => {
        startedAt = performance.now();
        highlightSpokenIndex(0);
        fallbackTimer = setInterval(() => {
          if (sawBoundary || !activeContainer) {
            clearInterval(fallbackTimer);
            fallbackTimer = 0;
            return;
          }
          const elapsedSec = (performance.now() - startedAt) / 1000;
          if (elapsedSec < 0.32) return;
          highlightByCharIndex(Math.floor(elapsedSec * cps));
        }, 120);
      };
    }

    return {
      start,
      pushAlignment,
      attachAudio,
      attachUtterance,
      highlightSpokenIndex,
      highlightByCharIndex,
      pickSentenceAtTime,
      stop,
      getDebugState: () => ({
        activeIdx,
        spokenCount: spokenSentences.length,
        mappedCount: domMap.filter(Boolean).length,
        hasTimings: sentenceTimings.some(Boolean),
        sentenceTimings: sentenceTimings.slice(),
      }),
    };
  }

  return {
    sentenceEnds,
    splitSentences,
    wrapContainerSentences,
    mapSpokenToDom,
    computeSentenceTimings,
    createReadAlongController,
  };
});
