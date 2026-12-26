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

  const ICONS = {
    look: '<path d="M12 3a9 9 0 1 0 0 18c2 0 1-3 3-3h3a3 3 0 0 0 3-3A9 9 0 0 0 12 3Z"/><circle cx="8" cy="10" r="1"/><circle cx="13" cy="7.5" r="1"/>',
    voice: '<path d="M4 10v4h4l5 4V6L8 10H4ZM17 9a4 4 0 0 1 0 6M19.5 6a8 8 0 0 1 0 12"/>',
    read: '<path d="M12 6C9 4 6 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1Zm0 0v14"/>',
    ais: '<circle cx="12" cy="6" r="3"/><circle cx="6" cy="17" r="3"/><circle cx="18" cy="17" r="3"/>',
    web: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .8-1 1.7M12 17h.01"/>',
  };

  const SECTIONS = [
    { key: "look", label: "Look", color: "#ff8ac0" },
    { key: "voice", label: "Voice and sound", color: "#ffb05c" },
    { key: "read", label: "Reading", color: "#ffe27a" },
    { key: "ais", label: "The three AIs", color: "#8fe8bd" },
    { key: "web", label: "Web and files", color: "#8dc3ff" },
    { key: "code", label: "Code room", color: "#c4a5ff" },
    { key: "help", label: "Help", color: "#d9d2dc" },
  ];

  const VALID_SECTIONS = new Set(SECTIONS.map((s) => s.key));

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

  function createSettingsController() {
    const saved = readStore(STORAGE_SECTION, "look");
    const state = {
      open: false,
      built: false,
      section: VALID_SECTIONS.has(saved) ? saved : "look",
      returnFocusEl: null,
      nodes: {},
    };

    const $ = (id) => document.getElementById(id);

    function makeNode(tag, attrs, text) {
      const node = document.createElement(tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (v === undefined || v === null) continue;
          if (k === "className") node.className = String(v);
          else if (k === "hidden") node.hidden = Boolean(v);
          else node.setAttribute(k, String(v));
        }
      }
      if (text !== undefined && text !== null) {
        node.textContent = String(text);
      }
      return node;
    }

    function closeUnderlyingOverlaysQuietly() {
      // Close menus/panels without touching voice playback, running rounds, or chatInput.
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
      const main = state.nodes.main;
      if (!main) return;
      const meta = SECTIONS.find((s) => s.key === key) || SECTIONS[0];
      main.style.setProperty("--c", meta.color);
      main.replaceChildren();
      const heading = makeNode("h2", { className: "st-h2", id: "settingsSectionTitle" }, meta.label);
      main.append(heading);
    }

    function selectSection(key, { enterNarrow = false, persist = true } = {}) {
      const next = VALID_SECTIONS.has(key) ? key : "look";
      state.section = next;
      if (persist) writeStore(STORAGE_SECTION, next);
      renderNav();
      renderSectionBody(next);
      if (state.nodes.root) {
        if (enterNarrow) {
          state.nodes.root.classList.add("in-section");
        }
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

    function buildShell() {
      if (state.built) return;
      state.built = true;

      // 1. Settings trigger button in List header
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

      // 2. Settings trigger button as FIRST button in Comic "More" panel
      const moreGrid = document.querySelector("#comicMorePanel .comic-more-grid");
      if (moreGrid && !$("comicMoreSettings")) {
        const btnMoreSettings = makeNode(
          "button",
          {
            id: "comicMoreSettings",
            type: "button",
            className: "d pearl",
          },
          "Settings"
        );
        moreGrid.insertBefore(btnMoreSettings, moreGrid.firstChild);
        btnMoreSettings.addEventListener("click", () => {
          open({ triggerEl: $("btnComicMore") || btnMoreSettings });
        });
        state.nodes.btnMoreSettings = btnMoreSettings;
      }

      // 3. Full-page Settings overlay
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

      // Capture-phase keydown so Escape closes Settings WITHOUT triggering app.js stopSpeaking(),
      // and global shortcuts like 'f' or arrow keys do not leak behind Settings.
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

    function open({ triggerEl = null, section = null } = {}) {
      buildShell();
      state.returnFocusEl = triggerEl || document.activeElement || null;
      closeUnderlyingOverlaysQuietly();

      const savedSec = section || readStore(STORAGE_SECTION, state.section);
      state.section = VALID_SECTIONS.has(savedSec) ? savedSec : "look";
      state.open = true;

      if (state.nodes.root) {
        // Below 700px always start on the section list (Back hidden); from 700px list & section sit side by side.
        state.nodes.root.classList.remove("in-section");
        state.nodes.root.setAttribute("aria-hidden", "false");
      }
      document.body.classList.add("settings-open");
      if (state.nodes.btnHeader) {
        state.nodes.btnHeader.setAttribute("aria-expanded", "true");
      }

      selectSection(state.section, { enterNarrow: false, persist: false });

      const firstFocus =
        (state.nodes.nav && state.nodes.nav.querySelector(`[data-settings-section="${state.section}"]`)) ||
        state.nodes.btnClose;
      if (firstFocus) {
        try { firstFocus.focus(); } catch { /* ignore */ }
      }
    }

    function close({ restoreFocus = true } = {}) {
      if (!state.open) return;
      state.open = false;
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
      if (restoreFocus && target && document.body.contains(target)) {
        try { target.focus(); } catch { /* ignore */ }
      }
    }

    return {
      buildShell,
      open,
      close,
      selectSection,
      backToList,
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
    createSettingsController,
    getController: () => defaultController,
    init,
  };
});
