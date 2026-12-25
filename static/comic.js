(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SplitDeckComic = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const FIXED_AI_ORDER = ["claude", "gemini", "gpt"];
  const ORB_SRC = {
    claude: "/static/look/orb_claude_still.webp",
    gemini: "/static/look/orb_gemini_still.webp",
    gpt: "/static/look/orb_gpt_still.webp",
    all: "/static/look/orb_all_still.webp",
    note: "/static/look/orb_all_still.webp",
  };
  const ORB_ANIM = {
    claude: "/static/look/orb_claude.webp",
    gemini: "/static/look/orb_gemini.webp",
    gpt: "/static/look/orb_gpt.webp",
    all: "/static/look/orb_all.webp",
    note: "/static/look/orb_all.webp",
  };
  const HOST_IMG_SRC = "/static/look/alien_host.webp";
  const SEAT_NAMES = {
    claude: "Claude",
    gemini: "Gemini",
    gpt: "GPT",
    host: "Host",
  };

  // ---------------------------------------------------------------------------
  // Pure Helpers (unit-tested in Node & Chromium)
  // ---------------------------------------------------------------------------

  function stripCodeAndTables(raw) {
    const src = String(raw || "");
    let removedBlock = false;
    let s = src.replace(/```[\s\S]*?```/g, () => {
      removedBlock = true;
      return " ";
    });
    // Also handle an unclosed fenced block while streaming
    if (/```/.test(s)) {
      removedBlock = true;
      s = s.replace(/```[\s\S]*$/g, " ");
    }
    const kept = [];
    for (const line of s.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) {
        kept.push("");
        continue;
      }
      if (/^\|?[\s:-]+\|[\s|:-]*$/.test(t)) {
        removedBlock = true;
        continue;
      }
      if (t.startsWith("|") && (t.match(/\|/g) || []).length >= 2) {
        removedBlock = true;
        continue;
      }
      if ((t.match(/\|/g) || []).length >= 2 && /\S\s*\|\s*\S/.test(t)) {
        removedBlock = true;
        continue;
      }
      let clean = line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
      kept.push(clean);
    }
    s = kept.join(" ");
    s = s.replace(/`([^`\n]+)`/g, "$1");
    s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)\s]+\)/gi, "$1");
    s = s.replace(/\*\*|__|~~/g, "");
    s = s.replace(/(^|[\s(])[*_](?=\S)|(?<=\S)[*_](?=[\s).,!?:;]|$)/g, "$1");
    s = s.replace(/\s+/g, " ").trim();
    return { text: s, removedBlock };
  }

  function splitLeadSentence(text) {
    const s = String(text || "").trim();
    if (!s) return { lead: "", rest: "" };
    const m = s.match(/^(.+?[.!?])(?:\s+([\s\S]+))?$/);
    if (m && m[1].length <= 120) {
      return { lead: m[1], rest: (m[2] || "").trim() };
    }
    return { lead: "", rest: s };
  }

  /**
   * Rule 5: Short first — 1 to 2 sentences, 160 chars at most, cut cleanly at sentence or word end,
   * without code blocks or tables, and with zero extra AI calls.
   */
  function makeShortPreview(rawText, maxChars = 160) {
    const raw = String(rawText || "").trim();
    if (!raw) {
      return { preview: "", lead: "", rest: "", truncated: false, isCodeOnly: false };
    }
    const { text, removedBlock } = stripCodeAndTables(raw);
    if (!text) {
      const fallback = removedBlock ? "Code or table in full answer." : "";
      return {
        preview: fallback,
        lead: fallback,
        rest: "",
        truncated: removedBlock,
        isCodeOnly: removedBlock,
      };
    }

    // Collect sentence spans (ending in . ! ?)
    const sentences = [];
    const sentRe = /[^.!?]+(?:[.!?]+(?=\s|$)|$)/g;
    let match;
    while ((match = sentRe.exec(text)) !== null) {
      const piece = match[0].trim();
      if (piece) sentences.push(piece);
    }

    let preview = "";
    let cut = false;

    if (sentences.length > 0 && sentences[0].length <= maxChars) {
      preview = sentences[0];
      if (sentences.length >= 2) {
        const two = preview + " " + sentences[1];
        if (two.length <= maxChars) {
          preview = two;
          cut = sentences.length > 2 || removedBlock;
        } else {
          cut = true;
        }
      } else {
        cut = removedBlock;
      }
    } else if (text.length <= maxChars) {
      preview = text;
      cut = removedBlock;
    } else {
      // First sentence exceeds maxChars: cut cleanly at last word boundary <= maxChars - 1 + ellipsis
      const budget = Math.max(10, maxChars - 1);
      const slice = text.slice(0, budget);
      const lastSpace = slice.lastIndexOf(" ");
      const base = lastSpace >= 12 ? slice.slice(0, lastSpace).trimEnd() : slice.trimEnd();
      preview = base.replace(/[,;:\-]+$/, "") + "…";
      cut = true;
    }

    if (preview.length > maxChars) {
      preview = preview.slice(0, maxChars - 1).trimEnd() + "…";
      cut = true;
    }

    const { lead, rest } = splitLeadSentence(preview);
    return {
      preview,
      lead,
      rest,
      truncated: Boolean(cut || removedBlock),
      isCodeOnly: false,
    };
  }

  function createEmptyLiveTurn() {
    return {
      active: false,
      target: "",
      userMessage: null,
      agents: [],
      thinking: new Set(),
      streamQueue: [],
      done: new Set(),
      stopped: new Set(),
      textByAgent: {},
      replyByAgent: {},
      errorByAgent: {},
      speakerThinking: false,
      speakerSummary: null,
      speakerError: null,
    };
  }

  /**
   * Rule 4: The one talking is big. If two stream at once, the one that started first
   * stays big until it is done, then the next one. When all are done, no AI panel is big.
   */
  function determineBigAgent(liveTurn) {
    if (!liveTurn || !liveTurn.active) return null;
    const q = Array.isArray(liveTurn.streamQueue) ? liveTurn.streamQueue : [];
    for (const ag of q) {
      if (FIXED_AI_ORDER.includes(ag) && !(liveTurn.done && liveTurn.done.has(ag))) {
        return ag;
      }
    }
    return null;
  }

  function detectErrorAgent(content) {
    const m = String(content || "").match(/^(CLAUDE|GEMINI|GPT)\s+did not answer/i);
    return m ? m[1].toLowerCase() : null;
  }

  function makeBlankRound(index, userMsg) {
    return {
      index,
      userMessage: userMsg || null,
      agents: { claude: null, gemini: null, gpt: null },
      errors: { claude: null, gemini: null, gpt: null },
      stopped: { claude: false, gemini: false, gpt: false },
      speakerSummary: null,
      speakerError: null,
      gateVerdict: null,
      notices: [],
      isLive: false,
    };
  }

  /**
   * Rule 2: One round = one page. A round starts at the user's message and ends before the next one.
   */
  function groupMessagesIntoRounds(messages, liveTurn) {
    const list = Array.isArray(messages) ? messages : [];
    const rounds = [];
    let current = null;

    for (const m of list) {
      if (!m || typeof m !== "object") continue;
      if (m.sender === "zilla") {
        current = makeBlankRound(rounds.length, m);
        rounds.push(current);
        continue;
      }
      if (!current) {
        current = makeBlankRound(rounds.length, null);
        rounds.push(current);
      }
      if (m.kind === "speaker_summary") {
        current.speakerSummary = m;
      } else if (m.kind === "speaker_error") {
        current.speakerError = m;
      } else if (m.kind === "gate_verdict") {
        current.gateVerdict = m;
      } else if (m.kind === "error") {
        const failedAg = detectErrorAgent(m.content);
        if (failedAg && FIXED_AI_ORDER.includes(failedAg)) {
          current.errors[failedAg] = m;
        } else {
          current.notices.push(m);
        }
      } else if (m.kind === "notice") {
        current.notices.push(m);
      } else if (FIXED_AI_ORDER.includes(m.sender)) {
        current.agents[m.sender] = m;
      }
    }

    // Merge active liveTurn into the newest round cleanly (never mutating `messages`)
    if (liveTurn && liveTurn.active) {
      let targetRound = null;
      if (liveTurn.userMessage) {
        const last = rounds[rounds.length - 1];
        if (last && last.userMessage && last.userMessage.id === liveTurn.userMessage.id) {
          targetRound = last;
        } else {
          targetRound = makeBlankRound(rounds.length, liveTurn.userMessage);
          rounds.push(targetRound);
        }
      } else {
        targetRound = rounds[rounds.length - 1];
        if (!targetRound) {
          targetRound = makeBlankRound(rounds.length, null);
          rounds.push(targetRound);
        }
      }
      targetRound.isLive = true;
      for (const ag of FIXED_AI_ORDER) {
        if (liveTurn.replyByAgent[ag]) {
          targetRound.agents[ag] = liveTurn.replyByAgent[ag];
        } else if (liveTurn.errorByAgent[ag]) {
          targetRound.errors[ag] = liveTurn.errorByAgent[ag];
        } else if (liveTurn.stopped.has(ag)) {
          targetRound.stopped[ag] = true;
        } else if (typeof liveTurn.textByAgent[ag] === "string" && liveTurn.textByAgent[ag].length > 0) {
          targetRound.agents[ag] = {
            id: `live-${ag}`,
            sender: ag,
            kind: "chat",
            content: liveTurn.textByAgent[ag],
            model: "",
            strength: "",
            streaming: true,
          };
        } else if (liveTurn.thinking.has(ag)) {
          targetRound.agents[ag] = {
            id: `think-${ag}`,
            sender: ag,
            kind: "thinking",
            content: `${SEAT_NAMES[ag]} is thinking…`,
            model: "",
            strength: "",
            thinking: true,
          };
        }
      }
      if (liveTurn.speakerSummary) {
        targetRound.speakerSummary = liveTurn.speakerSummary;
      } else if (liveTurn.speakerError) {
        targetRound.speakerError = liveTurn.speakerError;
      } else if (liveTurn.speakerThinking) {
        targetRound.speakerThinking = true;
      }
    }

    if (rounds.length === 0) {
      rounds.push(makeBlankRound(0, null));
    }
    return rounds;
  }

  /**
   * Builds the ordered list of visible panels for a round (Fixed places: Claude, Gemini, GPT, Host).
   * Rule 3: If only one AI answers, it gets one big solo panel and the others are not shown.
   */
  function buildRoundPanels(round, projectBrief) {
    const activeAis = FIXED_AI_ORDER.filter(
      (ag) => Boolean(round.agents[ag] || round.errors[ag] || round.stopped[ag])
    );

    const panels = [];
    const solo = activeAis.length === 1 && !round.speakerSummary && !round.speakerThinking && !round.gateVerdict;

    for (const ag of activeAis) {
      const msg = round.agents[ag];
      const err = round.errors[ag];
      const isStopped = Boolean(round.stopped[ag]);

      if (err) {
        panels.push({
          seat: ag,
          title: SEAT_NAMES[ag],
          kind: "error",
          fullText: err.content || `${SEAT_NAMES[ag]} did not answer.`,
          model: err.model || "",
          strength: err.strength || "",
          isFake: false,
          streaming: false,
          thinking: false,
          solo,
        });
      } else if (isStopped) {
        panels.push({
          seat: ag,
          title: SEAT_NAMES[ag],
          kind: "stopped",
          fullText: "Stopped — partial answer was not saved.",
          model: "",
          strength: "",
          isFake: false,
          streaming: false,
          thinking: false,
          solo,
        });
      } else if (msg) {
        const isFake =
          String(msg.model || "").toUpperCase() === "FAKE GPT" ||
          String(msg.content || "").includes("[FAKE GPT]");
        panels.push({
          seat: ag,
          title: SEAT_NAMES[ag],
          kind: msg.kind || "chat",
          fullText: String(msg.content || ""),
          model: msg.model || "",
          strength: msg.strength || "",
          firstWordMs: msg.first_word_ms,
          totalMs: msg.total_ms,
          isFake,
          streaming: Boolean(msg.streaming),
          thinking: Boolean(msg.thinking),
          solo,
        });
      }
    }

    // Host panel (Rule 7):
    // - Shows real speaker summary for this round when present
    // - If 2+ AIs answered and no summary yet -> "All three answered." + Summarise button
    // - If 0 AIs answered (welcome / note / brief) -> shows note or project brief cleanly
    if (round.speakerSummary) {
      panels.push({
        seat: "host",
        title: "Host summary",
        kind: "speaker_summary",
        fullText: String(round.speakerSummary.content || ""),
        model: round.speakerSummary.model || "",
        strength: round.speakerSummary.strength || "",
        isFake: false,
        streaming: false,
        thinking: false,
        solo: activeAis.length === 0,
        needsSummariseButton: false,
      });
    } else if (round.speakerThinking) {
      panels.push({
        seat: "host",
        title: "Host summary",
        kind: "thinking",
        fullText: "Writing the summary…",
        model: "",
        strength: "",
        isFake: false,
        streaming: false,
        thinking: true,
        solo: false,
        needsSummariseButton: false,
      });
    } else if (round.speakerError) {
      panels.push({
        seat: "host",
        title: "Host",
        kind: "error",
        fullText: String(round.speakerError.content || "Speaker summary failed."),
        model: "",
        strength: "",
        isFake: false,
        streaming: false,
        thinking: false,
        solo: false,
        needsSummariseButton: true,
      });
    } else if (round.gateVerdict) {
      panels.push({
        seat: "host",
        title: "Merge gate",
        kind: "gate_verdict",
        fullText: String(round.gateVerdict.content || ""),
        model: "",
        strength: "",
        isFake: false,
        streaming: false,
        thinking: false,
        solo: activeAis.length === 0,
        needsSummariseButton: false,
      });
    } else if (activeAis.length >= 2) {
      const doneCount = activeAis.filter((ag) => !round.agents[ag]?.thinking && !round.agents[ag]?.streaming).length;
      const line =
        activeAis.length === 3 && doneCount === 3
          ? "All three answered."
          : doneCount === activeAis.length
            ? "All answers are in."
            : "Waiting for everyone to finish.";
      panels.push({
        seat: "host",
        title: "Host",
        kind: "host_prompt",
        fullText: line,
        model: "",
        strength: "",
        isFake: false,
        streaming: false,
        thinking: false,
        solo: false,
        needsSummariseButton: doneCount > 0,
      });
    } else if (activeAis.length === 0) {
      const noteText =
        round.userMessage && String(round.userMessage.content || "").trim()
          ? String(round.userMessage.content || "").trim()
          : projectBrief
            ? `Ready. ${projectBrief}`
            : "Send a message below to start talking with Claude, Gemini, and GPT.";
      panels.push({
        seat: "host",
        title: "Host",
        kind: "welcome",
        fullText: noteText,
        model: "",
        strength: "",
        isFake: false,
        streaming: false,
        thinking: false,
        solo: true,
        needsSummariseButton: false,
      });
    }

    return panels;
  }

  // ---------------------------------------------------------------------------
  // SVG Rings Builder (safe DOM, zero hardcoded colors — uses currentColor)
  // ---------------------------------------------------------------------------
  function createRingsSvg(className) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", className);
    svg.setAttribute("viewBox", "0 0 240 240");
    svg.setAttribute("aria-hidden", "true");
    svg.style.color = "var(--panel-accent)";
    const radii = [58, 76, 94, 110];
    radii.forEach((r, idx) => {
      const c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", "120");
      c.setAttribute("cy", "120");
      c.setAttribute("r", String(r));
      c.setAttribute("fill", "none");
      c.setAttribute("stroke", "currentColor");
      c.setAttribute("stroke-width", String(Math.max(1, 2.6 - idx * 0.45)));
      c.setAttribute("stroke-opacity", String(Math.max(0.15, 0.55 - idx * 0.1)));
      svg.appendChild(c);
    });
    return svg;
  }

  // ---------------------------------------------------------------------------
  // Live Comic View Controller
  // ---------------------------------------------------------------------------
  function createComicController(ctx) {
    const state = {
      liveTurn: createEmptyLiveTurn(),
      rounds: [],
      roundIndex: 0,
      pinnedToLatest: true,
      readerOpen: false,
      readerSeatIndex: 0,
      returnFocusEl: null,
      returnFocusSeat: null,
      moreOpen: false,
      lastRenderedProjectId: null,
      lastRenderedSignature: "",
      panelNodesBySeat: {},
      activeBigAgent: null,
    };

    const $ = (id) => document.getElementById(id);

    function currentRounds() {
      const appState = ctx.getState();
      const msgs = (appState && appState.messages) || [];
      return groupMessagesIntoRounds(msgs, state.liveTurn);
    }

    function getCurrentRound() {
      state.rounds = currentRounds();
      if (state.pinnedToLatest || state.roundIndex >= state.rounds.length) {
        state.roundIndex = Math.max(0, state.rounds.length - 1);
      }
      if (state.roundIndex < 0) state.roundIndex = 0;
      return state.rounds[state.roundIndex];
    }

    function setSayContent(sayEl, previewObj) {
      sayEl.replaceChildren();
      if (!previewObj.preview) return;
      if (previewObj.lead) {
        const strong = document.createElement("strong");
        strong.textContent = previewObj.lead;
        sayEl.appendChild(strong);
        if (previewObj.rest) {
          sayEl.appendChild(document.createTextNode(" " + previewObj.rest));
        }
      } else {
        sayEl.textContent = previewObj.preview;
      }
    }

    function renderNowBar() {
      const bar = $("comicNowBar");
      if (!bar) return;
      const appState = ctx.getState();
      const approvals = ((appState && appState.approvals) || []).filter((a) => a.status === "pending");
      const missing = ((appState && appState.missing_cards) || []).filter((c) => !c.resolved);
      const total = approvals.length + missing.length;

      bar.replaceChildren();
      if (total === 0) {
        bar.classList.remove("has-items");
        bar.setAttribute("aria-hidden", "true");
        return;
      }
      bar.classList.add("has-items");
      bar.setAttribute("aria-hidden", "false");

      // Rule 9: First approvals, then missing facts, each with its existing real buttons
      for (const ap of approvals) {
        const row = document.createElement("div");
        row.className = "comic-now-item";
        row.dataset.approvalId = String(ap.id);

        const text = document.createElement("div");
        text.className = "comic-now-text";
        const lead = document.createElement("strong");
        lead.textContent = "Do this now: ";
        text.appendChild(lead);
        text.appendChild(document.createTextNode(ap.summary || `Approve ${ap.kind}`));
        row.appendChild(text);

        const actions = document.createElement("div");
        actions.className = "comic-now-actions";

        const btnOk = document.createElement("button");
        btnOk.type = "button";
        btnOk.className = "comic-btn";
        btnOk.dataset.comicApprove = String(ap.id);
        btnOk.textContent = "Approve";
        btnOk.onclick = () => ctx.decideApproval(ap.id, "approved");

        const btnNo = document.createElement("button");
        btnNo.type = "button";
        btnNo.className = "comic-btn secondary";
        btnNo.dataset.comicReject = String(ap.id);
        btnNo.textContent = "Reject";
        btnNo.onclick = () => ctx.decideApproval(ap.id, "rejected");

        actions.appendChild(btnOk);
        actions.appendChild(btnNo);
        row.appendChild(actions);
        bar.appendChild(row);
      }

      for (const card of missing) {
        const row = document.createElement("div");
        row.className = "comic-now-item";
        row.dataset.missingId = String(card.id);

        const text = document.createElement("div");
        text.className = "comic-now-text";
        const lead = document.createElement("strong");
        lead.textContent = `Missing (${card.raised_by}): `;
        text.appendChild(lead);
        text.appendChild(document.createTextNode(card.question || ""));
        row.appendChild(text);

        const actions = document.createElement("div");
        actions.className = "comic-now-actions";

        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "comic-now-input";
        inp.placeholder = "Type the real fact...";
        inp.setAttribute("aria-label", `Answer for ${card.question || "missing fact"}`);

        const btnSave = document.createElement("button");
        btnSave.type = "button";
        btnSave.className = "comic-btn";
        btnSave.dataset.comicSaveMissing = String(card.id);
        btnSave.textContent = "Save Fact";
        btnSave.onclick = () => {
          const val = inp.value.trim();
          if (!val) return;
          ctx.resolveMissing(card.id, val);
        };

        actions.appendChild(inp);
        actions.appendChild(btnSave);
        row.appendChild(actions);
        bar.appendChild(row);
      }
    }

    function renderRoundHeader(round) {
      const capText = $("comicCaptionText");
      const pageCount = $("comicPageCount");
      const btnPrev = $("btnComicEarlier");
      const btnNext = $("btnComicLater");
      const total = state.rounds.length;
      const idx = state.roundIndex;

      if (capText) {
        const appState = ctx.getState();
        const rawCap =
          (round.userMessage && round.userMessage.content) ||
          (appState && appState.project && appState.project.brief) ||
          "New conversation";
        capText.textContent = String(rawCap).trim();
        capText.title = String(rawCap).trim();
      }
      if (pageCount) {
        pageCount.textContent = `Page ${idx + 1} of ${total}`;
      }
      if (btnPrev) btnPrev.disabled = idx <= 0;
      if (btnNext) btnNext.disabled = idx >= total - 1;
    }

    function buildNameTag(panel) {
      const seat = panel.seat;
      const wrap = document.createElement("div");
      wrap.className = "comic-tag-group";

      if (FIXED_AI_ORDER.includes(seat)) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "comic-tag-picker";
        btn.dataset.comicModelPicker = seat;
        btn.setAttribute("aria-haspopup", "dialog");
        btn.setAttribute("aria-label", `Change ${panel.title} model and strength`);

        const nm = document.createElement("span");
        nm.textContent = panel.title;
        btn.appendChild(nm);

        const metaText = ctx.getSeatTagMeta(seat, panel);
        if (metaText) {
          const meta = document.createElement("span");
          meta.className = "comic-tag-meta";
          meta.textContent = metaText;
          btn.appendChild(meta);
        }

        const pct = ctx.getUsagePercent(seat);
        if (pct !== null) {
          const u = document.createElement("span");
          u.className = "comic-tag-usage";
          u.textContent = `${pct}%`;
          btn.appendChild(u);
        }

        btn.onclick = (ev) => {
          ev.stopPropagation();
          ctx.openModelPicker(seat);
        };
        wrap.appendChild(btn);

        if (panel.isFake) {
          const fake = document.createElement("span");
          fake.className = "comic-tag-status";
          fake.textContent = "FAKE GPT";
          wrap.appendChild(fake);
        } else if (panel.streaming) {
          const st = document.createElement("span");
          st.className = "comic-tag-status";
          st.textContent = "talking now";
          wrap.appendChild(st);
        } else if (panel.thinking) {
          const st = document.createElement("span");
          st.className = "comic-tag-status";
          st.textContent = "thinking";
          wrap.appendChild(st);
        }
      } else {
        const tag = document.createElement("span");
        tag.className = "comic-name-tag";
        tag.textContent = panel.title;
        wrap.appendChild(tag);
      }

      return wrap;
    }

    function createPanelNode(panel, panelIdx, isBig) {
      const article = document.createElement("article");
      article.className = "comic-panel" + (panel.solo ? " is-solo" : "") + (isBig ? " is-big" : "");
      article.dataset.seat = panel.seat;
      article.dataset.panelIndex = String(panelIdx);
      article.setAttribute("tabindex", "0");
      article.setAttribute("role", "button");
      article.setAttribute("aria-label", `Open ${panel.title} full answer`);

      if (FIXED_AI_ORDER.includes(panel.seat)) {
        article.appendChild(createRingsSvg("comic-rings"));
      }

      const head = document.createElement("div");
      head.className = "comic-panel-head";
      head.appendChild(buildNameTag(panel));
      article.appendChild(head);

      const body = document.createElement("div");
      body.className = "comic-panel-body";

      const avatarWrap = document.createElement("div");
      avatarWrap.className = "comic-avatar-wrap";
      const avatar = document.createElement("img");
      if (panel.seat === "host") {
        avatar.className = "comic-host-img";
        avatar.src = HOST_IMG_SRC;
        avatar.alt = "SplitDeck host";
      } else {
        avatar.className = "comic-orb-img";
        const useStill = ctx.shouldUseStill();
        avatar.src = useStill ? ORB_SRC[panel.seat] : ORB_ANIM[panel.seat];
        avatar.dataset.still = ORB_SRC[panel.seat];
        avatar.dataset.anim = ORB_ANIM[panel.seat];
        avatar.alt = "";
      }
      avatarWrap.appendChild(avatar);
      body.appendChild(avatarWrap);

      const bubble = document.createElement("div");
      bubble.className = "comic-bubble";

      const say = document.createElement("div");
      say.className = "comic-say";
      const preview = panel.thinking
        ? { preview: panel.fullText, lead: panel.fullText, rest: "", truncated: false }
        : makeShortPreview(panel.fullText, 160);
      setSayContent(say, preview);
      bubble.appendChild(say);

      const actions = document.createElement("div");
      actions.className = "comic-bubble-actions";

      if (preview.truncated && !panel.thinking) {
        const btnAll = document.createElement("button");
        btnAll.type = "button";
        btnAll.className = "comic-btn";
        btnAll.dataset.readAll = panel.seat;
        btnAll.textContent = "Read all";
        btnAll.onclick = (ev) => {
          ev.stopPropagation();
          openReader(panelIdx, article);
        };
        actions.appendChild(btnAll);
      }

      if (panel.needsSummariseButton) {
        const btnSum = document.createElement("button");
        btnSum.type = "button";
        btnSum.className = "comic-btn";
        btnSum.dataset.comicSummarise = "1";
        btnSum.textContent = "Summarise";
        btnSum.disabled = ctx.isBusy();
        btnSum.onclick = (ev) => {
          ev.stopPropagation();
          ctx.triggerSummarise();
        };
        actions.appendChild(btnSum);
      }

      if (
        panel.kind === "error" &&
        FIXED_AI_ORDER.includes(panel.seat) &&
        ctx.hasModelOverride(panel.seat)
      ) {
        const btnAuto = document.createElement("button");
        btnAuto.type = "button";
        btnAuto.className = "comic-btn secondary";
        btnAuto.dataset.comicBackAuto = panel.seat;
        btnAuto.textContent = "Back to Auto";
        btnAuto.onclick = (ev) => {
          ev.stopPropagation();
          ctx.resetToAuto(panel.seat);
        };
        actions.appendChild(btnAuto);
      }

      if (
        panel.fullText &&
        !panel.thinking &&
        panel.kind !== "stopped" &&
        panel.kind !== "welcome" &&
        panel.kind !== "host_prompt"
      ) {
        const btnPlay = document.createElement("button");
        btnPlay.type = "button";
        btnPlay.className = "comic-btn secondary";
        btnPlay.dataset.comicPlay = panel.seat;
        btnPlay.setAttribute("aria-label", `Play ${panel.title} answer aloud`);
        btnPlay.textContent = "▶ Play";
        btnPlay.onclick = (ev) => {
          ev.stopPropagation();
          ctx.speakText(panel.fullText, { manual: true });
        };
        actions.appendChild(btnPlay);
      }

      if (actions.childElementCount > 0) {
        bubble.appendChild(actions);
      }

      body.appendChild(bubble);
      article.appendChild(body);

      const activate = () => {
        if (!panel.thinking) openReader(panelIdx, article);
      };
      article.onclick = activate;
      article.onkeydown = (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          activate();
        }
      };

      return { article, say, actions };
    }

    function applyBigGridClass(grid, bigAgent) {
      grid.classList.remove("big-claude", "big-gemini", "big-gpt");
      if (bigAgent) grid.classList.add(`big-${bigAgent}`);
      state.activeBigAgent = bigAgent;
    }

    function renderComicPage({ forceRebuild = false } = {}) {
      const grid = $("comicGrid");
      if (!grid) return;
      const appState = ctx.getState();
      const proj = appState && appState.project;
      if (proj && proj.id !== state.lastRenderedProjectId) {
        state.lastRenderedProjectId = proj.id;
        state.pinnedToLatest = true;
        state.readerOpen = false;
        closeReader({ restoreFocus: false });
      }

      const round = getCurrentRound();
      const panels = buildRoundPanels(round, proj ? proj.brief : "");
      const bigAgent = round.isLive ? determineBigAgent(state.liveTurn) : null;

      renderNowBar();
      renderRoundHeader(round);
      syncComposerTarget();
      syncMoreMenuState();

      // Compute structural signature so streaming deltas NEVER rebuild DOM and jump!
      const sig = JSON.stringify({
        pid: proj ? proj.id : null,
        rIdx: state.roundIndex,
        total: state.rounds.length,
        seats: panels.map((p) => [p.seat, p.kind, p.solo, p.isFake, p.streaming, p.thinking, p.needsSummariseButton]),
        big: bigAgent,
      });

      if (!forceRebuild && sig === state.lastRenderedSignature) {
        // In-place text update only — zero layout jump!
        panels.forEach((panel) => {
          const refs = state.panelNodesBySeat[panel.seat];
          if (!refs) return;
          const prev = panel.thinking
            ? { preview: panel.fullText, lead: panel.fullText, rest: "", truncated: false }
            : makeShortPreview(panel.fullText, 160);
          setSayContent(refs.say, prev);
        });
        if (state.readerOpen) renderReaderContent(panels);
        return;
      }

      state.lastRenderedSignature = sig;
      state.panelNodesBySeat = {};
      applyBigGridClass(grid, bigAgent);

      const frag = document.createDocumentFragment();
      panels.forEach((panel, idx) => {
        const isBig = Boolean(bigAgent && panel.seat === bigAgent);
        const refs = createPanelNode(panel, idx, isBig);
        state.panelNodesBySeat[panel.seat] = refs;
        frag.appendChild(refs.article);
      });
      grid.replaceChildren(frag);

      if (state.readerOpen) {
        renderReaderContent(panels);
      }
    }

    // -------------------------------------------------------------------------
    // One at a time Reader (Rule 6)
    // -------------------------------------------------------------------------
    function renderReaderContent(panels) {
      const reader = $("comicReader");
      const frame = $("comicReaderFrame");
      const others = $("comicReaderOthers");
      const speaker = $("comicReaderSpeaker");
      const bodyEl = $("comicReaderBody");
      const navEl = $("comicReaderNav");
      const progEl = $("comicReaderProgress");
      if (!reader || !frame || !panels.length) return;

      if (state.readerSeatIndex < 0) state.readerSeatIndex = 0;
      if (state.readerSeatIndex >= panels.length) state.readerSeatIndex = panels.length - 1;
      const panel = panels[state.readerSeatIndex];

      frame.dataset.seat = panel.seat;

      // Top-left: clickable mini seats for the other panels in this round
      others.replaceChildren();
      panels.forEach((p, idx) => {
        if (idx === state.readerSeatIndex) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "comic-mini-seat";
        btn.setAttribute("aria-label", `Jump to ${p.title}`);
        const im = document.createElement("img");
        im.src = p.seat === "host" ? HOST_IMG_SRC : ORB_SRC[p.seat];
        im.alt = "";
        btn.appendChild(im);
        const lbl = document.createElement("span");
        lbl.textContent = p.title;
        btn.appendChild(lbl);
        btn.onclick = () => {
          state.readerSeatIndex = idx;
          renderReaderContent(panels);
        };
        others.appendChild(btn);
      });

      // Top-right: speaker orb + concentric rings + name/model tag
      speaker.replaceChildren();
      speaker.appendChild(createRingsSvg("comic-reader-rings"));
      speaker.appendChild(buildNameTag(panel));
      const orb = document.createElement("img");
      orb.className = "comic-reader-orb";
      orb.src = panel.seat === "host" ? HOST_IMG_SRC : (ctx.shouldUseStill() ? ORB_SRC[panel.seat] : ORB_ANIM[panel.seat]);
      orb.alt = "";
      speaker.appendChild(orb);

      // Full safe formatted answer scrolling inside the cream bubble
      bodyEl.replaceChildren();
      ctx.renderSafeBody(bodyEl, panel.fullText, false);
      bodyEl.scrollTop = 0;

      // Bottom buttons: Play, Back, Next, Close
      navEl.replaceChildren();

      if (panel.fullText && !panel.thinking) {
        const btnPlay = document.createElement("button");
        btnPlay.type = "button";
        btnPlay.className = "comic-btn";
        btnPlay.id = "btnReaderPlay";
        btnPlay.textContent = "▶ Play";
        btnPlay.onclick = () => ctx.speakText(panel.fullText, { manual: true });
        navEl.appendChild(btnPlay);
      }

      const btnBack = document.createElement("button");
      btnBack.type = "button";
      btnBack.className = "comic-btn secondary";
      btnBack.id = "btnReaderBack";
      btnBack.textContent = "Back";
      btnBack.disabled = state.readerSeatIndex <= 0;
      btnBack.onclick = () => stepReader(-1);
      navEl.appendChild(btnBack);

      const btnNext = document.createElement("button");
      btnNext.type = "button";
      btnNext.className = "comic-btn";
      btnNext.id = "btnReaderNext";
      btnNext.textContent =
        state.readerSeatIndex < panels.length - 1
          ? `Next: ${panels[state.readerSeatIndex + 1].title}`
          : "Next";
      btnNext.disabled = state.readerSeatIndex >= panels.length - 1;
      btnNext.onclick = () => stepReader(1);
      navEl.appendChild(btnNext);

      const btnClose = document.createElement("button");
      btnClose.type = "button";
      btnClose.className = "comic-btn dark-pill";
      btnClose.id = "btnReaderClose";
      btnClose.textContent = "Close";
      btnClose.onclick = () => closeReader({ restoreFocus: true });
      navEl.appendChild(btnClose);

      // Progress indicator ("3 of 4" + colored pills)
      progEl.replaceChildren();
      panels.forEach((p, idx) => {
        const dot = document.createElement("span");
        dot.className = "comic-progress-dot" + (idx === state.readerSeatIndex ? " active" : "");
        dot.dataset.seat = p.seat;
        dot.setAttribute("aria-hidden", "true");
        progEl.appendChild(dot);
      });
      const label = document.createElement("span");
      label.id = "comicReaderCount";
      label.textContent = `${state.readerSeatIndex + 1} of ${panels.length}`;
      progEl.appendChild(label);
    }

    function openReader(panelIdx, triggerEl) {
      const round = getCurrentRound();
      const proj = ctx.getState()?.project;
      const panels = buildRoundPanels(round, proj ? proj.brief : "");
      if (!panels.length) return;
      state.returnFocusEl = triggerEl || document.activeElement;
      state.readerSeatIndex = Math.max(0, Math.min(panels.length - 1, panelIdx));
      state.returnFocusSeat = panels[state.readerSeatIndex]?.seat || null;
      state.readerOpen = true;
      setMoreOpen(false);
      const reader = $("comicReader");
      if (reader) {
        reader.classList.add("open");
        reader.setAttribute("aria-hidden", "false");
      }
      renderReaderContent(panels);
      const closeBtn = $("btnReaderClose");
      if (closeBtn) closeBtn.focus();
    }

    function closeReader({ restoreFocus = true } = {}) {
      if (!state.readerOpen) return;
      state.readerOpen = false;
      const reader = $("comicReader");
      if (reader) {
        reader.classList.remove("open");
        reader.setAttribute("aria-hidden", "true");
      }
      if (restoreFocus) {
        let target = state.returnFocusEl;
        if (!target || !document.body.contains(target)) {
          target =
            (state.returnFocusSeat && state.panelNodesBySeat[state.returnFocusSeat]?.article) ||
            (state.returnFocusSeat && document.querySelector(`#comicGrid .comic-panel[data-seat="${state.returnFocusSeat}"]`)) ||
            null;
        }
        if (target && typeof target.focus === "function") {
          target.focus();
        }
      }
      state.returnFocusEl = null;
      state.returnFocusSeat = null;
    }

    function stepReader(delta) {
      if (!state.readerOpen) return;
      const round = getCurrentRound();
      const proj = ctx.getState()?.project;
      const panels = buildRoundPanels(round, proj ? proj.brief : "");
      const next = state.readerSeatIndex + delta;
      if (next >= 0 && next < panels.length) {
        state.readerSeatIndex = next;
        renderReaderContent(panels);
      }
    }

    function turnPage(delta) {
      state.rounds = currentRounds();
      const next = state.roundIndex + delta;
      if (next < 0 || next >= state.rounds.length) return;
      state.roundIndex = next;
      state.pinnedToLatest = state.roundIndex === state.rounds.length - 1;
      closeReader({ restoreFocus: false });
      renderComicPage({ forceRebuild: true });
    }

    // -------------------------------------------------------------------------
    // Composer target button & More menu (Rule 10)
    // -------------------------------------------------------------------------
    function syncComposerTarget() {
      const btn = $("comicTargetBtn");
      if (!btn) return;
      const target = ctx.getTarget();
      const img = btn.querySelector("img");
      const span = btn.querySelector("span");
      if (img) img.src = ORB_SRC[target] || ORB_SRC.all;
      if (span) span.textContent = target === "all" ? "All" : target === "note" ? "Note" : SEAT_NAMES[target] || target;
      btn.setAttribute("aria-label", `Target: ${span ? span.textContent : target}. Click to switch.`);
      const moreSel = $("comicMoreTarget");
      if (moreSel && moreSel.value !== target) moreSel.value = target;
    }

    function setMoreOpen(flag) {
      state.moreOpen = Boolean(flag);
      const panel = $("comicMorePanel");
      const btn = $("btnComicMore");
      if (panel) {
        panel.classList.toggle("open", state.moreOpen);
        panel.setAttribute("aria-hidden", String(!state.moreOpen));
      }
      if (btn) btn.setAttribute("aria-expanded", String(state.moreOpen));
      if (state.moreOpen) syncMoreMenuState();
    }

    function syncMoreMenuState() {
      const chkTools = $("chkUseTools");
      const moreTools = $("comicMoreUseTools");
      if (chkTools && moreTools) moreTools.checked = chkTools.checked;
      const btnPlan = $("btnPlan");
      const morePlan = $("comicMorePlan");
      if (btnPlan && morePlan) morePlan.disabled = btnPlan.disabled;
      const btnFix = $("btnFix");
      const moreFix = $("comicMoreFix");
      if (btnFix && moreFix) moreFix.disabled = btnFix.disabled;
      const btnSum = $("btnSummarise");
      const moreSum = $("comicMoreSummarise");
      if (btnSum && moreSum) moreSum.disabled = btnSum.disabled;
      const moreCalm = $("comicMoreCalm");
      if (moreCalm) moreCalm.textContent = ctx.isCalm() ? "Wake up" : "Calm mode";
    }

    // -------------------------------------------------------------------------
    // Live streaming hooks (called from app.js regardless of Comic/List mode!)
    // -------------------------------------------------------------------------
    function startLiveTurn(target) {
      state.liveTurn = createEmptyLiveTurn();
      state.liveTurn.active = true;
      state.liveTurn.target = target;
      state.pinnedToLatest = true;
      closeReader({ restoreFocus: false });
      renderComicPage({ forceRebuild: true });
    }

    function onLiveEvent(ev) {
      if (!ev || typeof ev !== "object") return;
      const lt = state.liveTurn;
      if (!lt.active && ev.type !== "done") {
        lt.active = true;
      }

      if (ev.type === "user_message" && ev.message) {
        lt.userMessage = ev.message;
        state.pinnedToLatest = true;
        renderComicPage({ forceRebuild: true });
      } else if (ev.type === "thinking" && Array.isArray(ev.agents)) {
        lt.agents = ev.agents.slice();
        for (const ag of ev.agents) lt.thinking.add(ag);
        renderComicPage({ forceRebuild: true });
      } else if (ev.type === "agent_delta" && ev.agent && ev.delta) {
        const ag = ev.agent;
        lt.thinking.delete(ag);
        if (!lt.streamQueue.includes(ag) && !lt.done.has(ag)) {
          lt.streamQueue.push(ag);
        }
        lt.textByAgent[ag] = (lt.textByAgent[ag] || "") + ev.delta;
        renderComicPage({ forceRebuild: false });
      } else if (ev.type === "agent_stopped" && ev.agent) {
        const ag = ev.agent;
        lt.thinking.delete(ag);
        lt.done.add(ag);
        lt.stopped.add(ag);
        lt.streamQueue = lt.streamQueue.filter((x) => x !== ag);
        renderComicPage({ forceRebuild: true });
      } else if (ev.type === "agent_reply" && ev.agent) {
        const ag = ev.agent;
        lt.thinking.delete(ag);
        lt.done.add(ag);
        lt.streamQueue = lt.streamQueue.filter((x) => x !== ag);
        if (ev.ok && ev.message) {
          lt.replyByAgent[ag] = ev.message;
        } else if (ev.message) {
          lt.errorByAgent[ag] = ev.message;
        }
        renderComicPage({ forceRebuild: true });
      } else if (ev.type === "thinking_speaker") {
        lt.speakerThinking = true;
        renderComicPage({ forceRebuild: true });
      } else if (ev.type === "speaker_summary") {
        lt.speakerThinking = false;
        if (ev.ok && ev.message) lt.speakerSummary = ev.message;
        else if (ev.message) lt.speakerError = ev.message;
        renderComicPage({ forceRebuild: true });
      } else if (ev.type === "done") {
        state.liveTurn = createEmptyLiveTurn();
        renderComicPage({ forceRebuild: true });
      }
    }

    function finishLiveTurn() {
      state.liveTurn = createEmptyLiveTurn();
      renderComicPage({ forceRebuild: true });
    }

    function handleKeydown(ev) {
      if (!ctx.isComicMode()) return false;
      if (ev.key === "Escape") {
        if (state.moreOpen) {
          setMoreOpen(false);
          return true;
        }
        if (state.readerOpen) {
          // Rule 6: First Esc stops voice if speaking; otherwise closes One at a time & restores focus!
          if (ctx.isVoiceSpeaking()) {
            ctx.stopSpeaking();
          } else {
            closeReader({ restoreFocus: true });
          }
          return true;
        }
        return false;
      }

      const tag = (ev.target && ev.target.tagName) || "";
      const editable = Boolean(ev.target && ev.target.isContentEditable);
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || editable) {
        return false;
      }

      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        if (state.readerOpen) stepReader(-1);
        else turnPage(-1);
        return true;
      }
      if (ev.key === "ArrowRight") {
        ev.preventDefault();
        if (state.readerOpen) stepReader(1);
        else turnPage(1);
        return true;
      }
      return false;
    }

    // Bind static comic buttons once
    function bindControls() {
      const btnPrev = $("btnComicEarlier");
      const btnNext = $("btnComicLater");
      if (btnPrev) btnPrev.onclick = () => turnPage(-1);
      if (btnNext) btnNext.onclick = () => turnPage(1);

      const btnMore = $("btnComicMore");
      if (btnMore) btnMore.onclick = () => setMoreOpen(!state.moreOpen);
      const btnCloseMore = $("btnCloseComicMore");
      if (btnCloseMore) btnCloseMore.onclick = () => setMoreOpen(false);

      const targetBtn = $("comicTargetBtn");
      if (targetBtn) {
        targetBtn.onclick = () => {
          const cycle = ["all", "gpt", "claude", "gemini", "note"];
          const cur = ctx.getTarget();
          const next = cycle[(cycle.indexOf(cur) + 1) % cycle.length];
          ctx.pickTarget(next);
          syncComposerTarget();
        };
      }

      const moreActions = [
        ["comicMoreEnergy", () => { setMoreOpen(false); ctx.toggleEnergy(); }],
        ["comicMoreSound", () => { setMoreOpen(false); ctx.toggleSound(); }],
        ["comicMoreControl", () => { setMoreOpen(false); ctx.toggleControl(); }],
        ["comicMoreCalm", () => { ctx.toggleCalm(); syncMoreMenuState(); }],
        ["comicMorePlan", () => { setMoreOpen(false); ctx.triggerPlan(); }],
        ["comicMoreFix", () => { setMoreOpen(false); ctx.triggerFix(); }],
        ["comicMoreSummarise", () => { setMoreOpen(false); ctx.triggerSummarise(); }],
        ["comicMoreSwapHost", () => { ctx.swapHost(); }],
      ];
      for (const [id, fn] of moreActions) {
        const b = $(id);
        if (b) b.onclick = fn;
      }

      const moreTools = $("comicMoreUseTools");
      if (moreTools) {
        moreTools.onchange = () => {
          const chk = $("chkUseTools");
          if (chk) chk.checked = moreTools.checked;
        };
      }

      const moreTarget = $("comicMoreTarget");
      if (moreTarget) {
        moreTarget.onchange = () => {
          ctx.pickTarget(moreTarget.value);
          syncComposerTarget();
        };
      }

      const btnStopVoice = $("btnComicStopSpeaking");
      if (btnStopVoice) btnStopVoice.onclick = () => ctx.stopSpeaking();
    }

    function syncVoiceSpeaking(isSpeaking) {
      const bar = $("comicStopVoiceBar");
      if (bar) bar.classList.toggle("active", Boolean(isSpeaking));
    }

    return {
      bindControls,
      render: (opts) => renderComicPage(opts),
      startLiveTurn,
      onLiveEvent,
      finishLiveTurn,
      openReader,
      closeReader,
      turnPage,
      setMoreOpen,
      syncComposerTarget,
      syncMoreMenuState,
      syncVoiceSpeaking,
      handleKeydown,
      getDebugState: () => ({
        roundIndex: state.roundIndex,
        totalRounds: state.rounds.length,
        readerOpen: state.readerOpen,
        readerSeatIndex: state.readerSeatIndex,
        bigAgent: determineBigAgent(state.liveTurn),
        liveActive: state.liveTurn.active,
      }),
    };
  }

  return {
    FIXED_AI_ORDER,
    makeShortPreview,
    groupMessagesIntoRounds,
    determineBigAgent,
    buildRoundPanels,
    createEmptyLiveTurn,
    createComicController,
  };
});
