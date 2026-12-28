let currentProjectId = null;
let currentState = null;
let selection = 0;
let activeRoundPollTimer = null;
let stoppedAgentsNotice = [];
let answeringAgents = new Set();
let energyOpen = false;
let soundOpen = false;
let readingOpen = false;
let questionsOpen = false;
let closeAllConfirm = false;
let lastQuestionsKey = "";
let readingReturnFocus = null;
let readingController = null;
let readAlongController = null;
let focusController = null;
let codeRoomController = null;
let mediaUpgraded = false;
let lastUsageData = null;
let modelCatalog = { claude: [], gemini: [], gpt: [], loading: false, loaded: false };
let pickerAgent = null;
let voiceEnabled = readStorage("splitdeck.voice.enabled", "0") === "1";
const storedVoiceVolume = parseFloat(readStorage("splitdeck.voice.volume", "0.85"));
let voiceVolume = Number.isFinite(storedVoiceVolume) ? Math.max(0, Math.min(1, storedVoiceVolume)) : 0.85;
let voiceChoice = readStorage("splitdeck.voice.choice", "coach12") === "my_voice" ? "my_voice" : "coach12";
const storedVoiceSpeed = parseFloat(readStorage("splitdeck.voice.speed", readStorage("splitdeck.coach.speed", "1.1")));
let voiceSpeed = Number.isFinite(storedVoiceSpeed) ? Math.max(1.0, Math.min(1.3, Math.round(storedVoiceSpeed * 20) / 20)) : 1.1;
let coachStylePref = ["auto", "big_brother", "dry_calm"].includes(readStorage("splitdeck.coach.style", "auto"))
  ? readStorage("splitdeck.coach.style", "auto")
  : "auto";
let coachAutoSpeak = readStorage("splitdeck.coach.autoSpeak", "1") !== "0";
const hostVoice = createHostVoice(voiceVolume);
let voiceTailTimer = null;
let voiceSpeaking = false;
let activeVoiceSpeaker = "host";
let activeVoiceUsesHostFx = false;
let voicePlaySeq = 0;
let activeVoiceAbort = null;
let activeVoiceAudio = null;
let activeVoiceUrl = null;
let activeVoiceMsgId = null;
let lastVoiceStatus = null;
let lastVoiceErrorShown = "";

const AGENT_META = {
  claude: { name: "Claude", color: "#ffb594" },
  gemini: { name: "Gemini", color: "#a3bdff" },
  gpt: { name: "GPT", color: "#86ebc7" },
  all: { name: "all three", color: "#e6eeea" },
  note: { name: "note", color: "#b5c4be" },
  zilla: { name: "You", color: "#e6eeea" },
  system: { name: "System", color: "#fde68a" },
};

const el = (id) => document.getElementById(id);

function readStorage(key, fallback) {
  try {
    const v = window.localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function writeStorage(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage errors in private mode
  }
}

// The hood, or one of the robots. "mask" was the first robot; whoever chose him gets Roadie.
const HOSTS = ["hood", ...hostRobots.names];
let hostChoice = readStorage("splitdeck.host", "hood").replace("mask", "roadie");
if (!HOSTS.includes(hostChoice)) hostChoice = "hood";
if (readStorage("splitdeck.host", "hood") !== hostChoice) writeStorage("splitdeck.host", hostChoice);
let calmPref = readStorage("splitdeck.calm", "0") === "1";
let viewMode = readStorage("splitdeck.view", "comic") === "list" ? "list" : "comic";
let comicView = null;
const reducedMotionQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

function isWideLayout() {
  return window.innerWidth >= 900 && window.innerWidth >= window.innerHeight * 1.2 && window.innerHeight >= 620;
}

function syncLayoutMode() {
  const wide = isWideLayout();
  const layout = el("layout");
  if (layout) layout.dataset.layout = wide ? "wide" : "phone";
  const calm = el("btnCalm");
  const slot = wide ? el("btnEnergy").parentElement : el("controlOptions");
  if (calm.parentElement !== slot) slot.prepend(calm);
  const soundBtn = el("btnSound");
  if (soundBtn) {
    const soundSlot = (wide || viewMode === "comic") ? el("btnEnergy").parentElement : el("btnSwapHost").parentElement;
    if (soundBtn.parentElement !== soundSlot) {
      if (wide || viewMode === "comic") soundSlot.insertBefore(soundBtn, el("btnEnergy"));
      else soundSlot.appendChild(soundBtn);
    }
    const readBtn = el("btnReading");
    if (readBtn && (readBtn.parentElement !== soundSlot || readBtn.nextElementSibling !== soundBtn)) {
      soundSlot.insertBefore(readBtn, soundBtn);
    }
  }
  const vv = window.visualViewport;
  const keyboardOpen = Boolean(vv && vv.height < window.innerHeight * 0.78);
  const stacked = window.innerWidth <= 680 && el("missingList").childElementCount &&
    el("approvalList").childElementCount;
  const compact = !wide && (window.innerHeight < 760 || keyboardOpen || Boolean(stacked));
  document.body.classList.toggle("compact-host", compact);
  teamBadge.sync();
}

function shouldUseStill() {
  return calmPref || Boolean(reducedMotionQuery.matches) || document.visibilityState !== "visible" || !mediaUpgraded;
}

function setImgSrcIfChanged(img, nextSrc) {
  if (!img || !nextSrc) return;
  if (img.getAttribute("src") !== nextSrc) {
    img.setAttribute("src", nextSrc);
  }
}

function syncHostImages() {
  const hood = el("hostHood");
  const mask = el("hostMask");
  if (!hood || !mask) return;
  const still = shouldUseStill();
  if (hostChoice !== "hood") {
    mask.dataset.still = mask.dataset.anim = hostRobots.still(hostChoice);
    mask.alt = hostChoice === "tape" ? "Your radio host: a tape machine with two reels and three eyes" :
      "Your radio host: Roadie, a worn metal robot with cable hair, headphones and three eyes";
    mask.classList.remove("hidden-host");
    hood.classList.add("hidden-host");
    setImgSrcIfChanged(mask, still ? mask.dataset.still : mask.dataset.anim);
    if (hood.getAttribute("src")) {
      setImgSrcIfChanged(hood, hood.dataset.still);
    }
  } else {
    hood.classList.remove("hidden-host");
    mask.classList.add("hidden-host");
    setImgSrcIfChanged(hood, still ? hood.dataset.still : hood.dataset.anim);
    if (mask.getAttribute("src")) {
      setImgSrcIfChanged(mask, mask.dataset.still);
    }
  }
}

function syncMediaMotion() {
  const calmActive = calmPref || Boolean(reducedMotionQuery.matches);
  document.body.classList.toggle("calm", calmActive);
  const calmBtn = el("btnCalm");
  if (calmBtn) {
    calmBtn.textContent = calmPref ? "Wake up" : "Calm mode";
    calmBtn.setAttribute("aria-pressed", String(calmPref));
  }

  syncHostImages();
  hostFace.refresh();
  teamBadge.sync();

  const still = shouldUseStill();
  document.querySelectorAll(".orb-img").forEach((img) => {
    const next = still ? img.dataset.still : img.dataset.anim;
    setImgSrcIfChanged(img, next);
  });
  if (comicView) comicView.render({ forceRebuild: true });
  if (focusController) focusController.render();
}

const lookControl = el("deckLook");
lookControl.value = document.body.classList.contains("comic-theme-punk") ? "punk" : "alien";
lookControl.onchange = () => {
  const punk = lookControl.value === "punk";
  document.body.classList.toggle("comic-theme-alien", !punk);
  document.body.classList.toggle("comic-theme-punk", punk);
  writeStorage("splitdeck.look", lookControl.value);
  syncMediaMotion();
  comicView?.redrawArt();
};

function setViewMode(mode, { persist = true } = {}) {
  viewMode = mode === "list" ? "list" : "comic";
  if (persist) writeStorage("splitdeck.view", viewMode);
  document.body.classList.toggle("view-comic", viewMode === "comic");
  document.body.classList.toggle("view-list", viewMode === "list");
  if (viewMode === "list") requestAnimationFrame(() => {
    const feed = el("feed");
    feed.scrollTop = feed.scrollHeight;
    for (const a of seats) { const body = laneBody(a); if (body) body.scrollTop = body.scrollHeight; }
  });
  const btnC = el("btnViewComic");
  const btnL = el("btnViewList");
  if (btnC) {
    btnC.classList.toggle("active", viewMode === "comic");
    btnC.setAttribute("aria-pressed", String(viewMode === "comic"));
  }
  if (btnL) {
    btnL.classList.toggle("active", viewMode === "list");
    btnL.setAttribute("aria-pressed", String(viewMode === "list"));
  }
  if (comicView) {
    comicView.setMoreOpen(false);
    if (viewMode === "list") comicView.closeReader({ restoreFocus: false });
    else comicView.render({ forceRebuild: true });
  }
  syncQuestionsSlot();
  syncLayoutMode();
  syncLaneSelection();
}

function swapHost() {
  hostChoice = HOSTS[(HOSTS.indexOf(hostChoice) + 1) % HOSTS.length];
  writeStorage("splitdeck.host", hostChoice);
  comicView?.render({forceRebuild:true});
  syncHostImages();
  hostFace.refresh();
}

function toggleCalm() {
  calmPref = !calmPref;
  writeStorage("splitdeck.calm", calmPref ? "1" : "0");
  syncMediaMotion();
}

function setEnergyOpen(flag) {
  energyOpen = Boolean(flag);
  if (energyOpen) {
    setSoundOpen(false);
    setReadingOpen(false);
    setQuestionsOpen(false);
    closeModelPicker();
    if (comicView) comicView.setMoreOpen(false);
  }
  const panel = el("energyPanel");
  const btn = el("btnEnergy");
  if (panel) {
    panel.classList.toggle("open", energyOpen);
    panel.setAttribute("aria-hidden", String(!energyOpen));
  }
  if (btn) {
    btn.setAttribute("aria-expanded", String(energyOpen));
    btn.textContent = energyOpen ? "Close" : "Energy";
  }
}

function toggleEnergy() {
  setEnergyOpen(!energyOpen);
}

function setSoundOpen(flag) {
  soundOpen = Boolean(flag);
  if (soundOpen) {
    setEnergyOpen(false);
    setReadingOpen(false);
    setQuestionsOpen(false);
    closeModelPicker();
    if (comicView) comicView.setMoreOpen(false);
    loadVoiceStatus();
  }
  const panel = el("soundPanel");
  const btn = el("btnSound");
  if (panel) {
    panel.classList.toggle("open", soundOpen);
    panel.setAttribute("aria-hidden", String(!soundOpen));
  }
  if (btn) {
    btn.setAttribute("aria-expanded", String(soundOpen));
  }
}

function toggleSoundPanel() {
  setSoundOpen(!soundOpen);
}

function setReadingOpen(flag, { restoreFocus = false } = {}) {
  const next = Boolean(flag);
  if (next && !readingOpen) {
    readingReturnFocus = document.activeElement;
  }
  readingOpen = next;
  if (readingOpen) {
    setEnergyOpen(false);
    setSoundOpen(false);
    setQuestionsOpen(false);
    closeModelPicker();
    if (comicView) comicView.setMoreOpen(false);
  }
  const panel = el("readingPanel");
  const btn = el("btnReading");
  if (panel) {
    panel.classList.toggle("open", readingOpen);
    panel.setAttribute("aria-hidden", String(!readingOpen));
  }
  if (btn) {
    btn.setAttribute("aria-expanded", String(readingOpen));
  }
  if (readingOpen) {
    const closeBtn = el("btnCloseReading");
    if (closeBtn) closeBtn.focus();
  } else if (restoreFocus && readingReturnFocus && document.body.contains(readingReturnFocus)) {
    try { readingReturnFocus.focus(); } catch { /* ignore */ }
    readingReturnFocus = null;
  }
}

function toggleReadingPanel() {
  setReadingOpen(!readingOpen, { restoreFocus: readingOpen });
}

function closeDrawers() {
  const layout = el("layout");
  if (layout) layout.classList.remove("map-drawer-open", "projects-drawer-open");
  const backdrop = el("drawerBackdrop");
  if (backdrop) backdrop.classList.remove("open");
  const btnMap = el("btnMap");
  if (btnMap) btnMap.setAttribute("aria-expanded", "false");
}

function toggleMapPanel() {
  const layout = el("layout");
  const open = !layout.classList.contains("map-drawer-open");
  closeDrawers();
  setEnergyOpen(false);
  setSoundOpen(false);
  setQuestionsOpen(false);
  closeModelPicker();
  if (comicView) comicView.setMoreOpen(false);
  if (open) {
    layout.classList.add("map-drawer-open");
    el("drawerBackdrop").classList.add("open");
    el("btnMap").setAttribute("aria-expanded", "true");
  }
}

function toggleProjectsDrawer() {
  const layout = el("layout");
  const open = !layout.classList.contains("projects-drawer-open");
  closeDrawers();
  setEnergyOpen(false);
  setSoundOpen(false);
  setQuestionsOpen(false);
  closeModelPicker();
  if (comicView) comicView.setMoreOpen(false);
  if (open) {
    layout.classList.add("projects-drawer-open");
    el("drawerBackdrop").classList.add("open");
  }
}

function showRoundNotice(message) {
  const box = el("roundNotice");
  if (!message) {
    box.style.display = "none";
    box.replaceChildren();
    return;
  }
  box.style.display = "block";
  box.textContent = message;
}

function showFilePickerNotice(files) {
  const box = el("roundNotice");
  if (!box) return;
  box.replaceChildren();
  const title = document.createElement("div");
  title.className = "file-pick-title";
  title.textContent = "Which file? Type its name or tap one.";
  box.appendChild(title);
  const list = Array.isArray(files) ? files.slice(0, 12) : [];
  if (list.length) {
    const wrap = document.createElement("div");
    wrap.className = "file-pick-list";
    for (const fname of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "file-pick-chip";
      btn.textContent = fname;
      btn.onclick = () => {
        const input = el("chatInput");
        const formatted = /\s/.test(fname) ? `"${fname}"` : fname;
        const cur = (input.value || "").trim();
        input.value = cur ? `${cur} ${formatted}` : formatted;
        showRoundNotice("");
        input.focus();
      };
      wrap.appendChild(btn);
    }
    box.appendChild(wrap);
  }
  box.style.display = "block";
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data && data.detail) msg = data.detail;
    } catch {
      const txt = await res.text();
      if (txt) msg = txt;
    }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function currentChatTarget() {
  const sel = el("chatTarget");
  return (sel && sel.value) || "gpt";
}

function syncHostLine() {
  const line = el("hostLine");
  const dot = el("targetDot");
  const input = el("chatInput");
  const target = currentChatTarget();

  if (answeringAgents.size > 0) {
    const arr = Array.from(answeringAgents);
    if (arr.includes("speaker")) {
      if (line) line.textContent = "Speaker is writing summary";
    } else if (arr.length >= 3) {
      if (line) line.textContent = "All three are thinking";
    } else if (arr.length === 2) {
      const names = arr.map((a) => (AGENT_META[a] ? AGENT_META[a].name : a));
      if (line) line.textContent = `${names[0]} & ${names[1]} are thinking`;
    } else {
      const a = arr[0];
      const name = AGENT_META[a] ? AGENT_META[a].name : a;
      if (line) line.textContent = `${name} is thinking`;
    }
    if (dot) dot.classList.add("pulse");
  } else {
    if (line) {
      if (target === "all") line.textContent = "Listening to all three";
      else if (target === "note") line.textContent = "A note to myself. No AI reads it.";
      else line.textContent = `Listening to ${(AGENT_META[target] && AGENT_META[target].name) || target}`;
    }
    if (dot) dot.classList.remove("pulse");
  }

  const col = (AGENT_META[target] && AGENT_META[target].color) || "#e6eeea";
  if (dot) dot.style.setProperty("--dot-c", col);
  if (input) {
    if (target === "all") input.placeholder = "Message all three";
    else if (target === "note") input.placeholder = "Save a note";
    else input.placeholder = `Message ${(AGENT_META[target] && AGENT_META[target].name) || target}`;
  }
}

function syncOrbStates() {
  teamBadge.sync();
  const target = currentChatTarget();
  window.SplitDeckSide?.mark(target);
  const isAll = target === "all";

  document.querySelectorAll("[data-orb-target]").forEach((btn) => {
    const ag = btn.dataset.orbTarget;
    const picked = target === ag;
    const isAnswering = answeringAgents.has(ag) || (ag === "all" && answeringAgents.size >= 2);
    btn.setAttribute("aria-pressed", String(picked));
    btn.classList.toggle("active", picked);
    btn.classList.toggle("answering", isAnswering);
    btn.classList.toggle("all-mode", isAll && ag !== "all");
    const orb = btn.querySelector(".orb");
    if (orb) {
      orb.classList.toggle("up", picked || isAnswering);
      orb.classList.toggle("busy", isAnswering);
    }
    const arc = btn.querySelector(".orb-ring-arc");
    if (arc) {
      arc.setAttribute("stroke-width", picked || isAnswering ? "6" : "3");
    }
  });

  document.querySelectorAll(".orb-halo").forEach((halo) => {
    const ag = halo.dataset.agent;
    halo.classList.toggle("active", target === ag || isAll);
    halo.classList.toggle("answering", answeringAgents.has(ag));
  });

  syncHostLine();
  syncSend();
  syncLaneSelection();
  updateUsageHint();
  if (comicView) comicView.syncComposerTarget();
}

async function pickTarget(target) {
  if (!["gpt", "claude", "gemini", "all", "note"].includes(target)) return;
  const sel = el("chatTarget");
  if (sel) sel.value = target;
  syncOrbStates();
  comicView?.showTarget(target);

  if (!currentProjectId || !seats.includes(target)) return;
  const view = selection;
  try {
    const r = await api(`/api/projects/${currentProjectId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ last_chat_target: target }),
    });
    if (view === selection && r.state && target === currentChatTarget()) {
      if (!conflictFor(target)) {
        fetch(`/api/projects/${currentProjectId}/warm`, { method: "POST" }).catch(() => {});
      }
    }
  } catch {
    // non-fatal
  }
}

const seats = ["claude", "gemini", "gpt"];
const requests = new Set();
const drafts = new Map();
let foregroundTurn = null;
let latestSnapshot = 0;
const hasRequests = () => [...requests].some(r => r.view === selection);
const agentsFor = target => target === "all" ? seats : target === "both" ? seats.slice(0, 2)
  : seats.includes(target) ? [target] : [];
const targetFor = (text, fallback) => text.trim().match(/^@(claude|gemini|gpt|all|both|note)\b/i)?.[1].toLowerCase() || fallback;

function jobsNow() {
  const saved = currentState?.jobs || [];
  return [...saved, ...[...requests].filter(r => !saved.some(j =>
    j.project_id === r.project_id && j.agents.some(a => r.agents.includes(a))))];
}

function conflictFor(target) {
  return agentsFor(target).find(a => jobsNow().some(j => j.agents.includes(a)));
}

function waitMessage(agent) {
  const other = seats.find(a => !conflictFor(a));
  return AGENT_META[agent].name + " is still working. " +
    (other ? "Wait, or ask " + AGENT_META[other].name + "?" : "Please wait.");
}

function syncSend() {
  const target = targetFor(el("chatInput").value, currentChatTarget());
  const blocked = conflictFor(target);
  const button = el("btnSend");
  button.disabled = !currentState || Boolean(blocked);
  button.title = blocked ? waitMessage(blocked) : "Send";
  const label = el("toAgent");
  label.textContent = AGENT_META[target]?.name || "Both";
  label.style.color = AGENT_META[target]?.color || "inherit";
  const notice = el("roundNotice");
  if (blocked && el("chatInput").value.trim()) showRoundNotice(button.title);
  else if (notice.textContent.includes(" is still working. ")) showRoundNotice("");
}

function workflowAgents(path) {
  const roles = currentState?.project.roles || {};
  if (path === "summarise") return [currentState?.project.speaker || "claude"];
  return [...new Set([path === "plan" ? roles.planner : roles.builder,
    roles.checker_1, roles.checker_2].filter(a => seats.includes(a)))];
}

function syncJobs() {
  const jobs = jobsNow();
  const mine = jobs.filter(j => j.project_id === currentProjectId && j.agents.length);
  const working = jobs.flatMap(j => j.waiting_on || j.agents);
  answeringAgents = new Set(working.filter(a => seats.includes(a)));
  hostFace.busy(answeringAgents.size > 0);
  const locked = path => !currentState || workflowAgents(path).some(conflictFor);
  el("btnPlan").disabled = locked("plan");
  el("btnFix").disabled = locked("fix") || !["reviewed", "building", "fixing"].includes(currentState?.project.stage);
  el("btnSummarise").disabled = locked("summarise");
  const stop = el("btnStop");
  stop.style.display = mine.some(j => !j.finishing) ? "inline-flex" : "none";
  stop.disabled = false;
  stop.textContent = mine.length > 1 || mine[0]?.agents.length > 1 ? "Stop all" : "Stop";
  el("activeWorkerText").textContent = mine.map(j => j.title).join(" · ") || "Idle";
  syncOrbStates();
  updateLanes();
  comicView?.syncMoreMenuState();
}

function beginRequest(action, agents, title) {
  const req = { action, agents, project_id: currentProjectId, view: selection,
    title: title.split(/\s+/).slice(0, 6).join(" "), started_at: Date.now()/1000 };
  requests.add(req);
  latestSnapshot++;
  syncJobs();
  return req;
}

function stopActiveRoundPoll() {
  clearTimeout(activeRoundPollTimer);
  activeRoundPollTimer = null;
}

function syncActiveRoundBanner(activeRound) {
  stopActiveRoundPoll();
  syncJobs();
  if (activeRound?.stopping || activeRound?.finishing) {
    showRoundNotice(activeRound.stopping ? "Waiting for shutdown confirmation." : "Finishing. This step cannot be stopped safely.");
    if (jobsNow().length <= 1) el("btnStop").style.display = "none";
  } else if (/^(Waiting for shutdown|Finishing\.)/.test(el("roundNotice").textContent)) {
    showRoundNotice("");
  }
  const view = selection;
  const poll = async () => {
    const version = latestSnapshot;
    try {
      const state = await api(`/api/projects/${currentProjectId}`);
      if (view !== selection || timer !== activeRoundPollTimer) return;
      if (version === latestSnapshot && currentState) {
        const changed = state.messages.some((m,i) => m.job_title !== currentState.messages[i]?.job_title) ||
          state.messages.length > currentState.messages.length ||
          state.project.stage !== currentState.project.stage;
        currentState.job_cards = state.job_cards;
        window.SplitDeckPass?.sync(state);
        const wasActive = currentState.jobs?.length;
        if (changed && !hasRequests()) {
          const last = currentState.messages.at(-1)?.id || 0;
          for (const m of state.messages) {
            if (m.id > last && seats.includes(m.sender) && !laneVisible(m.sender)) unreadLanes.add(laneKey(m.sender));
          }
          currentState = state;
          renderState();
          if (wasActive && !state.jobs.length) loadUsage();
          return;
        }
        if (JSON.stringify(state.jobs) !== JSON.stringify(currentState.jobs)) {
          currentState.jobs = state.jobs;
          currentState.active_round = state.active_round;
          syncJobs();
          if (viewMode === "comic") comicView?.render();
        }
      }
    } catch { /* Retry after transient failures, including a server restart. */ }
    if (view === selection && timer === activeRoundPollTimer) schedule();
  };
  let timer;
  function schedule() {
    timer = activeRoundPollTimer = setTimeout(poll, jobsNow().length ? 900 : 1500);
  }
  schedule();
}

async function loadHealth() {
  try {
    const h = await api("/api/health");
    const badge = el("gptModeBadge");
    const detail = el("gptModeDetail");
    if (h.gpt_mode === "codex") {
      if (badge) badge.style.display = "none";
      if (detail) {
        detail.textContent = "GPT is connected";
        detail.className = "badge live";
      }
    } else {
      if (badge) {
        badge.textContent = "GPT: FAKE";
        badge.className = "badge fake";
        badge.style.display = "inline-flex";
      }
      if (detail) {
        detail.textContent = "GPT: FAKE";
        detail.className = "badge fake";
      }
    }
  } catch {
    // ignore
  }
}

function fmtTok(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function tightestLimit(provider) {
  let limit = null;
  for (const w of Array.isArray(provider?.windows) ? provider.windows : []) {
    if (w?.status !== "ok" || !Number.isFinite(w.percent_left)) continue;
    if (!limit || w.percent_left < limit.percent_left) limit = w;
  }
  return limit && {
    ...limit,
    percent: Math.max(0, Math.min(100, Math.round(limit.percent_left))),
  };
}

function updateOrbRings(providers) {
  for (const key of ["claude", "gemini", "gpt"]) {
    const p = providers && providers[key];
    const pct = tightestLimit(p)?.percent ?? null;
    document.querySelectorAll(`[data-ring="${key}"]`).forEach((svg) => {
      const arc = svg.querySelector(".orb-ring-arc");
      if (pct === null) {
        svg.style.visibility = "hidden";
        svg.dataset.hasRing = "0";
        svg.dataset.pctValue = "";
        if (arc) arc.setAttribute("stroke-dasharray", "0 100");
      } else {
        svg.style.visibility = "visible";
        svg.dataset.hasRing = "1";
        svg.dataset.pctValue = String(pct);
        if (arc) arc.setAttribute("stroke-dasharray", `${pct} 100`);
      }
    });
    document.querySelectorAll(`[data-pct="${key}"]`).forEach((span) => {
      span.textContent = pct === null ? "" : `${pct}%`;
    });
  }
}

const routePrefix = /^\s*@(claude|gemini|gpt|all|both|note)(?:\s+|$)/i;

function usageHintFor(text, target, providers, now) {
  const route = text.match(routePrefix);
  if (route) target = route[1].toLowerCase();
  const question = text.replace(routePrefix, "").trim();
  const relay = window.SplitDeckRelay?.hint(target, providers, now);
  if (relay) return relay;
  if (!question || !providers || target === "note") return null;
  const limits = {};
  for (const agent of ["gpt", "claude", "gemini"]) {
    const windows = (providers[agent]?.windows || []).filter(w =>
      ["5-hour", "weekly"].includes(w.label) && (!w.reset_epoch || w.reset_epoch * 1000 > now));
    limits[agent] = tightestLimit({ windows });
  }
  const alternative = Object.keys(limits).filter(a => a !== target && limits[a]?.percent_left >= 25)
    .sort((a, b) => limits[b].percent_left - limits[a].percent_left)[0];
  if (target === "all" && Object.values(limits).some(Boolean)) {
    if (alternative && question.length <= 160 && !webOn() && !el("chkUseTools").checked &&
        !/\b(passwords?|safety|security|money|pay\w*|delet\w*|hard bug|merge|build|fix|plan)\b/i.test(question)) {
      return { key: "small", text: "This looks like a small question. One AI is enough.", alternative };
    }
    return { key: "all", text: "All three: about 3x the usage." };
  }
  const low = limits[target];
  if (!low || low.percent_left >= 25) return null;
  const period = low.label === "weekly" ? "this week" : "in the 5-hour window";
  return { key: target + low.label, alternative,
    text: AGENT_META[target].name + " is low " + period + " (" + low.percent_left + "% left)." };
}

function updateUsageHint() {
  const line = el("usageHint");
  const input = el("chatInput");
  const now = Date.now();
  const hint = currentProjectId && !conflictFor(currentChatTarget()) && readStorage("splitdeck.usageHints", "on") !== "off" &&
    usageHintFor(input.value, currentChatTarget(), lastUsageData?.providers, now);
  const key = hint && "splitdeck.hint." + hint.key;
  if (!hint || (line.dataset.key !== key && now - Number(readStorage(key, "0")) < 3600000)) {
    line.hidden = true;
    delete line.dataset.key;
    return;
  }
  if (line.dataset.key !== key) writeStorage(key, String(now));
  line.dataset.key = key;
  line.textContent = hint.text;
  if (hint.relay) window.SplitDeckRelay.button(line, hint.relay);
  if (hint.alternative) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Ask " + AGENT_META[hint.alternative].name + "?";
    button.onclick = () => {
      input.value = input.value.replace(routePrefix, "");
      pickTarget(hint.alternative);
      input.focus();
    };
    line.append(button);
  }
  line.hidden = false;
}

function renderUsagePanel(data) {
  lastUsageData = data;
  window.SplitDeckRelay?.refresh();
  updateUsageHint();
  const panel = el("usagePanel");
  const vials = el("energyVials");
  const providers = (data && data.providers) || {};

  updateOrbRings(providers);

  const order = [
    ["claude", "Claude", "#ffb594"],
    ["gemini", "Gemini", "#a3bdff"],
    ["gpt", "GPT", "#86ebc7"],
  ];

  if (vials) {
    vials.innerHTML = order
      .map(([key, title, color]) => {
        const p = providers[key] || {};
        const limit = tightestLimit(p);
        const pct = limit?.percent ?? null;
        const h = pct === null ? 0 : pct;
        const pctText = pct === null ? "—" : `${pct}%`;
        const pctCls = pct === null ? "vial-pct empty" : "vial-pct";
        const sub = limit
          ? [limit.label, limit.reset_at_local && `Resets ${limit.reset_at_local}`].filter(Boolean).join(" · ")
          : "not available";
        return `<div class="vial-col">
          <div class="vial-tube">
            <div class="vial-level" style="height:${h}%; background:${color};"></div>
            <div class="vial-glass"></div>
            <strong class="${pctCls}">${escapeHtml(pctText)}</strong>
          </div>
          <div class="d" style="margin-top:8px; font-size:13px; color:${color};">${escapeHtml(title)}</div>
          <div class="hint" style="margin-top:2px; font-size:12px;">${escapeHtml(sub)}</div>
        </div>`;
      })
      .join("");
  }

  const html = order
    .map(([key, title]) => {
      const p = providers[key] || {};
      const wins = Array.isArray(p.windows) ? p.windows : [];
      const asOf = p.as_of_local ? `<span class="hint">as of ${escapeHtml(p.as_of_local)}</span>` : "";

      let limitsHtml = "";
      if (!wins.length) {
        limitsHtml = `<div class="stat-row"><span>Limit left</span><span>not available</span></div>`;
      } else {
        limitsHtml = wins
          .map((w) => {
            const reset = w.reset_at_local ? ` · resets ${escapeHtml(w.reset_at_local)}` : "";
            return `<div class="stat-row"><span>${escapeHtml(w.label)}</span><span>${escapeHtml(w.display)}${reset}</span></div>`;
          })
          .join("");
      }

      const today = p.today || {};
      const turns = today.turns || 0;
      const fakeTurns = today.fake_turns || 0;
      let tokStr = "tokens not reported";
      if (today.tokens_reported) {
        tokStr = `${fmtTok(today.input_tokens || 0)} in · ${fmtTok(today.cache_read_tokens || 0)} cache · ${fmtTok(today.output_tokens || 0)} out`;
      }
      const fakeExtra = fakeTurns > 0 ? ` (+${fakeTurns} fake)` : "";
      const todayHtml = `<div class="stat-row"><span>Today</span><span>${turns}t${escapeHtml(fakeExtra)} · ${escapeHtml(tokStr)}</span></div>`;
      const noteHtml = p.note ? `<div class="usage-note">${escapeHtml(p.note)}</div>` : "";

      return `<div class="usage-card">
        <div class="usage-name"><span>${escapeHtml(title)}</span>${asOf}</div>
        ${limitsHtml}
        ${todayHtml}
        ${noteHtml}
      </div>`;
    })
    .join("");

  panel.innerHTML = html || "not available";
  if (comicView) comicView.render({ forceRebuild: true });
  if (focusController) focusController.render();
}

function playCue(name) {
  if (Date.now() < quietUntil && name !== "sent") return;
  if (window.SplitDeckSounds && typeof window.SplitDeckSounds.play === "function") {
    window.SplitDeckSounds.play(name);
  }
}

function syncSoundsUI() {
  const s = window.SplitDeckSounds;
  if (!s) return;
  const chk = el("chkSoundsEnabled");
  if (chk) chk.checked = Boolean(s.isEnabled());
  const vol = el("soundsVolume");
  if (vol) vol.value = String(s.getVolume());
}

const COACH_TEST_LINES = {
  big_brother: {
    label: "Big brother",
    text: "Okay, you wandered off. Happens to the best of us. One button left, man. Hit it.",
    tagLen: "[relaxed, teasing, quick] ".length,
  },
  dry_calm: {
    label: "Dry and calm",
    text: "The computer is upset about one missing bracket. Line 12. Let us give it what it wants.",
    tagLen: "[calm, dry, amused] ".length,
  },
};

function setAnswerGlow(target, seq) {
  if (seq !== voicePlaySeq) return;
  document.querySelector(".msg.reading-now")?.classList.remove("reading-now");
  delete document.body.dataset.speakingSeat;
  const seat = target?.closest("[data-seat]")?.dataset.seat ||
    ["claude","gemini","gpt"].find(name => target?.closest(".msg."+name));
  hostFace.speak(target ? (["claude","gemini","gpt"].includes(seat) ? seat : "host") : "");
  if (["claude", "gemini", "gpt"].includes(seat)) document.body.dataset.speakingSeat = seat;
  target?.closest(".msg:not(.speaker_summary)")?.classList.add("reading-now");
}

function syncVoiceUI() {
  if (!voiceSpeaking) setAnswerGlow(null, voicePlaySeq);
  const chk = el("chkVoiceEnabled");
  if (chk) chk.checked = Boolean(voiceEnabled);
  const vol = el("voiceVolume");
  if (vol) vol.value = String(voiceVolume);
  const vc = el("voiceChoice");
  if (vc) vc.value = voiceChoice;
  const spd = el("voiceSpeed");
  if (spd) spd.value = voiceSpeed.toFixed(2);
  const spdLbl = el("voiceSpeedValue");
  if (spdLbl) spdLbl.textContent = `${voiceSpeed.toFixed(2).replace(/0$/, "")}x`;
  const cStyle = el("coachStyle");
  if (cStyle) cStyle.value = coachStylePref;
  const cAuto = el("chkCoachAutoSpeak");
  if (cAuto) cAuto.checked = Boolean(coachAutoSpeak);
  const btnBb = el("btnTestCoachBigBrother");
  if (btnBb) {
    const bbChars = COACH_TEST_LINES.big_brother.text.length + COACH_TEST_LINES.big_brother.tagLen;
    btnBb.textContent = `Test Big brother (${bbChars} chars)`;
  }
  const btnDry = el("btnTestCoachDryCalm");
  if (btnDry) {
    const dryChars = COACH_TEST_LINES.dry_calm.text.length + COACH_TEST_LINES.dry_calm.tagLen;
    btnDry.textContent = `Test Dry and calm (${dryChars} chars)`;
  }
  const robotBox = el("robotVoice");
  if (robotBox) robotBox.checked = robotVoiceOn;
  const hc = el("hostCharacter");
  if (hc) hc.disabled = voiceChoice !== "my_voice";
  const hcHint = el("hostCharacterHint");
  if (hcHint) {
    hcHint.textContent =
      voiceChoice === "my_voice"
        ? "Applies to My voice only (the free Windows voice cannot use this effect)."
        : "Only for My voice. Coach 12 plays clean with no echo.";
  }
  const btnBar = el("btnStopSpeaking");
  if (btnBar) btnBar.style.display = voiceSpeaking ? "inline-flex" : "none";
  const btnPanel = el("btnPanelStopSpeaking");
  if (btnPanel) btnPanel.disabled = !voiceSpeaking;
  if (window.SplitDeckSounds && typeof window.SplitDeckSounds.setDucked === "function") {
    window.SplitDeckSounds.setDucked(voiceSpeaking);
  }
  if (comicView) comicView.syncVoiceSpeaking(voiceSpeaking);
  if (focusController) focusController.syncVoiceState();
}

function setVoiceNote(msg, { once = false } = {}) {
  const box = el("voiceStatusNote");
  if (!box) return;
  const clean = String(msg || "").trim();
  if (!clean) {
    box.style.display = "none";
    box.textContent = "";
    return;
  }
  if (once && clean === lastVoiceErrorShown) return;
  if (once) lastVoiceErrorShown = clean;
  box.style.display = "block";
  box.textContent = clean;
}

function setVoiceModeBadge(modeText, isLive = false) {
  const badge = el("voiceModeBadge");
  if (!badge) return;
  badge.textContent = modeText;
  badge.className = isLive ? "badge live" : "badge";
}

function updateVoiceUsageDisplay(used, limit) {
  const txt = el("voiceUsageText");
  if (txt) txt.textContent = `${Number(used || 0).toLocaleString()} / ${Number(limit || 0).toLocaleString()} letters`;
  const inp = el("voiceLimitInput");
  if (inp && document.activeElement !== inp && limit != null) {
    inp.value = String(limit);
  }
}

async function loadVoiceStatus() {
  try {
    const st = await api("/api/voice/status");
    lastVoiceStatus = st;
    updateVoiceUsageDisplay(st.chars_used_month, st.monthly_limit);
    if (st.configured) {
      setVoiceModeBadge(`ElevenLabs (${st.model_id || "eleven_v4"})`, true);
    } else {
      setVoiceModeBadge("Free test voice", false);
    }
  } catch {
    setVoiceModeBadge("Free test voice", false);
  }
}

function stopSpeaking(drained = false) {
  voicePlaySeq += 1;
  clearTimeout(voiceTailTimer);
  hostVoice.stop(drained === true);
  if (activeVoiceAbort) {
    try { activeVoiceAbort.abort(); } catch { /* ignore */ }
    activeVoiceAbort = null;
  }
  if (activeVoiceAudio) {
    try {
      activeVoiceAudio.pause();
      activeVoiceAudio.src = "";
    } catch { /* ignore */ }
    activeVoiceAudio = null;
  }
  if (activeVoiceUrl) {
    try { URL.revokeObjectURL(activeVoiceUrl); } catch { /* ignore */ }
    activeVoiceUrl = null;
  }
  if (window.speechSynthesis && typeof window.speechSynthesis.cancel === "function") {
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
  }
  if (readAlongController) readAlongController.stop();
  activeVoiceMsgId = null;
  voiceSpeaking = false;
  syncVoiceUI();
}

function decodeBase64Utf8(b64) {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

function pickLocalSpeechVoice() {
  if (!window.speechSynthesis || typeof window.speechSynthesis.getVoices !== "function") return null;
  const voices = window.speechSynthesis.getVoices() || [];
  // Strictly local Windows/OS voices only — never a cloud/remote browser voice!
  const locals = voices.filter((v) => v && v.localService === true);
  if (!locals.length) return null;
  return locals.find((v) => /^en\b/i.test(v.lang || "")) || locals[0];
}

function applyVoicePlaybackRate(audio, { setDirectVolume = false } = {}) {
  if (!audio) return;
  if (setDirectVolume) audio.volume = voiceVolume;
  if ("preservesPitch" in audio) audio.preservesPitch = true;
  if ("mozPreservesPitch" in audio) audio.mozPreservesPitch = true;
  if ("webkitPreservesPitch" in audio) audio.webkitPreservesPitch = true;
  audio.playbackRate = voiceSpeed;
}

function setVoiceSpeed(raw) {
  const v = parseFloat(raw);
  if (Number.isNaN(v)) return;
  voiceSpeed = Math.max(1.0, Math.min(1.3, Math.round(v * 20) / 20));
  writeStorage("splitdeck.voice.speed", voiceSpeed.toFixed(2));
  if (activeVoiceAudio) {
    applyVoicePlaybackRate(activeVoiceAudio, { setDirectVolume: false });
  }
  syncVoiceUI();
}

function resolveCoachStyle(kind = "explain") {
  if (coachStylePref === "big_brother" || coachStylePref === "dry_calm") return coachStylePref;
  return kind === "where" ? "big_brother" : "dry_calm";
}

function withoutVoiceTags(text) {
  return String(text || "").replace(/\[\s*[A-Za-z][^\[\]\r\n]*\]/g, " ").replace(/\s+/g, " ").trim();
}

async function speakWithLocalBrowserVoice(cleanedText, seq, { rate = 1.0, pitch = 1, targetEl = null } = {}) {
  cleanedText = withoutVoiceTags(cleanedText);
  if (!cleanedText) return stopSpeaking();
  if (seq !== voicePlaySeq) return;
  const whatBox = el("voiceWhatRead");
  if (whatBox) whatBox.textContent = cleanedText || "Nothing to read.";
  setVoiceModeBadge("Free test voice", false);

  if (!window.speechSynthesis || typeof window.SpeechSynthesisUtterance !== "function") {
    voiceSpeaking = false;
    syncVoiceUI();
    setVoiceNote("Free test voice is not available in this browser.", { once: true });
    return;
  }
  const synth = window.speechSynthesis;
  let localVoice = pickLocalSpeechVoice();
  if (!localVoice && !synth.getVoices?.().length) {
    const signal = activeVoiceAbort?.signal;
    await new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        synth.removeEventListener?.("voiceschanged", changed);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const changed = () => { if (pickLocalSpeechVoice()) finish(); };
      const timer = setTimeout(finish, 2000);
      synth.addEventListener?.("voiceschanged", changed);
      signal?.addEventListener("abort", finish);
      changed();
    });
    if (seq !== voicePlaySeq) return;
    localVoice = pickLocalSpeechVoice();
  }
  if (!localVoice) {
    stopSpeaking();
    setVoiceNote("No local Windows voice found (cloud browser voices are disabled).");
    return;
  }
  try {
    window.speechSynthesis.cancel();
    const utt = new SpeechSynthesisUtterance(cleanedText);
    utt.voice = localVoice;
    utt.volume = voiceVolume;
    utt.rate = Math.max(0.5, Math.min(2.0, Number(rate) || 1.0));
    utt.pitch = pitch;
    if (readAlongController && targetEl) {
      readAlongController.start({ container: targetEl, spoken: cleanedText });
      readAlongController.attachUtterance(utt, utt.rate);
    }
    hostFace.say(cleanedText);
    utt.addEventListener?.("boundary",hostFace.boundary);
    utt.onstart = () => { setAnswerGlow(targetEl || document.body, seq); hostFace.boundary(); };
    utt.onend = () => {
      if (seq === voicePlaySeq) {
        if (readAlongController) readAlongController.stop();
        voiceSpeaking = false;
        syncVoiceUI();
      }
    };
    utt.onerror = () => {
      if (seq === voicePlaySeq) {
        if (readAlongController) readAlongController.stop();
        voiceSpeaking = false;
        syncVoiceUI();
      }
    };
    voiceSpeaking = true;
    syncVoiceUI();
    window.speechSynthesis.speak(utt);
  } catch {
    if (readAlongController) readAlongController.stop();
    voiceSpeaking = false;
    syncVoiceUI();
  }
}

function mediaEvent(target, event, signal) {
  return new Promise((resolve, reject) => {
    const done = (e) => {
      target.removeEventListener(event, done);
      target.removeEventListener("error", done);
      signal.removeEventListener("abort", done);
      if (e.type === event) resolve();
      else reject(signal.reason || Error("Audio decoding failed"));
    };
    target.addEventListener(event, done);
    target.addEventListener("error", done);
    signal.addEventListener("abort", done);
  });
}

async function streamMp3(res, media, audio, signal) {
  await mediaEvent(media, "sourceopen", signal);
  const buffer = media.addSourceBuffer("audio/mpeg");
  const reader = res.body.getReader();
  signal.addEventListener("abort", () => reader.cancel().catch(() => {}), {once:true});
  // Playback can wait for multiple frames. Do not block the next append on play().
  audio.play().catch((err) => {
    if (!signal.aborted && (!err || err.name !== "AbortError")) audio.onerror();
  });
  while (!signal.aborted) {
    const {done, value} = await reader.read();
    if (signal.aborted) return;
    if (done) {
      media.endOfStream();
      return;
    }
    buffer.appendBuffer(value);
    await mediaEvent(buffer, "updateend", signal);
  }
}

function decodeBase64Bytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function streamNdjsonMp3(res, media, audio, signal, onAlignment) {
  await mediaEvent(media, "sourceopen", signal);
  const buffer = media.addSourceBuffer("audio/mpeg");
  const reader = res.body.getReader();
  const dec = new TextDecoder("utf-8");
  signal.addEventListener("abort", () => reader.cancel().catch(() => {}), { once: true });
  let started = false;
  let rem = "";
  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { return; }
    if (obj.alignment && typeof onAlignment === "function") onAlignment(obj.alignment);
    if (obj.audio_b64) {
      const bytes = decodeBase64Bytes(obj.audio_b64);
      if (bytes.length) {
        if (!started) {
          started = true;
          audio.play().catch((err) => {
            if (!signal.aborted && (!err || err.name !== "AbortError")) audio.onerror();
          });
        }
        buffer.appendBuffer(bytes);
        await mediaEvent(buffer, "updateend", signal);
      }
    }
  };
  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (signal.aborted) return;
    if (done) {
      rem += dec.decode();
      if (rem.trim()) await handleLine(rem);
      if (!signal.aborted && media.readyState === "open") media.endOfStream();
      return;
    }
    rem += dec.decode(value, { stream: true });
    let nl;
    while ((nl = rem.indexOf("\n")) >= 0) {
      const line = rem.slice(0, nl);
      rem = rem.slice(nl + 1);
      await handleLine(line);
      if (signal.aborted) return;
    }
  }
}

function playbackNotice(anchor, reason, used, limit) {
  const monthly = /monthly .*limit/i.test(reason);
  const now = new Date();
  const key = "splitdeck.voice.warning." + now.getFullYear() + "-" + now.getMonth();
  if (!reason && !(limit > 0 && used >= limit * .9 && !readStorage(key, ""))) return;
  if (!reason) writeStorage(key, "1");
  const notice = document.createElement("div");
  notice.id = "playNotice";
  notice.popover = "auto";
  notice.setAttribute("role", "status");
  notice.textContent = !reason ? "90% of monthly voice limit reached" :
    monthly ? "Free voice: monthly limit reached" :
    /no ElevenLabs/i.test(reason) ? "Free voice: paid voice not set up" :
    /credits|rate limit/i.test(reason) ? "Free voice: provider limit reached" :
    /network|offline/i.test(reason) ? "Free voice: connection failed" :
    "Free voice: paid voice unavailable";
  if (monthly || !reason) {
    const change = document.createElement("button");
    change.textContent = "Change limit";
    change.onclick = () => {
      notice.remove();
      window.SplitDeckSettings.init().open({ section: "voice", direct: true, triggerEl: anchor });
    };
    notice.append(change);
  }
  (document.querySelector("dialog:modal") || document.body).append(notice);
  notice.showPopover();
  const box = anchor?.getBoundingClientRect();
  notice.style.left = Math.max(6, Math.min(box?.left || 8, innerWidth - notice.offsetWidth - 8)) + "px";
  const below = (box?.bottom || 0) + 6;
  notice.style.top = Math.max(6, below + notice.offsetHeight < innerHeight ?
    below : (box?.top || innerHeight) - notice.offsetHeight - 6) + "px";
}

// The hood speaks with the chosen voice. The robots have their own one, if it is switched on.
let robotVoiceOn = readStorage("splitdeck.voice.robot", "1") === "1";
const robotSpeaking = () => robotVoiceOn && ROBOT_VOICES[hostChoice] || null;

async function speakText(rawText, { manual = false, playButton = null, speaker = "host", style = null, targetEl = null, msgId = null, fast = false, robot = robotSpeaking() } = {}) {
  const txt = String(rawText || "").trim();
  if (!txt) return;
  const isCoach = speaker === "coach";
  // Coach always uses Coach 12. The hood uses Coach 12 by default, or My voice if selected. A robot uses his own voice.
  if (isCoach) robot = null;
  const effectiveVoice = isCoach ? "coach12" : robot ? "robot" : voiceChoice;
  const useHostFx = effectiveVoice !== "coach12";
  const resolvedMsgId = msgId != null
    ? String(msgId)
    : (targetEl && targetEl.closest ? (targetEl.closest("[data-msg-id]")?.dataset.msgId || null) : null);
  const wantTimestamps = Boolean((targetEl || resolvedMsgId) && (!readingController || readingController.isReadAlongEnabled()));
  // Never allow two voices at once!
  stopSpeaking();
  el("playNotice")?.remove();
  const seq = voicePlaySeq;
  activeVoiceMsgId = resolvedMsgId;
  activeVoiceSpeaker = isCoach ? "coach" : "host";
  activeVoiceUsesHostFx = useHostFx;
  const ctrl = new AbortController();
  activeVoiceAbort = ctrl;
  voiceSpeaking = true;
  syncVoiceUI();

  const resolveLiveTarget = () => {
    if (targetEl && document.contains(targetEl)) return targetEl;
    if (resolvedMsgId) {
      return document.querySelector(`#messagesList [data-msg-id="${CSS.escape(resolvedMsgId)}"] .msg-body`);
    }
    return targetEl;
  };

  const payload = isCoach
    ? { text: txt, speaker: "coach", style: style === "big_brother" ? "big_brother" : "dry_calm", voice: "coach12", with_timestamps: wantTimestamps }
    : { text: txt, speaker: "host", tone: el("voiceTone") ? el("voiceTone").value : "professional", voice: effectiveVoice, with_timestamps: wantTimestamps, ...(fast && { fast }) };

  try {
    const res = await fetch("/api/voice/speak", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (seq !== voicePlaySeq) return;
    const ctype = (res.headers.get("Content-Type") || "").toLowerCase();

    if (ctype.includes("audio/") || ctype.includes("application/x-ndjson")) {
      const isNdjson = ctype.includes("application/x-ndjson");
      const spokenB64 = res.headers.get("X-Voice-Spoken-B64") || "";
      const spoken = spokenB64 ? decodeBase64Utf8(spokenB64) : "";
      const spokenClean = withoutVoiceTags(spoken || txt);
      const used = res.headers.get("X-Voice-Chars-Used");
      const limit = res.headers.get("X-Voice-Monthly-Limit");
      if (used != null && limit != null) updateVoiceUsageDisplay(used, limit);
      playbackNotice(playButton || resolveLiveTarget(), "", Number(used), Number(limit));
      if (spoken && el("voiceWhatRead")) el("voiceWhatRead").textContent = spokenClean;
      setVoiceModeBadge("ElevenLabs", true);
      setVoiceNote("");

      const liveTarget = resolveLiveTarget();
      if (readAlongController && liveTarget && spokenClean) {
        readAlongController.start({ container: liveTarget, spoken: spokenClean });
      }

      const canMse = Boolean(res.body && window.MediaSource?.isTypeSupported("audio/mpeg"));
      let media = canMse ? new MediaSource() : null;
      let source = media;
      if (!media) {
        if (isNdjson) {
          const rawNdjson = await res.text();
          if (seq !== voicePlaySeq) return;
          const parts = [];
          for (const line of rawNdjson.split("\n")) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              if (obj.alignment && readAlongController) readAlongController.pushAlignment(obj.alignment);
              if (obj.audio_b64) parts.push(decodeBase64Bytes(obj.audio_b64));
            } catch { /* ignore */ }
          }
          source = new Blob(parts, { type: "audio/mpeg" });
        } else {
          source = await res.blob();
          if (seq !== voicePlaySeq) return;
        }
      }

      const objUrl = URL.createObjectURL(source);
      activeVoiceUrl = objUrl;
      const audio = new Audio();
      activeVoiceAudio = audio;
      if (useHostFx) {
        await hostVoice.start(audio, ctrl.signal, robot);
        if (seq !== voicePlaySeq) return;
        applyVoicePlaybackRate(audio, { setDirectVolume: false });
      } else {
        // Coach 12 plays clean with no Host character effect and no echo, at pitch-preserved voiceSpeed.
        applyVoicePlaybackRate(audio, { setDirectVolume: true });
      }
      hostFace.meter(audio, useHostFx ? hostVoice.output : null);
      hostFace.say(spokenClean);
      audio.addEventListener("loadedmetadata", () => {
        if (seq === voicePlaySeq && activeVoiceAudio === audio) {
          applyVoicePlaybackRate(audio, { setDirectVolume: !useHostFx });
        }
      }, { once: true });
      audio.addEventListener("playing", () => setAnswerGlow(resolveLiveTarget() || document.body, seq));
      for (const event of ["pause", "waiting", "ended"]) {
        audio.addEventListener(event, () => setAnswerGlow(null, seq));
      }
      audio.onended = () => {
        if (seq !== voicePlaySeq) return;
        if (readAlongController) readAlongController.stop();
        if (!useHostFx || !hostVoice.tailMs) return stopSpeaking();
        voiceTailTimer = setTimeout(() => {
          if (seq === voicePlaySeq) stopSpeaking(true);
        }, hostVoice.tailMs);
      };
      audio.onerror = () => {
        if (seq === voicePlaySeq) {
          stopSpeaking();
          setVoiceNote("Could not play audio in this browser.", { once: true });
        }
      };
      audio.src = objUrl;
      applyVoicePlaybackRate(audio, { setDirectVolume: !useHostFx });
      if (readAlongController && (resolveLiveTarget() || readAlongController.isActive())) {
        readAlongController.attachAudio(audio);
      }
      if (media) {
        if (isNdjson) {
          await streamNdjsonMp3(res, media, audio, ctrl.signal, (align) => {
            if (seq === voicePlaySeq) { hostFace.alignment(align); readAlongController?.pushAlignment(align); }
          });
        } else {
          await streamMp3(res, media, audio, ctrl.signal);
        }
      } else {
        await audio.play();
      }
      return;
    }

    let data = {};
    try { data = await res.json(); } catch { data = {}; }
    if (seq !== voicePlaySeq) return;
    if (data.chars_used_month != null && data.monthly_limit != null) {
      updateVoiceUsageDisplay(data.chars_used_month, data.monthly_limit);
    }
    if (data.mode === "blocked" || data.mode === "empty" || !data.spoken_text) {
      voiceSpeaking = false;
      syncVoiceUI();
      if (data.reason) setVoiceNote(data.reason, { once: !manual });
      return;
    }
    if (data.reason) setVoiceNote(data.reason, { once: !manual });
    playbackNotice(playButton || resolveLiveTarget(), data.reason || "Unavailable");
    await speakWithLocalBrowserVoice(data.spoken_text, seq, { rate: voiceSpeed, pitch: robot ? .55 : 1, targetEl: resolveLiveTarget() });
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (seq === voicePlaySeq) {
      stopSpeaking();
      setVoiceNote("Voice request failed. Text is still on screen.", { once: true });
    }
  } finally {
    if (activeVoiceAbort === ctrl) activeVoiceAbort = null;
  }
}

async function saveVoiceLimit() {
  const inp = el("voiceLimitInput");
  if (!inp) return;
  const val = parseInt(inp.value, 10);
  if (Number.isNaN(val) || val < 0) return;
  try {
    const st = await api("/api/voice/settings", {
      method: "PATCH",
      body: JSON.stringify({ monthly_limit: val }),
    });
    lastVoiceStatus = st;
    updateVoiceUsageDisplay(st.chars_used_month, st.monthly_limit);
    setVoiceNote("");
  } catch (e) {
    setVoiceNote(e.message || "Could not save voice limit.");
  }
}

async function loadUsage() {
  const btn = el("btnRefreshUsage");
  if (btn) btn.disabled = true;
  try {
    const data = await api("/api/usage");
    renderUsagePanel(data);
  } catch {
    updateOrbRings({});
    if (el("usagePanel")) el("usagePanel").textContent = "Usage: not available";
  } finally {
    if (btn) btn.disabled = false;
  }
}

const PLACEHOLDER_MODELS = new Set(["", "gemini-default", "gpt-default", "codex-default"]);
const CLAUDE_AUTO_STRENGTHS = ["low", "medium", "high", "xhigh", "max"];
const GEMINI_AUTO_STRENGTHS = ["low", "medium", "high", "xhigh", "max"];

async function loadModels(retry = false) {
  try {
    const data = await api(retry ? "/api/models?retry=true" : "/api/models");
    if (data && typeof data === "object") {
      modelCatalog = {
        claude: Array.isArray(data.claude) ? data.claude : [],
        gemini: Array.isArray(data.gemini) ? data.gemini : [],
        gpt: Array.isArray(data.gpt) ? data.gpt : [],
        loading: Boolean(data.loading),
        loaded: Boolean(data.loaded),
      };
      syncModelTriggers();
      if (pickerAgent) populateModelPicker(pickerAgent);
      if (modelCatalog.loading) {
        setTimeout(loadModels, 1800);
      }
    }
  } catch {
    modelCatalog.loading = false;
  }
}

function getAgentModelPref(agent) {
  const prefs = currentState?.project?.model_prefs || {};
  const entry = prefs[agent] || {};
  return {
    model: String(entry.model || "auto").trim() || "auto",
    strength: String(entry.strength || "auto").trim().toLowerCase() || "auto",
  };
}

function findCatalogModel(agent, modelId) {
  const list = Array.isArray(modelCatalog[agent]) ? modelCatalog[agent] : [];
  const low = String(modelId || "").toLowerCase();
  return list.find((m) => String(m.id || "").toLowerCase() === low) || null;
}

function shortModelName(agent, modelId) {
  if (!modelId || modelId === "auto") return "Auto";
  const version = /^claude-(haiku|sonnet|opus|fable)-(\d+)(?:-(\d{1,2})\b)?/i.exec(modelId);
  if (version) return shortModelName("claude", version[1]) + " " + version.slice(2).filter(Boolean).join(".");
  const gpt = /^gpt-([\d.]+)-([a-z]+)$/i.exec(modelId);
  if (gpt) return `GPT-${gpt[1]} ${gpt[2][0].toUpperCase() + gpt[2].slice(1)}`;
  const found = findCatalogModel(agent, modelId);
  if (found && found.label) return found.label;
  if (agent === "claude") {
    const low = modelId.toLowerCase();
    if (low === "haiku" || low.includes("haiku")) return "Haiku";
    if (low === "sonnet" || low.includes("sonnet")) return "Sonnet";
    if (low === "opus" || low.includes("opus")) return "Opus";
    if (low === "fable" || low.includes("fable")) return "Fable";
  }
  return modelId;
}

function formatReportedModelLabel(agent, rawModel, rawStrength) {
  const clean = String(rawModel || "").trim();
  if (PLACEHOLDER_MODELS.has(clean.toLowerCase())) return "not reported";
  let base = clean;
  if (rawStrength && base.toLowerCase().endsWith("-" + rawStrength.toLowerCase())) {
    base = base.slice(0, -(rawStrength.length + 1));
  }
  return shortModelName(agent, base);
}

function formatModelPrefPill(agent, pref) {
  const m = pref.model || "auto";
  const s = pref.strength || "auto";
  let label = shortModelName(agent, m);
  const strength = s;
  if (m === "auto" && s === "auto") {
    const last = currentState?.messages?.findLast(msg =>
      msg.sender === agent && msg.used_auto && !["error", "speaker_summary", "speaker_error"].includes(msg.kind) &&
      !/^fake/i.test(msg.model) && !msg.content?.includes("[FAKE GPT]"));
    const level = last?.auto_info?.level;
    return level ? "Auto · last: " + level[0].toUpperCase() + level.slice(1) : "Auto";
  }
  if (agent === "gemini") {
    label = label.replace(/\bGemini(?:-(?:\d+-)?|\s+)(\w)/i, (_, first) => first.toUpperCase());
  }
  return strength === "auto" ? label : `${label} · ${strength}`;
}

function setModelButtonText(btn, text) {
  btn.textContent = text;
  if (text.startsWith("Auto · last: ")) {
    const last = document.createElement("small");
    last.textContent = text.slice(4);
    btn.replaceChildren("Auto", last);
  }
}

function syncModelTriggers() {
  for (const ag of ["claude", "gemini", "gpt"]) {
    const pref = getAgentModelPref(ag);
    const text = formatModelPrefPill(ag, pref);
    const isCustom = pref.model !== "auto" || pref.strength !== "auto";
    document.querySelectorAll(`[data-model-picker="${ag}"]`).forEach((btn) => {
      setModelButtonText(btn, text);
      btn.classList.toggle("custom", isCustom);
      btn.title = `${AGENT_META[ag].name}: ${text}`;
    });
  }
}

function allowedStrengthsForSelection(agent, selectedModel) {
  if (selectedModel !== "auto") {
    const found = findCatalogModel(agent, selectedModel);
    if (found && Array.isArray(found.strengths)) {
      if (found.strengths.length > 0) return found.strengths;
      return agent === "gemini" ? GEMINI_AUTO_STRENGTHS : [];
    }
    if (agent === "claude") return CLAUDE_AUTO_STRENGTHS;
    if (agent === "gemini") return GEMINI_AUTO_STRENGTHS;
    return [];
  }
  if (agent === "claude") return CLAUDE_AUTO_STRENGTHS;
  if (agent === "gemini") return GEMINI_AUTO_STRENGTHS;
  if (agent === "gpt") {
    const list = Array.isArray(modelCatalog.gpt) ? modelCatalog.gpt : [];
    const def = list.find((m) => m.is_default);
    return def && Array.isArray(def.strengths) ? def.strengths : [];
  }
  return [];
}

function populateStrengthSelect(agent, selectedModel, preferredStrength) {
  const sSel = el("pickerStrengthSelect");
  if (!sSel) return;
  const strengths = allowedStrengthsForSelection(agent, selectedModel)
    .filter(st => ["low", "medium", "high", "xhigh", "max", "ultra"].includes(st));
  sSel.replaceChildren();
  const optAuto = document.createElement("option");
  optAuto.value = "auto";
  optAuto.textContent = "Auto";
  sSel.appendChild(optAuto);
  for (const st of strengths) {
    const opt = document.createElement("option");
    opt.value = st;
    opt.textContent = ["max", "ultra"].includes(st) ? st + " — Can use a lot of your limit." : st;
    sSel.appendChild(opt);
  }
  if (preferredStrength && strengths.includes(preferredStrength)) {
    sSel.value = preferredStrength;
  } else {
    sSel.value = "auto";
  }
}

function populateModelPicker(agent) {
  const title = el("modelPickerTitle");
  const mSel = el("pickerModelSelect");
  if (!title || !mSel) return;
  const pref = getAgentModelPref(agent);
  const pretty = AGENT_META[agent] ? AGENT_META[agent].name : agent;
  title.textContent = `${pretty} · model & strength`;

  const models = Array.isArray(modelCatalog[agent]) ? modelCatalog[agent] : [];
  mSel.replaceChildren();
  const optAuto = document.createElement("option");
  optAuto.value = "auto";
  optAuto.textContent = "Auto";
  mSel.appendChild(optAuto);
  const seen = new Set(["auto"]);
  for (const m of models) {
    if (!m || !m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
    mSel.appendChild(opt);
  }
  if (pref.model !== "auto" && !seen.has(pref.model)) {
    const optCustom = document.createElement("option");
    optCustom.value = pref.model;
    optCustom.textContent = shortModelName(agent, pref.model);
    mSel.appendChild(optCustom);
  }
  mSel.value = pref.model;
  populateStrengthSelect(agent, mSel.value, pref.strength);
}

function openModelPicker(agent) {
  if (!["claude", "gemini", "gpt"].includes(agent)) return;
  closeDrawers();
  setEnergyOpen(false);
  setSoundOpen(false);
  setQuestionsOpen(false);
  pickerAgent = agent;
  populateModelPicker(agent);
  const panel = el("modelPickerPanel");
  if (panel) {
    panel.classList.add("open");
    panel.setAttribute("aria-hidden", "false");
  }
  if (!modelCatalog.loading && !modelCatalog[agent].length) {
    return loadModels(true);
  }
}

function closeModelPicker() {
  pickerAgent = null;
  const panel = el("modelPickerPanel");
  if (panel) {
    panel.classList.remove("open");
    panel.setAttribute("aria-hidden", "true");
  }
}

async function saveAgentModelPref(agent, model, strength) {
  if (!currentProjectId || !["claude", "gemini", "gpt"].includes(agent)) return;
  const view = selection;
  try {
    const r = await api(`/api/projects/${currentProjectId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({ model_prefs: { [agent]: { model, strength } } }),
    });
    if (view !== selection) return;
    if (r.state && currentState) {
      currentState.project.model_prefs = r.state.project.model_prefs;
      syncModelTriggers();
    }
    closeModelPicker();
  } catch (e) {
    if (view === selection) showRoundNotice(e.message);
  }
}

// Until the project is here the page stays empty. The hello page is only for a project that is really new.
let projectLoading = true;
function projectLoaded() {
  projectLoading = false;
  if (viewMode === "comic") comicView?.render();
}

async function loadProjects() {
  let projects;
  try { projects = await api("/api/projects"); } catch (err) { projectLoaded(); throw err; }
  const list = el("projectList");
  list.innerHTML = "";
  if (!projects.length) {
    list.innerHTML = `<div class="hint">No projects yet. Press New project.</div>`;
    el("projTitle").textContent = "Select a project";
    projectLoaded();
    return;
  }
  for (const p of projects) {
    const div = document.createElement("div");
    div.className = "proj-item" + (p.id === currentProjectId ? " active" : "");
    div.setAttribute("role", "button");
    div.setAttribute("tabindex", "0");
    const gateTag = p.last_gate ? ` · ${p.last_gate.verdict}` : "";
    div.innerHTML = `<div class="proj-name">${escapeHtml(p.name)}</div>
      <div class="proj-meta">${escapeHtml(p.stage)}${p.last_review_score != null ? ` · ${p.last_review_score}/10` : ""}${escapeHtml(gateTag)}</div>`;
    const choose = () => {
      selectProject(p.id);
      closeDrawers();
    };
    div.onclick = choose;
    div.onkeydown = (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        choose();
      }
    };
    list.appendChild(div);
  }
  if (!currentProjectId && projects.length) {
    selectProject(projects[0].id);
  }
}

async function selectProject(id) {
  stopSpeaking();
  const view = ++selection;
  stopActiveRoundPoll();
  if (currentProjectId !== id) {
    if (currentProjectId) drafts.set(currentProjectId, el("chatInput").value);
    el("chatInput").value = drafts.get(id) || "";
    clearWebAnswer();
  }
  currentProjectId = id;
  window.SplitDeckSide?.select(id);
  currentState = null;
  projectLoading = true;
  syncModelTriggers();
  stoppedAgentsNotice = [];
  answeringAgents.clear();
  el("webProgress").hidden = true;
  syncJobs();
  showRoundNotice("");
  el("messagesList").replaceChildren();
  el("approvalList").replaceChildren();
  el("missingList").replaceChildren();
  el("inlineDock").classList.remove("has-items");
  setQuestionsOpen(false);
  closeAllConfirm = false;
  lastQuestionsKey = "";
  const qWrap = el("questionsWrap");
  if (qWrap) qWrap.hidden = true;
  syncLayoutMode();
  try {
    const state = await api(`/api/projects/${id}`);
    if (view !== selection) return;
    currentState = state;
    projectLoading = false;
  } catch (err) {
    if (view === selection) { projectLoaded(); showRoundNotice(err.message); }
    return;
  }
  const saved = currentState.project.last_chat_target;
  el("chatTarget").value = seats.includes(saved) ? saved : "gpt";
  renderState({ newest: true });
  if (view === selection && currentState && !currentState.active_round) {
    fetch(`/api/projects/${id}/warm`, { method: "POST" }).catch(() => {});
  }
  await loadProjects();
}

function fmtDuration(ms) {
  if (ms == null || Number.isNaN(Number(ms))) return "";
  const sec = Number(ms) / 1000;
  return sec < 1 ? `${sec.toFixed(2)}s` : `${sec.toFixed(1)}s`;
}

function displayMessageText(m) {
  const raw = String((m && m.content) ?? "");
  if (m && m.kind === "chat" && window.SplitDeckFormat && typeof window.SplitDeckFormat.stripMissingPrefix === "function") {
    return window.SplitDeckFormat.stripMissingPrefix(raw);
  }
  return raw;
}

function renderSafeBody(container, text, streaming = false) {
  if (window.SplitDeckFormat && typeof window.SplitDeckFormat.renderFormattedText === "function") {
    window.SplitDeckFormat.renderFormattedText(container, text, { streaming });
  } else {
    container.textContent = String(text ?? "");
  }
}

function createMessageElement(m) {
  const article = document.createElement("article");
  const isSummary = m.kind === "speaker_summary";
  const kindClass = ["error", "speaker_summary", "speaker_error", "gate_verdict"].includes(m.kind) ? m.kind : "";
  article.className = `msg ${m.sender} ${kindClass} ${isSummary ? "grown" : ""}`.trim();
  article.dataset.msgId = String(m.id ?? "");

  const head = document.createElement("div");
  head.className = "msg-head";

  const badges = document.createElement("span");
  badges.className = "msg-badges";

  const metaInfo = AGENT_META[m.sender] || { name: String(m.sender || "").toUpperCase(), color: "#e6eeea" };
  const dot = document.createElement("span");
  dot.className = "sender-dot";
  dot.setAttribute("aria-hidden", "true");
  dot.style.setProperty("--dot-c", isSummary ? "#e6eeea" : metaInfo.color);
  badges.appendChild(dot);

  const nameEl = document.createElement("strong");
  nameEl.className = "sender-name";
  nameEl.style.color = isSummary ? "#e6eeea" : metaInfo.color;
  nameEl.textContent = !isSummary ? metaInfo.name : seats.includes(m.sender) ? `Summary by ${metaInfo.name}` : "Host summary";
  badges.appendChild(nameEl);

  const isFake = (m.model || "").toUpperCase() === "FAKE GPT" || (m.content || "").includes("[FAKE GPT]");
  const isAiSender = ["claude", "gemini", "gpt"].includes(m.sender);
  if (m.kind && !["chat", "speaker_summary"].includes(m.kind)) {
    const kindSpan = document.createElement("span");
    kindSpan.className = "badge";
    kindSpan.textContent = m.kind;
    badges.appendChild(kindSpan);
  }
  if (isAiSender && (m.auto_info || !isFake)) {
    const rawModel = String(m.model || "").trim();
    const rawStrength = String(m.strength || "").trim().toLowerCase();
    const modelLabel = formatReportedModelLabel(m.sender, rawModel, rawStrength);
    const metaText = rawStrength ? `${modelLabel} · ${rawStrength}` : modelLabel;
    const modelSpan = document.createElement("span");
    modelSpan.className = "msg-time msg-model-meta";
    modelSpan.textContent = m.auto_info
      ? [!isFake && modelLabel !== "not reported" && modelLabel, m.auto_info.label].filter(Boolean).join(" · ")
      : metaText;
    if (rawModel && !PLACEHOLDER_MODELS.has(rawModel.toLowerCase())) {
      modelSpan.title = rawStrength ? `${rawModel} (${rawStrength})` : rawModel;
    }
    badges.appendChild(modelSpan);
  } else if (m.model && m.model !== "web-recap" && !isFake && !PLACEHOLDER_MODELS.has(String(m.model).trim().toLowerCase())) {
    const modelSpan = document.createElement("span");
    modelSpan.className = "msg-time";
    modelSpan.textContent = m.strength ? `${m.model} · ${m.strength}` : m.model;
    badges.appendChild(modelSpan);
  }
  if (isFake) {
    const fakeBadge = document.createElement("span");
    fakeBadge.className = "badge fake";
    fakeBadge.textContent = "FAKE GPT";
    badges.appendChild(fakeBadge);
  }
  if (m.total_ms != null || m.first_word_ms != null) {
    const fw = fmtDuration(m.first_word_ms != null ? m.first_word_ms : m.total_ms);
    const tot = fmtDuration(m.total_ms != null ? m.total_ms : m.first_word_ms);
    const timeSpan = document.createElement("span");
    timeSpan.className = "badge";
    timeSpan.textContent = `first word ${fw} · total ${tot}`;
    badges.appendChild(timeSpan);
  }

  head.appendChild(badges);

  const rightMeta = document.createElement("span");
  rightMeta.style.display = "inline-flex";
  rightMeta.style.alignItems = "center";
  rightMeta.style.flexWrap = "wrap";
  rightMeta.style.gap = "6px";

  const shownText = displayMessageText(m);
  if ((isAiSender || isSummary) && shownText) {
    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "msg-play-btn";
    playBtn.dataset.playMsg = String(m.id ?? "");
    playBtn.setAttribute("aria-label", `Read ${metaInfo.name} answer aloud`);
    playBtn.textContent = "▶ Play";
    playBtn.onclick = () => speakText(shownText, { manual: true, playButton: playBtn, targetEl: body });
    rightMeta.appendChild(playBtn);

    if (typeof m.id === "number" && !["error", "stopped", "thinking"].includes(m.kind || "")) {
      const explainBtn = document.createElement("button");
      explainBtn.type = "button";
      explainBtn.className = "msg-play-btn msg-explain-btn";
      explainBtn.dataset.explainMsg = String(m.id);
      explainBtn.setAttribute("aria-label", `Explain ${metaInfo.name} answer simply`);
      explainBtn.textContent = "Explain it to me";
      explainBtn.onclick = () => {
        if (comicView && typeof comicView.openCoachExplainForMessage === "function") {
          comicView.openCoachExplainForMessage(m, explainBtn);
        }
      };
      rightMeta.appendChild(explainBtn);
    }
  }

  const idSpan = document.createElement("span");
  idSpan.className = "msg-time";
  idSpan.textContent = `#${m.id}`;
  rightMeta.appendChild(idSpan);
  head.appendChild(rightMeta);

  const body = document.createElement("div");
  body.className = "msg-body";
  renderSafeBody(body, shownText, false);
  SplitDeckFormat.appendDetails(body, m.details);
  SplitDeckFormat.appendSources(body, m.sources, m.total_ms, m.id, m.sender, m.file_label, m.requested_file);

  article.appendChild(head);
  article.appendChild(body);
  if (m.files?.length) article.appendChild(shareFiles.shown(m));
  addStronger(article, m);
  window.SplitDeckSide?.attach(article, m);
  window.SplitDeckPass?.attach(article, m);

  if (m.kind === "error") {
    const errMatch = String(m.content || "").match(/^(CLAUDE|GEMINI|GPT)\s+did not answer/i);
    if (m.error_agent || errMatch) {
      const failedAg = m.error_agent || errMatch[1].toLowerCase();
      const pref = getAgentModelPref(failedAg);
      if (pref.model !== "auto" || pref.strength !== "auto") {
        const actions = document.createElement("div");
        actions.className = "msg-error-actions";
        const btnBack = document.createElement("button");
        btnBack.type = "button";
        btnBack.className = "d plate drawer-close";
        btnBack.dataset.backToAuto = failedAg;
        btnBack.textContent = "Back to Auto";
        btnBack.onclick = () => saveAgentModelPref(failedAg, "auto", "auto");
        actions.appendChild(btnBack);
        article.appendChild(actions);
      }
    }
  }

  return article;
}

function createThinkingElement(id, agent, labelText) {
  const article = document.createElement("article");
  article.id = id;
  article.className = `msg ${agent} thinking`;
  article.dataset.streaming = "0";
  article.dataset.rawText = "";

  const metaInfo = AGENT_META[agent] || { name: agent.toUpperCase(), color: "#e6eeea" };
  const head = document.createElement("div");
  head.className = "msg-head";

  const badges = document.createElement("span");
  badges.className = "msg-badges";
  const dot = document.createElement("span");
  dot.className = "sender-dot pulse";
  dot.setAttribute("aria-hidden", "true");
  dot.style.setProperty("--dot-c", metaInfo.color);
  badges.appendChild(dot);

  const nameEl = document.createElement("strong");
  nameEl.className = "sender-name";
  nameEl.style.color = metaInfo.color;
  nameEl.textContent = metaInfo.name;
  badges.appendChild(nameEl);
  head.appendChild(badges);

  const statusSpan = document.createElement("span");
  statusSpan.className = "think-status msg-time";
  statusSpan.textContent = "working…";
  head.appendChild(statusSpan);

  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = labelText;

  article.appendChild(head);
  article.appendChild(body);
  return article;
}

function createStoppedElement(agent) {
  const article = document.createElement("article");
  article.className = `msg ${agent} stopped`;
  const metaInfo = AGENT_META[agent] || { name: agent.toUpperCase(), color: "#e6eeea" };

  const head = document.createElement("div");
  head.className = "msg-head";
  const nameEl = document.createElement("strong");
  nameEl.className = "sender-name";
  nameEl.style.color = metaInfo.color;
  nameEl.textContent = metaInfo.name;
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = "STOPPED";
  head.appendChild(nameEl);
  head.appendChild(badge);

  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = "Stopped — partial answer was not saved.";

  article.appendChild(head);
  article.appendChild(body);
  return article;
}

function renderGateBanner(gate) {
  const box = el("gateBanner");
  if (!gate || !gate.reviews || !gate.reviews.length) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "block";
  box.className = "gate-banner " + (gate.passed ? "passed" : "failed");
  const badgeClass = gate.passed ? "badge live" : "badge danger";

  const cols = gate.reviews
    .map((r) => {
      const fakePill = r.is_fake ? ` <span class="badge fake">FAKE GPT</span>` : "";
      const scoreText = r.score != null ? ` · ${r.score}/10` : "";
      const vClass = r.counts_for_gate ? "live" : "danger";
      return `<div class="gate-col">
        <div class="gate-col-head">
          <span>${escapeHtml(r.agent.toUpperCase())}${fakePill}${escapeHtml(scoreText)}</span>
          <span class="badge ${vClass}">${escapeHtml(r.verdict)}</span>
        </div>
        <div>${escapeHtml(r.reason || r.text || "")}</div>
      </div>`;
    })
    .join("");

  box.innerHTML = `
    <details class="gate-details">
      <summary>
        <span class="gate-summary-left">
          <span class="${badgeClass}">${escapeHtml(gate.verdict)}</span>
          <span class="gate-summary-text">${escapeHtml(gate.summary)}</span>
        </span>
        <span class="gate-toggle-hint">Details ▾</span>
      </summary>
      <div class="gate-grid">${cols}</div>
    </details>
  `;
}

function nearBottom(feed) {
  return feed.scrollHeight - feed.clientHeight - feed.scrollTop <= 60;
}

function getOpenMissingCards(missing_cards) {
  return (missing_cards || []).filter((c) => c && !c.resolved);
}

function updateControlCount(missing_cards, approvals) {
  const openMissing = getOpenMissingCards(missing_cards);
  const pending = (approvals || []).filter((a) => a && a.status === "pending");
  const countPill = el("controlCount");
  if (!countPill) return;
  if (pending.length > 0) {
    countPill.textContent = String(pending.length);
    countPill.classList.remove("quiet");
    countPill.style.display = "inline-flex";
    countPill.title = pending.length === 1 ? "1 approval waiting" : `${pending.length} approvals waiting`;
  } else if (openMissing.length > 0) {
    countPill.textContent = String(openMissing.length);
    countPill.classList.add("quiet");
    countPill.style.display = "inline-flex";
    countPill.title = openMissing.length === 1 ? "1 question for you" : `${openMissing.length} questions for you`;
  } else {
    countPill.textContent = "0";
    countPill.classList.remove("quiet");
    countPill.style.display = "none";
    countPill.title = "";
  }
}

function syncQuestionsSlot() {
  const wrap = el("questionsWrap");
  if (!wrap) return;
  const inFocus = Boolean(focusController && focusController.isActive());
  let targetParent = null;
  let beforeNode = null;
  if (inFocus) {
    const focusInner = document.querySelector("#focusView .focus-inner");
    const focusCard = el("focusCard");
    if (focusInner) {
      targetParent = focusInner;
      beforeNode = focusCard || null;
    }
  } else if (viewMode === "comic") {
    const root = el("comicRoot");
    const roundBar = root ? root.querySelector(".comic-round-bar") : null;
    if (root) {
      targetParent = root;
      beforeNode = roundBar || null;
    }
  } else {
    const feed = el("feed");
    if (feed && feed.parentElement) {
      targetParent = feed.parentElement;
      beforeNode = feed;
    }
  }
  if (targetParent && (wrap.parentElement !== targetParent || wrap.nextElementSibling !== beforeNode)) {
    targetParent.insertBefore(wrap, beforeNode);
  }
}

function syncCloseAllButton(openCount) {
  const btn = el("btnCloseAllQuestions");
  if (!btn) return;
  btn.disabled = false;
  if (closeAllConfirm && openCount > 0) {
    btn.textContent = openCount === 1 ? "Close 1 question?" : `Close ${openCount} questions?`;
    btn.classList.add("confirming");
  } else {
    btn.textContent = "Close all";
    btn.classList.remove("confirming");
  }
}

function setQuestionsOpen(flag, { restoreFocus = false } = {}) {
  const next = Boolean(flag);
  const drawer = el("questionsDrawer");
  const toggle = el("questionsToggle");
  const caret = el("questionsLineCaret");
  const wrap = el("questionsWrap");
  if (next && (!wrap || wrap.hidden)) return;
  questionsOpen = next;
  if (!questionsOpen) {
    closeAllConfirm = false;
    syncCloseAllButton(getOpenMissingCards(currentState && currentState.missing_cards).length);
  }
  if (drawer) drawer.hidden = !questionsOpen;
  if (toggle) toggle.setAttribute("aria-expanded", String(questionsOpen));
  if (caret) caret.textContent = questionsOpen ? "▾" : "▸";
  if (!questionsOpen && restoreFocus && toggle && !wrap?.hidden) {
    try { toggle.focus(); } catch { /* ignore */ }
  }
}

async function resolveMissingCard(cardId, answer) {
  if (!currentProjectId) return;
  const val = String(answer || "").trim();
  if (!val) return;
  const view = selection;
  closeAllConfirm = false;
  const r = await api(`/api/projects/${currentProjectId}/missing/${cardId}`, {
    method: "POST",
    body: JSON.stringify({ answer: val }),
  });
  if (view !== selection) return;
  currentState = r.state;
  renderState();
}

async function dismissMissingCard(cardId) {
  if (!currentProjectId) return;
  const view = selection;
  const openBefore = getOpenMissingCards(currentState && currentState.missing_cards);
  const removedIdx = openBefore.findIndex((c) => c.id === cardId);
  closeAllConfirm = false;
  try {
    const r = await api(`/api/projects/${currentProjectId}/missing/${cardId}/dismiss`, {
      method: "POST",
    });
    if (view !== selection) return;
    currentState = r.state;
    renderQuestionsUI(currentState.missing_cards);
    updateControlCount(currentState.missing_cards, currentState.approvals);
    if (focusController && focusController.isActive()) focusController.render();
    if (questionsOpen) {
      const remainingBtns = Array.from(document.querySelectorAll("#questionsList [data-dismiss-missing]"));
      if (remainingBtns.length > 0) {
        const nextBtn = remainingBtns[Math.min(Math.max(0, removedIdx), remainingBtns.length - 1)];
        if (nextBtn) nextBtn.focus();
      }
    }
  } catch (e) {
    if (view === selection) showRoundNotice(e.message);
  }
}

async function dismissAllMissingCards() {
  if (!currentProjectId) return;
  const view = selection;
  const btn = el("btnCloseAllQuestions");
  if (btn) btn.disabled = true;
  try {
    const r = await api(`/api/projects/${currentProjectId}/missing/dismiss-all`, {
      method: "POST",
    });
    if (view !== selection) return;
    closeAllConfirm = false;
    questionsOpen = false;
    currentState = r.state;
    renderQuestionsUI(currentState.missing_cards);
    updateControlCount(currentState.missing_cards, currentState.approvals);
    if (focusController && focusController.isActive()) focusController.render();
  } catch (e) {
    if (btn) btn.disabled = false;
    if (view === selection) showRoundNotice(e.message);
  }
}

function renderQuestionsUI(missing_cards) {
  const wrap = el("questionsWrap");
  const lineText = el("questionsLineText");
  const drawerTitle = el("questionsDrawerTitle");
  const list = el("questionsList");
  const drawer = el("questionsDrawer");
  const toggle = el("questionsToggle");
  const caret = el("questionsLineCaret");
  if (!wrap || !list) return;

  const openMissing = getOpenMissingCards(missing_cards);
  if (openMissing.length === 0) {
    wrap.hidden = true;
    questionsOpen = false;
    closeAllConfirm = false;
    lastQuestionsKey = "";
    list.replaceChildren();
    if (drawer) drawer.hidden = true;
    if (toggle) toggle.setAttribute("aria-expanded", "false");
    if (caret) caret.textContent = "▸";
    syncCloseAllButton(0);
    return;
  }

  wrap.hidden = false;
  const label = openMissing.length === 1 ? "1 question for you" : `${openMissing.length} questions for you`;
  if (lineText) lineText.textContent = label;
  if (drawerTitle) drawerTitle.textContent = label;
  syncCloseAllButton(openMissing.length);
  if (drawer) drawer.hidden = !questionsOpen;
  if (toggle) toggle.setAttribute("aria-expanded", String(questionsOpen));
  if (caret) caret.textContent = questionsOpen ? "▾" : "▸";

  const key = JSON.stringify([currentProjectId, openMissing.map((c) => [c.id, c.raised_by, c.question])]);
  if (key === lastQuestionsKey) return;
  lastQuestionsKey = key;

  list.replaceChildren();
  for (const c of openMissing) {
    const item = document.createElement("div");
    item.className = "questions-item";
    item.dataset.missingId = String(c.id);

    const top = document.createElement("div");
    top.className = "questions-item-top";

    const text = document.createElement("div");
    text.className = "questions-item-text";
    const who = document.createElement("strong");
    const rawWho = String(c.raised_by || "AI");
    const prettyWho = AGENT_META[rawWho.toLowerCase()] ? AGENT_META[rawWho.toLowerCase()].name : rawWho;
    who.textContent = `${prettyWho}: `;
    text.appendChild(who);
    text.appendChild(document.createTextNode(c.question || ""));
    top.appendChild(text);

    const btnDismiss = document.createElement("button");
    btnDismiss.type = "button";
    btnDismiss.className = "questions-dismiss-btn";
    btnDismiss.dataset.dismissMissing = String(c.id);
    btnDismiss.setAttribute("aria-label", "Close this question");
    btnDismiss.title = "Close this question";
    btnDismiss.textContent = "×";
    btnDismiss.onclick = () => dismissMissingCard(c.id);
    top.appendChild(btnDismiss);
    item.appendChild(top);

    const actions = document.createElement("div");
    actions.className = "questions-item-actions";

    const inp = document.createElement("input");
    inp.id = `miss-${c.id}`;
    inp.type = "text";
    inp.className = "questions-input";
    inp.placeholder = "Type the real fact...";
    inp.setAttribute("aria-label", `Answer for ${c.question || "question"}`);
    inp.onkeydown = (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const val = inp.value.trim();
        if (val) resolveMissingCard(c.id, val);
      }
    };

    const btnSave = document.createElement("button");
    btnSave.type = "button";
    btnSave.className = "comic-btn";
    btnSave.dataset.miss = String(c.id);
    btnSave.dataset.saveMissing = String(c.id);
    btnSave.textContent = "Save Fact";
    btnSave.onclick = () => {
      const val = inp.value.trim();
      if (!val) return;
      resolveMissingCard(c.id, val);
    };

    actions.appendChild(inp);
    actions.appendChild(btnSave);
    item.appendChild(actions);
    list.appendChild(item);
  }
}

function renderInlineCards(missing_cards, approvals) {
  const pending = (approvals || []).filter((a) => a.status === "pending");

  updateControlCount(missing_cards, approvals);

  // Approvals stay big, on top / pinned, always visible!
  const aList = el("approvalList");
  aList.replaceChildren();
  for (const a of pending) {
    const card = document.createElement("div");
    card.className = "card approval grown";

    const title = document.createElement("div");
    title.className = "card-title";
    title.textContent = `Needs your OK: ${a.kind}`;
    card.appendChild(title);

    const body = document.createElement("div");
    body.className = "card-body";
    const summaryDiv = document.createElement("div");
    summaryDiv.textContent = a.summary || "";
    body.appendChild(summaryDiv);
    if (a.target_path) {
      const pathDiv = document.createElement("div");
      pathDiv.className = "hint";
      pathDiv.style.marginTop = "4px";
      pathDiv.textContent = a.target_path;
      body.appendChild(pathDiv);
    }
    card.appendChild(body);

    const actions = document.createElement("div");
    actions.className = "card-actions";
    const btnOk = document.createElement("button");
    btnOk.type = "button";
    btnOk.className = "good";
    btnOk.textContent = "Approve";
    btnOk.title = "Asks for your yes in the OK box";
    btnOk.onclick = () => decideApproval(a.id, "approved");

    const btnNo = document.createElement("button");
    btnNo.type = "button";
    btnNo.className = "danger";
    btnNo.textContent = "Reject";
    btnNo.onclick = () => decideApproval(a.id, "rejected");

    actions.appendChild(btnOk);
    actions.appendChild(btnNo);
    card.appendChild(actions);
    aList.appendChild(card);
  }

  // Open questions live in the quiet 1-line drawer across Comic, List, and Focus (never big boxes).
  const mList = el("missingList");
  if (mList) mList.replaceChildren();

  const dock = el("inlineDock");
  if (dock) {
    dock.classList.toggle("has-items", pending.length > 0);
    syncLayoutMode();
  }

  renderQuestionsUI(missing_cards);
  syncQuestionsSlot();
}

function renderState(opts = {}) {
  if (!currentState) return;
  const feed = el("feed");
  const msgList = el("messagesList");
  const oldTop = feed.scrollTop;
  const follow = opts.newest || nearBottom(feed);
  const { project, messages, missing_cards, approvals, stats, active_round } = currentState;
  window.SplitDeckSide?.sync(currentState);
  window.SplitDeckPass?.sync(currentState);
  window.SplitDeckRelay?.refresh();
  hostFace.update(currentState);

  el("projTitle").textContent = project.name;
  el("projFolder").textContent = project.folder;
  const badge = el("stageBadge");
  badge.textContent = project.stage;
  badge.className = "badge " + (project.stage === "awaiting_approval" ? "warn" : "live");

  syncActiveRoundBanner(active_round);
  el("chkAutoSummary").checked = project.auto_summary !== 0 && project.auto_summary !== false;
  syncOrbStates();
  syncModelTriggers();

  // Roles + Speaker bar inside Control room
  el("rolesBar").style.display = "flex";
  const roles = project.roles || {};
  el("rolePlanner").value = roles.planner || "claude";
  el("roleBuilder").value = roles.builder || "gemini";
  el("roleChecker1").value = roles.checker_1 || "claude";
  el("roleChecker2").value = roles.checker_2 || "gpt";
  el("roleSpeaker").value = project.speaker || "claude";

  const warnBox = el("roleWarningBox");
  const warnings = project.role_warnings || [];
  if (warnings.length) {
    warnBox.style.display = "block";
    warnBox.textContent = "⚠ " + warnings.join(" · ");
  } else {
    warnBox.style.display = "none";
    warnBox.textContent = "";
  }

  // 1-line expandable 2-of-2 gate banner
  renderGateBanner(project.last_gate);

  if (!opts.skipFeedRebuild) {
    renderLanes(messages, opts.newest);
    if (activeVoiceMsgId && readAlongController?.isActive()) {
      const body = msgList.querySelector(`[data-msg-id="${CSS.escape(activeVoiceMsgId)}"] .msg-body`);
      if (body) readAlongController.rebindContainer(body);
    }
  }

  // Keep pending actions pinned while messages scroll.
  renderInlineCards(missing_cards, approvals);

  feed.scrollTop = follow ? feed.scrollHeight : oldTop;

  // Stats inside Control room
  el("savingsPct").textContent = `${Math.max(0, stats.context_savings_pct)}%`;
  el("deltaChars").textContent = `${stats.delta_chars.toLocaleString()} letters`;
  el("fullChars").textContent = `${stats.full_chars.toLocaleString()} letters`;
  el("totalTurns").textContent = String(stats.total_turns);
  el("lastScore").textContent = project.last_review_score != null ? `${project.last_review_score}/10` : "—";

  const models = Object.entries(stats.model_counts);
  el("modelCounts").innerHTML = models.length
    ? models.map(([k, v]) => `<div class="stat-row"><span>${escapeHtml(k)}</span><span>${v}x</span></div>`).join("")
    : "No answers yet";

  const agents = Object.entries(stats.by_agent);
  el("cacheStats").innerHTML = agents.length
    ? agents
        .map(([ag, s]) => {
          const cache = s.cache_hit_pct != null ? `${s.cache_hit_pct}% remembered` : "not reported";
          return `<div class="stat-row"><span>${escapeHtml(AGENT_META[ag]?.name || ag)}, ${s.turns} ${s.turns === 1 ? "answer" : "answers"}</span><span>${cache}</span></div>`;
        })
        .join("")
    : "Runs on your subscriptions. No extra bill.";

  if (comicView) comicView.render({ forceRebuild: true });
  if (focusController) focusController.render();
}

async function saveRoles() {
  const view = selection;
  if (!currentProjectId) return;
  try {
    const r = await api(`/api/projects/${currentProjectId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({
        planner: el("rolePlanner").value,
        builder: el("roleBuilder").value,
        checker_1: el("roleChecker1").value,
        checker_2: el("roleChecker2").value,
        speaker: el("roleSpeaker").value,
        auto_summary: el("chkAutoSummary").checked,
      }),
    });
    if (view !== selection) return;
    currentState = r.state;
    renderState();
  } catch (e) {
    if (view === selection) showRoundNotice(e.message);
  }
}

function decideApproval(approvalId, decision) {
  return runRound(`approve/${approvalId}?decision=${decision}`,
    decision === "approved" ? "Press yes in the OK box. Then the build starts." : "Rejecting...");
}

function triggerPlan() {
  return runRound("plan", "Planning → checking...");
}

function triggerFix() {
  return runRound("fix", "Fix it: the builder gets all remarks, then the checkers look again...");
}

function triggerSummarise() {
  return runRound("summarise", "Writing speaker summary...");
}

async function triggerStop(agent, jobId) {
  stopSpeaking();
  const view = selection;
  if (!currentProjectId) return;
  const stopBtn = el("btnStop");
  if (stopBtn) {
    stopBtn.disabled = true;
    stopBtn.textContent = "Stopping...";
  }
  try {
    const query = agent ? "?agent=" + agent + (jobId ? "&job_id=" + jobId : "") : "";
    await api(`/api/projects/${currentProjectId}/stop${query}`, { method: "POST" });
    if (view === selection) syncJobs();
  } catch (e) {
    if (view === selection) showRoundNotice(e.message);
  }
}

async function runRound(path, label) {
  if (!currentProjectId) return;
  const view = selection;
  const prevPendingIds = new Set(
    ((currentState && currentState.approvals) || []).filter((a) => a.status === "pending").map((a) => a.id)
  );
  stoppedAgentsNotice = [];
  const request = beginRequest(path, workflowAgents(path), label);
  showRoundNotice("");
  try {
    const r = await api(`/api/projects/${currentProjectId}/${path}`, { method: "POST" });
    if (view !== selection) return;
    currentState = r.state;
    renderState();
    const newPending = ((r.state && r.state.approvals) || []).some(
      (a) => a.status === "pending" && !prevPendingIds.has(a.id)
    );
    if (newPending) playCue("approve");
    if (r.stopped) showRoundNotice("Stopped. Some files may already have changed.");
    await loadProjects();
    loadUsage();
  } catch (e) {
    if (view === selection) {
      showRoundNotice(e.message);
      playCue("error");
    }
  } finally {
    requests.delete(request);
    latestSnapshot++;
    syncJobs();
  }
}

let selectedAnswerId = null;
function clearWebAnswer() {
  if (selectedAnswerId == null) return;
  selectedAnswerId = null;
  el("withAnswer").hidden = true;
  el("chkUseTools").checked = el("comicMoreUseTools").checked = false;
}
el("withAnswer").querySelector("button").onclick = clearWebAnswer;

function sendRequestedFile(name, seat, id) {
  if (!currentState?.messages?.some(m => m.id === id && m.requested_file === name && m.sender === seat)) return;
  comicView?.closeReader({ restoreFocus: false });
  clearWebAnswer();
  const text = 'Continue the previous answer using "' + name + '".';
  return sendLiveChat(text, seat, text, true, false);
}

function selectWebAnswer(id, seat) {
  if (focusController?.isActive()) focusController.leave({ restoreFocus: false });
  comicView?.closeReader({ restoreFocus: false });
  selectedAnswerId = id;
  setWeb(false);
  el("chkUseTools").checked = el("comicMoreUseTools").checked = true;
  const name = {claude:"Claude", gemini:"Gemini", gpt:"GPT"}[seat];
  el("withAnswer").querySelector("span").textContent = "With the web answer from " + name;
  el("withAnswer").hidden = false;
  el("chatInput").focus();
}

function setWeb(enabled) {
  if (enabled && selectedAnswerId != null) clearWebAnswer();
  el("btnWeb").setAttribute("aria-pressed", String(enabled));
  el("btnWeb").hidden = !enabled;       // normally the AI decides; the globe only shows while "always" is on
  el("comicMoreWeb").checked = enabled;
  el("toolsMaster").checked = enabled || el("chkUseTools").checked;
}
el("comicMoreWeb").onchange = event => setWeb(event.target.checked);
const webOn = () => el("btnWeb").getAttribute("aria-pressed") === "true";
el("btnWeb").onclick = () => setWeb(!webOn());
el("chkUseTools").addEventListener("change", () => {
  if (!el("chkUseTools").checked) clearWebAnswer();
  el("toolsMaster").checked = webOn() || el("chkUseTools").checked;
});
el("toolsMaster").onchange = ({target}) => {
  if (!target.checked) { clearWebAnswer(); setWeb(false); }
  else el("comicMoreUseTools").checked = el("chkUseTools").checked = true;
};
const trustKey = id => "trust-search-" + id;
el("trustSearch").onchange = ({target}) => localStorage.setItem(trustKey(currentProjectId), String(target.checked));
el("btnComicMore").addEventListener("click", () => {
  el("trustSearch").checked = localStorage.getItem(trustKey(currentProjectId)) === "true";
  el("toolsMaster").checked = webOn() || el("chkUseTools").checked;
});

function addStronger(parent, message) {
  const info = message?.auto_info;
  if (!info?.question || info.level === "high") return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "stronger";
  button.textContent = "Stronger";
  button.onclick = event => {
    event.stopPropagation();
    const pref = getAgentModelPref(message.sender);
    if (pref.model !== "auto" || pref.strength !== "auto") {
      showRoundNotice("Switch this AI to Auto to use Stronger.");
      return;
    }
    sendLiveChat(info.question, message.sender, "", info.use_tools, info.web,
      { ...info, files: currentState?.messages?.find(m => m.id === message.question_id)?.files });
  };
  (parent.querySelector(".web-sources") || parent).append(button);
}

// Two jobs can ask at once. Show one question at a time, never swap it while it is open.
const searchWaiting = [];
let searchOwner = null;
function nextSearch() {
  if (searchOwner || !searchWaiting.length) return;
  searchOwner = searchWaiting.shift();
  searchOwner.openSearch();
}
function endSearch(request) {
  const i = searchWaiting.indexOf(request);
  if (i >= 0) searchWaiting.splice(i, 1);
  if (searchOwner !== request) return;
  searchOwner = null;
  el("searchCheck").close();
  nextSearch();
}

async function sendLiveChat(txt, target, draft = txt, useTools = false, web = webOn(), retry = null, spoken = null) {
  const view = selection;
  const id = currentProjectId;
  target = targetFor(txt, target);
  const blocked = conflictFor(target);
  if (blocked) {
    if (!el("chatInput").value) el("chatInput").value = draft;
    return showRoundNotice(waitMessage(blocked));
  }
  const request = beginRequest("chat", agentsFor(target), txt);
  request.answered = new Set();
  if (seats.includes(target)) {
    el("chatTarget").value = target;
    syncOrbStates();
  }
  foregroundTurn = request;
  let completed = false;
  let streaming = false;
  let notice = "";
  const feed = el("feed");
  const msgList = el("messagesList");
  stoppedAgentsNotice = [];
  const files = retry ? retry.files || [] : web || useTools ? [] : shareFiles.take(id);
  const web_answer_id = retry ? retry.web_answer_id : useTools && !web && target !== "note" ? selectedAnswerId : null;
  if (!retry && web_answer_id) clearWebAnswer();
  const progress = el("webProgress");
  const started = performance.now();
  progress.hidden = !web || target === "note";
  progress.textContent = useTools && web ? "Reading files... 1 of 3" : "Searching the web...";
  showRoundNotice("");
  if (comicView) comicView.startLiveTurn(target);
  if (focusController) focusController.startLiveTurn();

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: txt, target, use_tools: useTools, web, web_answer_id, auto_web: !spoken && !web && !useTools && !files.length, stronger_from: retry?.level, trust_search: localStorage.getItem(trustKey(id)) === "true", spoken: Boolean(spoken), files: files.map(f => f.id) }),
    });

    if (res.status === 409) {
      let detail = "Please wait for this AI.";
      try {
        const errBody = await res.json();
        if (errBody && errBody.detail) detail = errBody.detail;
      } catch {
        // keep default message
      }
      const owner = seats.find(a => detail.startsWith(AGENT_META[a].name + " is still working"));
      throw new Error(owner ? waitMessage(owner) : detail);
    }

    if (!res.ok || !res.body) {
      const errTxt = await res.text();
      let detail;
      try { detail = JSON.parse(errTxt).detail; } catch { /* plain text response */ }
      throw new Error(typeof detail === "string" ? detail : errTxt || `HTTP ${res.status}`);
    }

    streaming = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleEvent = (ev) => {
      if (view !== selection) return;
      spoken?.onEvent(ev);
      const bodies = request.agents.map(laneBody).filter(Boolean);
      const following = bodies.filter(nearBottom);
      const follow = nearBottom(feed);
      let forceScroll = false;
      if (ev.type === "stage") {
        progress.textContent = ev.label;
        el("activeWorkerText").textContent = ev.label;
        for (const a of request.agents) { const body = el("think-" + a)?.querySelector(".msg-body"); if (body) body.textContent = ev.label; }
        if (request === foregroundTurn) comicView?.onLiveEvent(ev);
        return;
      }
      if (ev.type === "confirm_search") {
        const dialog = el("searchCheck"), input = el("searchQuery");
        const stop = () => { endSearch(request); triggerStop(request.agents[0]); };
        const decide = async search => {
          if (search && !input.value.trim()) return;
          try {
            await api("/api/projects/" + id + "/search-decision", {
              method: "POST", body: JSON.stringify({token: ev.token, question: search ? input.value : ""})
            });
            if (search && el("rememberSearch").checked) localStorage.setItem(trustKey(id), "true");
            endSearch(request);
          } catch (err) { stop(); showRoundNotice(err.message); }
        };
        request.openSearch = () => {
          el("searchAsker").textContent = AGENT_META[request.agents[0]].name + " wants to search the web";
          input.value = ev.question;
          input.readOnly = true;
          el("rememberSearch").checked = false;
          dialog.oncancel = event => { event.preventDefault(); stop(); };
          el("stopSearch").onclick = stop;
          el("editSearch").onclick = () => { input.readOnly = false; input.select(); };
          el("doSearch").onclick = () => decide(true);
          el("skipSearch").onclick = () => decide(false);
          dialog.showModal();
        };
        searchWaiting.push(request);
        nextSearch();
        return;
      }
      if (ev.type === "user_message" && ev.message) {
        request.question_id = ev.message.id;
        request.title = ev.message.job_title || request.title;
        updateLanes();
        appendLaneMessage(ev.message);
        playCue("sent");
        // Always scroll to the user's own message right after Send; after that follow only if near bottom!
        forceScroll = true;
      } else if (ev.type === "thinking" && Array.isArray(ev.agents)) {
        if (web) ev.label = progress.textContent;
        for (const ag of ev.agents) {
          answeringAgents.add(ag);
          const pretty = ag === "gpt" ? "GPT" : ag.charAt(0).toUpperCase() + ag.slice(1);
          laneBody(ag).appendChild(createThinkingElement(`think-${ag}`, ag, web ? progress.textContent : `${pretty} is thinking...`));
        }
        syncOrbStates();
      } else if (ev.type === "searching") {
        const body = el("think-" + ev.agent)?.querySelector(".msg-body");
        if (body) body.textContent = "Searching the web: " + ev.question;
        el("activeWorkerText").textContent = "Searching the web...";
      } else if (ev.type === "agent_delta" && ev.agent && ev.delta) {
        let placeholder = el(`think-${ev.agent}`);
        if (!placeholder) {
          placeholder = createThinkingElement(`think-${ev.agent}`, ev.agent, "");
          laneBody(ev.agent).appendChild(placeholder);
        }
        const bodyEl = placeholder.querySelector(".msg-body");
        if (placeholder.dataset.streaming !== "1") {
          placeholder.dataset.streaming = "1";
          placeholder.dataset.rawText = "";
          placeholder.classList.remove("thinking");
          const st = placeholder.querySelector(".think-status");
          if (st) st.textContent = "streaming…";
        }
        placeholder.dataset.rawText = (placeholder.dataset.rawText || "") + ev.delta;
        const cleanStream =
          window.SplitDeckFormat && typeof window.SplitDeckFormat.stripMissingPrefix === "function"
            ? window.SplitDeckFormat.stripMissingPrefix(placeholder.dataset.rawText)
            : placeholder.dataset.rawText;
        if (bodyEl) renderSafeBody(bodyEl, cleanStream, true);
      } else if (ev.type === "agent_stopped" && ev.agent) {
        request.answered.add(ev.agent);
        answeringAgents.delete(ev.agent);
        syncOrbStates();
        if (!stoppedAgentsNotice.includes(ev.agent)) stoppedAgentsNotice.push(ev.agent);
        const placeholder = el(`think-${ev.agent}`);
        const stoppedEl = createStoppedElement(ev.agent);
        if (placeholder) {
          placeholder.replaceWith(stoppedEl);
        } else {
          laneBody(ev.agent).appendChild(stoppedEl);
        }
      } else if (ev.type === "agent_reply") {
        request.answered.add(ev.agent);
        answeringAgents.delete(ev.agent);
        syncOrbStates();
        if (ev.ok && ["claude", "gemini", "gpt"].includes(ev.agent)) {
          playCue(`reply_${ev.agent}`);
        } else if (!ev.ok) {
          playCue("error");
        }
        const placeholder = el(`think-${ev.agent}`);
        const msgEl = ev.message ? createMessageElement(ev.message) : null;
        if (placeholder && msgEl) {
          placeholder.replaceWith(msgEl);
        } else if (placeholder) {
          placeholder.remove();
        } else if (msgEl) {
          appendLaneMessage(ev.message);
        }
      } else if (ev.type === "notice" && ev.message) {
        appendLaneMessage(ev.message);
      } else if (ev.type === "thinking_speaker") {
        const sp = ev.speaker || "claude";
        answeringAgents.add(sp);
        syncOrbStates();
        const pretty = sp === "gpt" ? "GPT" : sp.charAt(0).toUpperCase() + sp.slice(1);
        laneBody(sp).appendChild(createThinkingElement("think-speaker", sp, `${pretty} (Speaker) is writing the summary...`));
      } else if (ev.type === "speaker_summary") {
        answeringAgents.delete("speaker");
        syncOrbStates();
        const placeholder = el("think-speaker");
        const msgEl = ev.message ? createMessageElement(ev.message) : null;
        if (placeholder && msgEl) {
          placeholder.replaceWith(msgEl);
        } else if (placeholder) {
          placeholder.remove();
        } else if (msgEl) {
          appendLaneMessage(ev.message);
        }
        if (Date.now() >= quietUntil && voiceEnabled && target === "all" && ev.ok && ev.message && ev.message.content) {
          const inFocus = Boolean(focusController && focusController.isActive());
          const spoken = (!inFocus && viewMode === "comic") ? SplitDeckComic.hostPreview(ev.message.content).preview : ev.message.content;
          if (request === foregroundTurn) comicView?.onLiveEvent(ev);
          if (request === foregroundTurn) focusController?.onLiveEvent(ev);
          const targetEl = inFocus
            ? el("focusBody")
            : (viewMode === "comic"
                ? document.querySelector('#comicGrid .comic-panel[data-seat="host"] .comic-say')
                : (msgEl ? msgEl.querySelector(".msg-body") : null));
          speakText(spoken, { manual: false, targetEl, msgId: ev.message.id });
          if (forceScroll || follow) feed.scrollTop = feed.scrollHeight;
          return;
        }
      } else if (ev.type === "done" && ev.state) {
        completed = true;
        if (ev.state.messages.length >= currentState.messages.length) currentState = ev.state;
        if (ev.ok && !ev.stopped && !spoken && seats.includes(ev.target)) {
          const question = ev.state.messages.find(m => m.id === request.question_id);
          jobCompleted(ev.target, question?.job_title || request.title);
        }
        if (ev.ok && !ev.stopped && ev.target === "all") {
          playCue("all_done");
        }
        loadUsage();
      }
      for (const body of forceScroll ? bodies : following) body.scrollTop = body.scrollHeight;
      if (forceScroll || follow) feed.scrollTop = feed.scrollHeight;
      if (request === foregroundTurn) comicView?.onLiveEvent(ev);
      if (request === foregroundTurn) focusController?.onLiveEvent(ev);
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {
          // ignore malformed partial line
        }
      }
    }
    if (buffer.trim()) {
      try {
        handleEvent(JSON.parse(buffer.trim()));
      } catch {
        // ignore
      }
    }
    if (!completed) notice = "Chat stream interrupted. Check saved replies before retrying.";
  } catch (e) {
    notice = e.message || "Chat stream interrupted.";
    if (!streaming && !retry) shareFiles.giveBack(id, files);     // the question never started
  } finally {
    endSearch(request);
    if (streaming && !completed && view === selection) {
      try {
        const state = await api(`/api/projects/${id}`);
        if (view === selection) currentState = state;
      } catch {
        notice += " Could not reload the project.";
      }
    }
    requests.delete(request);
    latestSnapshot++;
    if (view !== selection) {
      if (notice && !drafts.get(id)) drafts.set(id, draft);
      syncJobs();
    }
    if (view === selection) {
      if (foregroundTurn === request && !progress.hidden) {
        progress.textContent = "Web · " + ((performance.now() - started) / 1000).toFixed(1) + "s";
      }
      if (foregroundTurn === request) {
        comicView?.finishLiveTurn();
        focusController?.finishLiveTurn();
      }
      renderState();
      if (notice) {
        if (!el("chatInput").value) el("chatInput").value = draft;
        showRoundNotice(notice);
      }
    }
  }
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Events
el("btnNew").onclick = () => {
  closeDrawers();
  el("newModal").showModal();
};
el("cancelNew").onclick = () => el("newModal").close();
el("btnMap").onclick = toggleMapPanel;
el("btnProjects").onclick = toggleProjectsDrawer;
el("btnCloseMap").onclick = closeDrawers;
el("btnCloseProjects").onclick = closeDrawers;
el("drawerBackdrop").onclick = closeDrawers;
el("btnRefreshUsage").onclick = loadUsage;
el("btnEnergy").onclick = toggleEnergy;
el("btnCloseEnergy").onclick = () => setEnergyOpen(false);
if (el("btnSound")) el("btnSound").onclick = toggleSoundPanel;
if (el("btnCloseSound")) el("btnCloseSound").onclick = () => setSoundOpen(false);
if (el("btnReading")) el("btnReading").onclick = toggleReadingPanel;
if (el("btnCloseReading")) el("btnCloseReading").onclick = () => setReadingOpen(false, { restoreFocus: true });
if (el("btnSoundOpenReading")) el("btnSoundOpenReading").onclick = () => setReadingOpen(true);
if (el("questionsToggle")) {
  el("questionsToggle").onclick = () => {
    const next = !questionsOpen;
    if (next) {
      setEnergyOpen(false);
      setSoundOpen(false);
      setReadingOpen(false);
      closeModelPicker();
      if (comicView) comicView.setMoreOpen(false);
    }
    setQuestionsOpen(next);
  };
}
if (el("btnCloseAllQuestions")) {
  el("btnCloseAllQuestions").onclick = () => {
    const openMissing = getOpenMissingCards(currentState && currentState.missing_cards);
    if (!openMissing.length) return;
    if (!closeAllConfirm) {
      closeAllConfirm = true;
      syncCloseAllButton(openMissing.length);
      return;
    }
    dismissAllMissingCards();
  };
}
if (el("btnStopSpeaking")) el("btnStopSpeaking").onclick = stopSpeaking;
if (el("btnPanelStopSpeaking")) el("btnPanelStopSpeaking").onclick = stopSpeaking;
if (el("chkVoiceEnabled")) {
  el("chkVoiceEnabled").onchange = () => {
    voiceEnabled = Boolean(el("chkVoiceEnabled").checked);
    writeStorage("splitdeck.voice.enabled", voiceEnabled ? "1" : "0");
    if (!voiceEnabled) stopSpeaking();
  };
}
el("voiceTone").value = readStorage("splitdeck.voice.tone", "professional") === "friendly" ? "friendly" : "professional";
el("voiceTone").onchange = () => writeStorage("splitdeck.voice.tone", el("voiceTone").value);
const ROBOT_TEST = "Check, check. One, two. I used to carry the amps. Now I carry the code.";
el("robotVoice").onchange = () => {
  robotVoiceOn = el("robotVoice").checked;
  writeStorage("splitdeck.voice.robot", robotVoiceOn ? "1" : "0");
};
el("btnTestRobotVoice").onclick = event => speakText(ROBOT_TEST, { manual: true, playButton: event.currentTarget, robot: ROBOT_VOICES[hostChoice] || ROBOT_VOICES.roadie });
if (el("voiceChoice")) {
  el("voiceChoice").value = voiceChoice;
  el("voiceChoice").onchange = () => {
    voiceChoice = el("voiceChoice").value === "my_voice" ? "my_voice" : "coach12";
    writeStorage("splitdeck.voice.choice", voiceChoice);
    syncVoiceUI();
  };
}
if (el("voiceSpeed")) {
  el("voiceSpeed").value = voiceSpeed.toFixed(2);
  el("voiceSpeed").oninput = () => setVoiceSpeed(el("voiceSpeed").value);
}
if (el("coachStyle")) {
  el("coachStyle").value = coachStylePref;
  el("coachStyle").onchange = () => {
    const val = el("coachStyle").value;
    coachStylePref = ["auto", "big_brother", "dry_calm"].includes(val) ? val : "auto";
    writeStorage("splitdeck.coach.style", coachStylePref);
    syncVoiceUI();
  };
}
if (el("chkCoachAutoSpeak")) {
  el("chkCoachAutoSpeak").checked = Boolean(coachAutoSpeak);
  el("chkCoachAutoSpeak").onchange = () => {
    coachAutoSpeak = Boolean(el("chkCoachAutoSpeak").checked);
    writeStorage("splitdeck.coach.autoSpeak", coachAutoSpeak ? "1" : "0");
  };
}
if (el("btnTestCoachBigBrother")) {
  el("btnTestCoachBigBrother").onclick = () =>
    speakText(COACH_TEST_LINES.big_brother.text, { manual: true, playButton: el("btnTestCoachBigBrother"), speaker: "coach", style: "big_brother" });
}
if (el("btnTestCoachDryCalm")) {
  el("btnTestCoachDryCalm").onclick = () =>
    speakText(COACH_TEST_LINES.dry_calm.text, { manual: true, playButton: el("btnTestCoachDryCalm"), speaker: "coach", style: "dry_calm" });
}
if (el("voiceVolume")) {
  el("voiceVolume").oninput = () => {
    const v = parseFloat(el("voiceVolume").value);
    if (!Number.isNaN(v)) {
      voiceVolume = Math.max(0, Math.min(1, v));
      writeStorage("splitdeck.voice.volume", String(voiceVolume));
      hostVoice.setVolume(voiceVolume);
      if (activeVoiceAudio && !activeVoiceUsesHostFx) {
        activeVoiceAudio.volume = voiceVolume;
      }
    }
  };
}
if (el("btnSaveVoiceLimit")) el("btnSaveVoiceLimit").onclick = saveVoiceLimit;
if (el("chkSoundsEnabled")) {
  el("chkSoundsEnabled").onchange = () => {
    if (window.SplitDeckSounds) window.SplitDeckSounds.setEnabled(el("chkSoundsEnabled").checked);
  };
}
if (el("soundsVolume")) {
  el("soundsVolume").oninput = () => {
    if (window.SplitDeckSounds) window.SplitDeckSounds.setVolume(el("soundsVolume").value);
  };
}
for (const [cue, label] of Object.entries({
  sent: "Message sent", reply_claude: "Claude answered", reply_gemini: "Gemini answered",
  reply_gpt: "GPT answered", all_done: "All finished", approve: "Needs your OK", error: "Problem",
})) {
  const row = document.createElement("div");
  row.className = "sound-row";
  row.textContent = label;
  const play = document.createElement("button");
  play.type = "button";
  play.className = "msg-play-btn";
  play.textContent = "▶ Play";
  play.setAttribute("aria-label", "Play " + label);
  play.onclick = () => playCue(cue);
  row.appendChild(play);
  el("soundPreviews").appendChild(row);
}
el("btnCalm").onclick = toggleCalm;
el("btnSwapHost").onclick = swapHost;
el("btnHostStage").onclick = swapHost;
el("btnPlan").onclick = triggerPlan;
el("btnFix").onclick = triggerFix;
el("btnSummarise").onclick = triggerSummarise;
el("btnStop").onclick = () => triggerStop();

document.querySelectorAll("[data-orb-target]").forEach((btn) => {
  btn.onclick = () => pickTarget(btn.dataset.orbTarget);
});

document.querySelectorAll("[data-model-picker]").forEach((btn) => {
  btn.onclick = (ev) => {
    ev.stopPropagation();
    openModelPicker(btn.dataset.modelPicker);
  };
});

if (el("btnCloseModelPicker")) el("btnCloseModelPicker").onclick = closeModelPicker;
if (el("pickerModelSelect")) {
  el("pickerModelSelect").onchange = () => {
    if (!pickerAgent) return;
    populateStrengthSelect(pickerAgent, el("pickerModelSelect").value, el("pickerStrengthSelect").value);
  };
}
if (el("btnPickerSave")) {
  el("btnPickerSave").onclick = () => {
    if (!pickerAgent) return;
    return saveAgentModelPref(pickerAgent, el("pickerModelSelect").value, el("pickerStrengthSelect").value);
  };
}
if (el("btnPickerResetAuto")) {
  el("btnPickerResetAuto").onclick = () => {
    if (!pickerAgent) return;
    return saveAgentModelPref(pickerAgent, "auto", "auto");
  };
}

el("chatTarget").onchange = () => pickTarget(el("chatTarget").value);

for (const id of ["rolePlanner", "roleBuilder", "roleChecker1", "roleChecker2", "roleSpeaker", "chkAutoSummary"]) {
  el(id).onchange = saveRoles;
}

window.addEventListener("resize", syncLayoutMode);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncLayoutMode);
}
document.addEventListener("visibilitychange", syncMediaMotion);

// The shortcut shows this same window again. After an update it has to load the new files, but never while something runs or is being written.
let pageVersion = null;
async function checkForUpdate() {
  let version;
  try { version = (await (await fetch("/api/health", { cache: "no-store" })).json()).code_version; } catch { return; } // the server is starting
  pageVersion ??= version;
  if (!version || version === pageVersion) return;
  const busy = hasRequests() || jobsNow().length || voiceSpeaking || liveMode.state().open || document.querySelector("dialog[open]")
    || el("chatInput").value.trim() || [...drafts.values()].some(text => text.trim()) || shareFiles.list().length;
  if (busy) showRoundNotice("SplitDeck has an update. Press F5 when you are ready.");
  else reloadPage();
}
let reloadPage = () => location.reload();
checkForUpdate();
window.addEventListener("focus", checkForUpdate);
if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === "function") {
  reducedMotionQuery.addEventListener("change", syncMediaMotion);
}

el("newForm").onsubmit = async (ev) => {
  ev.preventDefault();
  const extras = el("newExtras")
    .value.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const proj = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: el("newName").value.trim(),
      folder: el("newFolder").value.trim(),
      extra_folders: extras,
      brief: el("newBrief").value.trim(),
    }),
  });
  el("newModal").close();
  el("newForm").reset();
  await selectProject(proj.id);
};

function hasFileRefInText(message) {
  const s = String(message || "");
  if (/\b(?:search|find|look for)(?: for)?\s+"[^"\n]{2,100}"/i.test(s)) return true;
  const tokRe = /"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|([^\s,;]+)/g;
  let m;
  while ((m = tokRe.exec(s)) !== null) {
    let name = m[1] || m[2] || m[3] || m[4] || "";
    if (!m[1] && !m[2] && !m[3]) {
      name = name.replace(/[.?!]+$/, "").replace(/^[()]+|[()]+$/g, "");
    }
    if (name.includes("://") || name.toLowerCase().startsWith("www.")) continue;
    if (/\.[a-zA-Z_][a-zA-Z0-9_+-]*$/.test(name)) return true;
  }
  return false;
}

el("chatInput").addEventListener("input", () => { syncSend(); updateUsageHint(); });
el("chkUseTools").addEventListener("change", updateUsageHint);
el("btnWeb").addEventListener("click", () => queueMicrotask(updateUsageHint));
el("chatForm").onsubmit = async (ev) => {
  ev.preventDefault();
  stopSpeaking();
  const draft = el("chatInput").value;
  const txt = draft.trim() || (shareFiles.list().length ? "Look at this." : "");
  if (!txt) return;
  if (txt === "/new") {
    el("chatInput").value = "";
    return el("newModal").showModal();
  }
  if (txt === "/map") {
    el("chatInput").value = "";
    return toggleMapPanel();
  }
  if (!currentProjectId) return showRoundNotice("Pick or create a project first.");
  const target = targetFor(txt, currentChatTarget());
  if (seats.includes(target) && currentChatTarget() !== target) {
    el("chatTarget").value = target;
    syncOrbStates();
  }
  const blocked = conflictFor(target);
  if (blocked) return showRoundNotice(waitMessage(blocked));
  const fileProblem = shareFiles.problem(target);
  if (fileProblem) return showRoundNotice(fileProblem);
  const useTools = Boolean(el("chkUseTools") && el("chkUseTools").checked);
  if (useTools && selectedAnswerId != null && !webOn() && target !== "note" && !hasFileRefInText(txt)) {
    try {
      const checkRes = await fetch(`/api/projects/${currentProjectId}/text-files?q=${encodeURIComponent(txt)}`, { cache: "no-store" });
      if (checkRes.ok) {
        const info = await checkRes.json();
        showFilePickerNotice((info && info.files) || []);
        return;
      }
    } catch {
      /* fall through */
    }
    showFilePickerNotice([]);
    return;
  }
  el("chatInput").value = "";
  updateUsageHint();
  await sendLiveChat(txt, target, draft, useTools);
};

// Keyboard shortcuts: Comic page-turning & One-at-a-time Esc order; global Escape & 1-key F
document.addEventListener("keydown", (ev) => {
  if (comicView && comicView.handleKeydown(ev)) return;
  if (ev.key === "Escape") {
    if (questionsOpen) {
      setQuestionsOpen(false, { restoreFocus: true });
      return;
    }
    const anyOverlay =
      energyOpen ||
      soundOpen ||
      readingOpen ||
      el("projectsDrawer")?.classList.contains("open") ||
      el("mapDrawer")?.classList.contains("open") ||
      el("modelPickerPanel")?.classList.contains("open");
    stopSpeaking();
    closeDrawers();
    setEnergyOpen(false);
    setSoundOpen(false);
    setReadingOpen(false, { restoreFocus: true });
    closeModelPicker();
    if (!anyOverlay && focusController && focusController.isActive()) {
      focusController.leave({ restoreFocus: true });
    }
    return;
  }
  const tag = (ev.target && ev.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (ev.key.toLowerCase() === "f" && !el("btnFix").disabled) {
    ev.preventDefault();
    triggerFix();
  }
});

// Wire Comic / List switch and Comic view controller (Stage 1)
if (el("btnViewComic")) el("btnViewComic").onclick = () => setViewMode("comic");
if (el("btnViewList")) el("btnViewList").onclick = () => setViewMode("list");

if (window.SplitDeckComic && typeof window.SplitDeckComic.createComicController === "function") {
  comicView = window.SplitDeckComic.createComicController({
    getState: () => currentState,
    isLoading: () => projectLoading,
    isComicMode: () => viewMode === "comic",
    isBusy: () => el("btnSummarise").disabled,
    isCalm: () => calmPref,
    shouldUseStill: () => shouldUseStill(),
    isVoiceSpeaking: () => voiceSpeaking,
    searchAgain: (question, target) => {
      return sendLiveChat(question, target, question, false, true);
    },
    getTarget: () => currentChatTarget(),
    pickTarget: (t) => pickTarget(t),
    renderSafeBody: (container, text, streaming) => renderSafeBody(container, text, streaming),
    speakText: (text, opts) => speakText(text, opts),
    stopSpeaking: () => stopSpeaking(),
    resolveCoachStyle: (kind) => resolveCoachStyle(kind),
    shouldCoachAutoSpeak: () => Boolean(coachAutoSpeak),
    explainMessage: async (messageId, style, level, signal) => {
      if (!currentProjectId) return { ok: false, error: "Select a project first." };
      const res = await fetch(`/api/projects/${currentProjectId}/coach/explain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_id: messageId, style, level }),
        signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data.detail || data.error || "Coach could not explain this right now." };
      return data;
    },
    whereWasI: async (style, signal) => {
      if (!currentProjectId) return { ok: false, error: "Select a project first." };
      const res = await fetch(`/api/projects/${currentProjectId}/coach/where-was-i`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ style }),
        signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: data.detail || data.error || "Coach could not check where you were right now." };
      return data;
    },
    cancelCoach: () => {
      if (!currentProjectId) return;
      fetch(`/api/projects/${currentProjectId}/coach/stop`, { method: "POST" }).catch(() => {});
    },
    decideApproval: (id, decision) => decideApproval(id, decision),
    resolveMissing: (cardId, answer) => resolveMissingCard(cardId, answer),
    syncQuestions: () => {
      if (currentState) {
        renderQuestionsUI(currentState.missing_cards);
        updateControlCount(currentState.missing_cards, currentState.approvals);
        syncQuestionsSlot();
      }
    },
    addStronger,
    openModelPicker: (ag) => openModelPicker(ag),
    resetToAuto: (ag) => saveAgentModelPref(ag, "auto", "auto"),
    hasModelOverride: (ag) => {
      const pref = getAgentModelPref(ag);
      return pref.model !== "auto" || pref.strength !== "auto";
    },
    getSeatTagMeta: (ag, panel) => {
      if (panel?.autoInfo) return panel.autoInfo.label;
      if (panel && panel.model && !panel.isFake && !PLACEHOLDER_MODELS.has(String(panel.model).trim().toLowerCase())) {
        const lbl = formatReportedModelLabel(ag, panel.model, panel.strength || "");
        return panel.strength ? `${lbl} · ${panel.strength}` : lbl;
      }
      return formatModelPrefPill(ag, getAgentModelPref(ag));
    },
    getUsagePercent: (ag) => {
      const p = lastUsageData && lastUsageData.providers && lastUsageData.providers[ag];
      const lim = tightestLimit(p);
      return lim ? lim.percent : null;
    },
    toggleEnergy: () => toggleEnergy(),
    toggleSound: () => toggleSoundPanel(),
    toggleReading: () => toggleReadingPanel(),
    toggleControl: () => toggleMapPanel(),
    toggleCalm: () => toggleCalm(),
    triggerPlan: () => triggerPlan(),
    triggerFix: () => triggerFix(),
    triggerSummarise: () => triggerSummarise(),
    getHost: () => hostChoice,
    swapHost: () => swapHost(),
    // The chat endpoint persists note turns as chat. Remember only their IDs.
    rememberNote: id => writeStorage('splitdeck.note.' + currentProjectId + '.' + id, '1'),
    isNote: id => readStorage('splitdeck.note.' + currentProjectId + '.' + id, '') === '1',
  });
  comicView.bindControls();
}

// Boot: apply saved Reading settings immediately, then still images so chat is usable immediately
if (window.SplitDeckReading && typeof window.SplitDeckReading.createReadingController === "function") {
  readingController = window.SplitDeckReading.createReadingController();
  readingController.bindPanel();
  readingController.onChange((st) => {
    if (!st.readAlong && readAlongController) readAlongController.stop();
  });
}
if (window.SplitDeckReadAlong && typeof window.SplitDeckReadAlong.createReadAlongController === "function") {
  readAlongController = window.SplitDeckReadAlong.createReadAlongController({
    isEnabled: () => !readingController || readingController.isReadAlongEnabled(),
    isCalm: () => calmPref,
  });
}
if (window.SplitDeckFocus && typeof window.SplitDeckFocus.createFocusController === "function") {
  focusController = window.SplitDeckFocus.createFocusController({
    addStronger,
    getState: () => currentState,
    isVoiceSpeaking: () => voiceSpeaking,
    speakText: (text, opts) => speakText(text, opts),
    stopSpeaking: () => stopSpeaking(),
    openCoachExplain: (msg, triggerEl) => {
      if (comicView && typeof comicView.openCoachExplainForMessage === "function") {
        comicView.openCoachExplainForMessage(msg, triggerEl);
      }
    },
    closeOverlays: () => {
      closeDrawers();
      setEnergyOpen(false);
      setSoundOpen(false);
      setReadingOpen(false);
      setQuestionsOpen(false);
      closeModelPicker();
      if (el("comicMorePanel")?.classList.contains("open")) {
        el("btnCloseComicMore")?.click();
      }
    },
    syncQuestionsSlot: () => syncQuestionsSlot(),
    revealApproval: () => {
      const pickApprovalTarget = () => {
        if (viewMode === "comic") {
          return (
            document.querySelector("#comicNowBar [data-comic-approve]") ||
            document.querySelector("#comicNowBar button:not([hidden])")
          );
        }
        return document.querySelector("#approvalList button:not([hidden])");
      };
      const focusNow = () => {
        const target = pickApprovalTarget();
        if (!target) return;
        target.scrollIntoView({ behavior: calmPref ? "auto" : "smooth", block: "center" });
        if (typeof target.focus === "function") target.focus();
      };
      focusNow();
      requestAnimationFrame(() => {
        const target = pickApprovalTarget();
        if (target && document.activeElement !== target) focusNow();
      });
    },
  });
  focusController.bindControls();
}
if (window.SplitDeckCodeRoom && typeof window.SplitDeckCodeRoom.createCodeRoomController === "function") {
  codeRoomController = window.SplitDeckCodeRoom.createCodeRoomController({
    closeOverlays: () => {
      if (focusController && focusController.isActive()) focusController.leave();
      closeDrawers();
      setEnergyOpen(false);
      setSoundOpen(false);
      setReadingOpen(false);
      setQuestionsOpen(false);
      closeModelPicker();
      if (el("comicMorePanel")?.classList.contains("open")) {
        el("btnCloseComicMore")?.click();
      }
    },
    speakText: (text, opts) => speakText(text, opts),
    stopSpeaking: () => stopSpeaking(),
    isVoiceSpeaking: () => voiceSpeaking,
    getUsage: () => lastUsageData,
    refreshUsage: () => loadUsage(),
    getCalm: () => calmPref,
    onLeave: () => syncLayoutMode(),
  });
  codeRoomController.bindControls();
}
setViewMode(viewMode, { persist: false });
syncLayoutMode();
syncMediaMotion();
syncOrbStates();
syncVoiceUI();
syncSoundsUI();
loadHealth();
loadUsage();
loadModels();
loadVoiceStatus();
loadProjects();

const upgradeMedia = () => {
  mediaUpgraded = true;
  syncMediaMotion();
};
if (document.readyState === "complete") {
  setTimeout(upgradeMedia, 80);
} else {
  window.addEventListener("load", () => setTimeout(upgradeMedia, 80), { once: true });
}
