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
    get all() { return document.body.classList.contains("comic-theme-punk") ?
      "/static/look/orb_team_punk.webp" : "/static/look/orb_team_alien.webp"; },
    get note() { return this.all; },
  };
  const ORB_ANIM = {
    claude: "/static/look/orb_claude.webp",
    gemini: "/static/look/orb_gemini.webp",
    gpt: "/static/look/orb_gpt.webp",
    get all() { return document.body.classList.contains("comic-theme-punk") ?
      "/static/look/orb_team_punk.webp" : "/static/look/orb_team_alien.webp"; },
    get note() { return this.all; },
  };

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
        .replace(/^\s{0,3}#{1,6}\s+(.+?)\s*$/, (_, h) => /[.!?:]$/.test(h) ? h : h + ":")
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

  function sentenceEnds(text, limit = 2) {
    const ends = [];
    for (const m of text.matchAll(/[.!?]+(?=\s|$)/g)) {
      const end = m.index + m[0].length;
      if (/(?:^|\s)(?:e\.g|i\.e|\d+)\.$/i.test(text.slice(0, end))) continue;
      ends.push(end);
      if (ends.length === limit) break;
    }
    return ends;
  }

  /**
   * Rule 5: Short first — 1 to 2 sentences, 160 chars at most, cut cleanly at sentence or word end,
   * without code blocks or tables, and with zero extra AI calls.
   */
  const caution = /\b(?:emergency (?:help|care|services|treatment)|urgent (?:care|help|medical attention)|(?:seek|get) medical (?:help|care|attention|advice)|(?:go|get|head|rush) to (?:the |a |an )?(?:er|a&e|emergency room|hospital)|(?:call|see|visit|contact|ask) (?:a |your |the )?(?:doctor|physician|gp|pharmacist|dentist|vet|nurse)|call (?:911|112|999)|(?:stop|do not|don['’]t|never) (?:taking|take) (?:the |this |that |your |any )?(?:pills?|meds?|medications?|medicines?|tablets?|capsules?|drugs?|supplements?)|(?:do not|don['’]t|never) (?:eat|drink|swallow|ingest)|danger(?:ous)?|live wires?|electric shock|(?:los(?:e|ing|s)|lost|erase|delete|wipe|destroy)\b[^.!?\n]{0,55}\b(?:money|funds|savings|data|files?|folder)|(?:money|data|file) loss)\b/i;
  function warningLines(raw) {
    return String(raw || "").split(/(?<=[.!?])\s+|\n+/).map(s => s.trim())
      .filter(s => /\bNOT\s+SAFE\b/.test(s) ||
        (!s.startsWith("#") && !/:[* ]*$/.test(s) && caution.test(s)));
  }
  const hasWarning = text => warningLines(text).length > 0;

  function includeWarnings(short, raw) {
    if (!hasWarning(raw)) return short;
    const {text} = stripCodeAndTables(raw);
    const missing = [...new Set(warningLines(raw).map(line => stripCodeAndTables(line).text))]
      .filter(line => line && text.includes(line) && !short.preview.includes(line));
    let fenced = false;
    const hidden = missing.length > 2 || raw.split(/\r?\n/).some(line => {
      if (line.trimStart().startsWith("\x60\x60\x60")) fenced = !fenced;
      return hasWarning(line) && (fenced || !stripCodeAndTables(line).text);
    });
    if (!missing.length && !hidden) return short;
    const lead = short.preview.startsWith("NOT SAFE.") ? "NOT SAFE." : "";
    const rest = [...missing.slice(0, 2), short.preview.slice(lead.length).trim()].filter(Boolean).join(" ");
    return {...short, lead, rest, preview: (lead + " " + rest).trim(), truncated: true, hidden};
  }

  function skipSearchIntro(raw) {
    const text = String(raw || "").trim();
    const label = text.match(/^(?:Unverified|News date not confirmed)\.\s+/)?.[0] || "";
    const intro = text.slice(label.length).match(/^(?:web search (?:worked|is available)|i (?:have (?:live )?web (?:search|access)|can (?:now )?search)|i(?:['’]ll| will) (?:check|look|search))[^!?\n]*?(?:\.{1,3}|[!?…])(?:\s+|$)/i);
    return intro && !hasWarning(intro[0]) ? label + text.slice(label.length + intro[0].length).trim() || text : text;
  }

  function makeShortPreview(rawText, maxChars = 160) {
    const answer = skipSearchIntro(rawText);
    const result = includeWarnings(shortText(answer, maxChars), answer);
    if (answer !== rawText) result.truncated = true;
    return result;
  }

  function shortText(rawText, maxChars) {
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

    const labels = text.match(/^(?:(?:Not fully confirmed|Partially verified|Unverified|News date not confirmed)[.:]\s+)+/i)?.[0] || "";
    const [first, second] = sentenceEnds(text.slice(labels.length)).map(end => end && end + labels.length);
    let end = second || text.length;
    if (end > maxChars && first <= maxChars) end = first;
    let preview = text.slice(0, end);
    if (preview.length > maxChars) {
      const slice = text.slice(0, maxChars - 1);
      const space = slice.lastIndexOf(" ");
      preview = (space > 0 ? slice.slice(0, space) : slice).trimEnd() + "…";
    }
    const cut = preview !== text;
    const lead = first <= preview.length && first <= 120 ? preview.slice(0, first) : "";
    const rest = preview.slice(lead.length).trim();
    return {
      preview,
      lead,
      rest,
      truncated: Boolean(cut || removedBlock),
      isCodeOnly: false,
    };
  }

  function hostPreview(summary, verdict = "") {
    const {text, removedBlock} = stripCodeAndTables(skipSearchIntro(summary));
    const legacy = text.match(/\bwhat you need to do\b\s*:?\s*(.+)$/i);
    // A restored warning is a verdict (uppercase NOT SAFE only), not ordinary prose like "not safe".
    const warning = /\bNOT\s+SAFE\b/;
    const unsafe = warning.test(summary);
    const talk = (legacy?.[1] || text).replace(/^NOT SAFE\.\s*/, "");
    const ends = sentenceEnds(talk, Infinity);
    if (ends.at(-1) !== talk.length) ends.push(talk.length);
    const sentences = ends.map((end, i) => talk.slice(ends[i-1] || 0, end).trim());
    if (text.length <= 220 && /gave (sources|none)\./.test(text) && !legacy && !verdict && !unsafe) {
      return {preview:text, lead:"", rest:text, truncated:removedBlock};
    }
    const last = sentences.pop();
    const intro = sentences.slice(0, 2).join(" ");
    function fit(prefix) {
      const budget = 220 - prefix.length;
      const space = budget - last.length - 1;
      const start = intro && space > 12 ? makeShortPreview(intro, space).preview : "";
      const action = last.length > budget ? makeShortPreview(last, budget).preview : last;
      return (prefix + (start ? start + " " : "") + action).trim();
    }
    let prefix = verdict ? verdict + ". " : "";
    let preview = fit(prefix);
    if (unsafe && !warning.test(preview)) {
      prefix += "NOT SAFE. ";
      preview = fit(prefix);
    }
    const lead = prefix.trim() || preview.slice(0, sentenceEnds(preview)[0] || 0);
    return includeWarnings({preview, lead, rest:preview.slice(lead.length).trim(), truncated:removedBlock || !!legacy ||
      preview !== prefix + text}, summary);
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
      replies: [],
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
    const byQuestion = new Map();

    for (const m of list) {
      if (!m || typeof m !== "object") continue;
      if (m.sender === "zilla") {
        current = makeBlankRound(rounds.length, m);
        rounds.push(current);
        byQuestion.set(m.id, current);
        continue;
      }
      if (!current) {
        current = makeBlankRound(rounds.length, null);
        rounds.push(current);
      }
      const round = byQuestion.get(m.question_id) || current;
      if (m.kind === "speaker_summary") {
        round.speakerSummary = m;
      } else if (m.kind === "speaker_error") {
        round.speakerError = m;
      } else if (m.kind === "gate_verdict") {
        round.gateVerdict = m;
      } else if (m.kind === "error") {
        const failedAg = m.error_agent || (FIXED_AI_ORDER.includes(m.sender) ? m.sender : detectErrorAgent(m.content));
        if (failedAg && FIXED_AI_ORDER.includes(failedAg)) {
          round.errors[failedAg] = m;
          round.replies.push({ ...m, sender: failedAg });
        } else {
          round.notices.push(m);
        }
      } else if (m.kind === "notice") {
        round.notices.push(m);
      } else if (FIXED_AI_ORDER.includes(m.sender)) {
        round.agents[m.sender] = m;
        round.replies.push(m);
      }
    }

    // Merge active liveTurn into the newest round cleanly (never mutating `messages`)
    if (liveTurn && liveTurn.active) {
      let targetRound = null;
      if (liveTurn.userMessage) {
        const last = byQuestion.get(liveTurn.userMessage.id);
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
        let reply;
        if (liveTurn.replyByAgent[ag]) {
          reply = targetRound.agents[ag] = liveTurn.replyByAgent[ag];
        } else if (liveTurn.errorByAgent[ag]) {
          reply = targetRound.errors[ag] = liveTurn.errorByAgent[ag];
        } else if (liveTurn.stopped.has(ag)) {
          targetRound.stopped[ag] = true;
          reply = { kind: "stopped", content: "Stopped — partial answer was not saved." };
        } else if (typeof liveTurn.textByAgent[ag] === "string" && liveTurn.textByAgent[ag].length > 0) {
          reply = targetRound.agents[ag] = {
            id: `live-${ag}`,
            sender: ag,
            kind: "chat",
            content: liveTurn.textByAgent[ag],
            model: "",
            strength: "",
            streaming: true,
          };
        } else if (liveTurn.thinking.has(ag)) {
          reply = targetRound.agents[ag] = {
            id: `think-${ag}`,
            sender: ag,
            kind: "thinking",
            content: liveTurn.searching?.has(ag) ? "Searching the web..." : liveTurn.web ? liveTurn.stage : `${SEAT_NAMES[ag]} is thinking…`,
            model: "",
            strength: "",
            thinking: true,
          };
        }
        if (reply && !targetRound.replies.some(m => m.id != null && m.id === reply.id)) {
          targetRound.replies.push({ ...reply, sender: ag });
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
  const PHASE = { plan: "Plan", review_plan: "Check", review_build: "Check", check: "Check", build: "Build", fix: "Fix" };

  function cleanChatText(kind, rawText, streaming) {
    const text = String(rawText || "");
    if ((kind === "chat" || streaming) && typeof window !== "undefined" &&
        window.SplitDeckFormat && typeof window.SplitDeckFormat.stripMissingPrefix === "function") {
      return window.SplitDeckFormat.stripMissingPrefix(text);
    }
    return text;
  }

  // A stopped answer is not saved, so the page itself has to say who was asked.
  function unanswered(user, working) {
    const names = String(user.audience || "").split(",").filter(a => SEAT_NAMES[a]).map(a => SEAT_NAMES[a]);
    if (!names.length) return "No answer yet.";
    const who = names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0];
    return working ? who + (names.length > 1 ? " are" : " is") + " still working."
      : who + " did not answer this one. It was stopped or interrupted.";
  }

  const isFresh = question => !question || question.kind === "brief";
  // The first page of a new project: name of the button, who gets it, what stands in the message box. Without a name it opens live mode.
  const HELLO = [
    ["Ask all three", "all", "What should I do first?"],
    ["Find the weak spots", "all", "Find the weak spots in this idea: "],
    ["Talk out loud", "", ""],
  ];

  // A page with one avatar and one sentence.
  function coverPanel(seat, text) {
    return { seat, order: 0, solo: true, title: SEAT_NAMES[seat], kind: "welcome", messageId: null, fullText: text,
      model: "", strength: "", details: "", streaming: false, thinking: false };
  }

  function buildRoundPanels(round, projectBrief, working = false) {
    const seats = FIXED_AI_ORDER.filter(ag => round.replies.some(m => m.sender === ag));
    const summary = round.speakerSummary;
    const gate = round.gateVerdict?.content?.replace(/^MERGE GATE:\s*/i, "") || "";
    const notices = round.notices.map(m => m.content).filter(Boolean);
    const refused = round.replies.some(m => m.kind === "chat" && !m.streaming &&
      /(?:can(?:not|['’]t)|couldn['’]t|don['’]t|do not|no|without|unable to|lack)\b[^.!?\n]{0,70}\b(?:web|internet|brows(?:e|ing)|live (?:search|access|news|updates))\b|\b(?:web|internet|browsing)[^.!?\n]{0,30}\b(?:unavailable|disabled|not available)/i.test(m.content));
    const retryQuestion = refused && round.userMessage?.content;
    const solo = !retryQuestion && seats.length === 1 && !summary && !round.speakerThinking &&
      !round.speakerError && !gate && !notices.length;
    const panels = seats.map(seat => {
      const entries = round.replies.flatMap((msg, order) => {
        if (msg.sender !== seat) return [];
        const phase = PHASE[msg.kind];
        const kind = msg.kind || "chat";
        return [{
          seat, order, solo,
          messageId: typeof msg.id === "number" ? msg.id : null,
          title: phase ? SEAT_NAMES[seat] + " · " + phase : SEAT_NAMES[seat],
          kind,
          sources: msg.sources, fileLabel: msg.file_label, requestedFile: msg.requested_file, details: msg.details,
          fullText: cleanChatText(kind, msg.content, Boolean(msg.streaming)),
          autoInfo: msg.auto_info,
          model: msg.model || "",
          strength: msg.strength || "",
          firstWordMs: msg.first_word_ms,
          totalMs: msg.total_ms,
          isFake: msg.model?.toUpperCase() === "FAKE GPT" || String(msg.content).includes("[FAKE GPT]"),
          streaming: Boolean(msg.streaming),
          thinking: Boolean(msg.thinking),
        }];
      });
      return { ...entries.at(-1), entries };
    });
    if (solo) return panels;
    // Only one AI was asked and nothing came: show that AI, not the host.
    const only = String(round.userMessage?.audience || "").split(",");
    if (!panels.length && only.length === 1 && SEAT_NAMES[only[0]] && !summary && !gate && !notices.length && !round.speakerError) {
      return [coverPanel(only[0], unanswered(round.userMessage, working))];
    }

    const done = panels.filter(p => !p.thinking && !p.streaming && !["error","stopped"].includes(p.kind)).length;
    const parts = [];
    const verdict = gate.match(/^(?:NOT SAFE|SAFE(?: TO MERGE)?)\b/i)?.[0];
    if (gate) parts.push(verdict ? verdict + "." : gate);
    if (summary) {
      if (verdict && summary.content.startsWith(verdict + ".")) parts.pop();
      parts.push(summary.content);
    }
    if (round.speakerThinking) parts.push("Writing the summary…");
    if (round.speakerError) parts.push(round.speakerError.content || "Speaker summary failed.");
    parts.push(...notices);
    if (verdict) {
      const detail = gate.slice(verdict.length).replace(/^[.\s:\u2014-]+/, "");
      if (detail) parts.push(detail);
    }
    let kind = gate ? "gate_verdict" : summary ? "speaker_summary" : round.speakerError ? "error" : "notice";
    if (!parts.length && seats.length) {
      kind = "host_prompt";
      parts.push(panels.some(p => p.streaming || p.thinking) ? "Waiting for everyone to finish."
        : done === 3 ? "All three answered." : done === seats.length ? "All answers are in."
        : "Some answers are missing.");
    } else if (!parts.length) {
      kind = "welcome";
      const user = round.userMessage;
      const note = user?.kind === "note" || user?.target === "note" || /^@note\b/i.test(user?.content || "");
      const fresh = isFresh(user);
      if (fresh) kind = "hello";
      parts.push(note ? "Note saved." : fresh ? "Hi. What are we working on?" : unanswered(user, working));
    }
    panels.push({
      seat: "host", title: summary ? "Host summary" : "Host", kind,
      messageId: typeof summary?.id === "number" ? summary.id : null,
      retryQuestion, retryTarget: seats.length === 1 ? seats[0] : seats.length === 2 ? "both" : "all",
      summary: summary?.content, verdict, details: round.speakerError?.details,
      fullText: parts.join("\n\n"), model: summary?.model || "", strength: summary?.strength || "",
      solo: !seats.length,
      thinking: Boolean(round.speakerThinking && parts.length === 1),
      needsSummariseButton: !summary && !round.speakerThinking && done > 0 && seats.length >= 2,
    });
    return panels;
  }

  function readerEntries(panels) {
    const entries = panels.flatMap(p => p.entries || [p]);
    if (entries.length > panels.length || entries.some(p => PHASE[p.kind])) {
      entries.sort((a,b) => (a.order ?? Infinity) - (b.order ?? Infinity));
    }
    return entries;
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
  // Adapt the Alien mockup's panel(), burst() and bubble() to measured DOM
  // bounds. Only the artwork is clipped. Text and controls stay in normal flow.
  function svgNode(tag, attrs = {}) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    return node;
  }

  function drawPanel(article) {
    const w = article.clientWidth, h = article.clientHeight;
    if (!w || !h) return;
    const seat = article.dataset.seat;
    const phone = matchMedia("(max-width:720px)").matches;
    const pair = article.parentElement.classList.contains("paired") &&
      getComputedStyle(article.parentElement).gridTemplateColumns.split(" ").length === 2;
    const left = pair && seat === "claude", right = pair && seat === "gemini";
    const dx = left || right ? 18 : 0;
    const tilt = phone ? 7 : 15;
    const top = article.previousElementSibling && !right ? tilt : 0;
    const bottom = article.nextElementSibling || left ? tilt : 0;
    const points = [
      [right ? dx : 2, top],
      [left ? w+dx : w-2, -top],
      [left ? w-dx : w-2, h-(left ? 0 : bottom)],
      [right ? -dx : 2, h+(right ? 0 : bottom)],
    ].map(p => p.join(",")).join(" ");
    const punk = document.body.classList.contains("comic-theme-punk");
    const signature = [w,h,points,punk,phone,article.classList.contains("is-big")].join("/");
    if (article.dataset.paint === signature) return;
    article.dataset.paint = signature;
    const svg = svgNode("svg", {class:"comic-art", "aria-hidden":true});
    const id = "comic-cut-" + seat;
    const group = svgNode("g", {[punk ? "clip-path" : "mask"]:"url(#" + id + ")"});
    if (punk) {
      const clip = svgNode("clipPath", {id});
      clip.append(svgNode("polygon", {points}));
      svg.append(clip);
    } else {
      const bounds = {x:-64,y:-64,width:w+128,height:h+128};
      const filter = svgNode("filter", {id:id+"-edge",filterUnits:"userSpaceOnUse",...bounds});
      filter.append(
        svgNode("feTurbulence", {baseFrequency:".012",numOctaves:2,result:"noise"}),
        svgNode("feDisplacementMap", {in:"SourceGraphic",in2:"noise",scale:46,
          xChannelSelector:"R",yChannelSelector:"G"}),
        svgNode("feGaussianBlur", {stdDeviation:13})
      );
      const mask = svgNode("mask", {id,maskUnits:"userSpaceOnUse",...bounds});
      mask.append(svgNode("polygon", {points,fill:"white",stroke:"white","stroke-width":32,
        filter:"url(#"+id+"-edge)"}));
      svg.append(filter,mask);
    }
    const page = article.parentElement.clientWidth;
    const width = Math.max(page * (phone ? 2.86 : 2.2), h * 3.2);
    const [ox,oy] = phone ? [60, {claude:300,gemini:420,gpt:500,host:520}[seat]]
      : {claude:[90,560],gemini:[300,640],gpt:[40,760],host:[120,860]}[seat];
    const scale = width / (phone ? 1115 : 1995);
    const shell = getComputedStyle(article).getPropertyValue("--comic-shell").trim();
    group.append(svgNode("image", {href:shell, x:-ox*scale, y:-Math.min(oy*scale,width*1720/2560-h-tilt),
      width, height:width*1720/2560, preserveAspectRatio:"none"}));
    group.append(punk ? svgNode("polygon", {points, class:"comic-tint"}) :
      svgNode("rect", {x:-64,y:-64,width:w+128,height:h+128,class:"comic-tint"}));
    if (document.body.classList.contains("comic-theme-punk"))
      group.append(svgNode("polygon", {points, fill:"url(#punkDots)", opacity:".3"}));
    if (article.classList.contains("is-big")) {
      const box = article.getBoundingClientRect();
      const orb = article.querySelector(".comic-orb-img").getBoundingClientRect();
      for (let k=0; k<5; k++) {
        group.append(svgNode("circle", {cx:orb.left-box.left+orb.width/2, cy:orb.top-box.top+orb.height/2,
          r:orb.width*.65*(.62+k*.2), fill:"none", stroke:"var(--panel-accent)",
          "stroke-width":3-k*.5, opacity:.6-k*.1}));
      }
    }
    svg.append(group);
    if (punk) svg.append(svgNode("polygon",{points, class:"comic-outline"}));
    article.querySelector(".comic-art")?.remove();
    article.prepend(svg);
  }

  function drawBubble(bubble) {
    const w = bubble.offsetWidth, h = bubble.offsetHeight;
    if (!w || !h) return;
    const corner = parseFloat(getComputedStyle(bubble).getPropertyValue("--rough-corner")) || 46;
    const r = Math.min(corner,h/3,w/4);
    const right = bubble.closest('[data-seat="host"],[data-seat="gemini"]');
    const mid = h*.45, g = Math.min(16,h*.15);
    const tx = Math.min(55,bubble.previousElementSibling.offsetWidth*.24);
    // The tail is part of one single line. So the paper can be see-through without seams.
    const above = Math.max(mid-g,right ? r*1.1 : r), below = Math.min(mid+g,right ? h-r : h-r*1.2);
    const tail = right
      ? `V${above} Q${w+tx/2} ${mid-2} ${w+tx} ${mid+g+8} Q${w+tx/2} ${mid+g} ${w} ${below}`
      : `V${below} Q${-tx/2} ${mid+g} ${-tx} ${mid+g+8} Q${-tx/2} ${mid-2} 0 ${above}`;
    const shape = open => `M${r} 0 H${w-r*1.3} Q${w} 0 ${w} ${r*1.1} ${open && right ? tail : ""}
      V${h-r} Q${w} ${h} ${w-r} ${h} H${r*1.4}
      Q0 ${h} 0 ${h-r*1.2} ${open && !right ? tail : ""} V${r} Q0 0 ${r} 0Z`;
    const svg = svgNode("svg", {class:"comic-paper", "aria-hidden":true});
    svg.append(svgNode("path",{d:shape(true),class:"with-tail"}),svgNode("path",{d:shape(false),class:"no-tail"}));
    bubble.querySelector(".comic-paper")?.remove();
    bubble.prepend(svg);
  }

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
      roundKey: null,
      panelNodesBySeat: {},
      activeBigAgent: null,
      coach: {
        active: false,
        mode: "explain",
        messageId: null,
        style: "dry_calm",
        level: "normal",
        thinking: false,
        text: "",
        error: "",
        seq: 0,
        abortCtrl: null,
        openedFromList: false,
      },
    };

    const $ = (id) => document.getElementById(id);

    const hostImage = () => ctx.getHost() !== "hood" ? hostRobots.still(ctx.getHost()) :
      document.body.classList.contains("comic-theme-punk") ? "/static/look/punk_blank.webp" : "/static/look/alien_blank.webp";

    function currentRounds() {
      const appState = ctx.getState();
      const msgs = (appState && appState.messages) || [];
      const rounds = groupMessagesIntoRounds(msgs, state.liveTurn);
      for (const round of rounds) {
        const user = round.userMessage;
        if (user && ctx.isNote(user.id)) round.userMessage = { ...user, target: "note" };
      }
      return rounds;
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

    function addReadAll(text, actions) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "comic-btn secondary";
      more.textContent = "Read all";
      more.setAttribute("aria-expanded", "false");
      more.onclick = () => {
        const open = text.classList.toggle("expanded");
        more.setAttribute("aria-expanded", String(open));
        more.textContent = open ? "Show less" : "Read all";
        text.scrollTop = 0;
      };
      actions.appendChild(more);
      state.barObserver ??= new ResizeObserver(entries => {
        for (const {target} of entries) {
          if (!target.classList.contains("expanded")) {
            target.nextElementSibling.firstElementChild.hidden = target.scrollHeight <= target.clientHeight + 1;
          }
        }
      });
      state.barObserver.observe(text);
    }

    function renderNowBar() {
      const bar = $("comicNowBar");
      if (!bar) return;
      const appState = ctx.getState();
      if (typeof ctx.syncQuestions === "function") ctx.syncQuestions();
      const approvals = ((appState && appState.approvals) || []).filter((a) => a.status === "pending");

      const key = JSON.stringify([appState?.project?.id, approvals.map(a => [a.id, a.kind, a.summary])]);
      if (key === state.barKey) return;
      state.barKey = key;
      state.barObserver?.disconnect();
      bar.replaceChildren();
      if (approvals.length === 0) {
        bar.classList.remove("has-items");
        bar.setAttribute("aria-hidden", "true");
        return;
      }
      bar.classList.add("has-items");
      bar.setAttribute("aria-hidden", "false");

      // Approvals stay big, on top, always visible. Open questions live in the quiet 1-line drawer.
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

        addReadAll(text, actions);
        actions.appendChild(btnOk);
        actions.appendChild(btnNo);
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
        const shared = (round.userMessage?.files || []).map(f => f.name).join(", ");
        const rawCap =
          (round.userMessage && round.userMessage.content + (shared ? " (" + shared + ")" : "")) ||
          (appState && appState.project && appState.project.brief) ||
          "New conversation";
        if (capText.textContent !== String(rawCap).trim()) {
          $("comicCaption").setAttribute("aria-expanded", "false");
          capText.textContent = String(rawCap).trim();
        }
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

        if (!panel.streaming) {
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
        }

        btn.onclick = (ev) => {
          ev.stopPropagation();
          ctx.openModelPicker(seat);
        };
        wrap.appendChild(btn);

        if (panel.entries?.length > 1) {
          const count = document.createElement("span");
          count.className = "comic-tag-status";
          count.textContent = panel.entries.length + " messages";
          wrap.appendChild(count);
        }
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

    function createPanelNode(seat) {
      const article = document.createElement("article");
      article.className = "comic-panel";
      article.dataset.seat = seat;
      if (!ctx.shouldUseStill()) {
        article.classList.add("entering");
        const finish = () => article.classList.remove("entering");
        article.onanimationend = article.onanimationcancel = finish;
      }
      article.setAttribute("tabindex", "0");
      article.setAttribute("role", "button");

      const head = document.createElement("div");
      head.className = "comic-panel-head";
      article.appendChild(head);

      const body = document.createElement("div");
      body.className = "comic-panel-body";

      const avatarWrap = document.createElement("div");
      avatarWrap.className = "comic-avatar-wrap";
      const avatar = document.createElement("img");
      avatar.className = seat === "host" ? "comic-host-img" : "comic-orb-img";
      avatar.alt = seat === "host" ? "SplitDeck host" : "";
      if (seat !== "host") {
        avatar.dataset.still = ORB_SRC[seat];
        avatar.dataset.anim = ORB_ANIM[seat];
      }
      avatarWrap.appendChild(avatar);
      body.appendChild(avatarWrap);

      const bubble = document.createElement("div");
      bubble.className = "comic-bubble";

      const say = document.createElement("div");
      say.className = "comic-say";
      const actions = document.createElement("div");
      actions.className = "comic-bubble-actions";
      bubble.append(say, actions);
      body.appendChild(bubble);
      article.appendChild(body);

      const refs = { article, avatar, head, bubble, say, actions };
      const activate = () => {
        if (!refs.panel.thinking) openReader(refs.index, article);
      };
      article.onclick = activate;
      article.onkeydown = ev => {
        if (ev.target === article && (ev.key === "Enter" || ev.key === " ")) {
          ev.preventDefault();
          activate();
        }
      };
      return refs;
    }

    function isLastMessageOlderThan3Hours(messages) {
      if (!Array.isArray(messages) || !messages.length) return false;
      const last = messages[messages.length - 1];
      const raw = last && last.created_at ? String(last.created_at).trim() : "";
      if (!raw) return false;
      const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : raw + "Z";
      const ts = Date.parse(normalized);
      if (!Number.isFinite(ts)) return false;
      return Date.now() - ts > 3 * 3600 * 1000;
    }

    function updatePanel(refs, panel, index, isBig) {
      const { article, avatar, head, say, actions } = refs;
      const old = refs.panel;
      refs.panel = panel;
      if (refs.index !== index) {
        refs.index = index;
        article.dataset.panelIndex = String(index);
      }
      article.classList.toggle("is-solo", panel.solo);
      article.classList.toggle("is-big", isBig);
      const src = panel.seat === "host" ? hostImage() :
        (ctx.shouldUseStill() ? avatar.dataset.still : avatar.dataset.anim);
      if (avatar.getAttribute("src") !== src) avatar.src = src;

      if (!old || old.fullText !== panel.fullText || old.thinking !== panel.thinking ||
          old.messageId !== panel.messageId || old.kind !== panel.kind) {
        const preview = panel.thinking
          ? { preview: panel.fullText, lead: panel.fullText, rest: "", truncated: false }
          : panel.summary ? hostPreview(panel.summary, panel.verdict) : makeShortPreview(panel.fullText);
        if (panel.summary && stripCodeAndTables(panel.fullText).text !== preview.preview) preview.truncated = true;
        if (refs.preview?.preview !== preview.preview) setSayContent(say, preview);
        refs.bubble.querySelector(".file-request")?.remove();
        refs.bubble.querySelector(".file-label")?.remove();
        refs.bubble.querySelector(".web-sources")?.remove();
        SplitDeckFormat.appendSources(refs.bubble, panel.sources, panel.totalMs, panel.messageId, panel.seat, panel.fileLabel, panel.requestedFile);
        if (panel.sources) refs.bubble.append(actions);
        refs.preview = preview;
      }

      // Streaming text changes independently of the buttons and model picker.
      const ai = panel.seat !== "host";
      const showWhereWasI = !ai && isLastMessageOlderThan3Hours(ctx.getState()?.messages);
      const controls = JSON.stringify([
        panel.messageId, panel.retryQuestion, Boolean(refs.preview.hidden), Boolean(panel.details), panel.title, panel.kind, panel.streaming, panel.thinking, panel.isFake,
        panel.entries?.length, Boolean(panel.fullText), panel.needsSummariseButton,
        panel.needsSummariseButton && ctx.isBusy(), showWhereWasI,
        ai && ctx.getSeatTagMeta(panel.seat, panel), ai && ctx.getUsagePercent(panel.seat),
        ai && panel.kind === "error" && ctx.hasModelOverride(panel.seat),
      ]);
      if (refs.controls === controls) {
        if (refs.readAll && refs.readAll.hidden === Boolean(refs.preview.truncated || panel.details)) refs.readAll.hidden = !(refs.preview.truncated || panel.details);
        return;
      }
      refs.controls = controls;
      article.setAttribute("aria-label", "Open " + panel.title + " full answer");
      head.replaceChildren(buildNameTag(panel));
      actions.replaceChildren();
      refs.readAll = null;
      if (!panel.thinking) {
        const btnAll = document.createElement("button");
        btnAll.type = "button";
        btnAll.className = "comic-btn";
        btnAll.dataset.readAll = panel.seat;
        refs.readAll = btnAll;
        btnAll.hidden = !(refs.preview.truncated || panel.details);
        if (refs.preview.hidden) btnAll.style.whiteSpace = "normal";
        btnAll.textContent = panel.details ? "Details" : refs.preview.hidden ? "Important warning inside. Read all" : "Read all";
        btnAll.onclick = (ev) => {
          ev.stopPropagation();
          openReader(refs.index, article);
          const detail = $("comicReaderBody").querySelector("details");
          if (detail) detail.open = true;
        };
        actions.appendChild(btnAll);
      }

      if (ai && !panel.streaming) window.SplitDeckSide?.attach(actions, {id:panel.messageId, sender:panel.seat, content:panel.fullText});
      if (ai && !panel.streaming) window.SplitDeckPass?.attach(actions, {id:panel.messageId, sender:panel.seat, kind:panel.kind}, head);
      if (ai && panel.autoInfo) ctx.addStronger?.(actions, { sender: panel.seat, auto_info: panel.autoInfo });
      if (panel.retryQuestion) {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "comic-btn";
        retry.style.whiteSpace = "normal";
        retry.textContent = "Search the web for this";
        retry.onclick = event => {
          event.stopPropagation();
          ctx.searchAgain(refs.panel.retryQuestion, refs.panel.retryTarget);
        };
        actions.appendChild(retry);
      }

      if (panel.kind === "hello") for (const [name, target, words] of HELLO) {
        const start = document.createElement("button");
        start.type = "button";
        start.className = "comic-btn secondary";
        start.textContent = name;
        start.onclick = event => {
          event.stopPropagation();
          if (!target) return $("btnLive").click();
          ctx.pickTarget(target);
          const input = $("chatInput");
          if (!input.value.trim()) input.value = words; // never over my own draft, and never sent by itself
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        };
        actions.appendChild(start);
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

      if (showWhereWasI) {
        const btnWhere = document.createElement("button");
        btnWhere.type = "button";
        btnWhere.className = "comic-btn secondary";
        btnWhere.dataset.comicWhereWasI = "1";
        btnWhere.textContent = "Where was I?";
        btnWhere.onclick = (ev) => {
          ev.stopPropagation();
          openCoachWhereWasI(btnWhere);
        };
        actions.appendChild(btnWhere);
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
        !["welcome", "hello"].includes(panel.kind) &&
        panel.kind !== "host_prompt"
      ) {
        const btnPlay = document.createElement("button");
        btnPlay.type = "button";
        btnPlay.className = "comic-btn secondary";
        btnPlay.dataset.comicPlay = panel.seat;
        btnPlay.setAttribute("aria-label", `Play ${panel.title} answer aloud`);
        btnPlay.onclick = (ev) => {
          ev.stopPropagation();
          ctx.speakText(refs.panel.summary || hasWarning(refs.panel.fullText) ? refs.preview.preview : refs.panel.fullText, { manual: true, playButton: btnPlay, targetEl: refs.say });
        };
        btnPlay.textContent = "▶";
        btnPlay.classList.add("comic-panel-play");
        head.appendChild(btnPlay);
      }

    }

    function applyBigGridClass(grid, bigAgent) {
      if (state.activeBigAgent === bigAgent) return;
      grid.classList.remove("big-claude", "big-gemini", "big-gpt");
      if (bigAgent) grid.classList.add(`big-${bigAgent}`);
      state.activeBigAgent = bigAgent;
    }

    let fitFrame = 0;
    function scheduleFit() {
      if (fitFrame) return;
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0;
        const grid = $("comicGrid"), stage = grid.parentElement;
        if (!stage.clientHeight) return;
        const seats = Object.values(state.panelNodesBySeat);
        const wide = innerWidth >= 700 && innerHeight >= 700;
        const overflow = () => stage.scrollHeight > stage.clientHeight + 1;
        grid.removeAttribute("data-fit");
        for (const ref of seats) {
          if (ref.shortened) setSayContent(ref.say, ref.preview);
          ref.shortened = false;
          if (ref.readAll) ref.readAll.hidden = !(ref.preview.truncated || ref.panel.details);
          const row = ref.bubble.querySelector(".web-sources");
          if (!row) continue;
          const button = row.querySelector("button");
          if (button) {
            button.textContent = wide ? "Files" : "Use with my files";
            button.title = "Use with my files";
            button.setAttribute("aria-label", button.title);
          }
          row.querySelectorAll("a").forEach(a => a.textContent = a.title);
        }
        if (!wide) return;
        grid.dataset.fit = "line";
        if (overflow()) grid.dataset.fit = "compact";
        if (overflow()) grid.dataset.fit = "tight";
        for (const {bubble} of seats) {
          const row = bubble.querySelector(".web-sources");
          if (!row) continue;
          const links = [...row.querySelectorAll("a")];
          if (row.scrollWidth > row.clientWidth || links.some(a => a.scrollWidth > a.clientWidth))
            links.forEach((link, i) => link.textContent = String(i+1));
        }
        // Measure actual line boxes with the user's font and tracking.
        for (let lines = 8; lines >= 3 && overflow(); lines--) {
          for (const ref of seats) {
            const {say, panel, readAll, preview} = ref;
            if (!readAll || hasWarning(panel.fullText) || panel.kind === "error") continue;
            const limit = parseFloat(getComputedStyle(say).lineHeight) * lines + 1;
            if (say.offsetHeight <= limit) continue;
            const words = preview.preview.split(/\s+/);
            let lo = 1, hi = words.length;
            const show = n => say.textContent = words.slice(0,n).join(" ").replace(/…$/, "") + "…";
            while (lo < hi) {
              const mid = Math.ceil((lo + hi)/2);
              show(mid);
              if (say.offsetHeight <= limit) lo = mid;
              else hi = mid - 1;
            }
            show(lo);
            ref.shortened = true;
            readAll.hidden = false;
          }
        }
      });
    }

    function renderComicPage() {
      const grid = $("comicGrid");
      if (!grid) return;
      const appState = ctx.getState();
      const proj = appState && appState.project;
      if (proj && proj.id !== state.lastRenderedProjectId) {
        state.lastRenderedProjectId = proj.id;
        state.pinnedToLatest = true;
        state.cover = null;
        closeReader({ restoreFocus: false });
      }
      if (ctx.isLoading?.() && !state.liveTurn.active) { // nothing to show yet: no hello, no host
        for (const [seat, refs] of Object.entries(state.panelNodesBySeat)) {
          state.artObserver.unobserve(refs.article);
          state.artObserver.unobserve(refs.bubble);
          refs.article.remove();
          delete state.panelNodesBySeat[seat];
        }
        state.roundKey = null;
        $("comicCaptionText").textContent = "";
        renderNowBar();
        return;
      }

      const round = getCurrentRound();
      const working = Boolean(appState?.jobs?.some(j => j.question_id != null && j.question_id === round.userMessage?.id));
      const panels = state.cover ? [coverPanel(state.cover.seat, state.cover.text)] : buildRoundPanels(round, proj ? proj.brief : "", working);
      const bigAgent = round.isLive ? determineBigAgent(state.liveTurn) : null;

      renderNowBar();
      renderRoundHeader(round);
      syncComposerTarget();
      syncMoreMenuState();

      // A live user message and its saved copy share the same ID. Retain each
      // seat through thinking, streaming, completion and background refreshes.
      const key = JSON.stringify([proj?.id, state.cover ? "cover " + state.cover.seat : round.userMessage?.id ?? round.index]);
      state.artObserver ??= new ResizeObserver(entries => {
        for (const {target} of entries) {
          if (target.classList.contains("comic-panel")) drawPanel(target);
          else drawBubble(target);
        }
      });
      const nodes = state.panelNodesBySeat;
      for (const [seat, refs] of Object.entries(nodes)) {
        if (key !== state.roundKey || !panels.some(p => p.seat === seat)) {
          state.artObserver.unobserve(refs.article);
          state.artObserver.unobserve(refs.bubble);
          refs.article.remove();
          delete nodes[seat];
        }
      }
      if (state.roundKey !== key) grid.parentElement.scrollTop = 0;
      state.roundKey = key;
      if (!state.fitObserver) {
        state.fitObserver = new ResizeObserver(scheduleFit);
        state.fitObserver.observe(grid.parentElement);
        document.fonts.ready.then(scheduleFit);
      }
      applyBigGridClass(grid, bigAgent);
      panels.forEach((panel, index) => {
        let refs = nodes[panel.seat];
        if (!refs) {
          refs = nodes[panel.seat] = createPanelNode(panel.seat);
          // Fixed seat order lets us insert without detaching existing panels.
          grid.insertBefore(refs.article, grid.children[index] || null);
          state.artObserver.observe(refs.article);
          state.artObserver.observe(refs.bubble);
        }
        updatePanel(refs, panel, index, panel.seat === bigAgent);
      });
      grid.classList.toggle("paired", Boolean(nodes.claude && nodes.gemini));
      scheduleFit();

      if (state.readerOpen && !state.coach.active && !state.coach.openedFromList) {
        renderReaderContent(readerEntries(panels));
      }
    }

    // -------------------------------------------------------------------------
    // One at a time Reader & Coach View (Rule 6 + Coach Steps 2 & 3)
    // -------------------------------------------------------------------------
    function isExplainablePanel(panel) {
      return Boolean(
        panel &&
        typeof panel.messageId === "number" &&
        panel.fullText &&
        !panel.thinking &&
        !panel.streaming &&
        !["error", "stopped", "welcome", "hello", "host_prompt"].includes(panel.kind) &&
        (FIXED_AI_ORDER.includes(panel.seat) || panel.kind === "speaker_summary")
      );
    }

    function cancelActiveCoachRequest() {
      state.coach.seq += 1;
      if (state.coach.abortCtrl) {
        try { state.coach.abortCtrl.abort(); } catch { /* ignore */ }
        state.coach.abortCtrl = null;
        if (typeof ctx.cancelCoach === "function") ctx.cancelCoach();
      }
    }

    function clearCoachState({ cancel = true } = {}) {
      if (cancel) cancelActiveCoachRequest();
      state.coach.active = false;
      state.coach.thinking = false;
      state.coach.text = "";
      state.coach.error = "";
    }

    function exitCoachToFullAnswer() {
      ctx.stopSpeaking();
      clearCoachState({ cancel: true });
      if (state.readerEntries && state.readerEntries.length) {
        renderReaderContent(state.readerEntries, { force: true });
      } else {
        closeReader({ restoreFocus: true });
      }
    }

    function stopCoachThinking() {
      cancelActiveCoachRequest();
      state.coach.thinking = false;
      state.coach.active = false;
      state.coach.error = "";
      if (state.coach.mode === "where" || (!state.readerEntries || !state.readerEntries.length)) {
        closeReader({ restoreFocus: true });
        return;
      }
      renderReaderContent(state.readerEntries, { force: true });
    }

    function renderCoachOverlay() {
      const frame = $("comicReaderFrame");
      const others = $("comicReaderOthers");
      const speaker = $("comicReaderSpeaker");
      const bodyEl = $("comicReaderBody");
      const coachEl = $("comicCoachView");
      const errEl = $("comicCoachError");
      const navEl = $("comicReaderNav");
      const progEl = $("comicReaderProgress");
      if (!frame || !coachEl || !bodyEl || !navEl || !progEl) return;

      frame.dataset.seat = "coach";
      const hostImg = frame.querySelector(".comic-reader-host-img");
      if (hostImg) hostImg.src = hostImage();

      if (others) others.replaceChildren();
      speaker?.replaceChildren();

      if (errEl) {
        errEl.hidden = true;
        errEl.textContent = "";
      }
      bodyEl.hidden = true;
      coachEl.hidden = false;
      coachEl.replaceChildren();

      const head = document.createElement("div");
      head.className = "comic-coach-head";
      const badge = document.createElement("span");
      badge.className = "comic-coach-tag";
      badge.dataset.coachTag = "1";
      badge.textContent = "Coach";
      head.appendChild(badge);
      const styleNote = document.createElement("span");
      styleNote.className = "comic-coach-style-note";
      const styleLabel = state.coach.style === "big_brother" ? "Big brother" : "Dry and calm";
      styleNote.textContent = state.coach.mode === "where"
        ? `Where was I? · ${styleLabel}`
        : (state.coach.level === "simpler" ? `${styleLabel} · Simpler` : styleLabel);
      head.appendChild(styleNote);
      coachEl.appendChild(head);

      const actions = document.createElement("div");
      actions.className = "comic-coach-actions";

      if (state.coach.thinking) {
        const thinkingP = document.createElement("p");
        thinkingP.id = "comicCoachThinking";
        thinkingP.className = "comic-coach-thinking";
        thinkingP.textContent = "Give me a second.";
        coachEl.appendChild(thinkingP);

        const btnStop = document.createElement("button");
        btnStop.type = "button";
        btnStop.id = "btnCoachStop";
        btnStop.className = "comic-btn danger-solid";
        btnStop.textContent = "Stop";
        btnStop.onclick = () => stopCoachThinking();
        actions.appendChild(btnStop);
        coachEl.appendChild(actions);
      } else {
        const textDiv = document.createElement("div");
        textDiv.id = "comicCoachText";
        textDiv.className = "comic-coach-text";
        textDiv.textContent = state.coach.text;
        coachEl.appendChild(textDiv);

        const btnGotIt = document.createElement("button");
        btnGotIt.type = "button";
        btnGotIt.id = "btnCoachGotIt";
        btnGotIt.className = "comic-btn";
        btnGotIt.textContent = "Got it";
        btnGotIt.onclick = () => {
          ctx.stopSpeaking();
          closeReader({ restoreFocus: true });
        };
        actions.appendChild(btnGotIt);

        if (state.coach.mode === "explain" && state.readerPanel) {
          const btnSimpler = document.createElement("button");
          btnSimpler.type = "button";
          btnSimpler.id = "btnCoachSimpler";
          btnSimpler.className = "comic-btn secondary";
          btnSimpler.textContent = "Simpler";
          btnSimpler.onclick = () => startCoachExplain(state.readerPanel, { level: "simpler" });
          actions.appendChild(btnSimpler);
        }

        const voice = document.createElement("button");
        voice.type = "button";
        actions.appendChild(voice);
        updateCoachVoice(voice, ctx.isVoiceSpeaking());
        coachEl.appendChild(actions);
      }

      navEl.replaceChildren();
      if (state.coach.mode === "explain" && state.readerPanel) {
        const btnFull = document.createElement("button");
        btnFull.type = "button";
        btnFull.id = "btnCoachFullAnswer";
        btnFull.className = "comic-btn secondary";
        btnFull.textContent = "Full answer";
        btnFull.onclick = () => exitCoachToFullAnswer();
        navEl.appendChild(btnFull);
      }
      const btnClose = document.createElement("button");
      btnClose.type = "button";
      btnClose.className = "comic-btn dark-pill";
      btnClose.id = "btnReaderClose";
      btnClose.textContent = "Close";
      btnClose.onclick = () => closeReader({ restoreFocus: true });
      navEl.appendChild(btnClose);

      progEl.replaceChildren();
    }

    function updateCoachVoice(button, speaking) {
      button.id = speaking ? "btnCoachStopVoice" : "btnCoachPlay";
      button.className = "comic-btn " + (speaking ? "danger-solid" : "secondary");
      button.textContent = speaking ? "Stop speaking" : "\u25b6 Play";
      button.onclick = speaking ? () => ctx.stopSpeaking() : () =>
        ctx.speakText(state.coach.text, { manual: true, playButton: button, speaker: "coach", style: state.coach.style, targetEl: $("comicCoachText") });
    }

    async function startCoachExplain(panel, { level = "normal" } = {}) {
      if (!panel || typeof panel.messageId !== "number" || typeof ctx.explainMessage !== "function") return;
      ctx.stopSpeaking();
      cancelActiveCoachRequest();
      const seq = state.coach.seq;
      const ctrl = new AbortController();
      const style = typeof ctx.resolveCoachStyle === "function" ? ctx.resolveCoachStyle("explain") : "dry_calm";
      state.coach.active = true;
      state.coach.mode = "explain";
      state.coach.messageId = panel.messageId;
      state.coach.style = style;
      state.coach.level = level;
      state.coach.thinking = true;
      state.coach.text = "";
      state.coach.error = "";
      state.coach.abortCtrl = ctrl;
      renderCoachOverlay();
      $("btnCoachStop")?.focus();

      let res = null;
      try {
        res = await ctx.explainMessage(panel.messageId, style, level, ctrl.signal);
      } catch (err) {
        if (err && err.name === "AbortError") return;
        res = { ok: false, error: (err && err.message) || "Coach could not explain this right now." };
      } finally {
        if (state.coach.abortCtrl === ctrl) state.coach.abortCtrl = null;
      }

      if (seq !== state.coach.seq || !state.readerOpen) return;
      if (!res || !res.ok) {
        if (res && res.stopped) {
          exitCoachToFullAnswer();
          return;
        }
        state.coach.active = false;
        state.coach.thinking = false;
        state.coach.text = "";
        state.coach.error = String((res && res.error) || "Coach could not explain this right now.").split(/\r?\n/)[0].trim();
        renderReaderContent(state.readerEntries || [panel], { force: true });
        return;
      }

      state.coach.thinking = false;
      state.coach.text = String(res.text || "").trim();
      state.coach.error = "";
      renderCoachOverlay();
      if (typeof ctx.shouldCoachAutoSpeak === "function" && ctx.shouldCoachAutoSpeak()) {
        ctx.speakText(state.coach.text, { manual: false, speaker: "coach", style, targetEl: $("comicCoachText") });
      }
    }

    async function openCoachWhereWasI(triggerEl) {
      if (typeof ctx.whereWasI !== "function") return;
      ctx.stopSpeaking();
      cancelActiveCoachRequest();
      const seq = state.coach.seq;
      const ctrl = new AbortController();
      const style = typeof ctx.resolveCoachStyle === "function" ? ctx.resolveCoachStyle("where") : "big_brother";
      state.returnFocusEl = triggerEl || document.activeElement;
      state.returnFocusSeat = null;
      state.readerEntries = [];
      state.readerPanel = null;
      state.readerOpen = true;
      state.coach.openedFromList = !ctx.isComicMode();
      state.coach.active = true;
      state.coach.mode = "where";
      state.coach.messageId = null;
      state.coach.style = style;
      state.coach.level = "normal";
      state.coach.thinking = true;
      state.coach.text = "";
      state.coach.error = "";
      state.coach.abortCtrl = ctrl;
      setMoreOpen(false);

      const reader = $("comicReader");
      if (reader) {
        reader.classList.add("open");
        reader.setAttribute("aria-hidden", "false");
      }
      renderCoachOverlay();
      $("btnCoachStop")?.focus();

      let res = null;
      try {
        res = await ctx.whereWasI(style, ctrl.signal);
      } catch (err) {
        if (err && err.name === "AbortError") return;
        res = { ok: false, error: (err && err.message) || "Coach could not check where you were right now." };
      } finally {
        if (state.coach.abortCtrl === ctrl) state.coach.abortCtrl = null;
      }

      if (seq !== state.coach.seq || !state.readerOpen) return;
      if (!res || !res.ok) {
        if (res && res.stopped) {
          closeReader({ restoreFocus: true });
          return;
        }
        state.coach.thinking = false;
        state.coach.text = "";
        state.coach.error = String((res && res.error) || "Coach could not check where you were right now.").split(/\r?\n/)[0].trim();
        renderCoachOverlay();
        const errEl = $("comicCoachError");
        if (errEl) {
          errEl.hidden = false;
          errEl.textContent = state.coach.error;
        }
        return;
      }

      state.coach.thinking = false;
      state.coach.text = String(res.text || "").trim();
      state.coach.error = "";
      renderCoachOverlay();
      if (typeof ctx.shouldCoachAutoSpeak === "function" && ctx.shouldCoachAutoSpeak()) {
        ctx.speakText(state.coach.text, { manual: false, speaker: "coach", style, targetEl: $("comicCoachText") });
      }
    }

    function openCoachExplainForMessage(msg, triggerEl) {
      if (!msg || typeof msg.id !== "number") return;
      const seat = msg.kind === "speaker_summary" ? "host" : (FIXED_AI_ORDER.includes(msg.sender) ? msg.sender : "host");
      const panel = {
        seat,
        messageId: msg.id,
        sources: msg.sources, fileLabel: msg.file_label, requestedFile: msg.requested_file, totalMs: msg.total_ms,
        title: msg.kind === "speaker_summary" ? "Host summary" : (SEAT_NAMES[seat] || seat),
        kind: msg.kind || "chat",
        fullText: String(msg.content || ""),
        model: msg.model || "",
        strength: msg.strength || "",
        streaming: false,
        thinking: false,
      };
      clearCoachState({ cancel: true });
      state.coach.openedFromList = true;
      state.returnFocusEl = triggerEl || document.activeElement;
      state.returnFocusSeat = null;
      state.readerSeatIndex = 0;
      state.readerEntries = [panel];
      state.readerPanel = null;
      state.readerOpen = true;
      setMoreOpen(false);
      const reader = $("comicReader");
      if (reader) {
        reader.classList.add("open");
        reader.setAttribute("aria-hidden", "false");
      }
      // Populate full answer body first so Full answer is 1 tap away and stays visible on error!
      renderReaderContent([panel], { force: true });
      startCoachExplain(panel, { level: "normal" });
    }

    function renderReaderContent(panels, { force = false } = {}) {
      const reader = $("comicReader");
      const frame = $("comicReaderFrame");
      const others = $("comicReaderOthers");
      const speaker = $("comicReaderSpeaker");
      const bodyEl = $("comicReaderBody");
      const coachEl = $("comicCoachView");
      const errEl = $("comicCoachError");
      const navEl = $("comicReaderNav");
      const progEl = $("comicReaderProgress");
      if (!reader || !frame || !panels.length) return;

      if (state.coach.active) {
        renderCoachOverlay();
        return;
      }
      if (coachEl) coachEl.hidden = true;
      if (bodyEl) bodyEl.hidden = false;
      if (errEl) {
        errEl.hidden = !state.coach.error;
        errEl.textContent = state.coach.error || "";
      }

      if (state.readerSeatIndex < 0) state.readerSeatIndex = 0;
      if (state.readerSeatIndex >= panels.length) state.readerSeatIndex = panels.length - 1;
      const panel = panels[state.readerSeatIndex];

      const previous = state.readerPanel;
      const same = !force && previous && previous.seat === panel.seat && state.readerIndex === state.readerSeatIndex;
      const navigation = JSON.stringify([state.readerSeatIndex, panels.map(p => p.title), hostImage(), Boolean(state.coach.error)]);
      const stable = same && navigation === state.readerNavigation;
      state.readerPanel = panel;
      state.readerIndex = state.readerSeatIndex;
      state.readerNavigation = navigation;
      state.readerEntries = panels;
      if (!same || previous.fullText !== panel.fullText || previous.details !== panel.details || previous.streaming !== panel.streaming) {
        if (same && previous.streaming && panel.streaming && panel.fullText.startsWith(previous.fullText)) {
          const added = panel.fullText.slice(previous.fullText.length);
          if (bodyEl.lastChild?.nodeType === Node.TEXT_NODE) bodyEl.lastChild.appendData(added);
          else bodyEl.append(document.createTextNode(added));
        } else {
          const top = same ? bodyEl.scrollTop : 0;
          ctx.renderSafeBody(bodyEl, panel.fullText, panel.streaming);
          SplitDeckFormat.appendDetails(bodyEl, panel.details);
          SplitDeckFormat.appendSources(bodyEl, panel.sources, panel.totalMs, panel.messageId, panel.seat, panel.fileLabel, panel.requestedFile);
          bodyEl.scrollTop = top;
        }
      }
      if (stable && previous.streaming === panel.streaming && previous.thinking === panel.thinking) return;
      frame.dataset.seat = panel.seat;
      frame.querySelector(".comic-reader-host-img").src = hostImage();

      // Top-left: clickable mini seats for the other panels in this round
      others.replaceChildren();
      panels.forEach((p, idx) => {
        if (idx === state.readerSeatIndex) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "comic-mini-seat";
        btn.setAttribute("aria-label", `Jump to ${p.title}`);
        const im = document.createElement("img");
        im.src = p.seat === "host" ? "/static/look/logo_top.webp" : ORB_SRC[p.seat];
        im.alt = "";
        btn.appendChild(im);
        const lbl = document.createElement("span");
        lbl.textContent = p.title;
        btn.appendChild(lbl);
        btn.onclick = () => {
          state.coach.error = "";
          state.readerSeatIndex = idx;
          renderReaderContent(state.readerEntries);
        };
        others.appendChild(btn);
      });

      // Top-right: speaker orb + concentric rings + name/model tag
      speaker.replaceChildren();
      speaker.appendChild(createRingsSvg("comic-reader-rings"));
      speaker.appendChild(buildNameTag(panel));
      const orb = document.createElement("img");
      orb.className = "comic-reader-orb";
      orb.src = panel.seat === "host" ? "/static/look/logo_top.webp" : (ctx.shouldUseStill() ? ORB_SRC[panel.seat] : ORB_ANIM[panel.seat]);
      orb.alt = "";
      speaker.appendChild(orb);

      if (stable && previous.thinking === panel.thinking) return;
      const focusId = navEl.contains(document.activeElement) ? document.activeElement.id : null;
      // Bottom buttons: Play, Explain it to me, Back, Next, Close
      navEl.replaceChildren();

      if (panel.fullText && !panel.thinking) {
        const btnPlay = document.createElement("button");
        btnPlay.type = "button";
        btnPlay.className = "comic-btn";
        btnPlay.id = "btnReaderPlay";
        btnPlay.textContent = "▶ Play";
        btnPlay.onclick = () => ctx.speakText(state.readerPanel.fullText, { manual: true, playButton: btnPlay, targetEl: $("comicReaderBody") });
        navEl.appendChild(btnPlay);
      }

      if (isExplainablePanel(panel)) {
        const btnExplain = document.createElement("button");
        btnExplain.type = "button";
        btnExplain.className = "comic-btn secondary";
        btnExplain.id = "btnReaderExplain";
        btnExplain.textContent = "Explain it to me";
        btnExplain.onclick = () => startCoachExplain(state.readerPanel, { level: "normal" });
        navEl.appendChild(btnExplain);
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
      if (focusId) $(focusId)?.focus();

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
      clearCoachState({ cancel: true });
      state.coach.openedFromList = false;
      const seat = panels[panelIdx]?.seat;
      const entries = readerEntries(panels);
      state.returnFocusEl = triggerEl || document.activeElement;
      state.readerSeatIndex = Math.max(0, entries.findIndex(p => p.seat === seat));
      state.returnFocusSeat = seat;
      state.readerOpen = true;
      setMoreOpen(false);
      const reader = $("comicReader");
      if (reader) {
        reader.classList.add("open");
        reader.setAttribute("aria-hidden", "false");
      }
      renderReaderContent(entries, { force: true });
      const closeBtn = $("btnReaderClose");
      if (closeBtn) closeBtn.focus();
    }

    function closeReader({ restoreFocus = true } = {}) {
      if (!state.readerOpen) return;
      clearCoachState({ cancel: true });
      state.coach.openedFromList = false;
      state.readerOpen = false;
      state.readerPanel = null;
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
      if (!state.readerOpen || state.coach.active) return;
      const panels = state.readerEntries && state.readerEntries.length
        ? state.readerEntries
        : readerEntries(buildRoundPanels(getCurrentRound(), ctx.getState()?.project?.brief || ""));
      const next = state.readerSeatIndex + delta;
      if (next >= 0 && next < panels.length) {
        state.coach.error = "";
        state.readerSeatIndex = next;
        renderReaderContent(panels);
      }
    }

    function turnPage(delta) {
      state.rounds = currentRounds();
      const next = state.roundIndex + delta;
      if (next < 0 || next >= state.rounds.length) return;
      state.cover = null;
      state.roundIndex = next;
      state.pinnedToLatest = state.roundIndex === state.rounds.length - 1;
      closeReader({ restoreFocus: false });
      renderComicPage();
    }

    // Picking an AI opens its newest page. "Same question" opens the newest page of all three.
    function showTarget(target) {
      if (!ctx.isComicMode() || state.liveTurn.active) return;
      if (!FIXED_AI_ORDER.includes(target) && target !== "all") return;
      const asked = r => r.userMessage?.audience ? r.userMessage.audience.split(",") : [...new Set(r.replies.map(m => m.sender))];
      state.rounds = currentRounds();
      if (state.rounds.every(r => !r.replies.length && isFresh(r.userMessage))) return; // a new project keeps its hello
      const page = state.rounds.findLastIndex(r => target === "all" ? asked(r).length === 3
        : asked(r).length === 1 && asked(r)[0] === target);
      if (page < 0) return showCover(target === "all" ? "host" : target, target === "all" ? "All three have not answered the same question yet. Ask one below."
        : "Nothing from " + SEAT_NAMES[target] + " in this project yet. Ask something below.");
      state.cover = null;
      turnPage(page - state.roundIndex);
    }

    function showCover(seat, text) {
      if (!ctx.isComicMode() || state.liveTurn.active) return;
      closeReader({ restoreFocus: false });
      state.cover = { seat, text };
      renderComicPage();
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
      if (state.moreOpen === Boolean(flag)) return;
      state.moreOpen = Boolean(flag);
      const panel = $("comicMorePanel");
      const btn = $("btnComicMore");
      if (panel) {
        panel.classList.toggle("open", state.moreOpen);
        panel.setAttribute("aria-hidden", String(!state.moreOpen));
      }
      if (btn) btn.setAttribute("aria-expanded", String(state.moreOpen));
      if (state.moreOpen) {
        syncMoreMenuState();
        $("btnCloseComicMore").focus();
      } else {
        btn?.focus({preventScroll:true});
      }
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
      $("comicGrid").parentElement.scrollTop = 0;
      state.liveTurn = createEmptyLiveTurn();
      state.liveTurn.active = true;
      state.liveTurn.target = target;
      state.pinnedToLatest = true;
      state.cover = null;
      closeReader({ restoreFocus: false });
      renderComicPage();
    }

    function onLiveEvent(ev) {
      if (!ev || typeof ev !== "object") return;
      const lt = state.liveTurn;
      if (!lt.active && ev.type !== "done") {
        lt.active = true;
      }

      if (ev.type === "user_message" && ev.message) {
        lt.userMessage = ev.message;
        if (ev.target === "note") ctx.rememberNote(ev.message.id);
        state.pinnedToLatest = true;
        renderComicPage();
      } else if (ev.type === "thinking" && Array.isArray(ev.agents)) {
        lt.web = Boolean(ev.web);
        lt.stage = ev.label || "Searching the web...";
        lt.agents = ev.agents.slice();
        for (const ag of ev.agents) lt.thinking.add(ag);
        renderComicPage();
      } else if (ev.type === "searching") {
        (lt.searching ||= new Set()).add(ev.agent);
        renderComicPage();
      } else if (ev.type === "stage") {
        lt.stage = ev.label;
        renderComicPage();
      } else if (ev.type === "agent_delta" && ev.agent && ev.delta) {
        const ag = ev.agent;
        lt.thinking.delete(ag);
        if (!lt.streamQueue.includes(ag) && !lt.done.has(ag)) {
          lt.streamQueue.push(ag);
        }
        lt.textByAgent[ag] = (lt.textByAgent[ag] || "") + ev.delta;
        renderComicPage();
      } else if (ev.type === "agent_stopped" && ev.agent) {
        const ag = ev.agent;
        lt.thinking.delete(ag);
        lt.done.add(ag);
        lt.stopped.add(ag);
        lt.streamQueue = lt.streamQueue.filter((x) => x !== ag);
        renderComicPage();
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
        renderComicPage();
      } else if (ev.type === "thinking_speaker") {
        lt.speakerThinking = true;
        renderComicPage();
      } else if (ev.type === "speaker_summary") {
        lt.speakerThinking = false;
        if (ev.ok && ev.message) lt.speakerSummary = ev.message;
        else if (ev.message) lt.speakerError = ev.message;
        renderComicPage();
      } else if (ev.type === "done") {
        state.liveTurn = createEmptyLiveTurn();
        renderComicPage();
      }
    }

    function finishLiveTurn() {
      state.liveTurn = createEmptyLiveTurn();
      renderComicPage();
    }

    function handleKeydown(ev) {
      if (ev.key === "Escape" && state.readerOpen) {
        if (state.coach.thinking) {
          stopCoachThinking();
        } else if (ctx.isVoiceSpeaking()) {
          ctx.stopSpeaking();
        } else {
          closeReader({ restoreFocus: true });
        }
        return true;
      }
      if (!ctx.isComicMode()) return false;
      if (ev.key === "Escape") {
        if (state.moreOpen) {
          setMoreOpen(false);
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
      const tail = svgNode("svg", {class:"comic-reader-tail", viewBox:"0 0 64 48", "aria-hidden":true});
      tail.append(svgNode("path", {d:"M20 48 Q24 24 2 4 Q48 24 56 48"}));
      $("comicReaderBody").parentElement.prepend(tail);
      const caption = $("comicCaption");
      caption.onclick = () => caption.setAttribute("aria-expanded", String(caption.getAttribute("aria-expanded") !== "true"));
      const btnPrev = $("btnComicEarlier");
      const btnNext = $("btnComicLater");
      if (btnPrev) btnPrev.onclick = () => turnPage(-1);
      if (btnNext) btnNext.onclick = () => turnPage(1);

      const btnMore = $("btnComicMore");
      if (btnMore) btnMore.onclick = () => setMoreOpen(!state.moreOpen);
      document.addEventListener("click", event => {
        if (state.moreOpen && !btnMore.contains(event.target) && !$("comicMorePanel").contains(event.target)) {
          setMoreOpen(false);
        }
      }, true);
      const recap = $("btnWhereWasI");
      recap.onclick = () => openCoachWhereWasI(recap);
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
        ["comicMoreReading", () => { setMoreOpen(false); if (ctx.toggleReading) ctx.toggleReading(); }],
        ["comicMoreEnergy", () => { setMoreOpen(false); ctx.toggleEnergy(); }],
        ["comicMoreSound", () => { setMoreOpen(false); ctx.toggleSound(); }],
        ["comicMoreControl", () => { setMoreOpen(false); ctx.toggleControl(); }],
        ["comicMoreCalm", () => { ctx.toggleCalm(); syncMoreMenuState(); }],
        ["comicMorePlan", () => { setMoreOpen(false); ctx.triggerPlan(); }],
        ["comicMoreFix", () => { setMoreOpen(false); ctx.triggerFix(); }],
        ["comicMoreSummarise", () => { setMoreOpen(false); ctx.triggerSummarise(); }],
        ["comicMoreWhereWasI", () => { openCoachWhereWasI(btnMore); }],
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
          if (chk) {
            chk.checked = moreTools.checked;
            chk.dispatchEvent(new Event("change"));
          }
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
      if (state.readerOpen && state.coach.active && !state.coach.thinking) {
        const voice = $("btnCoachPlay") || $("btnCoachStopVoice");
        if (voice) updateCoachVoice(voice, isSpeaking);
      }
    }

    return {
      bindControls,
      render: renderComicPage,
      startLiveTurn,
      onLiveEvent,
      finishLiveTurn,
      openReader,
      openCoachExplainForMessage,
      openCoachWhereWasI,
      closeReader,
      turnPage,
      keepPage() { state.pinnedToLatest = false; },
      showTarget,
      showCover,
      setMoreOpen,
      syncComposerTarget,
      redrawArt() {
        $("comicGrid").querySelectorAll(".comic-panel").forEach(drawPanel);
        $("comicGrid").querySelectorAll(".comic-bubble").forEach(drawBubble);
      },
      syncMoreMenuState,
      syncVoiceSpeaking,
      handleKeydown,
      getDebugState: () => ({
        roundIndex: state.roundIndex,
        totalRounds: state.rounds.length,
        readerOpen: state.readerOpen,
        readerSeatIndex: state.readerSeatIndex,
        coachActive: state.coach.active,
        coachThinking: state.coach.thinking,
        bigAgent: determineBigAgent(state.liveTurn),
        liveActive: state.liveTurn.active,
      }),
    };
  }

  return {
    FIXED_AI_ORDER,
    hasWarning,
    makeShortPreview,
    hostPreview,
    groupMessagesIntoRounds,
    determineBigAgent,
    buildRoundPanels,
    createEmptyLiveTurn,
    createComicController,
  };
});
