const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const [, , browser, profile, url] = process.argv;
if (!browser || !profile || !url) {
  console.error("Usage: node test_settings_page.js <browser> <profile> <url> [altFolder] [shotDir]");
  process.exit(1);
}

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
  await waitFor(
    () => typeof currentProjectId !== "undefined" && Boolean(currentProjectId && window.SplitDeckSettings?.getController()),
    "app and settings loaded"
  );

  // Step 1 checks: More first button in Comic, header button in List, Escape focus & voice/draft preservation
  await evalFn(() => {
    document.getElementById("chatInput").value = "Keep my draft safe";
  });
  await realClick("#btnComicMore", "Open More in Comic");
  await waitFor(() => document.getElementById("comicMorePanel").classList.contains("open"), "More opened");
  const firstMoreId = await evalFn(() => document.querySelector("#comicMorePanel .comic-more-grid").firstElementChild.id);
  assert.equal(firstMoreId, "comicMoreSettings", "Settings must be FIRST button in Comic More");

  await realClick("#comicMoreSettings", "Open Settings from Comic More");
  await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened");

  // Simulate active voice speaking flag and press Escape: voice must NOT stop!
  await evalFn(() => {
    voiceSpeaking = true;
  });
  await sendEscape();
  await waitFor(() => !document.body.classList.contains("settings-open"), "Escape closed Settings");

  const afterEsc = await evalFn(() => ({
    draft: document.getElementById("chatInput").value,
    focusId: document.activeElement?.id || "",
    voiceStillOn: voiceSpeaking,
  }));
  assert.equal(afterEsc.draft, "Keep my draft safe", "Composer draft must survive Settings open/close");
  assert.equal(afterEsc.focusId, "btnComicMore", "Escape must restore focus to button we came from");
  assert.equal(afterEsc.voiceStillOn, true, "Closing Settings with Escape must NOT stop voice");
  await evalFn(() => { voiceSpeaking = false; });

  // Switch to List mode and open from header Settings button
  await evalFn(() => document.getElementById("btnViewList").click());
  await waitFor(() => document.body.classList.contains("view-list"), "Switched to List");
  await realClick("#btnSettings", "Open Settings from List header");
  await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened from List header");

  // Step 2: One truth two-way sync across Look, Voice, Reading, and Web & files
  // 2a. Look section
  await realClick('[data-settings-section="look"]', "Select Look");
  const lookSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    // Change Punk in Settings -> #deckLook updates
    document.querySelector('[data-look-choice="punk"]').click();
    await tick();
    const realLook1 = document.getElementById("deckLook").value;
    // Change Alien in real #deckLook -> Settings follows
    document.getElementById("deckLook").value = "alien";
    document.getElementById("deckLook").dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const uiAlienOn = document.querySelector('[data-look-choice="alien"]').classList.contains("on");

    // Host: Robot in Settings -> splitdeck.host === "mask", then swap back via #comicMoreSwapHost -> Hood on
    document.querySelector('[data-host-choice="mask"]').click();
    await tick();
    const host1 = localStorage.getItem("splitdeck.host");
    document.getElementById("comicMoreSwapHost").click();
    await tick();
    const uiHoodOn = document.querySelector('[data-host-choice="hood"]').classList.contains("on");

    // Conversation: Comic in Settings -> body.view-comic, then List via #btnViewList -> Settings follows
    document.querySelector('[data-view-choice="comic"]').click();
    await tick();
    const isComic1 = document.body.classList.contains("view-comic");
    document.getElementById("btnViewList").click();
    await tick();
    const uiListOn = document.querySelector('[data-view-choice="list"]').classList.contains("on");

    // Calm: toggle in Settings -> #btnCalm aria-pressed="true", toggle back via #btnCalm -> Settings off
    const calmSw = document.querySelector('[data-mirror-for="btnCalm"]');
    calmSw.click();
    await tick();
    const calmReal1 = document.getElementById("btnCalm").getAttribute("aria-pressed");
    document.getElementById("btnCalm").click();
    await tick();
    const calmUi2 = calmSw.getAttribute("aria-checked");

    return { realLook1, uiAlienOn, host1, uiHoodOn, isComic1, uiListOn, calmReal1, calmUi2 };
  });
  assert.equal(lookSync.realLook1, "punk");
  assert.equal(lookSync.uiAlienOn, true);
  assert.equal(lookSync.host1, "mask");
  assert.equal(lookSync.uiHoodOn, true);
  assert.equal(lookSync.isComic1, true);
  assert.equal(lookSync.uiListOn, true);
  assert.equal(lookSync.calmReal1, "true");
  assert.equal(lookSync.calmUi2, "false");

  // 2b. Voice section two-way sync
  await realClick('[data-settings-section="voice"]', "Select Voice");
  const voiceSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const swHost = document.querySelector('[data-mirror-for="chkVoiceEnabled"]');
    swHost.click();
    await tick();
    const realVoiceOn = document.getElementById("chkVoiceEnabled").checked;
    document.getElementById("chkVoiceEnabled").checked = false;
    document.getElementById("chkVoiceEnabled").dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const uiVoiceOff = swHost.getAttribute("aria-checked");

    // Voice choice -> my_voice enables hostCharacter!
    const selChoice = document.querySelector('[data-mirror-for="voiceChoice"]');
    selChoice.value = "my_voice";
    selChoice.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const realChoice = document.getElementById("voiceChoice").value;
    const swChar = document.querySelector('[data-mirror-for="hostCharacter"]');
    const charEnabled = !swChar.disabled;
    swChar.click();
    await tick();
    const realChar = document.getElementById("hostCharacter").checked;

    // Speed & loudness ranges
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

    // Coach style & auto-speak
    document.querySelector('[data-mirror-for="coachStyle"] [data-opt-value="big_brother"]').click();
    await tick();
    const realCoach = document.getElementById("coachStyle").value;

    const swCoachAuto = document.querySelector('[data-mirror-for="chkCoachAutoSpeak"]');
    swCoachAuto.click();
    await tick();
    const realCoachAuto = document.getElementById("chkCoachAutoSpeak").checked;

    // Small sounds & loudness
    const swSounds = document.querySelector('[data-mirror-for="chkSoundsEnabled"]');
    swSounds.click();
    await tick();
    const realSounds = document.getElementById("chkSoundsEnabled").checked;

    const sVol = document.querySelector('[data-mirror-for="soundsVolume"]');
    sVol.value = "0.6";
    sVol.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    const realSVol = document.getElementById("soundsVolume").value;

    // Reset voiceChoice back to coach12
    document.getElementById("voiceChoice").value = "coach12";
    document.getElementById("voiceChoice").dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    const charDisabledAgain = swChar.disabled;

    return {
      realVoiceOn,
      uiVoiceOff,
      realChoice,
      charEnabled,
      realChar,
      realSpd,
      realVol,
      realCoach,
      realCoachAuto,
      realSounds,
      realSVol,
      charDisabledAgain,
    };
  });
  assert.equal(voiceSync.realVoiceOn, true);
  assert.equal(voiceSync.uiVoiceOff, "false");
  assert.equal(voiceSync.realChoice, "my_voice");
  assert.equal(voiceSync.charEnabled, true);
  assert.equal(voiceSync.realChar, true);
  assert.equal(Number(voiceSync.realSpd), 1.25);
  assert.equal(Number(voiceSync.realVol), 0.5);
  assert.equal(voiceSync.realCoach, "big_brother");
  assert.equal(voiceSync.realCoachAuto, false);
  assert.equal(voiceSync.realSounds, false);
  assert.equal(Number(voiceSync.realSVol), 0.6);
  assert.equal(voiceSync.charDisabledAgain, true);

  // 2c. Reading section two-way sync
  await realClick('[data-settings-section="read"]', "Select Reading");
  const readSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    document.querySelector('[data-read-mirror-attr="read-paper"][data-read-mirror-val="cream"]').click();
    await tick();
    const realCream = document.querySelector('#readingPanel [data-read-paper="cream"]').classList.contains("active");

    // Change from old readingPanel -> Settings follows
    document.querySelector('#readingPanel [data-read-font="lexend"]').click();
    await tick();
    const uiLexend = document.querySelector('[data-read-mirror-attr="read-font"][data-read-mirror-val="lexend"]').classList.contains("on");

    // Read along switch
    const swRA = document.querySelector('[data-mirror-for="chkReadAlong"]');
    swRA.click();
    await tick();
    const realRA = document.getElementById("chkReadAlong").checked;

    // Back to normal
    document.querySelector('[data-mirror-for="btnReadingReset"]').click();
    await tick();
    const afterResetDark = document.querySelector('#readingPanel [data-read-paper="dark"]').classList.contains("active");
    const afterResetUiRA = swRA.getAttribute("aria-checked");
    return { realCream, uiLexend, realRA, afterResetDark, afterResetUiRA };
  });
  assert.equal(readSync.realCream, true);
  assert.equal(readSync.uiLexend, true);
  assert.equal(readSync.realRA, false);
  assert.equal(readSync.afterResetDark, true);
  assert.equal(readSync.afterResetUiRA, "true");

  // 2d. Web and files: missing controls (#toolsMaster, #trustSearch) hidden cleanly without error;
  // existing controls (#comicMoreUseTools, #comicMoreWeb) sync both ways;
  // injected #trustSearch works inverted (trust on = ask off)!
  await realClick('[data-settings-section="web"]', "Select Web and files");
  const webSync = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const hasToolsMasterWhenMissing = Boolean(document.querySelector('[data-mirror-for="toolsMaster"]'));
    const hasTrustSearchWhenMissing = Boolean(document.querySelector('[data-mirror-for="trustSearch"]'));

    const swFiles = document.querySelector('[data-mirror-for="comicMoreUseTools"]');
    const swWeb = document.querySelector('[data-mirror-for="comicMoreWeb"]');

    swFiles.click();
    await tick();
    const filesOn1 = document.getElementById("comicMoreUseTools").checked;
    const chkFilesOn1 = document.getElementById("chkUseTools").checked;

    // Turning Web on in Settings must turn Files off via real mutual-exclusion code!
    swWeb.click();
    await tick();
    const webOn2 = document.getElementById("comicMoreWeb").checked;
    const filesOff2 = !document.getElementById("comicMoreUseTools").checked;
    const uiFilesOff2 = swFiles.getAttribute("aria-checked");

    // Now simulate Codex adding #trustSearch dynamically and re-opening section:
    const fakeTrust = document.createElement("input");
    fakeTrust.type = "checkbox";
    fakeTrust.id = "trustSearch";
    fakeTrust.checked = true; // trust on => ask off!
    fakeTrust.hidden = true;
    document.body.append(fakeTrust);
    window.SplitDeckSettings.getController().selectSection("web");
    await tick();
    const swAsk = document.querySelector('[data-mirror-for="trustSearch"]');
    const askWhenTrustOn = swAsk ? swAsk.getAttribute("aria-checked") : null;
    if (swAsk) swAsk.click();
    await tick();
    const trustAfterAskOn = fakeTrust.checked;
    fakeTrust.remove();

    return {
      hasToolsMasterWhenMissing,
      hasTrustSearchWhenMissing,
      filesOn1,
      chkFilesOn1,
      webOn2,
      filesOff2,
      uiFilesOff2,
      askWhenTrustOn,
      trustAfterAskOn,
    };
  });
  assert.equal(webSync.hasToolsMasterWhenMissing, false, "#toolsMaster must be hidden when absent");
  assert.equal(webSync.hasTrustSearchWhenMissing, false, "#trustSearch must be hidden when absent");
  assert.equal(webSync.filesOn1, true);
  assert.equal(webSync.chkFilesOn1, true);
  assert.equal(webSync.webOn2, true);
  assert.equal(webSync.filesOff2, true);
  assert.equal(webSync.uiFilesOff2, "false");
  assert.equal(webSync.askWhenTrustOn, "false", "trust on must mean ask off");
  assert.equal(webSync.trustAfterAskOn, false, "turning ask on must turn trust off");

  // Remembered section check
  const remembered = await evalFn(() => localStorage.getItem("splitdeck.settings.section"));
  assert.equal(remembered, "web", "Last selected section must persist in splitdeck.settings.section");

  // Close restores focus to #btnSettings
  await realClick("#settingsClose", "Close Settings");
  await waitFor(() => !document.body.classList.contains("settings-open"), "Settings closed");
  const focusAfterClose = await evalFn(() => document.activeElement?.id || "");
  assert.equal(focusAfterClose, "btnSettings", "Close must restore focus to List Settings button");

  chrome.kill();
  console.log("Settings page tests passed!");
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
