(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SplitDeckFocus = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const NOT_SAFE_RE = /\bNOT\s+SAFE\b/;
  const AI_NAMES = {
    claude: "Claude",
    gemini: "Gemini",
    gpt: "GPT",
    host: "Host summary",
    system: "System",
  };

  function isNotSafeText(text) {
    return NOT_SAFE_RE.test(String(text || ""));
  }

  function cleanChatText(kind, text) {
    const raw = String(text || "");
    if (kind === "chat" && typeof window !== "undefined" &&
        window.SplitDeckFormat && typeof window.SplitDeckFormat.stripMissingPrefix === "function") {
      return window.SplitDeckFormat.stripMissingPrefix(raw);
    }
    return raw;
  }

  function latestRoundMessages(messages) {
    if (!Array.isArray(messages) || !messages.length) return [];
    let startIdx = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const snd = messages[i] && messages[i].sender;
      if (snd === "zilla" || snd === "user") {
        startIdx = i + 1;
        break;
      }
    }
    const questionId = messages[startIdx - 1]?.id;
    return messages.slice(startIdx).filter(m => m && m.sender !== "zilla" && m.sender !== "user"
      && (!m.question_id || m.question_id === questionId));
  }

  function buildFocusItems(appState, liveOverlay) {
    const items = [];
    const live = liveOverlay && liveOverlay.active ? liveOverlay : null;

    if (live && live.items && live.items.length) {
      // Live round answers (newest / summary / error prioritized)
      const summary = live.items.find((it) => it.kind === "speaker_summary");
      const others = live.items.filter((it) => it.kind !== "speaker_summary").slice().reverse();
      if (summary) items.push(summary);
      for (const o of others) items.push(o);
      return items;
    }

    const msgs = latestRoundMessages(appState && appState.messages);
    const gate = appState && appState.gate;
    const summaryMsgs = msgs.filter((m) => m.kind === "speaker_summary");
    const lastSummary = summaryMsgs.length ? summaryMsgs[summaryMsgs.length - 1] : null;
    const errorMsgs = msgs.filter((m) => m.kind === "error" || m.kind === "speaker_error");
    const aiMsgs = msgs.filter(
      (m) =>
        m.kind !== "speaker_summary" &&
        m.kind !== "error" &&
        m.kind !== "speaker_error" &&
        m.kind !== "gate_verdict" &&
        m.sender !== "system" &&
        String(m.content || "").trim()
    );
    const gateMsgs = msgs.filter((m) => m.kind === "gate_verdict");
    const lastGateMsg = gateMsgs.length ? gateMsgs[gateMsgs.length - 1] : null;

    const toItem = (m, seatOverride, titleOverride) => {
      const seat = seatOverride || (m.kind === "speaker_summary" ? "host" : (m.sender || "host"));
      const kind = m.kind || "chat";
      const fullText = cleanChatText(kind, m.content).trim();
      const isErr = m.kind === "error" || m.kind === "speaker_error";
      const notSafe = isNotSafeText(fullText);
      return {
        key: `msg:${m.id ?? `${seat}:${m.kind}:${fullText.slice(0, 24)}`}`,
        seat,
        title: titleOverride || (m.kind === "speaker_summary" ? "Host summary" : (AI_NAMES[seat] || seat)),
        kind,
        fullText,
        isError: isErr,
        isNotSafe: notSafe,
        message: m,
      };
    };

    // 1. If a gate NOT SAFE verdict exists in the latest round (or active project gate is NOT SAFE without a newer clean round)
    const gateVerdictStr = String((gate && gate.verdict) || "");
    const hasGateNotSafe = isNotSafeText(gateVerdictStr) || (lastGateMsg && isNotSafeText(lastGateMsg.content));
    if (lastGateMsg && isNotSafeText(lastGateMsg.content)) {
      items.push(toItem(lastGateMsg, "host", "Safety check"));
    } else if (hasGateNotSafe && gate && !lastSummary) {
      const details = Array.isArray(gate.reviews)
        ? gate.reviews
            .map((r) => `${String(r.agent || "").toUpperCase()} (${r.verdict || ""}): ${r.reason || r.text || ""}`.trim())
            .filter(Boolean)
            .join("\n\n")
        : "";
      const full = [gate.verdict, gate.summary, details].filter(Boolean).join("\n\n");
      items.push({
        key: `gate:${gate.verdict}:${gate.summary || ""}`,
        seat: "host",
        title: "Safety check",
        kind: "gate_verdict",
        fullText: full,
        isError: false,
        isNotSafe: true,
        message: null,
      });
    }

    // 2. Host summary if present
    if (lastSummary) {
      items.push(toItem(lastSummary, "host", "Host summary"));
    }

    // 3. Any errors/problems in the latest round (newest first, always shown in full!)
    for (const em of errorMsgs.slice().reverse()) {
      const seat = em.sender && AI_NAMES[em.sender] ? em.sender : "system";
      items.push(toItem(em, seat, `${AI_NAMES[seat] || "Problem"} — Problem`));
    }

    // 4. AI answers in the latest round (newest first so index 0 is the newest answer when there's no host summary!)
    for (const am of aiMsgs.slice().reverse()) {
      items.push(toItem(am));
    }

    // If a NOT SAFE answer exists among AI answers and wasn't already first, keep it clearly flagged
    // (When there's no host summary, newest answer is already first; if there is an error with no summary, error is first!)

    // Deduplicate by key
    const seen = new Set();
    const dedup = [];
    for (const it of items) {
      if (seen.has(it.key)) continue;
      seen.add(it.key);
      dedup.push(it);
    }

    if (!dedup.length) {
      dedup.push({
        key: "welcome",
        seat: "host",
        title: "Focus",
        kind: "welcome",
        fullText: "Ask Claude, Gemini or GPT below. The newest answer will show right here.",
        isError: false,
        isNotSafe: false,
        message: null,
      });
    }
    return dedup;
  }

  function createFocusController(ctx) {
    let active = false;
    let selectedIndex = 0;
    let items = [];
    let lastSignalSignature = "";
    let lastBodyKey = "";
    let lastBodyText = "";
    let returnFocusEl = null;
    let liveOverlay = { active: false, items: [] };

    const $ = (id) => document.getElementById(id);

    function computeAlertBannerText(appState, currentItem) {
      // Problems and NOT SAFE must ALWAYS be visible in full even if user is viewing another item
      const chunks = [];
      const gate = appState && appState.gate;
      if (gate && isNotSafeText(gate.verdict)) {
        const gText = [gate.verdict, gate.summary].filter(Boolean).join(" — ");
        if (!currentItem || !currentItem.fullText.includes(gText)) {
          chunks.push(gText);
        }
      }
      for (const it of items) {
        if (currentItem && it.key === currentItem.key) continue;
        if (it.isError || it.isNotSafe) {
          const line = `${it.title}: ${it.fullText}`;
          if (!chunks.includes(line)) chunks.push(line);
        }
      }
      return chunks.join("\n\n");
    }

    function syncPlayButton() {
      const btn = $("btnFocusPlay");
      if (!btn) return;
      const speaking = Boolean(ctx.isVoiceSpeaking && ctx.isVoiceSpeaking());
      const cur = items[selectedIndex];
      const playable = Boolean(cur && cur.fullText && cur.kind !== "welcome");
      btn.disabled = !playable && !speaking;
      btn.textContent = speaking ? "Stop speaking" : "▶ Play";
      btn.classList.toggle("danger-solid", speaking);
      btn.classList.toggle("secondary", !speaking);
    }

    function render({ resetToNewest = false } = {}) {
      const appState = ctx.getState ? ctx.getState() : null;
      const msgs = (appState && Array.isArray(appState.messages)) ? appState.messages : [];
      const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
      const sig = `${appState?.project?.id || 0}:${msgs.length}:${lastMsg?.id || 0}:${appState?.gate?.verdict || ""}:${liveOverlay.active ? liveOverlay.items.map((x) => x.key + ":" + x.fullText.length).join("|") : ""}`;

      const prevCount = items.length;
      items = buildFocusItems(appState, liveOverlay);

      if (resetToNewest || sig !== lastSignalSignature) {
        selectedIndex = 0;
        lastSignalSignature = sig;
      } else if (selectedIndex >= items.length) {
        selectedIndex = 0;
      }

      const view = $("focusView");
      if (!view) return;

      // Pending approvals line ("1 thing needs your OK") counts ONLY approvals (open questions live in the quiet line).
      const approvals = (appState && Array.isArray(appState.approvals))
        ? appState.approvals.filter((a) => a && a.status === "pending")
        : [];
      const needOkCount = approvals.length;
      const apprBtn = $("focusApprovalBtn");
      if (apprBtn) {
        if (needOkCount > 0) {
          apprBtn.hidden = false;
          apprBtn.textContent = needOkCount === 1
            ? "1 thing needs your OK"
            : `${needOkCount} things need your OK`;
        } else {
          apprBtn.hidden = true;
        }
      }

      const cur = items[selectedIndex] || items[0];
      const card = $("focusCard");
      if (card && cur) {
        card.dataset.seat = cur.seat || "host";
        card.classList.toggle("is-alert", Boolean(cur.isError || cur.isNotSafe));
      }

      const spk = $("focusSpeaker");
      if (spk && cur) spk.textContent = [cur.title || "Focus", cur.message?.auto_info?.label].filter(Boolean).join(" · ");

      const cnt = $("focusCounter");
      if (cnt) {
        if (items.length > 1) {
          cnt.hidden = false;
          cnt.textContent = `${selectedIndex + 1} / ${items.length}`;
        } else {
          cnt.hidden = true;
          cnt.textContent = "";
        }
      }

      const badge = $("focusWarningBadge");
      if (badge && cur) {
        if (cur.isNotSafe) {
          badge.hidden = false;
          badge.textContent = "NOT SAFE";
        } else if (cur.isError) {
          badge.hidden = false;
          badge.textContent = "Problem";
        } else {
          badge.hidden = true;
          badge.textContent = "";
        }
      }

      const alertBanner = $("focusAlertBanner");
      if (alertBanner) {
        const extraAlert = computeAlertBannerText(appState, cur);
        if (extraAlert) {
          alertBanner.hidden = false;
          if (alertBanner.textContent !== extraAlert) {
            alertBanner.textContent = extraAlert;
          }
        } else {
          alertBanner.hidden = true;
          alertBanner.textContent = "";
        }
      }

      const bodyEl = $("focusBody");
      if (bodyEl && cur) {
        const nextText = cur.fullText || "";
        if (lastBodyKey !== cur.key || lastBodyText !== nextText) {
          lastBodyKey = cur.key;
          lastBodyText = nextText;
          if (window.SplitDeckFormat && typeof window.SplitDeckFormat.renderFormattedText === "function") {
            window.SplitDeckFormat.renderFormattedText(bodyEl, nextText);
            window.SplitDeckFormat.appendSources(bodyEl, cur.message?.sources, cur.message?.total_ms, cur.message?.id, cur.seat, cur.message?.file_label, cur.message?.requested_file);
          } else {
            bodyEl.textContent = nextText;
          }
          ctx.addStronger?.(bodyEl, cur.message);
          window.SplitDeckSide?.attach(bodyEl, cur.message);
          window.SplitDeckPass?.attach(bodyEl, cur.message);
        }
      }

      const btnNext = $("btnFocusNext");
      if (btnNext) {
        btnNext.disabled = items.length <= 1;
        btnNext.textContent = items.length > 1 ? `Next (${selectedIndex + 1}/${items.length})` : "Next";
      }

      const btnExplain = $("btnFocusExplain");
      if (btnExplain) {
        const canExplain = Boolean(cur && cur.message && typeof cur.message.id === "number");
        btnExplain.disabled = !canExplain;
        btnExplain.hidden = !canExplain;
      }

      syncPlayButton();
      if (prevCount === 0 && items.length > 0 && active) {
        view.scrollTop = 0;
      }
    }

    function setActive(flag, { triggerEl = null, restoreFocus = false, focusApproval = false } = {}) {
      const next = Boolean(flag);
      if (next === active) return;
      active = next;

      if (active) {
        returnFocusEl = triggerEl || document.activeElement || null;
        if (ctx.closeOverlays) ctx.closeOverlays();
      }

      document.body.classList.toggle("focus-mode", active);
      const view = $("focusView");
      if (view) view.setAttribute("aria-hidden", active ? "false" : "true");
      const btn = $("btnFocus");
      if (btn) btn.setAttribute("aria-pressed", active ? "true" : "false");
      if (ctx.syncQuestionsSlot) ctx.syncQuestionsSlot();

      if (window.SplitDeckSounds && typeof window.SplitDeckSounds.setFocusMode === "function") {
        window.SplitDeckSounds.setFocusMode(active);
      }

      if (active) {
        render({ resetToNewest: true });
        const focusTarget = $("focusApprovalBtn") && !$("focusApprovalBtn").hidden
          ? $("focusApprovalBtn")
          : $("btnLeaveFocus");
        if (focusTarget) focusTarget.focus();
      } else {
        if (focusApproval && ctx.revealApproval) {
          ctx.revealApproval();
        } else if (restoreFocus && returnFocusEl && document.contains(returnFocusEl)) {
          try { returnFocusEl.focus(); } catch { /* ignore */ }
        }
        returnFocusEl = null;
      }
    }

    function startLiveTurn() {
      liveOverlay = { active: true, items: [] };
      if (active) render({ resetToNewest: false });
    }

    function upsertLiveItem(item) {
      const idx = liveOverlay.items.findIndex((x) => x.key === item.key);
      if (idx >= 0) liveOverlay.items[idx] = item;
      else liveOverlay.items.push(item);
    }

    function onLiveEvent(ev) {
      if (!ev || !ev.type) return;
      if (ev.type === "agent_delta" && ev.agent) {
        liveOverlay.active = true;
        const key = `live:${ev.agent}`;
        const existing = liveOverlay.items.find((x) => x.key === key);
        const rawText = (existing ? (existing.rawText ?? existing.fullText) : "") + String(ev.delta || "");
        const text = cleanChatText("chat", rawText);
        upsertLiveItem({
          key,
          seat: ev.agent,
          title: AI_NAMES[ev.agent] || ev.agent,
          kind: "chat",
          rawText,
          fullText: text,
          isError: false,
          isNotSafe: isNotSafeText(text),
          message: null,
        });
        if (active) render({ resetToNewest: true });
      } else if (ev.type === "agent_reply" && ev.agent) {
        liveOverlay.active = true;
        const msg = ev.message || null;
        const isErr = !ev.ok || (msg && msg.kind === "error");
        const kind = isErr ? "error" : ((msg && msg.kind) || "chat");
        const fullText = msg ? cleanChatText(kind, msg.content) : String(ev.error || "");
        upsertLiveItem({
          key: `live:${ev.agent}`,
          seat: ev.agent,
          title: isErr ? `${AI_NAMES[ev.agent] || ev.agent} — Problem` : (AI_NAMES[ev.agent] || ev.agent),
          kind,
          fullText,
          isError: isErr,
          isNotSafe: isNotSafeText(fullText),
          message: msg,
        });
        if (active) render({ resetToNewest: true });
      } else if (ev.type === "speaker_summary" && ev.message) {
        liveOverlay.active = true;
        const fullText = String(ev.message.content || "");
        upsertLiveItem({
          key: "live:speaker_summary",
          seat: "host",
          title: "Host summary",
          kind: "speaker_summary",
          fullText,
          isError: false,
          isNotSafe: isNotSafeText(fullText),
          message: ev.message,
        });
        if (active) render({ resetToNewest: true });
      } else if (ev.type === "done") {
        liveOverlay = { active: false, items: [] };
        if (active) render({ resetToNewest: true });
      }
    }

    function finishLiveTurn() {
      liveOverlay = { active: false, items: [] };
      if (active) render({ resetToNewest: true });
    }

    function bindControls() {
      const btnTop = $("btnFocus");
      if (btnTop) btnTop.onclick = () => setActive(!active, { triggerEl: btnTop });

      const btnMore = $("comicMoreFocus");
      if (btnMore) btnMore.onclick = () => setActive(true, { triggerEl: $("btnComicMore") });

      const btnLeave = $("btnLeaveFocus");
      if (btnLeave) btnLeave.onclick = () => setActive(false, { restoreFocus: true });

      const btnApproval = $("focusApprovalBtn");
      if (btnApproval) btnApproval.onclick = () => setActive(false, { focusApproval: true });

      const btnNext = $("btnFocusNext");
      if (btnNext) {
        btnNext.onclick = () => {
          if (items.length <= 1) return;
          if (ctx.stopSpeaking) ctx.stopSpeaking();
          selectedIndex = (selectedIndex + 1) % items.length;
          render({ resetToNewest: false });
        };
      }

      const btnPlay = $("btnFocusPlay");
      if (btnPlay) {
        btnPlay.onclick = () => {
          if (ctx.isVoiceSpeaking && ctx.isVoiceSpeaking()) {
            if (ctx.stopSpeaking) ctx.stopSpeaking();
            return;
          }
          const cur = items[selectedIndex];
          if (!cur || !cur.fullText || cur.kind === "welcome") return;
          if (ctx.speakText) {
            ctx.speakText(cur.fullText, { manual: true, playButton: btnPlay, targetEl: $("focusBody") });
          }
        };
      }

      const btnExplain = $("btnFocusExplain");
      if (btnExplain) {
        btnExplain.onclick = () => {
          const cur = items[selectedIndex];
          if (!cur || !cur.message || typeof cur.message.id !== "number") return;
          if (ctx.openCoachExplain) {
            ctx.openCoachExplain(cur.message, btnExplain);
          }
        };
      }
    }

    return {
      bindControls,
      enter: (triggerEl) => setActive(true, { triggerEl }),
      leave: (opts) => setActive(false, opts),
      toggle: (triggerEl) => setActive(!active, { triggerEl }),
      isActive: () => active,
      render,
      syncVoiceState: syncPlayButton,
      startLiveTurn,
      onLiveEvent,
      finishLiveTurn,
      getItems: () => items.slice(),
      getSelectedIndex: () => selectedIndex,
    };
  }

  return {
    buildFocusItems,
    createFocusController,
  };
});
