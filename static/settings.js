(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SplitDeckSettings = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const STORAGE_SECTION = "splitdeck.settings.section";
  const STORAGE_HOST = "splitdeck.host";
  const STORAGE_CODE_FOLDER = "splitdeck.codeRoom.folder";
  const STORAGE_CODE_FONT = "splitdeck.codeRoom.fontSize";

  const CODE_FONT_SIZES = [
    { key: "small", label: "Small", px: 15 },
    { key: "normal", label: "Normal", px: 17 },
    { key: "big", label: "Big", px: 21 },
  ];

  const ICONS = {
    look: '<path d="M12 3a9 9 0 1 0 0 18c2 0 1-3 3-3h3a3 3 0 0 0 3-3A9 9 0 0 0 12 3Z"/><circle cx="8" cy="10" r="1"/><circle cx="13" cy="7.5" r="1"/>',
    voice: '<path d="M4 10v4h4l5 4V6L8 10H4ZM17 9a4 4 0 0 1 0 6M19.5 6a8 8 0 0 1 0 12"/>',
    keys: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M8 14h8"/>',
    read: '<path d="M12 6C9 4 6 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1Zm0 0v14"/>',
    ais: '<circle cx="12" cy="6" r="3"/><circle cx="6" cy="17" r="3"/><circle cx="18" cy="17" r="3"/>',
    web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .8-1 1.7M12 17h.01"/>',
  };

  const SECTIONS = [
    { key: "look", label: "Look", color: "#ff8ac0" },
    { key: "voice", label: "Voice and sound", color: "#ffb05c" },
    { key: "keys", label: "Keys", color: "#ff9d8a" },
    { key: "read", label: "Reading", color: "#ffe27a" },
    { key: "ais", label: "The three AIs", color: "#8fe8bd" },
    { key: "web", label: "Web and files", color: "#8dc3ff" },
    { key: "code", label: "Code room", color: "#c4a5ff" },
    { key: "help", label: "Help", color: "#d9d2dc" },
  ];

  const AI_CARDS = [
    { key: "claude", name: "Claude", img: "/static/look/orb_claude_still.webp", color: "#ff9a4a" },
    { key: "gemini", name: "Gemini", img: "/static/look/orb_gemini_still.webp", color: "#86b0ff" },
    { key: "gpt", name: "GPT", img: "/static/look/orb_gpt_still.webp", color: "#5fe0a6" },
  ];

  const VALID_SECTIONS = new Set(SECTIONS.map((s) => s.key));
  const AUTH_ERROR_RE =
    /please sign in|log\s*in again|login required|not authenticated|unauthorized|auth login|codex login|not connected|\b401\b/i;

  function readStore(key, fallback) {
    try {
      const v = window.localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      window.localStorage.setItem(key, String(value));
    } catch {
      /* ignore storage errors */
    }
  }

  function hasOpenProject() {
    try {
      // eslint-disable-next-line no-undef
      if (typeof currentProjectId !== "undefined") return Boolean(currentProjectId);
    } catch {
      /* ignore */
    }
    if (typeof document === "undefined") return false;
    const badge = document.getElementById("stageBadge");
    if (badge && badge.textContent && badge.textContent.trim().toLowerCase() !== "no project") {
      return true;
    }
    const roles = document.getElementById("rolesBar");
    if (roles && roles.style.display && roles.style.display !== "none") {
      return true;
    }
    return false;
  }

  function getLiveAppState() {
    try {
      // eslint-disable-next-line no-undef
      if (typeof currentState !== "undefined" && currentState) return currentState;
    } catch {
      /* ignore */
    }
    return null;
  }

  function getLiveUsageData() {
    try {
      // eslint-disable-next-line no-undef
      if (typeof lastUsageData !== "undefined" && lastUsageData) return lastUsageData;
    } catch {
      /* ignore */
    }
    return null;
  }

  function computePercentLeft(provider) {
    const wins = Array.isArray(provider?.windows) ? provider.windows : [];
    let best = null;
    for (const w of wins) {
      if (!w || w.status !== "ok" || typeof w.percent_left !== "number" || !Number.isFinite(w.percent_left)) {
        continue;
      }
      const pct = Math.max(0, Math.min(100, Math.round(w.percent_left)));
      if (best === null || pct < best) best = pct;
    }
    return best;
  }

  /**
   * Honest login status: returns "Log in again" ONLY when SplitDeck really knows it
   * from the last answer for that AI or from /api/usage. Otherwise returns "".
   */
  function detectAiLoginWarning(agent, usageData, appState) {
    const provider = usageData && usageData.providers && usageData.providers[agent];
    if (provider && typeof provider === "object") {
      if (provider.needs_login === true || provider.login_required === true || provider.logged_in === false) {
        return "Log in again";
      }
      if (typeof provider.note === "string" && AUTH_ERROR_RE.test(provider.note)) {
        return "Log in again";
      }
    }
    const messages = Array.isArray(appState?.messages) ? appState.messages : [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m || typeof m !== "object") continue;
      if (m.kind === "speaker_summary" || m.kind === "speaker_error" || m.kind === "gate_verdict") continue;
      const errMatch = String(m.content || "").match(/^(CLAUDE|GEMINI|GPT)\s+did not answer/i);
      const owner =
        m.sender === agent
          ? agent
          : m.error_agent === agent
            ? agent
            : errMatch && errMatch[1].toLowerCase() === agent
              ? agent
              : null;
      if (owner !== agent) continue;
      if (m.kind === "error" && AUTH_ERROR_RE.test(String(m.content || ""))) {
        return "Log in again";
      }
      // Most recent message for this agent was NOT a login error.
      return "";
    }
    return "";
  }

  function mapCodeFontToKey(rawPx) {
    const n = parseInt(rawPx, 10);
    if (!Number.isFinite(n)) return "normal";
    if (n <= 15) return "small";
    if (n >= 20) return "big";
    return "normal";
  }

  function dispatchRealEvent(el, type) {
    if (!el) return;
    el.dispatchEvent(new Event(type, { bubbles: true }));
  }

  function createSettingsController() {
    const saved = readStore(STORAGE_SECTION, "look");
    const state = {
      open: false,
      built: false,
      section: VALID_SECTIONS.has(saved) ? saved : "look",
      returnFocusEl: null,
      pickerReturnFocusEl: null,
      nodes: {},
      cleanups: [],
      syncFns: [],
      usageCache: null,
      voiceStatusCache: null,
      healthCache: null,
      codeStatusCache: null,
    };

    const $ = (id) => document.getElementById(id);

    function makeNode(tag, attrs, text) {
      const node = document.createElement(tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (v === undefined || v === null) continue;
          if (k === "className") node.className = String(v);
          else if (k === "hidden") node.hidden = Boolean(v);
          else if (k === "disabled") node.disabled = Boolean(v);
          else node.setAttribute(k, String(v));
        }
      }
      if (text !== undefined && text !== null) {
        node.textContent = String(text);
      }
      return node;
    }

    function clearSectionBindings() {
      while (state.cleanups.length) {
        const fn = state.cleanups.pop();
        try { fn(); } catch { /* ignore */ }
      }
      state.syncFns.length = 0;
    }

    function on(target, event, handler, opts) {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(event, handler, opts);
      state.cleanups.push(() => target.removeEventListener(event, handler, opts));
    }

    function observe(target, options, handler) {
      if (!target || typeof MutationObserver === "undefined") return;
      const mo = new MutationObserver(handler);
      mo.observe(target, options);
      state.cleanups.push(() => mo.disconnect());
    }

    let syncQueued = false;
    function syncAll() {
      for (const fn of state.syncFns) {
        try { fn(); } catch { /* ignore */ }
      }
    }

    function scheduleSync() {
      if (syncQueued) return;
      syncQueued = true;
      Promise.resolve().then(() => {
        syncQueued = false;
        if (state.open) syncAll();
      });
    }

    function registerSync(fn) {
      state.syncFns.push(fn);
      try { fn(); } catch { /* ignore */ }
    }

    function makeRow(title, desc, controlEl, { rowId = null, controlKey = null } = {}) {
      const row = makeNode("div", {
        className: "st-row",
        ...(rowId ? { id: rowId } : {}),
        ...(controlKey ? { "data-settings-row": controlKey } : {}),
      });
      const textWrap = makeNode("div", { className: "st-row-text" });
      textWrap.append(makeNode("b", null, title));
      const descSpan = makeNode("span", null, desc || "");
      if (!desc) descSpan.hidden = true;
      textWrap.append(descSpan);
      row.append(textWrap);
      if (controlEl) row.append(controlEl);
      row._descSpan = descSpan;
      row._baseDesc = desc || "";
      return row;
    }

    function setRowProjectLock(row, locked, controlEl) {
      row.classList.toggle("is-locked", locked);
      if (controlEl) {
        if ("disabled" in controlEl) controlEl.disabled = locked;
        controlEl.setAttribute("aria-disabled", String(locked));
      }
      if (row._descSpan) {
        if (locked) {
          row._descSpan.textContent = "Open a project first";
          row._descSpan.hidden = false;
        } else {
          row._descSpan.textContent = row._baseDesc;
          row._descSpan.hidden = !row._baseDesc;
        }
      }
    }

    // -----------------------------------------------------------------------
    // One-Truth Binding Primitives
    // -----------------------------------------------------------------------

    function buildCheckboxSwitchRow({
      realId,
      title,
      desc = "",
      ariaLabel = title,
      invert = false,
      needsProject = false,
      watchIds = [],
      getDesc = null,
    }) {
      const real = $(realId);
      if (!real) return null;

      const sw = makeNode("button", {
        type: "button",
        className: "st-sw",
        role: "switch",
        "aria-checked": "false",
        "aria-label": ariaLabel,
        "data-mirror-for": realId,
      });
      const row = makeRow(title, desc, sw, { controlKey: realId });

      const sync = () => {
        const currentReal = $(realId);
        if (!currentReal) return;
        const checked = Boolean(currentReal.checked);
        const uiVal = invert ? !checked : checked;
        sw.setAttribute("aria-checked", String(uiVal));
        const projectBlocked = needsProject && !hasOpenProject();
        if (projectBlocked) {
          setRowProjectLock(row, true, sw);
        } else {
          setRowProjectLock(row, false, sw);
          const isDisabled = Boolean(currentReal.disabled);
          sw.disabled = isDisabled;
          sw.setAttribute("aria-disabled", String(isDisabled));
          row.classList.toggle("is-locked", isDisabled);
          if (typeof getDesc === "function" && row._descSpan) {
            const dyn = getDesc(currentReal);
            row._descSpan.textContent = dyn || "";
            row._descSpan.hidden = !dyn;
          }
        }
      };

      sw.addEventListener("click", () => {
        const currentReal = $(realId);
        if (!currentReal || sw.disabled || currentReal.disabled) return;
        if (needsProject && !hasOpenProject()) return;
        const curUi = sw.getAttribute("aria-checked") === "true";
        const nextUi = !curUi;
        currentReal.checked = invert ? !nextUi : nextUi;
        dispatchRealEvent(currentReal, "change");
        scheduleSync();
      });

      on(real, "change", scheduleSync);
      on(real, "input", scheduleSync);
      observe(real, { attributes: true, attributeFilter: ["disabled", "checked"] }, scheduleSync);
      for (const wid of watchIds) {
        const w = $(wid);
        if (!w) continue;
        on(w, "change", scheduleSync);
        on(w, "click", scheduleSync);
        observe(w, { attributes: true, attributeFilter: ["aria-pressed", "disabled", "checked"] }, scheduleSync);
      }

      registerSync(sync);
      return row;
    }

    function buildSelectRow({ realId, title, desc = "", ariaLabel = title, asButtons = false }) {
      const real = $(realId);
      if (!real) return null;

      if (asButtons) {
        const grp = makeNode("div", {
          className: "st-group",
          role: "group",
          "aria-label": ariaLabel,
          "data-mirror-for": realId,
        });
        const row = makeRow(title, desc, grp, { controlKey: realId });

        const renderOptions = () => {
          const currentReal = $(realId);
          if (!currentReal) return;
          const opts = Array.from(currentReal.options || []);
          grp.replaceChildren();
          for (const opt of opts) {
            const active = currentReal.value === opt.value;
            const b = makeNode(
              "button",
              {
                type: "button",
                className: active ? "on" : "",
                "aria-pressed": String(active),
                "data-opt-value": opt.value,
                disabled: Boolean(currentReal.disabled),
              },
              opt.textContent
            );
            b.addEventListener("click", () => {
              const target = $(realId);
              if (!target || target.disabled) return;
              target.value = opt.value;
              dispatchRealEvent(target, "change");
              scheduleSync();
            });
            grp.append(b);
          }
        };

        on(real, "change", scheduleSync);
        observe(real, { childList: true, subtree: true, attributes: true }, scheduleSync);
        registerSync(renderOptions);
        return row;
      }

      const sel = makeNode("select", {
        "aria-label": ariaLabel,
        "data-mirror-for": realId,
      });
      const row = makeRow(title, desc, sel, { controlKey: realId });

      const sync = () => {
        const currentReal = $(realId);
        if (!currentReal) return;
        const realOpts = Array.from(currentReal.options || []);
        const same =
          sel.options.length === realOpts.length &&
          realOpts.every((o, i) => sel.options[i].value === o.value && sel.options[i].textContent === o.textContent);
        if (!same) {
          sel.replaceChildren();
          for (const opt of realOpts) {
            sel.append(makeNode("option", { value: opt.value }, opt.textContent));
          }
        }
        sel.value = currentReal.value;
        sel.disabled = Boolean(currentReal.disabled);
      };

      sel.addEventListener("change", () => {
        const currentReal = $(realId);
        if (!currentReal || currentReal.disabled) return;
        currentReal.value = sel.value;
        dispatchRealEvent(currentReal, "change");
        scheduleSync();
      });

      on(real, "change", scheduleSync);
      observe(real, { childList: true, subtree: true, attributes: true }, scheduleSync);
      registerSync(sync);
      return row;
    }

    function buildRangeRow({ realId, title, desc = "", ariaLabel = title, formatValue = null }) {
      const real = $(realId);
      if (!real) return null;

      const wrap = makeNode("div", { className: "st-range-wrap" });
      const rng = makeNode("input", {
        type: "range",
        min: real.min || "0",
        max: real.max || "1",
        step: real.step || "0.05",
        "aria-label": ariaLabel,
        "data-mirror-for": realId,
      });
      const valSpan = makeNode("span", { className: "st-range-val" }, "");
      wrap.append(rng, valSpan);
      const row = makeRow(title, desc, wrap, { controlKey: realId });

      const sync = () => {
        const currentReal = $(realId);
        if (!currentReal) return;
        if (currentReal.min !== "") rng.min = currentReal.min;
        if (currentReal.max !== "") rng.max = currentReal.max;
        if (currentReal.step !== "") rng.step = currentReal.step;
        rng.value = currentReal.value;
        rng.disabled = Boolean(currentReal.disabled);
        valSpan.textContent = typeof formatValue === "function" ? formatValue(currentReal.value) : String(currentReal.value);
      };

      const push = (evType) => {
        const currentReal = $(realId);
        if (!currentReal || currentReal.disabled) return;
        currentReal.value = rng.value;
        dispatchRealEvent(currentReal, evType);
        valSpan.textContent = typeof formatValue === "function" ? formatValue(currentReal.value) : String(currentReal.value);
        scheduleSync();
      };

      rng.addEventListener("input", () => push("input"));
      rng.addEventListener("change", () => push("change"));

      on(real, "input", scheduleSync);
      on(real, "change", scheduleSync);
      observe(real, { attributes: true, attributeFilter: ["disabled", "min", "max", "step"] }, scheduleSync);
      registerSync(sync);
      return row;
    }

    function buildToggleButtonSwitchRow({
      realId,
      title,
      desc = "",
      ariaLabel = title,
      readChecked,
      extraObserveBody = false,
    }) {
      const real = $(realId);
      if (!real) return null;

      const sw = makeNode("button", {
        type: "button",
        className: "st-sw",
        role: "switch",
        "aria-checked": "false",
        "aria-label": ariaLabel,
        "data-mirror-for": realId,
      });
      const row = makeRow(title, desc, sw, { controlKey: realId });

      const sync = () => {
        const currentReal = $(realId);
        if (!currentReal) return;
        const onNow = Boolean(readChecked(currentReal));
        sw.setAttribute("aria-checked", String(onNow));
        sw.disabled = Boolean(currentReal.disabled);
      };

      sw.addEventListener("click", () => {
        const currentReal = $(realId);
        if (!currentReal || currentReal.disabled) return;
        currentReal.click();
        scheduleSync();
      });

      on(real, "click", scheduleSync);
      observe(real, { attributes: true, attributeFilter: ["aria-pressed", "class", "disabled"] }, scheduleSync);
      if (extraObserveBody && document.body) {
        observe(document.body, { attributes: true, attributeFilter: ["class"] }, scheduleSync);
      }
      registerSync(sync);
      return row;
    }

    function buildReadingButtonGroupRow({ attr, title, desc = "", ariaLabel = title }) {
      const panel = $("readingPanel");
      if (!panel) return null;
      const realBtns = Array.from(panel.querySelectorAll(`[data-${attr}]`));
      if (!realBtns.length) return null;

      const grp = makeNode("div", {
        className: "st-group",
        role: "group",
        "aria-label": ariaLabel,
        "data-mirror-for": `data-${attr}`,
      });
      const row = makeRow(title, desc, grp, { controlKey: `data-${attr}` });

      const proxyBtns = realBtns.map((realBtn) => {
        const val = realBtn.getAttribute(`data-${attr}`);
        const b = makeNode(
          "button",
          {
            type: "button",
            "data-read-mirror-attr": attr,
            "data-read-mirror-val": val,
            "aria-pressed": "false",
          },
          realBtn.textContent.trim()
        );
        b.addEventListener("click", () => {
          const target = panel.querySelector(`[data-${attr}="${val}"]`);
          if (target) target.click();
          scheduleSync();
        });
        grp.append(b);
        return { btn: b, val };
      });

      const sync = () => {
        for (const item of proxyBtns) {
          const target = panel.querySelector(`[data-${attr}="${item.val}"]`);
          const active = Boolean(
            target && (target.classList.contains("active") || target.getAttribute("aria-pressed") === "true")
          );
          item.btn.classList.toggle("on", active);
          item.btn.setAttribute("aria-pressed", String(active));
        }
      };

      observe(panel, { subtree: true, attributes: true, attributeFilter: ["class", "aria-pressed"] }, scheduleSync);
      registerSync(sync);
      return row;
    }

    // -----------------------------------------------------------------------
    // Free local Windows voice sample (NEVER calls ElevenLabs or /api/voice/speak)
    // -----------------------------------------------------------------------

    async function playFreeWindowsVoiceSample(statusEl) {
      if (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== "function") {
        if (statusEl) {
          statusEl.textContent = "Free Windows voice is not available in this browser.";
          statusEl.hidden = false;
        }
        return false;
      }
      const pickLocal = () => {
        const voices = window.speechSynthesis.getVoices() || [];
        const locals = voices.filter((v) => v && v.localService === true);
        return locals.find((v) => /^en\b/i.test(v.lang || "")) || locals[0] || null;
      };
      let chosen = pickLocal();
      if (!chosen && !(window.speechSynthesis.getVoices() || []).length) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            window.speechSynthesis.removeEventListener?.("voiceschanged", onChange);
            resolve();
          };
          const onChange = () => {
            if (pickLocal()) finish();
          };
          const timer = setTimeout(finish, 600);
          window.speechSynthesis.addEventListener?.("voiceschanged", onChange);
          onChange();
        });
        chosen = pickLocal();
      }
      if (!chosen) {
        if (statusEl) {
          statusEl.textContent = "No free local Windows voice found in this browser.";
          statusEl.hidden = false;
        }
        return false;
      }
      try {
        window.speechSynthesis.cancel();
        const utt = new window.SpeechSynthesisUtterance("Hello! This is the free Windows voice.");
        utt.voice = chosen;
        const volEl = $("voiceVolume");
        const spdEl = $("voiceSpeed");
        const vol = volEl ? parseFloat(volEl.value) : 0.85;
        const spd = spdEl ? parseFloat(spdEl.value) : 1.1;
        utt.volume = Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : 0.85;
        utt.rate = Number.isFinite(spd) ? Math.max(0.5, Math.min(2.0, spd)) : 1.1;
        window.speechSynthesis.speak(utt);
        if (statusEl) {
          statusEl.textContent = `Playing with ${chosen.name || "Windows voice"}`;
          statusEl.hidden = false;
        }
        return true;
      } catch {
        if (statusEl) {
          statusEl.textContent = "Could not play the free Windows voice.";
          statusEl.hidden = false;
        }
        return false;
      }
    }

    // -----------------------------------------------------------------------
    // Section Renderers (All 7 sections)
    // -----------------------------------------------------------------------

    function renderLookSection(main) {
      // 1. Punk or Alien (#deckLook)
      const deckLook = $("deckLook");
      if (deckLook) {
        const pics = makeNode("div", {
          className: "st-pics",
          role: "group",
          "aria-label": "Look",
          "data-mirror-for": "deckLook",
        });
        const choices = [
          { value: "punk", label: "Punk", img: "/static/look/punk_host.webp" },
          { value: "alien", label: "Alien", img: "/static/look/alien_host.webp" },
        ];
        const btns = choices.map((c) => {
          const b = makeNode("button", {
            type: "button",
            "data-look-choice": c.value,
            "aria-pressed": "false",
          });
          const img = makeNode("span", { className: "st-pic-img", "aria-hidden": "true" });
          img.style.setProperty("--p", `url("${c.img}")`);
          const lbl = makeNode("span", null, c.label);
          b.append(img, lbl);
          b.addEventListener("click", () => {
            const real = $("deckLook");
            if (!real) return;
            real.value = c.value;
            dispatchRealEvent(real, "change");
            scheduleSync();
          });
          pics.append(b);
          return { value: c.value, btn: b };
        });

        const syncLook = () => {
          const real = $("deckLook");
          const cur = real ? real.value : document.body.classList.contains("comic-theme-punk") ? "punk" : "alien";
          for (const item of btns) {
            const active = item.value === cur;
            item.btn.classList.toggle("on", active);
            item.btn.setAttribute("aria-pressed", String(active));
          }
        };
        on(deckLook, "change", scheduleSync);
        observe(document.body, { attributes: true, attributeFilter: ["class"] }, scheduleSync);
        registerSync(syncLook);
        main.append(pics);
      }

      // 2. Host: Hood, Roadie or Tape machine (splitdeck.host, #comicMoreSwapHost)
      const swapHostBtn = $("comicMoreSwapHost");
      if (swapHostBtn) {
        const grp = makeNode("div", {
          className: "st-group",
          role: "group",
          "aria-label": "Host",
          "data-mirror-for": "comicMoreSwapHost",
        });
        const hosts = [["hood", "Hood"], ["roadie", "Roadie"], ["tape", "Tape machine"]].map(([value, name]) =>
          ({ value, btn: makeNode("button", { type: "button", "data-host-choice": value, "aria-pressed": "false" }, name) }));
        grp.append(...hosts.map((item) => item.btn));

        const currentHost = () => readStore(STORAGE_HOST, "hood");
        // The real button goes round all hosts, so press it until the right one is there.
        const chooseHost = (want) => {
          for (let i = 0; i < hosts.length && currentHost() !== want; i++) $("comicMoreSwapHost").click();
          scheduleSync();
        };
        for (const item of hosts) item.btn.addEventListener("click", () => chooseHost(item.value));

        const syncHost = () => {
          const cur = currentHost();
          for (const { value, btn } of hosts) {
            btn.classList.toggle("on", value === cur);
            btn.setAttribute("aria-pressed", String(value === cur));
          }
        };
        on(swapHostBtn, "click", scheduleSync);
        if ($("btnSwapHost")) on($("btnSwapHost"), "click", scheduleSync);
        if ($("btnHostStage")) on($("btnHostStage"), "click", scheduleSync);
        if ($("hostMask")) observe($("hostMask"), { attributes: true, attributeFilter: ["class", "alt"] }, scheduleSync);
        registerSync(syncHost);
        main.append(makeRow("Host", "Who talks to you", grp, { controlKey: "comicMoreSwapHost" }));
      }

      // 3. Conversation: Comic or List (#btnViewComic, #btnViewList)
      const btnComic = $("btnViewComic");
      const btnList = $("btnViewList");
      if (btnComic && btnList) {
        const grp = makeNode("div", {
          className: "st-group",
          role: "group",
          "aria-label": "Conversation",
          "data-mirror-for": "btnViewComic",
        });
        const cBtn = makeNode("button", { type: "button", "data-view-choice": "comic", "aria-pressed": "false" }, "Comic");
        const lBtn = makeNode("button", { type: "button", "data-view-choice": "list", "aria-pressed": "false" }, "List");
        grp.append(cBtn, lBtn);

        cBtn.addEventListener("click", () => {
          const r = $("btnViewComic");
          if (r) r.click();
          scheduleSync();
        });
        lBtn.addEventListener("click", () => {
          const r = $("btnViewList");
          if (r) r.click();
          scheduleSync();
        });

        const syncView = () => {
          const isList = document.body.classList.contains("view-list");
          cBtn.classList.toggle("on", !isList);
          cBtn.setAttribute("aria-pressed", String(!isList));
          lBtn.classList.toggle("on", isList);
          lBtn.setAttribute("aria-pressed", String(isList));
        };
        on(btnComic, "click", scheduleSync);
        on(btnList, "click", scheduleSync);
        observe(document.body, { attributes: true, attributeFilter: ["class"] }, scheduleSync);
        registerSync(syncView);
        main.append(makeRow("Conversation", "How answers are shown", grp, { controlKey: "btnViewComic" }));
      }

      // 4. Calm (#btnCalm)
      const calmRow = buildToggleButtonSwitchRow({
        realId: "btnCalm",
        title: "Calm",
        desc: "Nothing moves",
        ariaLabel: "Calm",
        readChecked: (real) => real.getAttribute("aria-pressed") === "true",
        extraObserveBody: true,
      });
      if (calmRow) main.append(calmRow);
    }

    function renderVoiceSection(main) {
      const hear = makeNode("button", { id: "settingsHearRobot", type: "button", "data-mirror-for": "btnTestRobotVoice" }, "Play");
      hear.addEventListener("click", () => $("btnTestRobotVoice").click());
      const rows = [
        buildCheckboxSwitchRow({
          realId: "chkVoiceEnabled",
          title: "Host speaks",
          desc: "Reads the short answer to you",
        }),
        buildSelectRow({
          realId: "voiceChoice",
          title: "Voice",
        }),
        buildCheckboxSwitchRow({
          realId: "robotVoice",
          title: "Robot voice",
          desc: "Roadie and the Tape machine have their own voice",
        }),
        makeRow("Hear the robot", "Uses about 100 letters of the voice limit", hear),
        buildSelectRow({
          realId: "voiceTone",
          title: "Tone",
        }),
        buildRangeRow({
          realId: "voiceSpeed",
          title: "Speed",
          formatValue: (v) => `${Number(v || 1.1).toFixed(2).replace(/0$/, "")}x`,
        }),
        buildRangeRow({
          realId: "voiceVolume",
          title: "Loudness",
          formatValue: (v) => `${Math.round(Number(v || 0) * 100)}%`,
        }),
        buildCheckboxSwitchRow({
          realId: "hostCharacter",
          title: "Speak as the host",
          desc: "Only for My voice.",
          watchIds: ["voiceChoice"],
          getDesc: () => {
            const hint = $("hostCharacterHint");
            return hint ? hint.textContent.trim() : "Only for My voice.";
          },
        }),
        buildSelectRow({
          realId: "coachStyle",
          title: "Coach style",
          desc: "How the coach talks",
          asButtons: true,
        }),
        buildCheckboxSwitchRow({
          realId: "chkCoachAutoSpeak",
          title: "Coach speaks by itself",
          desc: "Reads coach help after you press",
        }),
        buildCheckboxSwitchRow({
          realId: "chkSoundsEnabled",
          title: "Small sounds",
          desc: "When something is sent or done",
        }),
        buildRangeRow({
          realId: "soundsVolume",
          title: "Small sounds loudness",
          formatValue: (v) => `${Math.round(Number(v || 0) * 100)}%`,
        }),
      ];
      for (const r of rows) {
        if (r) main.append(r);
      }

      // Try it (free Windows voice ONLY — never calls ElevenLabs)
      liveMode.settings(main, makeRow, makeNode);
      const btnPlay = makeNode("button", { id: "settingsVoicePlay", type: "button" }, "Play");
      const tryRow = makeRow("Try it", "Uses the free Windows voice", btnPlay, { controlKey: "voicePlayFree" });
      const playStatus = makeNode("div", { id: "settingsVoicePlayStatus", className: "st-status", role: "status", hidden: true }, "");
      tryRow.append(playStatus);
      btnPlay.addEventListener("click", () => playFreeWindowsVoiceSample(playStatus));
      main.append(tryRow);

      // Monthly voice limit (#voiceLimitInput, #btnSaveVoiceLimit) with "used so far"
      const limitInput = $("voiceLimitInput");
      const saveBtn = $("btnSaveVoiceLimit");
      if (limitInput && saveBtn) {
        const form = makeNode("div", { className: "st-inline-form" });
        const inp = makeNode("input", {
          id: "settingsVoiceLimitInput",
          type: "number",
          min: limitInput.min || "0",
          max: limitInput.max || "5000000",
          step: limitInput.step || "1000",
          "aria-label": "Monthly voice limit",
          "data-mirror-for": "voiceLimitInput",
        });
        const btn = makeNode("button", { id: "settingsVoiceLimitSave", type: "button", "data-mirror-for": "btnSaveVoiceLimit" }, "Save");
        form.append(inp, btn);

        const row = makeRow("Monthly voice limit", "", form, { controlKey: "voiceLimitInput" });

        const syncLimit = () => {
          const curInp = $("voiceLimitInput");
          if (curInp && document.activeElement !== inp) {
            inp.value = curInp.value;
          }
          const usageEl = $("voiceUsageText");
          const usedText = usageEl ? usageEl.textContent.trim() : "";
          const fallbackUsed = state.voiceStatusCache
            ? `${Number(state.voiceStatusCache.chars_used_month || 0).toLocaleString()} / ${Number(
                state.voiceStatusCache.monthly_limit || 0
              ).toLocaleString()} chars`
            : "";
          const label = usedText || fallbackUsed;
          row._descSpan.textContent = label ? `Used so far: ${label}` : "";
          row._descSpan.hidden = !label;
        };

        btn.addEventListener("click", () => {
          const curInp = $("voiceLimitInput");
          const curBtn = $("btnSaveVoiceLimit");
          if (!curInp || !curBtn) return;
          curInp.value = inp.value;
          dispatchRealEvent(curInp, "input");
          dispatchRealEvent(curInp, "change");
          curBtn.click();
          scheduleSync();
        });

        on(limitInput, "input", scheduleSync);
        on(limitInput, "change", scheduleSync);
        if ($("voiceUsageText")) {
          observe($("voiceUsageText"), { childList: true, characterData: true, subtree: true }, scheduleSync);
        }
        registerSync(syncLimit);
        main.append(row);

        // Refresh /api/voice/status quietly so "used so far" is current
        fetch("/api/voice/status", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((st) => {
            if (!st) return;
            state.voiceStatusCache = st;
            if (state.open && state.section === "voice") {
              const usageEl = $("voiceUsageText");
              if (usageEl) {
                usageEl.textContent = `${Number(st.chars_used_month || 0).toLocaleString()} / ${Number(
                  st.monthly_limit || 0
                ).toLocaleString()} chars`;
              }
              scheduleSync();
            }
          })
          .catch(() => {});
      }
    }

    function renderReadingSection(main) {
      // Live preview box using the real body CSS reading variables
      const preview = makeNode("div", {
        id: "settingsReadingPreview",
        className: "st-paper",
        "aria-label": "Reading preview",
      });
      const previewInner = makeNode("div", { className: "st-paper-inner" });
      const lead = makeNode("b", null, "This is how answers will look.");
      const br = document.createElement("br");
      const sub = document.createTextNode("Short lines and enough space make reading easier.");
      previewInner.append(lead, br, sub);
      preview.append(previewInner);
      main.append(preview);

      const groups = [
        ["read-preset", "Quick choice"],
        ["read-font", "Letters"],
        ["read-size", "Size"],
        ["read-leading", "Line space"],
        ["read-tracking", "Letter space"],
        ["read-measure", "Line length"],
        ["read-paper", "Paper"],
      ];
      for (const [attr, title] of groups) {
        const row = buildReadingButtonGroupRow({ attr, title });
        if (row) main.append(row);
      }

      const readAlongRow = buildCheckboxSwitchRow({
        realId: "chkReadAlong",
        title: "Read along",
        desc: "Marks the word that is spoken",
      });
      if (readAlongRow) main.append(readAlongRow);

      const resetBtn = $("btnReadingReset");
      if (resetBtn) {
        const b = makeNode("button", { type: "button", "data-mirror-for": "btnReadingReset" }, "Back to normal");
        b.addEventListener("click", () => {
          const cur = $("btnReadingReset");
          if (cur) cur.click();
          scheduleSync();
        });
        main.append(makeRow("Back to normal", "Returns reading choices to default", b, { controlKey: "btnReadingReset" }));
      }
    }

    function showPickerScrim(show) {
      let scrim = $("settingsPickerScrim");
      if (show) {
        if (!scrim) {
          scrim = makeNode("div", { id: "settingsPickerScrim", className: "settings-picker-scrim" });
          scrim.addEventListener("click", () => {
            const closeBtn = $("btnCloseModelPicker");
            if (closeBtn) closeBtn.click();
          });
          document.body.append(scrim);
        }
        scrim.hidden = false;
      } else if (scrim) {
        scrim.hidden = true;
      }
    }

    function renderAisSection(main) {
      const cardRefs = [];
      const mode = makeNode("select", { id: "strengthMode" });
      for (const option of ["Save", "Balanced", "Best"]) {
        mode.append(makeNode("option", { value: option.toLowerCase() }, option));
      }
      const label = makeNode("label", { className: "auto-setting" }, "Project strength ");
      label.append(mode);
      main.append(label);
      const hints = makeNode("input", { type: "checkbox", id: "usageHintsEnabled" });
      hints.checked = readStore("splitdeck.usageHints", "on") !== "off";
      hints.onchange = () => {
        writeStore("splitdeck.usageHints", hints.checked ? "on" : "off");
        updateUsageHint();
      };
      const hintLabel = makeNode("label", { className: "auto-setting" });
      hintLabel.append(hints, "Show usage hints before sending");
      main.append(hintLabel);
      mode.onchange = async () => {
        const project = getLiveAppState()?.project;
        if (!project) return;
        mode.disabled = true;
        try {
          const result = await api("/api/projects/" + project.id + "/settings", {
            method: "PATCH", body: JSON.stringify({ strength_mode: mode.value }),
          });
          if (getLiveAppState()?.project.id === project.id) {
            getLiveAppState().project.strength_mode = result.state.project.strength_mode;
          }
        } catch (error) {
          showRoundNotice(error.message);
        } finally {
          syncCards();
        }
      };

      for (const ai of AI_CARDS) {
        const card = makeNode("div", { className: "st-ai", "data-settings-ai": ai.key });
        card.style.setProperty("--a", ai.color);

        const img = makeNode("img", { src: ai.img, alt: "" });
        const info = makeNode("div", { className: "st-ai-info" });
        const head = makeNode("div", { className: "st-ai-head" });
        const nameEl = makeNode("b", null, ai.name);
        const stateEl = makeNode("span", { className: "st-no", "data-ai-state": ai.key, hidden: true }, "");
        head.append(nameEl, stateEl);

        const bar = makeNode("div", { className: "st-bar", "aria-hidden": "true" });
        const barFill = makeNode("i", null);
        barFill.style.width = "0%";
        bar.append(barFill);

        const pctEl = makeNode("span", { className: "st-say", "data-ai-pct": ai.key }, "not known");
        info.append(head, bar, pctEl);

        const btnCol = makeNode("div", { className: "st-ai-btn-col" });
        const realPicker = document.querySelector(`[data-model-picker="${ai.key}"]`);
        let modelBtn = null;
        let lockNote = null;
        if (realPicker) {
          modelBtn = makeNode(
            "button",
            {
              type: "button",
              "data-settings-model-btn": ai.key,
              "aria-haspopup": "dialog",
              "aria-label": `Choose ${ai.name} model`,
            },
            realPicker.textContent.trim() || "Auto"
          );
          lockNote = makeNode("span", { className: "st-lock-note", hidden: true }, "Open a project first");
          modelBtn.addEventListener("click", () => {
            if (modelBtn.disabled || !hasOpenProject()) return;
            const target = document.querySelector(`[data-model-picker="${ai.key}"]`);
            if (!target) return;
            state.pickerReturnFocusEl = modelBtn;
            target.click();
            const picker = $("modelPickerPanel");
            if (picker && picker.classList.contains("open")) {
              showPickerScrim(true);
              const firstSel = $("pickerModelSelect") || $("btnCloseModelPicker");
              if (firstSel) {
                try { firstSel.focus(); } catch { /* ignore */ }
              }
            }
          });
          btnCol.append(modelBtn, lockNote);
        }

        card.append(img, info, btnCol);
        main.append(card);
        cardRefs.push({ ai, card, stateEl, barFill, pctEl, modelBtn, lockNote });
      }

      const syncCards = () => {
        const usageData = state.usageCache || getLiveUsageData();
        const appState = getLiveAppState();
        const projOpen = hasOpenProject();
        mode.disabled = !projOpen;
        mode.value = appState?.project?.strength_mode || "balanced";
        for (const ref of cardRefs) {
          const provider = usageData && usageData.providers && usageData.providers[ref.ai.key];
          const pct = computePercentLeft(provider);
          if (pct === null) {
            ref.barFill.style.width = "0%";
            ref.pctEl.textContent = "not known";
          } else {
            ref.barFill.style.width = `${pct}%`;
            ref.pctEl.textContent = `${pct}% left`;
          }

          const loginWarn = detectAiLoginWarning(ref.ai.key, usageData, appState);
          ref.stateEl.textContent = loginWarn;
          ref.stateEl.hidden = !loginWarn;

          if (ref.modelBtn) {
            const realPicker = document.querySelector(`[data-model-picker="${ref.ai.key}"]`);
            setModelButtonText(ref.modelBtn, realPicker?.textContent.trim() || "Auto");
            ref.modelBtn.disabled = !projOpen;
            ref.modelBtn.setAttribute("aria-disabled", String(!projOpen));
            ref.card.classList.toggle("is-locked", !projOpen);
            if (ref.lockNote) ref.lockNote.hidden = projOpen;
          }
        }
      };

      // Observe real model picker panel open/close + model trigger labels
      const picker = $("modelPickerPanel");
      if (picker) {
        observe(picker, { attributes: true, attributeFilter: ["class"] }, () => {
          const isOpen = picker.classList.contains("open");
          showPickerScrim(state.open && isOpen);
          if (!isOpen && state.open) {
            scheduleSync();
            const ret = state.pickerReturnFocusEl;
            state.pickerReturnFocusEl = null;
            if (ret && document.body.contains(ret)) {
              try { ret.focus(); } catch { /* ignore */ }
            }
          }
        });
      }
      document.querySelectorAll("[data-model-picker]").forEach((btn) => {
        observe(btn, { childList: true, characterData: true, subtree: true }, scheduleSync);
      });

      const btnCheck = makeNode("button", { id: "settingsCheckUsage", type: "button" }, "Check now");
      const checkRow = makeRow("Look again", "Checks usage and login. Costs nothing.", btnCheck, { controlKey: "usageRefresh" });
      main.append(checkRow);

      const loadFreshUsage = async () => {
        btnCheck.disabled = true;
        try {
          const res = await fetch("/api/usage", { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            state.usageCache = data;
            try {
              // eslint-disable-next-line no-undef
              if (typeof renderUsagePanel === "function") renderUsagePanel(data);
            } catch {
              /* ignore */
            }
            if (state.open && state.section === "ais") syncCards();
          }
        } catch {
          /* keep existing honest state */
        } finally {
          btnCheck.disabled = false;
        }
      };

      btnCheck.addEventListener("click", () => loadFreshUsage());
      registerSync(syncCards);
      loadFreshUsage();
    }

    function renderWebSection(main) {
      // #toolsMaster and #trustSearch are omitted cleanly when absent (no error).
      const masterRow = buildCheckboxSwitchRow({
        realId: "toolsMaster",
        title: "Use tools",
        desc: "One switch for files and web",
        watchIds: ["comicMoreUseTools", "comicMoreWeb", "chkUseTools", "btnWeb"],
      });
      if (masterRow) main.append(masterRow);

      const filesRow = buildCheckboxSwitchRow({
        realId: "comicMoreUseTools",
        title: "Files",
        desc: "AIs may read the files of this project",
        needsProject: true,
        watchIds: ["chkUseTools", "comicMoreWeb", "btnWeb", "toolsMaster"],
      });
      if (filesRow) main.append(filesRow);

      const webRow = buildCheckboxSwitchRow({
        realId: "comicMoreWeb",
        title: "Always search the web",
        desc: "Normally off: the AI searches by itself when it needs to",
        watchIds: ["btnWeb", "chkUseTools", "comicMoreUseTools", "toolsMaster"],
      });
      if (webRow) main.append(webRow);

      const askRow = buildCheckboxSwitchRow({
        realId: "trustSearch",
        title: "Ask before a search",
        desc: "Shows you the search question first",
        invert: true,
      });
      if (askRow) main.append(askRow);

      main.append(makeRow("Always on", "No AI ever gets your files and the web at the same time.", null, { controlKey: "webFilesRule" }));
    }

    function getCodeRoomController() {
      if (window.SplitDeckCodeRoom && typeof window.SplitDeckCodeRoom.getActiveController === "function") {
        const c = window.SplitDeckCodeRoom.getActiveController();
        if (c) return c;
      }
      try {
        // eslint-disable-next-line no-undef
        if (typeof codeRoomController !== "undefined" && codeRoomController) return codeRoomController;
      } catch {
        /* ignore */
      }
      return null;
    }

    function readCodeRoomToken() {
      if (window.SplitDeckCodeRoom && typeof window.SplitDeckCodeRoom.readCodeToken === "function") {
        return window.SplitDeckCodeRoom.readCodeToken();
      }
      const meta = document.querySelector('meta[name="splitdeck-code-token"]');
      return meta ? String(meta.getAttribute("content") || "").trim() : "";
    }

    function renderCodeSection(main) {
      // 1. Practice folder (saved ONLY when pressing Save, validated by server, protects unsaved code)
      const form = makeNode("div", { className: "st-inline-form st-folder-form" });
      const folderInput = makeNode("input", {
        id: "settingsCodeFolderInput",
        type: "text",
        "aria-label": "Practice folder",
        placeholder: "Folder path",
      });
      const btnSave = makeNode("button", { id: "settingsCodeFolderSave", type: "button" }, "Save");
      form.append(folderInput, btnSave);

      const folderRow = makeRow("Practice folder", "Only files in here can run", form, { controlKey: "codeRoomFolder" });
      const folderStatus = makeNode("div", { id: "settingsCodeFolderStatus", className: "st-status", role: "status", hidden: true }, "");
      const unsavedBox = makeNode("div", { id: "settingsCodeUnsavedBox", className: "st-confirm-box", role: "alert", hidden: true });
      folderRow.append(folderStatus, unsavedBox);

      const getSavedFolder = () => {
        const stored = readStore(STORAGE_CODE_FOLDER, "");
        if (stored) return stored;
        const cr = getCodeRoomController();
        if (cr && typeof cr.getFolderPath === "function" && cr.getFolderPath()) return cr.getFolderPath();
        return (state.codeStatusCache && state.codeStatusCache.default_folder) || "";
      };

      folderInput.value = getSavedFolder();

      const setFolderStatus = (msg, kind = "") => {
        folderStatus.className = kind ? `st-status ${kind}` : "st-status";
        folderStatus.textContent = String(msg || "");
        folderStatus.hidden = !msg;
      };

      const clearUnsavedBox = () => {
        unsavedBox.hidden = true;
        unsavedBox.replaceChildren();
      };

      fetch("/api/code/status", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (!st || !st.ok) return;
          state.codeStatusCache = st;
          if (!readStore(STORAGE_CODE_FOLDER, "") && st.default_folder && document.activeElement !== folderInput) {
            folderInput.value = st.default_folder;
          }
        })
        .catch(() => {});

      const commitFolder = (canonicalFolder, exists) => {
        writeStore(STORAGE_CODE_FOLDER, canonicalFolder);
        const cr = getCodeRoomController();
        if (cr && typeof cr.applyExternalFolder === "function") {
          cr.applyExternalFolder(canonicalFolder);
        }
        folderInput.value = canonicalFolder;
        clearUnsavedBox();
        setFolderStatus(
          exists ? "Folder saved. Code room will open this folder next." : "Folder saved. It will be created when you make a new file.",
          "is-ok"
        );
      };

      const promptUnsavedCode = (canonicalFolder, exists, cr) => {
        const fname = (cr && typeof cr.getOpenFile === "function" && cr.getOpenFile()) || "your open file";
        unsavedBox.replaceChildren();
        unsavedBox.append(
          makeNode("p", null, `You have unsaved code in ${fname}. Save it before changing the practice folder?`)
        );
        const actions = makeNode("div", { className: "st-group" });
        const btnSaveSwitch = makeNode("button", { id: "settingsCodeSaveAndSwitch", type: "button", className: "on" }, "Save code and switch");
        const btnDiscardSwitch = makeNode("button", { id: "settingsCodeDiscardAndSwitch", type: "button" }, "Switch without saving");
        const btnCancel = makeNode("button", { id: "settingsCodeCancelSwitch", type: "button" }, "Cancel");

        btnSaveSwitch.addEventListener("click", async () => {
          btnSaveSwitch.disabled = true;
          btnDiscardSwitch.disabled = true;
          btnCancel.disabled = true;
          const ok = cr && typeof cr.saveUnsavedCode === "function" ? await cr.saveUnsavedCode() : false;
          if (ok) {
            commitFolder(canonicalFolder, exists);
          } else {
            clearUnsavedBox();
            folderInput.value = getSavedFolder();
            setFolderStatus(
              `Could not save ${fname} because it changed outside SplitDeck. Open the code room to choose what to keep.`,
              "is-error"
            );
          }
        });
        btnDiscardSwitch.addEventListener("click", () => {
          if (cr && typeof cr.discardUnsavedCode === "function") cr.discardUnsavedCode();
          commitFolder(canonicalFolder, exists);
        });
        btnCancel.addEventListener("click", () => {
          clearUnsavedBox();
          folderInput.value = getSavedFolder();
          setFolderStatus("Kept your old folder and unsaved code.");
        });

        actions.append(btnSaveSwitch, btnDiscardSwitch, btnCancel);
        unsavedBox.append(actions);
        unsavedBox.hidden = false;
        try { btnSaveSwitch.focus(); } catch { /* ignore */ }
      };

      const saveFolder = async () => {
        clearUnsavedBox();
        const raw = folderInput.value.trim();
        const prevFolder = getSavedFolder();
        btnSave.disabled = true;
        setFolderStatus("Checking folder...");
        try {
          const qs = raw ? `?folder=${encodeURIComponent(raw)}` : "";
          const token = readCodeRoomToken();
          const headers = token ? { "X-SplitDeck-Code-Token": token } : {};
          const res = await fetch(`/api/code/files${qs}`, { cache: "no-store", headers });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            setFolderStatus(data.detail || "That folder cannot be used. Kept your old folder.", "is-error");
            return;
          }
          const canonical = String(data.folder || raw);
          const cr = getCodeRoomController();
          const folderChanged = canonical.toLowerCase() !== String(prevFolder || "").toLowerCase();
          if (folderChanged && cr && typeof cr.hasUnsavedCode === "function" && cr.hasUnsavedCode()) {
            setFolderStatus("");
            promptUnsavedCode(canonical, Boolean(data.exists), cr);
            return;
          }
          commitFolder(canonical, Boolean(data.exists));
        } catch {
          setFolderStatus("Could not check that folder right now. Kept your old folder.", "is-error");
        } finally {
          btnSave.disabled = false;
        }
      };

      btnSave.addEventListener("click", saveFolder);
      folderInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          saveFolder();
        }
      });
      main.append(folderRow);

      // 2. Text size (splitdeck.codeRoom.fontSize)
      const sizeGrp = makeNode("div", {
        className: "st-group",
        role: "group",
        "aria-label": "Text size of the code",
        "data-mirror-for": STORAGE_CODE_FONT,
      });
      const sizeBtns = CODE_FONT_SIZES.map((opt) => {
        const b = makeNode(
          "button",
          { type: "button", "data-code-font-choice": opt.key, "data-code-font-px": String(opt.px), "aria-pressed": "false" },
          opt.label
        );
        b.addEventListener("click", () => {
          writeStore(STORAGE_CODE_FONT, String(opt.px));
          const cr = getCodeRoomController();
          if (cr && typeof cr.applyExternalFontSize === "function") {
            cr.applyExternalFontSize(opt.px);
          }
          scheduleSync();
        });
        sizeGrp.append(b);
        return { opt, btn: b };
      });
      const syncCodeFont = () => {
        const curKey = mapCodeFontToKey(readStore(STORAGE_CODE_FONT, "17"));
        for (const item of sizeBtns) {
          const active = item.opt.key === curKey;
          item.btn.classList.toggle("on", active);
          item.btn.setAttribute("aria-pressed", String(active));
        }
      };
      registerSync(syncCodeFont);
      main.append(makeRow("Text size of the code", "", sizeGrp, { controlKey: STORAGE_CODE_FONT }));

      // 3. Open the code room (#btnCode)
      const realCodeBtn = $("btnCode");
      if (realCodeBtn) {
        const btnOpen = makeNode("button", { id: "settingsOpenCodeRoom", type: "button", "data-mirror-for": "btnCode" }, "Open");
        btnOpen.addEventListener("click", () => {
          close({ restoreFocus: false });
          const target = $("btnCode");
          if (target) target.click();
        });
        main.append(makeRow("Open the code room", "", btnOpen, { controlKey: "btnCode" }));
      }
    }

    function renderHelpSection(main) {
      main.append(makeRow("Something is stuck", "Close SplitDeck and start it again", null, { controlKey: "helpStuck" }));

      const loginRow = makeRow("Claude needs a login", "", null, { controlKey: "helpLogin" });
      loginRow._descSpan.hidden = false;
      loginRow._descSpan.replaceChildren(
        document.createTextNode("Type this in PowerShell: "),
        makeNode("b", { className: "st-inline-code" }, "claude auth login")
      );
      main.append(loginRow);

      // Voice key: ONLY "Found" or "Not found". Never show the key or any input field.
      const keyBadge = makeNode("span", { id: "settingsVoiceKeyState", className: "st-say" }, "Checking...");
      main.append(makeRow("Voice key", "SplitDeck never shows the key", keyBadge, { controlKey: "helpVoiceKey" }));

      const applyVoiceKey = (st) => {
        if (!st || typeof st !== "object") {
          keyBadge.className = "st-no";
          keyBadge.textContent = "Not found";
          return;
        }
        const found = Boolean(st.has_key);
        keyBadge.className = found ? "st-ok" : "st-no";
        keyBadge.textContent = found ? "Found" : "Not found";
      };

      if (state.voiceStatusCache) applyVoiceKey(state.voiceStatusCache);
      fetch("/api/voice/status", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (st) state.voiceStatusCache = st;
          if (state.open && state.section === "help") applyVoiceKey(st);
        })
        .catch(() => {
          if (state.open && state.section === "help") applyVoiceKey(null);
        });

      // Version from /api/health
      const verEl = makeNode("b", { id: "settingsAppVersion" }, (state.healthCache && state.healthCache.version) || "...");
      main.append(makeRow("Version", "", verEl, { controlKey: "helpVersion" }));

      fetch("/api/health", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((h) => {
          if (h) state.healthCache = h;
          if (state.open && state.section === "help") {
            verEl.textContent = (h && h.version) || "not known";
          }
        })
        .catch(() => {
          if (state.open && state.section === "help") {
            verEl.textContent = "not known";
          }
        });
    }

    function renderNav() {
      const nav = state.nodes.nav;
      if (!nav) return;
      nav.replaceChildren();
      for (const sec of SECTIONS) {
        const btn = makeNode("button", {
          type: "button",
          "data-settings-section": sec.key,
          ...(sec.key === state.section ? { "aria-current": "page" } : {}),
        });
        btn.style.setProperty("--c", sec.color);
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("aria-hidden", "true");
        svg.innerHTML = ICONS[sec.key] || "";
        btn.append(svg, document.createTextNode(sec.label));
        btn.addEventListener("click", () => selectSection(sec.key, { enterNarrow: true }));
        nav.append(btn);
      }
    }

    function renderSectionBody(key) {
      clearSectionBindings();
      const main = state.nodes.main;
      if (!main) return;
      const meta = SECTIONS.find((s) => s.key === key) || SECTIONS[0];
      main.style.setProperty("--c", meta.color);
      main.replaceChildren();
      main.append(makeNode("h2", { className: "st-h2", id: "settingsSectionTitle" }, meta.label));

      if (key === "look") renderLookSection(main);
      else if (key === "voice") renderVoiceSection(main);
      else if (key === "keys") keyPad.settings(main, makeRow, makeNode);
      else if (key === "read") renderReadingSection(main);
      else if (key === "ais") renderAisSection(main);
      else if (key === "web") renderWebSection(main);
      else if (key === "code") renderCodeSection(main);
      else if (key === "help") renderHelpSection(main);
    }

    function selectSection(key, { enterNarrow = false, persist = true } = {}) {
      const next = VALID_SECTIONS.has(key) ? key : "look";
      state.section = next;
      if (persist) writeStore(STORAGE_SECTION, next);
      renderNav();
      renderSectionBody(next);
      if (state.nodes.root && enterNarrow) {
        state.nodes.root.classList.add("in-section");
      }
      if (state.nodes.main) {
        state.nodes.main.scrollTop = 0;
        if (enterNarrow && window.innerWidth < 700) {
          try { state.nodes.main.focus({ preventScroll: true }); } catch { /* ignore */ }
        }
      }
    }

    function backToList() {
      if (state.nodes.root) {
        state.nodes.root.classList.remove("in-section");
      }
      const curBtn = state.nodes.nav && state.nodes.nav.querySelector(`[data-settings-section="${state.section}"]`);
      if (curBtn) {
        try { curBtn.focus(); } catch { /* ignore */ }
      }
    }

    function closeUnderlyingOverlaysQuietly() {
      const more = $("comicMorePanel");
      if (more && more.classList.contains("open")) {
        const closeMore = $("btnCloseComicMore");
        if (closeMore) closeMore.click();
      }
      const layout = $("layout");
      if (layout && (layout.classList.contains("map-drawer-open") || layout.classList.contains("projects-drawer-open"))) {
        const closeMap = $("btnCloseMap");
        if (closeMap) closeMap.click();
      }
      for (const [panelId, closeId] of [
        ["energyPanel", "btnCloseEnergy"],
        ["soundPanel", "btnCloseSound"],
        ["readingPanel", "btnCloseReading"],
      ]) {
        const p = $(panelId);
        if (p && p.classList.contains("open")) {
          const btn = $(closeId);
          if (btn) btn.click();
        }
      }
    }

    function buildShell() {
      if (state.built) return;
      state.built = true;

      const headerActions = document.querySelector(".deck-header .header-actions");
      if (headerActions && !$("btnSettings")) {
        const btnHeader = makeNode(
          "button",
          {
            id: "btnSettings",
            type: "button",
            className: "d plate hdr-btn",
            "aria-expanded": "false",
          },
          "Settings"
        );
        const beforeNode = $("btnMap") || $("btnComicMore") || null;
        headerActions.insertBefore(btnHeader, beforeNode);
        btnHeader.addEventListener("click", () => {
          if (state.open) close();
          else open({ triggerEl: btnHeader });
        });
        state.nodes.btnHeader = btnHeader;
      }

      const moreGrid = document.querySelector('#comicMorePanel [data-more="first"]');
      if (moreGrid && !$("comicMoreSettings")) {
        const btnMoreSettings = makeNode(
          "button",
          {
            id: "comicMoreSettings",
            type: "button",
            className: "d plate",
          },
          "Settings"
        );
        moreGrid.insertBefore(btnMoreSettings, moreGrid.firstChild);
        btnMoreSettings.addEventListener("click", () => {
          open({ triggerEl: $("btnComicMore") || btnMoreSettings });
        });
        state.nodes.btnMoreSettings = btnMoreSettings;
      }

      const rootEl = makeNode("section", {
        id: "settingsView",
        className: "settings-view",
        role: "dialog",
        "aria-modal": "true",
        "aria-hidden": "true",
        "aria-labelledby": "settingsMainTitle",
      });

      const shell = makeNode("div", { className: "st-set" });
      const top = makeNode("div", { className: "st-top" });
      const btnBack = makeNode("button", { id: "settingsBack", type: "button" }, "Back");
      const title = makeNode("h1", { id: "settingsMainTitle", className: "st-title" }, "Settings");
      const btnClose = makeNode("button", { id: "settingsClose", type: "button" }, "Close");
      top.append(btnBack, title, btnClose);

      const mid = makeNode("div", { className: "st-mid" });
      const nav = makeNode("nav", { className: "st-nav", "aria-label": "Settings sections" });
      const main = makeNode("div", {
        id: "settingsSectionBody",
        className: "st-main",
        role: "region",
        "aria-labelledby": "settingsSectionTitle",
        tabindex: "-1",
      });
      mid.append(nav, main);

      shell.append(top, mid);
      rootEl.append(shell);
      document.body.append(rootEl);

      btnBack.addEventListener("click", () => backToList());
      btnClose.addEventListener("click", () => close());

      state.nodes.root = rootEl;
      state.nodes.btnBack = btnBack;
      state.nodes.btnClose = btnClose;
      state.nodes.nav = nav;
      state.nodes.main = main;

      document.addEventListener(
        "keydown",
        (ev) => {
          if (!state.open) return;
          if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            const picker = $("modelPickerPanel");
            if (picker && picker.classList.contains("open")) {
              const closePicker = $("btnCloseModelPicker");
              if (closePicker) closePicker.click();
              return;
            }
            close();
            return;
          }
          const tag = (ev.target && ev.target.tagName) || "";
          const insideSettings = Boolean(state.nodes.root && state.nodes.root.contains(ev.target));
          const insidePicker = Boolean($("modelPickerPanel") && $("modelPickerPanel").contains(ev.target));
          if (!insideSettings && !insidePicker) return;
          if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
            if (ev.key.toLowerCase() === "f" || ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
              ev.stopImmediatePropagation();
            }
          }
        },
        true
      );
    }

    function open({ triggerEl = null, section = null, direct = false } = {}) {
      buildShell();
      if (triggerEl) {
        state.returnFocusEl = triggerEl;
      } else if (!state.open) {
        const active = document.activeElement;
        state.returnFocusEl =
          active && (!state.nodes.root || !state.nodes.root.contains(active)) ? active : null;
      }
      closeUnderlyingOverlaysQuietly();

      const savedSec = section || readStore(STORAGE_SECTION, state.section);
      state.section = VALID_SECTIONS.has(savedSec) ? savedSec : "look";
      state.open = true;

      if (state.nodes.root) {
        state.nodes.root.classList.remove("in-section");
        state.nodes.root.setAttribute("aria-hidden", "false");
      }
      document.body.classList.add("settings-open");
      if (state.nodes.btnHeader) {
        state.nodes.btnHeader.setAttribute("aria-expanded", "true");
      }

      selectSection(state.section, { enterNarrow: direct, persist: false });

      const firstFocus =
        (direct && window.innerWidth < 700 && state.nodes.main) ||
        (state.nodes.nav && state.nodes.nav.querySelector(`[data-settings-section="${state.section}"]`)) ||
        state.nodes.btnClose;
      if (firstFocus) {
        try { firstFocus.focus(); } catch { /* ignore */ }
      }
    }

    function close({ restoreFocus = true } = {}) {
      if (!state.open) return;
      state.open = false;
      clearSectionBindings();
      showPickerScrim(false);
      const picker = $("modelPickerPanel");
      if (picker && picker.classList.contains("open")) {
        const closePicker = $("btnCloseModelPicker");
        if (closePicker) closePicker.click();
      }
      document.body.classList.remove("settings-open");
      if (state.nodes.root) {
        state.nodes.root.setAttribute("aria-hidden", "true");
        state.nodes.root.classList.remove("in-section");
      }
      if (state.nodes.btnHeader) {
        state.nodes.btnHeader.setAttribute("aria-expanded", "false");
      }
      const target = state.returnFocusEl;
      state.returnFocusEl = null;
      if (restoreFocus) {
        const isVisible = (el) =>
          Boolean(el && document.body.contains(el) && (!state.nodes.root || !state.nodes.root.contains(el)) && el.getClientRects().length > 0);
        const focusTarget = isVisible(target)
          ? target
          : isVisible(state.nodes.btnHeader)
            ? state.nodes.btnHeader
            : isVisible($("btnComicMore"))
              ? $("btnComicMore")
              : null;
        if (focusTarget) {
          try { focusTarget.focus(); } catch { /* ignore */ }
        }
      }
    }

    return {
      buildShell,
      open,
      close,
      selectSection,
      backToList,
      syncAll,
      isOpen: () => state.open,
      getSection: () => state.section,
      SECTIONS,
    };
  }

  let defaultController = null;
  function init() {
    if (typeof document === "undefined") return null;
    if (!defaultController) {
      defaultController = createSettingsController();
      defaultController.buildShell();
    }
    return defaultController;
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
      init();
    }
  }

  return {
    SECTIONS,
    ICONS,
    STORAGE_SECTION,
    hasOpenProject,
    computePercentLeft,
    detectAiLoginWarning,
    mapCodeFontToKey,
    createSettingsController,
    getController: () => defaultController,
    init,
  };
});
