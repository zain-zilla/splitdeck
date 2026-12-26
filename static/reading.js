(function (global) {
  "use strict";

  const STORAGE_KEY = "splitdeck.reading.v2";

  const FONTS = {
    atkinson: '"Atkinson Hyperlegible Next", system-ui, -apple-system, "Segoe UI", sans-serif',
    lexend: '"Lexend", system-ui, -apple-system, "Segoe UI", sans-serif',
  };
  const SIZES = { sm: "0.9", md: "1", lg: "1.15", xl: "1.3" };
  const LEADINGS = { normal: "1.45", more: "1.65", most: "1.85" };
  const TRACKINGS = { normal: "0.01em", more: "0.04em" };
  const MEASURES = { short: "45ch", normal: "60ch", wide: "75ch" };
  const PAPERS = new Set(["cream", "gray", "white", "dark"]);

  const PRESETS = {
    normal: { font: "atkinson", size: "md", leading: "normal", tracking: "normal", measure: "normal" },
    easy_read: { font: "lexend", size: "lg", leading: "more", tracking: "more", measure: "short" },
    big: { font: "atkinson", size: "xl", leading: "more", tracking: "normal", measure: "normal" },
  };

  const DEFAULTS = {
    preset: "normal",
    font: "atkinson",
    size: "md",
    leading: "normal",
    tracking: "normal",
    measure: "normal",
    paper: "dark",
    readAlong: true,
    myOwn: null,
  };

  function safeRead() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function safeWrite(obj) {
    try {
      if (global.localStorage) global.localStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
    } catch {
      // ignore private mode storage errors
    }
  }

  function sanitize(raw) {
    const s = raw && typeof raw === "object" ? raw : {};
    const font = Object.hasOwn(FONTS, s.font) ? s.font : DEFAULTS.font;
    const size = Object.hasOwn(SIZES, s.size) ? s.size : DEFAULTS.size;
    const leading = Object.hasOwn(LEADINGS, s.leading) ? s.leading : DEFAULTS.leading;
    const tracking = Object.hasOwn(TRACKINGS, s.tracking) ? s.tracking : DEFAULTS.tracking;
    const measure = Object.hasOwn(MEASURES, s.measure) ? s.measure : DEFAULTS.measure;
    const paper = PAPERS.has(s.paper) ? s.paper : DEFAULTS.paper;
    const readAlong = typeof s.readAlong === "boolean" ? s.readAlong : DEFAULTS.readAlong;
    const myOwn = s.myOwn && typeof s.myOwn === "object" ? {
      font: Object.hasOwn(FONTS, s.myOwn.font) ? s.myOwn.font : font,
      size: Object.hasOwn(SIZES, s.myOwn.size) ? s.myOwn.size : size,
      leading: Object.hasOwn(LEADINGS, s.myOwn.leading) ? s.myOwn.leading : leading,
      tracking: Object.hasOwn(TRACKINGS, s.myOwn.tracking) ? s.myOwn.tracking : tracking,
      measure: Object.hasOwn(MEASURES, s.myOwn.measure) ? s.myOwn.measure : measure,
      paper: PAPERS.has(s.myOwn.paper) ? s.myOwn.paper : paper,
    } : null;
    const out = { preset: "my_own", font, size, leading, tracking, measure, paper, readAlong, myOwn };
    out.preset = detectPreset(out);
    return out;
  }

  function matchesPreset(state, name) {
    const p = PRESETS[name];
    if (!p) return false;
    return (
      state.font === p.font &&
      state.size === p.size &&
      state.leading === p.leading &&
      state.tracking === p.tracking &&
      state.measure === p.measure
    );
  }

  function detectPreset(state) {
    if (matchesPreset(state, "normal")) return "normal";
    if (matchesPreset(state, "easy_read")) return "easy_read";
    if (matchesPreset(state, "big")) return "big";
    return "my_own";
  }

  function createReadingController() {
    let state = sanitize(safeRead());
    const listeners = new Set();

    function applyToBody() {
      const body = document.body;
      if (!body) return;
      body.style.setProperty("--read-font", FONTS[state.font]);
      body.style.setProperty("--read-scale", SIZES[state.size]);
      body.style.setProperty("--read-leading", LEADINGS[state.leading]);
      body.style.setProperty("--read-tracking", TRACKINGS[state.tracking]);
      body.style.setProperty("--read-measure", MEASURES[state.measure]);
      body.dataset.paper = state.paper;
      body.dataset.readAlong = state.readAlong ? "1" : "0";
    }

    function syncPanelUI() {
      const panel = document.getElementById("readingPanel");
      if (!panel) return;
      panel.querySelectorAll("[data-read-preset]").forEach((btn) => {
        const active = btn.dataset.readPreset === state.preset;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
      });
      const pairs = [
        ["readFont", "font"],
        ["readSize", "size"],
        ["readLeading", "leading"],
        ["readTracking", "tracking"],
        ["readMeasure", "measure"],
        ["readPaper", "paper"],
      ];
      for (const [dataKey, stateKey] of pairs) {
        panel.querySelectorAll(`[data-${dataKey.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}]`).forEach((btn) => {
          const active = btn.dataset[dataKey] === state[stateKey];
          btn.classList.toggle("active", active);
          btn.setAttribute("aria-pressed", String(active));
        });
      }
      const chk = document.getElementById("chkReadAlong");
      if (chk) chk.checked = Boolean(state.readAlong);
    }

    function commit({ notify = true } = {}) {
      applyToBody();
      syncPanelUI();
      safeWrite(state);
      if (notify) {
        listeners.forEach((fn) => {
          try { fn({ ...state }); } catch { /* ignore */ }
        });
      }
    }

    function applyPreset(name) {
      if (name === "my_own") {
        if (state.myOwn) {
          state = sanitize({ ...state, ...state.myOwn, myOwn: state.myOwn });
        }
        state.preset = "my_own";
        commit();
        return;
      }
      const p = PRESETS[name];
      if (!p) return;
      state = {
        ...state,
        ...p,
        preset: name,
      };
      commit();
    }

    function updateField(field, value) {
      const next = sanitize({ ...state, [field]: value });
      const detected = detectPreset(next);
      next.preset = detected;
      if (field !== "readAlong") {
        next.myOwn = {
          font: next.font,
          size: next.size,
          leading: next.leading,
          tracking: next.tracking,
          measure: next.measure,
          paper: next.paper,
        };
      }
      state = next;
      commit();
    }

    function reset() {
      state = sanitize(DEFAULTS);
      commit();
    }

    function bindPanel() {
      const panel = document.getElementById("readingPanel");
      if (!panel) return;
      panel.querySelectorAll("[data-read-preset]").forEach((btn) => {
        btn.onclick = () => applyPreset(btn.dataset.readPreset);
      });
      const map = [
        ["[data-read-font]", "readFont", "font"],
        ["[data-read-size]", "readSize", "size"],
        ["[data-read-leading]", "readLeading", "leading"],
        ["[data-read-tracking]", "readTracking", "tracking"],
        ["[data-read-measure]", "readMeasure", "measure"],
        ["[data-read-paper]", "readPaper", "paper"],
      ];
      for (const [sel, dataKey, field] of map) {
        panel.querySelectorAll(sel).forEach((btn) => {
          btn.onclick = () => updateField(field, btn.dataset[dataKey]);
        });
      }
      const btnReset = document.getElementById("btnReadingReset");
      if (btnReset) btnReset.onclick = () => reset();
      const chk = document.getElementById("chkReadAlong");
      if (chk) {
        chk.onchange = () => updateField("readAlong", Boolean(chk.checked));
      }
      commit({ notify: false });
    }

    // Apply immediately so first paint uses saved settings without flashing.
    applyToBody();

    return {
      bindPanel,
      applyPreset,
      updateField,
      reset,
      getState: () => ({ ...state }),
      isReadAlongEnabled: () => Boolean(state.readAlong),
      onChange: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
  }

  global.SplitDeckReading = { createReadingController, PRESETS, DEFAULTS, FONTS, SIZES, LEADINGS, TRACKINGS, MEASURES };
})(window);
