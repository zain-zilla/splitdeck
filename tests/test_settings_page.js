const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const [, , browser, profile, url, modeArg, altFolderArg, shotDirArg] = process.argv;
if (!browser || !profile || !url) {
  console.error("Usage: node test_settings_page.js <browser> <profile> <url> [mode] [altFolder] [shotDir]");
  process.exit(1);
}
const testMode = modeArg || "full";
const altFolder = altFolderArg || "";
const shotDir = shotDirArg || "";

const chrome = spawn(
  browser,
  [
    "--headless=new",
    "--mute-audio",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,860",
    "--user-data-dir=" + profile,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
);

const pending = new Map();
let sid;
let seq = 0;
let buf = "";
let testCompleted = false;

chrome.on("exit", (code, signal) => {
  if (!testCompleted) {
    console.error(`Chrome exited early (code=${code}, signal=${signal})`);
    process.exit(1);
  }
});

process.on("beforeExit", () => {
  if (!testCompleted) {
    console.error("Test process ended before completing all assertions");
    process.exit(1);
  }
});

function cmd(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId: sid }) + "\0");
  });
}

chrome.stdio[4].setEncoding("utf8").on("data", (chunk) => {
  const parts = (buf + chunk).split("\0");
  buf = parts.pop();
  for (const pt of parts) {
    if (!pt) continue;
    const msg = JSON.parse(pt);
    if (!msg.id || !pending.has(msg.id)) continue;
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }
});

async function evalFn(fn, arg) {
  const expr = arg === undefined ? `(${fn.toString()})()` : `(${fn.toString()})(${JSON.stringify(arg)})`;
  const r = await cmd("Runtime.evaluate", {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result.value;
}

async function waitFor(predicate, label, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await evalFn(predicate);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function setViewport(width, height) {
  await cmd("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 500,
  });
  await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function realClick(selector, label) {
  const pt = await evalFn((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { err: `Missing ${sel}` };
    el.scrollIntoView({ behavior: "instant", block: "center" });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { err: `Hidden ${sel}` };
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    if (!top || (top !== el && !el.contains(top) && !top.contains(el))) {
      return { err: `${sel} covered by ${top ? top.outerHTML.slice(0, 120) : "null"}` };
    }
    return { x: cx, y: cy };
  }, selector);
  assert.ok(!pt.err, `${label}: ${pt.err}`);
  await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
}

async function sendEscape() {
  await cmd("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await cmd("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

(async () => {
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  ({ sessionId: sid } = await cmd("Target.attachToTarget", { targetId, flatten: true }));
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await setViewport(1280, 860);

  await cmd("Page.navigate", { url });
  await waitFor(() => Boolean(window.SplitDeckSettings?.getController()), "settings controller loaded");

  if (testMode === "no_project") {
    // Wait until projects load completes (empty DB -> no open project)
    await waitFor(() => document.getElementById("projectList")?.textContent.includes("No projects yet"), "empty project list loaded");

    await evalFn(() => window.SplitDeckSettings.getController().open({ section: "ais" }));
    await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened without project");

    const aisNoProj = await evalFn(() => {
      const cards = ["claude", "gemini", "gpt"].map((k) => {
        const card = document.querySelector(`[data-settings-ai="${k}"]`);
        const btn = document.querySelector(`[data-settings-model-btn="${k}"]`);
        return {
          key: k,
          locked: card.classList.contains("is-locked"),
          disabled: btn.disabled,
          text: card.textContent,
        };
      });
      return cards;
    });
    for (const c of aisNoProj) {
      assert.equal(c.locked, true, `${c.key} card must be greyed without a project`);
      assert.equal(c.disabled, true, `${c.key} model button must be disabled without a project`);
      assert.ok(c.text.includes("Open a project first"), `${c.key} card must say 'Open a project first'`);
    }

    await realClick('[data-settings-section="web"]', "Open Web section without project");
    const webNoProj = await evalFn(() => {
      const row = document.querySelector('[data-settings-row="comicMoreUseTools"]');
      const sw = document.querySelector('[data-mirror-for="comicMoreUseTools"]');
      return {
        locked: row.classList.contains("is-locked"),
        disabled: sw.disabled,
        text: row.textContent,
      };
    });
    assert.equal(webNoProj.locked, true, "Files row must be greyed without a project");
    assert.equal(webNoProj.disabled, true, "Files switch must be disabled without a project");
    assert.ok(webNoProj.text.includes("Open a project first"), "Files row must say 'Open a project first'");

    // Check Help section shows "Not found" when .env has no key
    await realClick('[data-settings-section="help"]', "Open Help section without key");
    await waitFor(() => document.getElementById("settingsVoiceKeyState")?.textContent === "Not found", "Voice key Not found");
    const helpCheck = await evalFn(() => ({
      keyText: document.getElementById("settingsVoiceKeyState").textContent,
      hasInput: document.querySelectorAll("#settingsSectionBody input").length > 0,
      version: document.getElementById("settingsAppVersion").textContent,
    }));
    assert.equal(helpCheck.keyText, "Not found");
    assert.equal(helpCheck.hasInput, false, "Help must NEVER have an input field to type a key");
    assert.equal(helpCheck.version, "0.3.0");

    testCompleted = true;
    chrome.kill();
    console.log("Settings no-project tests passed!");
    process.exit(0);
  }

  await waitFor(() => typeof currentProjectId !== "undefined" && Boolean(currentProjectId), "project loaded");

  // Step 1 checks
  await evalFn(() => {
    document.getElementById("chatInput").value = "Keep my draft safe";
  });
  await realClick("#btnComicMore", "Open More in Comic");
  await waitFor(() => document.getElementById("comicMorePanel").classList.contains("open"), "More opened");
  const firstMoreId = await evalFn(() => document.querySelector("#comicMorePanel .comic-more-grid").firstElementChild.id);
  assert.equal(firstMoreId, "comicMoreSettings", "Settings must be FIRST button in Comic More");

  await realClick("#comicMoreSettings", "Open Settings from Comic More");
  await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened");

  await evalFn(() => { voiceSpeaking = true; });
  await sendEscape();
  await waitFor(() => !document.body.classList.contains("settings-open"), "Escape closed Settings");

  const afterEsc = await evalFn(() => ({
    draft: document.getElementById("chatInput").value,
    focusId: document.activeElement?.id || "",
    voiceStillOn: voiceSpeaking,
  }));
  assert.equal(afterEsc.draft, "Keep my draft safe");
  assert.equal(afterEsc.focusId, "btnComicMore");
  assert.equal(afterEsc.voiceStillOn, true);
  await evalFn(() => { voiceSpeaking = false; });

  // Switch to List mode and open from header Settings button
  await evalFn(() => document.getElementById("btnViewList").click());
  await waitFor(() => document.body.classList.contains("view-list"), "Switched to List");
  await realClick("#btnSettings", "Open Settings from List header");
  await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened from List header");

  // Section 1: Look two-way sync
  await realClick('[data-settings-section="look"]', "Select Look");
  const lookSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    document.querySelector('[data-look-choice="punk"]').click();
    await tick();
    const realLook1 = document.getElementById("deckLook").value;
    const isPunkNow = document.body.classList.contains("comic-theme-punk");
    document.getElementById("deckLook").value = "alien";
    document.getElementById("deckLook").dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const uiAlienOn = document.querySelector('[data-look-choice="alien"]').classList.contains("on");

    document.querySelector('[data-host-choice="mask"]').click();
    await tick();
    const host1 = localStorage.getItem("splitdeck.host");
    document.getElementById("comicMoreSwapHost").click();
    await tick();
    const uiHoodOn = document.querySelector('[data-host-choice="hood"]').classList.contains("on");

    document.querySelector('[data-view-choice="comic"]').click();
    await tick();
    const isComic1 = document.body.classList.contains("view-comic");
    document.getElementById("btnViewList").click();
    await tick();
    const uiListOn = document.querySelector('[data-view-choice="list"]').classList.contains("on");

    const calmSw = document.querySelector('[data-mirror-for="btnCalm"]');
    calmSw.click();
    await tick();
    const calmReal1 = document.getElementById("btnCalm").getAttribute("aria-pressed");
    document.getElementById("btnCalm").click();
    await tick();
    const calmUi2 = calmSw.getAttribute("aria-checked");

    return { realLook1, isPunkNow, uiAlienOn, host1, uiHoodOn, isComic1, uiListOn, calmReal1, calmUi2 };
  });
  assert.equal(lookSync.realLook1, "punk");
  assert.equal(lookSync.isPunkNow, true);
  assert.equal(lookSync.uiAlienOn, true);
  assert.equal(lookSync.host1, "mask");
  assert.equal(lookSync.uiHoodOn, true);
  assert.equal(lookSync.isComic1, true);
  assert.equal(lookSync.uiListOn, true);
  assert.equal(lookSync.calmReal1, "true");
  assert.equal(lookSync.calmUi2, "false");

  // Section 2: Voice and sound two-way sync + Free Windows Play (never ElevenLabs!) + monthly limit
  await realClick('[data-settings-section="voice"]', "Select Voice");
  const voiceSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 40));
    const swHost = document.querySelector('[data-mirror-for="chkVoiceEnabled"]');
    swHost.click();
    await tick();
    const realVoiceOn = document.getElementById("chkVoiceEnabled").checked;
    document.getElementById("chkVoiceEnabled").checked = false;
    document.getElementById("chkVoiceEnabled").dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const uiVoiceOff = swHost.getAttribute("aria-checked");

    const selChoice = document.querySelector('[data-mirror-for="voiceChoice"]');
    selChoice.value = "my_voice";
    selChoice.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const swChar = document.querySelector('[data-mirror-for="hostCharacter"]');
    const charEnabled = !swChar.disabled;
    swChar.click();
    await tick();
    const realChar = document.getElementById("hostCharacter").checked;

    const selTone = document.querySelector('[data-mirror-for="voiceTone"]');
    selTone.value = "friendly";
    selTone.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const realTone = document.getElementById("voiceTone").value;

    const spd = document.querySelector('[data-mirror-for="voiceSpeed"]');
    spd.value = "1.25";
    spd.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const realSpd = document.getElementById("voiceSpeed").value;

    const vol = document.querySelector('[data-mirror-for="voiceVolume"]');
    vol.value = "0.5";
    vol.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const realVol = document.getElementById("voiceVolume").value;

    document.querySelector('[data-mirror-for="coachStyle"] [data-opt-value="big_brother"]').click();
    await tick();
    const realCoach = document.getElementById("coachStyle").value;

    const swCoachAuto = document.querySelector('[data-mirror-for="chkCoachAutoSpeak"]');
    swCoachAuto.click();
    await tick();
    const realCoachAuto = document.getElementById("chkCoachAutoSpeak").checked;

    const swSounds = document.querySelector('[data-mirror-for="chkSoundsEnabled"]');
    swSounds.click();
    await tick();
    const realSounds = document.getElementById("chkSoundsEnabled").checked;

    const sVol = document.querySelector('[data-mirror-for="soundsVolume"]');
    sVol.value = "0.6";
    sVol.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const realSVol = document.getElementById("soundsVolume").value;

    // Test "Play" uses ONLY free Windows voice and never fetches /api/voice/speak
    let speakApiCalled = false;
    const origFetch = window.fetch;
    window.fetch = function (u, ...rest) {
      if (String(u).includes("/api/voice/speak")) speakApiCalled = true;
      return origFetch.call(this, u, ...rest);
    };
    let spokenLocal = null;
    const origGetVoices = window.speechSynthesis.getVoices.bind(window.speechSynthesis);
    const origSpeak = window.speechSynthesis.speak.bind(window.speechSynthesis);
    const origUtt = window.SpeechSynthesisUtterance;
    window.SpeechSynthesisUtterance = function FakeUtt(text) {
      this.text = text;
      this.voice = null;
      this.volume = 1;
      this.rate = 1;
    };
    window.speechSynthesis.getVoices = () => [
      { name: "Cloud Voice", lang: "en-US", localService: false },
      { name: "Microsoft David", lang: "en-US", localService: true },
    ];
    window.speechSynthesis.speak = (utt) => {
      spokenLocal = { text: utt.text, voice: utt.voice?.name, local: utt.voice?.localService };
    };
    document.getElementById("settingsVoicePlay").click();
    await tick();
    window.fetch = origFetch;
    window.speechSynthesis.getVoices = origGetVoices;
    window.speechSynthesis.speak = origSpeak;
    window.SpeechSynthesisUtterance = origUtt;

    // Test Monthly voice limit save via real control
    const limInp = document.getElementById("settingsVoiceLimitInput");
    limInp.value = "35000";
    document.getElementById("settingsVoiceLimitSave").click();
    await new Promise((r) => setTimeout(r, 150));
    const realLimit = document.getElementById("voiceLimitInput").value;
    const limitRowText = document.querySelector('[data-settings-row="voiceLimitInput"]').textContent;

    document.getElementById("voiceChoice").value = "coach12";
    document.getElementById("voiceChoice").dispatchEvent(new Event("change", { bubbles: true }));
    await tick();

    return {
      realVoiceOn,
      uiVoiceOff,
      charEnabled,
      realChar,
      realTone,
      realSpd,
      realVol,
      realCoach,
      realCoachAuto,
      realSounds,
      realSVol,
      speakApiCalled,
      spokenLocal,
      realLimit,
      limitRowText,
    };
  });
  assert.equal(voiceSync.realVoiceOn, true);
  assert.equal(voiceSync.uiVoiceOff, "false");
  assert.equal(voiceSync.charEnabled, true);
  assert.equal(voiceSync.realChar, true);
  assert.equal(voiceSync.realTone, "friendly");
  assert.equal(Number(voiceSync.realSpd), 1.25);
  assert.equal(Number(voiceSync.realVol), 0.5);
  assert.equal(voiceSync.realCoach, "big_brother");
  assert.equal(voiceSync.realCoachAuto, false);
  assert.equal(voiceSync.realSounds, false);
  assert.equal(Number(voiceSync.realSVol), 0.6);
  assert.equal(voiceSync.speakApiCalled, false, "Play in Voice must NEVER call /api/voice/speak");
  assert.equal(voiceSync.spokenLocal?.local, true, "Play in Voice must use local free Windows voice");
  assert.equal(voiceSync.realLimit, "35000");
  assert.ok(voiceSync.limitRowText.includes("Used so far:"), "Monthly limit row must show used so far");

  // Section 3: Reading live preview + all groups + reset
  await realClick('[data-settings-section="read"]', "Select Reading");
  const readSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const preview = document.getElementById("settingsReadingPreview");
    document.querySelector('[data-read-mirror-attr="read-paper"][data-read-mirror-val="cream"]').click();
    await tick();
    const creamBg = getComputedStyle(preview).backgroundColor;
    const realCream = document.querySelector('#readingPanel [data-read-paper="cream"]').classList.contains("active");

    document.querySelector('#readingPanel [data-read-font="lexend"]').click();
    await tick();
    const uiLexend = document.querySelector('[data-read-mirror-attr="read-font"][data-read-mirror-val="lexend"]').classList.contains("on");

    document.querySelector('[data-read-mirror-attr="read-leading"][data-read-mirror-val="most"]').click();
    document.querySelector('[data-read-mirror-attr="read-tracking"][data-read-mirror-val="more"]').click();
    document.querySelector('[data-read-mirror-attr="read-measure"][data-read-mirror-val="short"]').click();
    await tick();
    const realLeading = document.querySelector('#readingPanel [data-read-leading="most"]').classList.contains("active");
    const realTracking = document.querySelector('#readingPanel [data-read-tracking="more"]').classList.contains("active");
    const realMeasure = document.querySelector('#readingPanel [data-read-measure="short"]').classList.contains("active");

    const swRA = document.querySelector('[data-mirror-for="chkReadAlong"]');
    swRA.click();
    await tick();
    const realRA = document.getElementById("chkReadAlong").checked;

    document.querySelector('[data-mirror-for="btnReadingReset"]').click();
    await tick();
    const afterResetDark = document.querySelector('#readingPanel [data-read-paper="dark"]').classList.contains("active");
    return { creamBg, realCream, uiLexend, realLeading, realTracking, realMeasure, realRA, afterResetDark };
  });
  assert.equal(readSync.creamBg, "rgb(246, 241, 228)", "Preview must update paper color live");
  assert.equal(readSync.realCream, true);
  assert.equal(readSync.uiLexend, true);
  assert.equal(readSync.realLeading, true);
  assert.equal(readSync.realTracking, true);
  assert.equal(readSync.realMeasure, true);
  assert.equal(readSync.realRA, false);
  assert.equal(readSync.afterResetDark, true);

  // Section 4: The three AIs (honest percents, honest login warning, model picker on top of Settings, Check now)
  await realClick('[data-settings-section="ais"]', "Select The three AIs");
  await waitFor(() => document.querySelector('[data-ai-pct="gemini"]')?.textContent === "64% left", "Gemini usage loaded");

  const aisCheck = await evalFn(() => ({
    claudeState: document.querySelector('[data-ai-state="claude"]').textContent,
    claudeStateHidden: document.querySelector('[data-ai-state="claude"]').hidden,
    claudePct: document.querySelector('[data-ai-pct="claude"]').textContent,
    geminiState: document.querySelector('[data-ai-state="gemini"]').textContent,
    geminiStateHidden: document.querySelector('[data-ai-state="gemini"]').hidden,
    geminiPct: document.querySelector('[data-ai-pct="gemini"]').textContent,
    gptState: document.querySelector('[data-ai-state="gpt"]').textContent,
    gptStateHidden: document.querySelector('[data-ai-state="gpt"]').hidden,
    gptPct: document.querySelector('[data-ai-pct="gpt"]').textContent,
  }));
  assert.equal(aisCheck.claudeState, "Log in again", "Claude had login error in last answer");
  assert.equal(aisCheck.claudeStateHidden, false);
  assert.equal(aisCheck.claudePct, "not known", "Claude has no percent -> must say 'not known'");
  assert.equal(aisCheck.geminiState, "", "Gemini has no login error -> must show nothing (never 'Ready')");
  assert.equal(aisCheck.geminiStateHidden, true);
  assert.equal(aisCheck.geminiPct, "64% left");
  assert.equal(aisCheck.gptState, "", "GPT has no login error -> must show nothing");
  assert.equal(aisCheck.gptStateHidden, true);
  assert.equal(aisCheck.gptPct, "not known", "GPT has no percent -> must say 'not known'");

  // Model button opens existing #modelPickerPanel VISIBLY ON TOP OF Settings!
  await realClick('[data-settings-model-btn="gemini"]', "Open Gemini model picker from Settings");
  await waitFor(() => document.getElementById("modelPickerPanel").classList.contains("open"), "Model picker opened");
  const pickerOnTop = await evalFn(() => {
    const picker = document.getElementById("modelPickerPanel");
    const r = picker.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      visible: r.width > 100 && r.height > 100,
      onTop: Boolean(top && (top === picker || picker.contains(top))),
    };
  });
  assert.equal(pickerOnTop.visible, true, "Model picker must be visible");
  assert.equal(pickerOnTop.onTop, true, "Model picker must be on top of Settings (elementFromPoint)");

  // Escape closes ONLY model picker, keeping Settings open!
  await sendEscape();
  await waitFor(() => !document.getElementById("modelPickerPanel").classList.contains("open"), "Escape closed model picker");
  const stillInSettings = await evalFn(() => document.body.classList.contains("settings-open"));
  assert.equal(stillInSettings, true, "Escape while model picker is open must keep Settings open");

  // Check now reloads /api/usage only
  await waitFor(() => !document.getElementById("settingsCheckUsage")?.disabled, "Check now button ready");
  const checkNowRes = await evalFn(async () => {
    const urls = [];
    const orig = window.fetch;
    window.fetch = function (u, ...rest) {
      urls.push(String(u));
      return orig.call(this, u, ...rest);
    };
    document.getElementById("settingsCheckUsage").click();
    await new Promise((r) => setTimeout(r, 150));
    window.fetch = orig;
    return urls;
  });
  assert.deepEqual(checkNowRes, ["/api/usage"], "Check now must only call /api/usage");

  // Section 5: Web and files
  await realClick('[data-settings-section="web"]', "Select Web and files");
  const webCheck = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const hasToolsMasterWhenMissing = Boolean(document.querySelector('[data-mirror-for="toolsMaster"]'));
    const hasTrustSearchWhenMissing = Boolean(document.querySelector('[data-mirror-for="trustSearch"]'));
    const bodyText = document.getElementById("settingsSectionBody").textContent;
    const swFiles = document.querySelector('[data-mirror-for="comicMoreUseTools"]');
    const swWeb = document.querySelector('[data-mirror-for="comicMoreWeb"]');

    swFiles.click();
    await tick();
    const filesOn1 = document.getElementById("comicMoreUseTools").checked;
    swWeb.click();
    await tick();
    const webOn2 = document.getElementById("comicMoreWeb").checked;
    const filesOff2 = !document.getElementById("comicMoreUseTools").checked;
    const uiFilesOff2 = swFiles.getAttribute("aria-checked");
    swWeb.click();
    await tick();

    return { hasToolsMasterWhenMissing, hasTrustSearchWhenMissing, bodyText, filesOn1, webOn2, filesOff2, uiFilesOff2 };
  });
  assert.equal(webCheck.hasToolsMasterWhenMissing, false);
  assert.equal(webCheck.hasTrustSearchWhenMissing, false);
  assert.ok(webCheck.bodyText.includes("No AI ever gets your files and the web at the same time."));
  assert.equal(webCheck.filesOn1, true);
  assert.equal(webCheck.webOn2, true);
  assert.equal(webCheck.filesOff2, true);
  assert.equal(webCheck.uiFilesOff2, "false");

  // Section 6: Code room (Step 4: folder Save button, server refusal keeps old folder, unsaved code guard, opens with new folder & fontSize)
  await realClick('[data-settings-section="code"]', "Select Code room");
  await waitFor(() => Boolean(document.getElementById("settingsCodeFolderInput")?.value), "Default folder loaded");

  const folderStep4 = await evalFn(async (targetAlt) => {
    const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));
    const inp = document.getElementById("settingsCodeFolderInput");
    const saveBtn = document.getElementById("settingsCodeFolderSave");
    const status = document.getElementById("settingsCodeFolderStatus");
    const initialFolder = inp.value;

    // 1. Typing must NOT save!
    inp.value = "C:\\should\\not\\save\\while\\typing";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    await tick(40);
    const savedAfterTyping = localStorage.getItem("splitdeck.codeRoom.folder");

    // 2. Refused folder with '..' -> plain reason, keeps old folder
    inp.value = initialFolder + "\\..\\secret";
    saveBtn.click();
    await tick(180);
    const errDotDot = status.textContent;
    const isErrDotDot = status.classList.contains("is-error");
    const keptAfterDotDot = localStorage.getItem("splitdeck.codeRoom.folder");

    // 3. Refused secret folder '.env' -> plain reason, keeps old folder
    inp.value = initialFolder + "\\.env";
    saveBtn.click();
    await tick(180);
    const errEnv = status.textContent;
    const isErrEnv = status.classList.contains("is-error");
    const keptAfterEnv = localStorage.getItem("splitdeck.codeRoom.folder");

    // 4. Text size -> Big (21px)
    document.querySelector('[data-code-font-choice="big"]').click();
    await tick(30);
    const storedPx = localStorage.getItem("splitdeck.codeRoom.fontSize");

    // 5. Open code room, make an UNSAVED edit (cancel auto-save timer by editing & immediately leaving), then try changing folder in Settings!
    document.getElementById("settingsOpenCodeRoom").click();
    await tick(350);
    const codeActive1 = document.body.classList.contains("code-room-mode");
    const openFile1 = document.getElementById("codeOpenFileLabel").textContent;
    const editorFont1 = parseFloat(getComputedStyle(document.getElementById("codeEditor")).fontSize);

    // Edit editor to create unsaved changes, then immediately open Settings before auto-save
    const ed = document.getElementById("codeEditor");
    ed.value = "print('unsaved edit preserved')\n";
    ed.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("btnCodeBack").click();
    await tick(40);

    // Open Settings -> Code room and try saving altFolder
    window.SplitDeckSettings.getController().open({ section: "code" });
    await tick(40);
    const inp2 = document.getElementById("settingsCodeFolderInput");
    inp2.value = targetAlt;
    document.getElementById("settingsCodeFolderSave").click();
    await tick(180);

    const unsavedBox = document.getElementById("settingsCodeUnsavedBox");
    const promptedUnsaved = Boolean(unsavedBox && !unsavedBox.hidden && unsavedBox.textContent.includes("unsaved"));
    const folderBeforeConfirm = localStorage.getItem("splitdeck.codeRoom.folder");

    // First test Cancel -> keeps old folder and unsaved code intact
    document.getElementById("settingsCodeCancelSwitch").click();
    await tick(40);
    const stillDirtyAfterCancel = window.SplitDeckCodeRoom.getActiveController().hasUnsavedCode();

    // Now try again and press "Save code and switch"
    inp2.value = targetAlt;
    document.getElementById("settingsCodeFolderSave").click();
    await tick(180);
    document.getElementById("settingsCodeSaveAndSwitch").click();
    await tick(250);
    const savedNewFolder = localStorage.getItem("splitdeck.codeRoom.folder");

    // Open Code room again -> must show second.py from altFolder AND 21px code font!
    document.getElementById("settingsOpenCodeRoom").click();
    await tick(350);
    const openFile2 = document.getElementById("codeOpenFileLabel").textContent;
    const editorFont2 = parseFloat(getComputedStyle(document.getElementById("codeEditor")).fontSize);
    document.getElementById("btnCodeBack").click();
    await tick(40);

    // Re-open Settings for remaining checks
    window.SplitDeckSettings.getController().open({ triggerEl: document.getElementById("btnSettings"), section: "code" });
    await tick(40);

    return {
      savedAfterTyping,
      errDotDot,
      isErrDotDot,
      keptAfterDotDot,
      errEnv,
      isErrEnv,
      keptAfterEnv,
      storedPx,
      codeActive1,
      openFile1,
      editorFont1,
      promptedUnsaved,
      folderBeforeConfirm,
      stillDirtyAfterCancel,
      savedNewFolder,
      openFile2,
      editorFont2,
    };
  }, altFolder);

  assert.equal(folderStep4.savedAfterTyping, null, "Typing into folder input must NOT save");
  assert.equal(folderStep4.isErrDotDot, true, "'..' folder must be refused");
  assert.ok(folderStep4.errDotDot.includes(".."), `Expected plain reason for '..', got: ${folderStep4.errDotDot}`);
  assert.equal(folderStep4.keptAfterDotDot, null, "Old folder must stay unchanged on '..' refusal");
  assert.equal(folderStep4.isErrEnv, true, "'.env' folder must be refused");
  assert.ok(folderStep4.errEnv.toLowerCase().includes("secret"), `Expected plain reason for '.env', got: ${folderStep4.errEnv}`);
  assert.equal(folderStep4.keptAfterEnv, null, "Old folder must stay unchanged on '.env' refusal");
  assert.equal(folderStep4.storedPx, "21");
  assert.equal(folderStep4.codeActive1, true, "Open button must open Code room");
  assert.equal(folderStep4.openFile1, "hello.py");
  assert.equal(folderStep4.editorFont1, 21, "Code room must open with chosen text size (21px)");
  assert.equal(folderStep4.promptedUnsaved, true, "Must prompt before losing unsaved code");
  assert.equal(folderStep4.folderBeforeConfirm, null, "Must not overwrite folder before confirmation");
  assert.equal(folderStep4.stillDirtyAfterCancel, true, "Cancel must keep unsaved code intact");
  assert.ok(
    String(folderStep4.savedNewFolder || "").toLowerCase().endsWith("practice_b"),
    `Expected practice_b saved, got: ${folderStep4.savedNewFolder}`
  );
  assert.equal(folderStep4.openFile2, "second.py", "Code room must open new folder's file");
  assert.equal(folderStep4.editorFont2, 21, "Code room must keep new text size");

  // Section 7: Help (voice key Found, NEVER reveals secret key, no input field, version 0.3.0)
  await realClick('[data-settings-section="help"]', "Select Help");
  await waitFor(() => document.getElementById("settingsVoiceKeyState")?.textContent === "Found", "Voice key Found");
  const helpCheck = await evalFn(() => ({
    text: document.getElementById("settingsSectionBody").textContent,
    keyText: document.getElementById("settingsVoiceKeyState").textContent,
    version: document.getElementById("settingsAppVersion").textContent,
    inputCount: document.querySelectorAll("#settingsSectionBody input").length,
  }));
  assert.equal(helpCheck.keyText, "Found");
  assert.equal(helpCheck.version, "0.3.0");
  assert.equal(helpCheck.inputCount, 0, "Help must NEVER have an input field for keys");
  assert.ok(!helpCheck.text.includes("sk_test_never_reveal"), "Voice key secret must NEVER be shown");
  assert.ok(helpCheck.text.includes("claude auth login"), "Help must show login command");
  assert.ok(helpCheck.text.includes("Close SplitDeck and start it again"), "Help must show stuck guidance");

  // Close restores focus to #btnSettings
  await realClick("#settingsClose", "Close Settings");
  await waitFor(() => !document.body.classList.contains("settings-open"), "Settings closed");
  const focusAfterClose = await evalFn(() => document.activeElement?.id || "");
  assert.equal(focusAfterClose, "btnSettings");

  testCompleted = true;
  chrome.kill();
  console.log("Settings page Step 4 tests passed!");
  process.exit(0);
})().catch((err) => {
  testCompleted = true;
  console.error(err);
  chrome.kill();
  process.exit(1);
});
