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
  const BLOCK_TAGS = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "DIV", "UL", "OL", "SECTION", "ARTICLE"]);
  const NESTED_BLOCK_SELECTOR = "p, li, h1, h2, h3, h4, h5, h6, blockquote, ul, ol";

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
      .replace(/[\u2018\u2019]/g, "'")
      .toLowerCase()
      .replace(/[^a-z0-9$']+/g, " ")
      .trim();
  }

  function tokenizeWithOffsets(text) {
    const src = String(text || "");
    const tokens = [];
    const re = /[A-Za-z0-9$]+(?:['\u2018\u2019][A-Za-z0-9]+)*/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const norm = m[0].replace(/[\u2018\u2019]/g, "'").toLowerCase();
      tokens.push({ norm, start: m.index, end: m.index + m[0].length });
    }
    return tokens;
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

  /**
   * Maps each on-screen DOM sentence/heading/list-item group to its exact [start, end]
   * character range inside `spokenText` in forward reading order.
   * Handles headings and list items without trailing periods that speech concatenates
   * with the following sentence, while returning null for anything not actually spoken
   * (and leaving unmatched spoken spans uncovered so they light nothing).
   */
  function mapDomToSpokenRanges(spokenText, domGroups) {
    const spokenWords = tokenizeWithOffsets(spokenText);
    const ranges = new Array(domGroups.length).fill(null);
    if (!spokenWords.length || !domGroups.length) return ranges;

    let wordCursor = 0;

    for (let g = 0; g < domGroups.length; g++) {
      const gWords = tokenizeWithOffsets(domGroups[g].text).map((t) => t.norm);
      const k = gWords.length;
      if (!k || wordCursor >= spokenWords.length) continue;

      let matchedStartIdx = -1;
      let matchedEndIdx = -1;

      // 1. Exact consecutive token match starting at or after wordCursor
      const maxSingleJump = k === 1 ? Math.min(spokenWords.length - 1, wordCursor + 2) : spokenWords.length - k;
      for (let pos = wordCursor; pos <= maxSingleJump; pos++) {
        let ok = true;
        for (let j = 0; j < k; j++) {
          if (spokenWords[pos + j].norm !== gWords[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matchedStartIdx = pos;
          matchedEndIdx = pos + k - 1;
          break;
        }
      }

      // 2. Careful ordered-subsequence fallback for longer sentences (>= 4 words) when
      // inline code/links were stripped differently between screen text and speech.
      if (matchedStartIdx < 0 && k >= 4) {
        const maxSpan = Math.ceil(k * 1.45) + 2;
        for (let pos = wordCursor; pos < spokenWords.length; pos++) {
          if (spokenWords[pos].norm !== gWords[0] && spokenWords[pos].norm !== gWords[1]) continue;
          let matched = 0;
          let firstHit = -1;
          let lastHit = -1;
          let sp = pos;
          const limit = Math.min(spokenWords.length, pos + maxSpan);
          for (let j = 0; j < k && sp < limit; j++) {
            for (let q = sp; q < limit; q++) {
              if (spokenWords[q].norm === gWords[j]) {
                if (firstHit < 0) firstHit = q;
                lastHit = q;
                matched++;
                sp = q + 1;
                break;
              }
            }
          }
          if (matched / k >= 0.75 && firstHit >= 0 && lastHit >= firstHit) {
            matchedStartIdx = firstHit;
            matchedEndIdx = lastHit;
            break;
          }
        }
      }

      if (matchedStartIdx >= 0 && matchedEndIdx >= matchedStartIdx) {
        ranges[g] = {
          start: spokenWords[matchedStartIdx].start,
          end: spokenWords[matchedEndIdx].end,
        };
        wordCursor = matchedEndIdx + 1;
      }
    }

    return ranges;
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

  function wrapNodesAsSentences(doc, nodes, nextIdxBox, outGroups) {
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

  function wrapBlockTextNodes(blockEl, nextIdxBox, outGroups) {
    const doc = blockEl.ownerDocument || document;
    const nodes = collectTextNodes(blockEl);
    wrapNodesAsSentences(doc, nodes, nextIdxBox, outGroups);
  }

  function walkAndWrap(el, nextIdxBox, outGroups) {
    const doc = el.ownerDocument || document;
    if (!el.querySelector(NESTED_BLOCK_SELECTOR)) {
      wrapBlockTextNodes(el, nextIdxBox, outGroups);
      return;
    }

    let inlineRun = [];
    const flushInline = () => {
      if (!inlineRun.length) return;
      const textNodes = [];
      for (const item of inlineRun) {
        if (item.nodeType === 3) {
          if (item.nodeValue) textNodes.push(item);
        } else if (item.nodeType === 1 && !SKIP_TAGS.has(item.tagName)) {
          textNodes.push(...collectTextNodes(item));
        }
      }
      inlineRun = [];
      if (textNodes.length) wrapNodesAsSentences(doc, textNodes, nextIdxBox, outGroups);
    };

    for (const child of [...el.childNodes]) {
      if (child.nodeType === 1) {
        const tag = child.tagName;
        if (SKIP_TAGS.has(tag)) {
          flushInline();
          continue;
        }
        if (BLOCK_TAGS.has(tag)) {
          flushInline();
          walkAndWrap(child, nextIdxBox, outGroups);
        } else {
          inlineRun.push(child);
        }
      } else if (child.nodeType === 3) {
        inlineRun.push(child);
      }
    }
    flushInline();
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
    walkAndWrap(container, nextIdxBox, groups);

    container._readAlongGroups = groups;
    container._readAlongText = container.textContent || "";
    return groups;
  }

  function computeRangeTimings(spokenText, ranges, alignChars, alignStarts, alignEnds) {
    if (!alignChars.length || !ranges.length) return [];
    const n = Math.min(alignChars.length, alignStarts.length, alignEnds.length);
    const joined = alignChars.slice(0, n).join("");
    const timings = [];
    let searchFrom = 0;

    for (const rng of ranges) {
      if (!rng) {
        timings.push(null);
        continue;
      }
      const needle = spokenText.slice(rng.start, rng.end);
      let startIdx = needle ? joined.indexOf(needle, searchFrom) : -1;
      let endIdx = startIdx >= 0 ? startIdx + needle.length - 1 : -1;

      if (startIdx < 0 && rng.start < n) {
        startIdx = rng.start;
        endIdx = Math.min(n - 1, Math.max(startIdx, rng.end - 1));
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

  function computeSentenceTimings(spokenText, spokenSentences, alignChars, alignStarts, alignEnds) {
    return computeRangeTimings(spokenText, spokenSentences, alignChars, alignStarts, alignEnds);
  }

  function createReadAlongController({ isEnabled, isCalm } = {}) {
    let activeContainer = null;
    let activeSpans = [];
    let activeIdx = -1;
    let spokenText = "";
    let domGroups = [];
    let domRanges = [];
    let alignChars = [];
    let alignStarts = [];
    let alignEnds = [];
    let groupTimings = [];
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
      domGroups = [];
      domRanges = [];
      alignChars = [];
      alignStarts = [];
      alignEnds = [];
      groupTimings = [];
    }

    function highlightGroupIndex(idx) {
      if (typeof isEnabled === "function" && !isEnabled()) {
        clearHighlight();
        return;
      }
      if (idx === activeIdx) return;
      clearHighlight();
      if (idx < 0 || idx >= domGroups.length) return;
      if (!domRanges[idx]) return;
      const group = domGroups[idx];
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
            // ignore scroll errors
          }
        }
      }
    }

    function pickGroupAtChar(charIndex) {
      if (!domRanges.length) return -1;
      const pos = Math.max(0, Number(charIndex) || 0);
      for (let i = 0; i < domRanges.length; i++) {
        const rng = domRanges[i];
        if (!rng) continue;
        if (pos >= rng.start - 1 && pos <= rng.end + 1) {
          return i;
        }
      }
      return -1;
    }

    function highlightByCharIndex(charIndex) {
      const idx = pickGroupAtChar(charIndex);
      highlightGroupIndex(idx);
    }

    function bindToContainer(container) {
      activeContainer = container;
      watchScrollTarget(container);
      domGroups = wrapContainerSentences(container);
      domRanges = mapDomToSpokenRanges(spokenText, domGroups);
      groupTimings = computeRangeTimings(spokenText, domRanges, alignChars, alignStarts, alignEnds);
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
      spokenText = cleanSpoken;
      bindToContainer(container);
    }

    function rebindContainer(newContainer) {
      if (!newContainer || !spokenText) return false;
      if (newContainer === activeContainer && document.contains(activeContainer)) return true;
      const prevIdx = activeIdx;
      clearHighlight();
      bindToContainer(newContainer);
      if (boundTimeUpdate) {
        boundTimeUpdate();
      } else if (prevIdx >= 0 && prevIdx < domGroups.length) {
        highlightGroupIndex(prevIdx);
      }
      return true;
    }

    function pushAlignment(alignment) {
      if (!alignment || !domGroups.length) return;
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
      groupTimings = computeRangeTimings(spokenText, domRanges, alignChars, alignStarts, alignEnds);
      if (boundTimeUpdate) boundTimeUpdate();
    }

    function pickSentenceAtTime(t, duration) {
      if (duration > 0 && t >= duration) return -1;
      const hasAnyTiming = groupTimings.some(Boolean);
      if (hasAnyTiming) {
        for (let i = groupTimings.length - 1; i >= 0; i--) {
          const seg = groupTimings[i];
          if (!seg || t < seg.start) continue;
          if (t <= seg.end) return i;
          // Hold across punctuation and silence, never across off-screen speech.
          const end = domRanges[i].end;
          const nextWord = spokenText.slice(end).search(/[\p{L}\p{N}]/u);
          if (nextWord < 0) return i;
          if (domRanges[i + 1]?.start === end + nextWord) return i;
          const nextStart = alignStarts[end + nextWord];
          return nextStart != null && t < nextStart ? i : -1;
        }
        return -1;
      }
      if (Number.isFinite(duration) && duration > 0 && spokenText.length > 0) {
        const ratio = Math.max(0, Math.min(0.9999, t / duration));
        const charPos = ratio * spokenText.length;
        return pickGroupAtChar(charPos);
      }
      return -1;
    }

    function attachAudio(audio) {
      if (!audio || !activeContainer || !domGroups.length) return;
      boundAudio = audio;
      const update = () => {
        if (!boundAudio || boundAudio !== audio) return;
        if (typeof isEnabled === "function" && !isEnabled()) {
          clearHighlight();
          return;
        }
        if (audio.paused && audio.currentTime === 0) return;
        const idx = pickSentenceAtTime(audio.currentTime || 0, audio.duration);
        highlightGroupIndex(idx);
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
      if (!utt || !activeContainer || !domGroups.length) return;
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
        highlightByCharIndex(0);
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
      rebindContainer,
      isActive: () => Boolean(activeContainer && spokenText),
      getActiveContainer: () => activeContainer,
      pushAlignment,
      attachAudio,
      attachUtterance,
      highlightSpokenIndex: highlightGroupIndex,
      highlightByCharIndex,
      pickSentenceAtTime,
      stop,
      getDebugState: () => ({
        activeIdx,
        spokenCount: domGroups.length,
        mappedCount: domRanges.filter(Boolean).length,
        hasTimings: groupTimings.some(Boolean),
        sentenceTimings: groupTimings.slice(),
      }),
    };
  }

  return {
    sentenceEnds,
    splitSentences,
    wrapContainerSentences,
    mapSpokenToDom,
    mapDomToSpokenRanges,
    computeSentenceTimings,
    createReadAlongController,
  };
});
