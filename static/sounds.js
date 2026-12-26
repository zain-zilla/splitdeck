(function (global) {
  "use strict";

  const SOUND_FILES = {
    sent: "/static/sounds/sent.wav",
    reply_claude: "/static/sounds/reply_claude.wav",
    reply_gemini: "/static/sounds/reply_gemini.wav",
    reply_gpt: "/static/sounds/reply_gpt.wav",
    all_done: "/static/sounds/all_done.wav",
    approve: "/static/sounds/approve.wav",
    error: "/static/sounds/error.wav",
  };

  function readStorage(key, fallback) {
    try {
      const v = global.localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function writeStorage(key, val) {
    try {
      global.localStorage.setItem(key, val);
    } catch {
      // ignore storage errors
    }
  }

  let enabled = readStorage("splitdeck.sounds.enabled", "1") !== "0";
  const rawVol = parseFloat(readStorage("splitdeck.sounds.volume", "0.25"));
  let volume = Number.isFinite(rawVol) ? Math.max(0, Math.min(1, rawVol)) : 0.25;
  let ducked = false;
  let focusMode = false;
  let speechStarts = 0;
  const alerts = new Set(["approve", "error"]);
  let audioCtx = null;
  let userGestured = false;
  let availableSounds;
  const wavCache = new Map(); // name -> shared decode promise
  const history = [];

  function markGesture() {
    if (!userGestured) {
      availableSounds = global.fetch("/api/sounds", {cache:"no-store"})
        .then(res => res.ok ? res.json() : [])
        .then(names => new Set(names))
        .catch(() => new Set());
      userGestured = true;
    }
    if (audioCtx && audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
  }

  if (typeof global.addEventListener === "function") {
    for (const evName of ["pointerdown", "keydown", "click"]) {
      global.addEventListener(evName, markGesture, { passive: true, capture: true });
    }
  }

  function ensureContext() {
    if (audioCtx) return audioCtx;
    const Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return null;
    try {
      audioCtx = new Ctx();
      return audioCtx;
    } catch {
      return null;
    }
  }

  function effectiveGain() {
    const base = Math.max(0, Math.min(1, volume));
    return ducked ? base * 0.3 : base;
  }

  function playSynthTone(ctx, name, gainScale) {
    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.connect(ctx.destination);

    // Gentle low-pass filter so every tone feels soft, warm, and alien (never harsh or beepy)
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(760, now);
    filter.Q.setValueAtTime(1.4, now);
    filter.connect(master);

    const addVoice = (freqStart, freqEnd, startOff, dur, peak, type = "sine") => {
      const osc = ctx.createOscillator();
      const env = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freqStart, now + startOff);
      if (freqEnd !== freqStart) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + startOff + dur);
      }
      env.gain.setValueAtTime(0.0001, now + startOff);
      env.gain.linearRampToValueAtTime(Math.max(0.0002, peak * gainScale), now + startOff + 0.025);
      env.gain.exponentialRampToValueAtTime(0.0001, now + startOff + dur);
      osc.connect(env);
      env.connect(filter);
      osc.start(now + startOff);
      osc.stop(now + startOff + dur + 0.02);
    };

    master.gain.setValueAtTime(1.0, now);

    // All tones stay under 0.45s, low register, warm harmonic triad for the three AIs
    if (name === "sent") {
      addVoice(165, 220, 0, 0.17, 0.32, "sine");
      addVoice(330, 392, 0.02, 0.14, 0.09, "triangle");
    } else if (name === "reply_claude") {
      // Warm G3
      addVoice(196, 198, 0, 0.30, 0.36, "sine");
      addVoice(294, 294, 0.02, 0.24, 0.08, "triangle");
    } else if (name === "reply_gemini") {
      // Warm B3 (harmonizes with Claude & GPT)
      addVoice(246.94, 249, 0, 0.30, 0.34, "sine");
      addVoice(370, 370, 0.02, 0.24, 0.08, "triangle");
    } else if (name === "reply_gpt") {
      // Warm D4 (completes G-B-D triad)
      addVoice(293.66, 296, 0, 0.30, 0.32, "sine");
      addVoice(440, 440, 0.02, 0.24, 0.07, "triangle");
    } else if (name === "all_done") {
      // Soft resolved chord under 0.44s
      addVoice(196, 196, 0, 0.38, 0.22, "sine");
      addVoice(246.94, 246.94, 0.04, 0.36, 0.20, "sine");
      addVoice(293.66, 392, 0.08, 0.34, 0.18, "sine");
    } else if (name === "approve") {
      // Warm two-step attention chime under 0.44s
      addVoice(220, 220, 0, 0.20, 0.34, "sine");
      addVoice(293.66, 329.63, 0.14, 0.28, 0.36, "sine");
    } else if (name === "error") {
      // Soft low muted thud under 0.28s
      addVoice(145, 92, 0, 0.25, 0.42, "triangle");
    } else {
      addVoice(220, 220, 0, 0.20, 0.25, "sine");
    }
  }

  function playWavBuffer(ctx, buf, gainScale) {
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(Math.max(0.0001, gainScale), ctx.currentTime);
    src.connect(gain);
    gain.connect(ctx.destination);
    src.start();
  }

  async function playCue(ctx, name, requestedGain) {
    const before = speechStarts;
    const names = await availableSounds;
    let buffer;
    if (names?.has(name)) {
      if (!wavCache.has(name)) {
        wavCache.set(name, global.fetch(SOUND_FILES[name], {cache:"no-store"})
          .then(res => res.ok ? res.arrayBuffer() : null)
          .then(bytes => bytes && ctx.decodeAudioData(bytes))
          .catch(() => null));
      }
      buffer = await wavCache.get(name);
    }
    // Discard pending ordinary sounds even if speech ended during WAV decoding or focus mode started.
    if (!enabled || ((before !== speechStarts || focusMode) && !alerts.has(name))) return;
    const gain = Math.min(requestedGain, effectiveGain());
    if (!gain) return;
    if (buffer) playWavBuffer(ctx, buffer, gain);
    else playSynthTone(ctx, name, gain);
  }

  function play(name) {
    if (!enabled || !SOUND_FILES[name] || ((ducked || focusMode) && !alerts.has(name))) return false;
    const gainScale = effectiveGain();
    if (gainScale <= 0.0001) return false;
    history.push({ name, ts: Date.now(), ducked });
    if (history.length > 60) history.shift();

    // Respect browser autoplay lock quietly until first gesture
    const ctx = ensureContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      if (!userGestured) return false;
      ctx.resume().catch(() => {});
    }

    playCue(ctx, name, gainScale).catch(() => {});
    return true;
  }

  function setEnabled(flag) {
    enabled = Boolean(flag);
    writeStorage("splitdeck.sounds.enabled", enabled ? "1" : "0");
  }

  function setVolume(val) {
    const v = parseFloat(val);
    if (Number.isFinite(v)) {
      volume = Math.max(0, Math.min(1, v));
      writeStorage("splitdeck.sounds.volume", String(volume));
    }
  }

  function setDucked(flag) {
    if (flag && !ducked) speechStarts++;
    ducked = Boolean(flag);
  }

  function setFocusMode(flag) {
    focusMode = Boolean(flag);
  }

  global.SplitDeckSounds = {
    SOUND_FILES,
    play,
    setEnabled,
    isEnabled: () => enabled,
    setVolume,
    getVolume: () => volume,
    setDucked,
    isDucked: () => ducked,
    setFocusMode,
    isFocusMode: () => focusMode,
    getHistory: () => history.slice(),
    clearHistory: () => {
      history.length = 0;
    },
  };
})(window);
