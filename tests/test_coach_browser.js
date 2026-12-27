// Run with test_coach_browser.py. Always runs headless with --mute-audio.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [, , browser, profile, url, shotDir] = process.argv;
const chrome = spawn(
  browser,
  [
    "--headless=new",
    "--mute-audio",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--user-data-dir=" + profile,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
);

const pending = new Map();
let sessionId;
let seq = 0;
let buffer = "";

function command(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
}

chrome.stdio[4].setEncoding("utf8").on("data", (chunk) => {
  const parts = (buffer + chunk).split("\0");
  buffer = parts.pop();
  for (const part of parts) {
    const { id, result, error } = JSON.parse(part);
    if (!pending.has(id)) continue;
    const req = pending.get(id);
    pending.delete(id);
    if (error) req.reject(Error(error.message));
    else req.resolve(result);
  }
});

async function evaluate(fn, argument) {
  const r = await command("Runtime.evaluate", {
    expression: "(" + fn.toString() + ")(" + JSON.stringify(argument) + ")",
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  }
  return r.result.value;
}

async function captureShot(name) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  const r = await command("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, name), Buffer.from(r.data, "base64"));
}

async function waitForApp() {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 80));
    const ready = await evaluate(() => typeof currentState !== "undefined" && Boolean(currentState));
    if (ready) return;
  }
  throw Error("SplitDeck app did not boot in time");
}

async function runTests() {
  const failures = [];
  const check = (ok, label) => {
    if (!ok) failures.push(label);
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const stats = async () => (await fetch("/_test/coach/stats")).json();

  // 1. Legacy saved splitdeck.hostVoice.enabled="1" MUST NOT turn on Host character or echo!
  check(el("voiceChoice").value === "coach12", "Voice defaults to Coach 12");
  check(!el("hostCharacter").checked && el("hostCharacter").disabled, "Host character OFF and disabled on Coach 12 even with legacy localStorage");
  check(el("voiceSpeed").value === "1.10" || el("voiceSpeed").value === "1.1", "Shared speed starts at 1.1");
  check(el("coachStyle").value === "auto", "Coach style starts at Auto");
  check(el("chkCoachAutoSpeak").checked === true, "Coach speak-by-itself starts ON");
  check(el("btnTestCoachBigBrother").textContent.includes("106 chars"), "Big brother test button shows exact char count");
  check(el("btnTestCoachDryCalm").textContent.includes("107 chars"), "Dry and calm test button shows exact char count");

  // 2. Host panel must NOT show "Where was I?" when last message is recent
  check(!document.querySelector('[data-comic-where-was-i]'), "Where was I? hidden in Host panel for recent messages");

  // 3. No flashing: capture DOM reference of Claude panel BEFORE opening reader & Coach
  const panelBefore = document.querySelector('#comicGrid .comic-panel[data-seat="claude"]');
  check(Boolean(panelBefore), "Claude panel mounted");
  panelBefore.click();
  await wait(80);
  check(el("comicReader").classList.contains("open"), "Reader opens");
  check(Boolean(el("btnReaderExplain")), "Explain it to me button present in One at a time reader");

  // 4. Explain it to me -> Coach tag, auto-speaks in dry_calm, Full answer 1 tap away, zero panel rebuild
  const s0 = await stats();
  el("btnReaderExplain").click();
  for (let i = 0; i < 60 && !el("comicCoachText"); i++) await wait(50);
  check(Boolean(el("comicCoachText")), "Coach text rendered in reader");
  check(Boolean(document.querySelector('[data-coach-tag="1"]')), "Coach tag shown on coach view");
  check((el("comicReader").innerText.match(/\bCoach\b/g) || []).length === 1, "One visible Coach tag");
  check(!el("comicReaderSpeaker").textContent.includes("Claude"), "Coach view never attributes coach text to Claude");
  check(el("comicCoachText").textContent.includes("NOT SAFE") && el("comicCoachText").textContent.includes("$42"), "Coach text keeps facts");
  check(el("comicCoachText").innerText.includes("You could lose your data."), "Coach keeps data warning");
  check(Boolean(el("btnCoachGotIt")) && Boolean(el("btnCoachSimpler")) && Boolean(el("btnCoachFullAnswer")), "Got it, Simpler, and Full answer buttons shown");

  // Verify speed slider updates playbackRate with preservesPitch and makes ZERO extra ElevenLabs calls!
  for (let i = 0; i < 40 && !activeVoiceAudio; i++) await wait(40);
  const sBeforeSpeed = await stats();
  check(sBeforeSpeed.el_texts[0]?.includes("You could lose your data."), "Coach reads data warning");
  check(sBeforeSpeed.el_texts[0]?.includes("NOT SAFE."), "Omitted warning restored in speech");
  check(el("btnCoachStopVoice")?.checkVisibility() && !el("btnCoachPlay")?.checkVisibility(), "Only Stop speaking during playback");
  check(sBeforeSpeed.el_calls >= 1, "Coach auto-spoke using Coach 12");
  check(sBeforeSpeed.el_urls[0].includes("wXuDdbP8n96cPgMrD7No"), "Coach used Coach 12 voice ID");
  check(sBeforeSpeed.el_texts[0].startsWith("[calm, dry, amused] "), "Auto style used dry_calm for Explain it to me");
  check(!el("voiceWhatRead").textContent.includes("["), "Style tag never appears in What I read");
  check(hostVoice.tailMs === 0, "Zero Host character echo on Coach 12");

  el("voiceSpeed").value = "1.25";
  el("voiceSpeed").dispatchEvent(new Event("input"));
  await wait(80);
  const sAfterSpeed = await stats();
  check(sAfterSpeed.el_calls === sBeforeSpeed.el_calls, "Changing speed made ZERO extra ElevenLabs calls");
  if (activeVoiceAudio) {
    check(Math.abs(activeVoiceAudio.playbackRate - 1.25) < 0.01 && activeVoiceAudio.preservesPitch === true, "playbackRate updated with preservesPitch");
  }

  // Stop during speaking works via Esc and keeps reader open
  if (voiceSpeaking) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await wait(50);
    check(!voiceSpeaking && el("comicReader").classList.contains("open"), "Esc stops speaking and keeps reader open");
  }

  // 5. Simpler button makes 1 new call for level="simpler"
  const sBeforeSimpler = await stats();
  el("btnCoachSimpler").click();
  for (let i = 0; i < 60 && !(el("comicCoachText")?.textContent || "").includes("pad muted"); i++) await wait(50);
  const sAfterSimpler = await stats();
  check((el("comicCoachText")?.textContent || "").includes("pad muted"), "Simpler explanation shown");
  check(el("comicCoachText").innerText.includes("You could lose your data."), "Simpler keeps data warning");
  check(sAfterSimpler.ai_calls === sBeforeSimpler.ai_calls + 1, "Simpler made 1 AI call");
  stopSpeaking();

  // 6. Full answer is 1 tap away; pressing Explain again hits DB cache (0 AI calls); zero grid rebuild!
  el("btnCoachFullAnswer").click();
  await wait(60);
  check(!el("comicReaderBody").hidden && el("comicCoachView").hidden, "Full answer returned in 1 tap");
  el("btnReaderExplain").click();
  for (let i = 0; i < 40 && !el("comicCoachText"); i++) await wait(40);
  const sAfterCached = await stats();
  check(sAfterCached.ai_calls === sAfterSimpler.ai_calls, "Second Explain press used saved coach_notes (0 AI calls)");
  stopSpeaking();

  const panelAfter = document.querySelector('#comicGrid .comic-panel[data-seat="claude"]');
  check(panelBefore === panelAfter, "No flashing: opening Coach did not rebuild #comicGrid");

  // 7. Got it goes back to the same visible panel.
  el("btnCoachGotIt").click();
  await wait(50);
  check(!el("comicReader").checkVisibility() && document.activeElement === panelBefore, "Got it closes and restores focus");
  panelBefore.click();

  // 8. Stop during thinking ("Give me a second.") cancels cleanly and keeps full answer
  await fetch("/_test/coach/mode/slow", { method: "POST" });
  // Step to Gemini (uncached message)
  el("btnReaderNext").click();
  await wait(50);
  el("btnReaderExplain").click();
  for (let i = 0; i < 40 && !el("comicCoachThinking"); i++) await wait(30);
  check(el("comicCoachThinking")?.textContent === "Give me a second.", "Shows 'Give me a second.' while thinking");
  check(Boolean(el("btnCoachStop")), "Stop button shown while coach thinks");
  // The thinking overlay appears before the server reserves the worker.
  // Wait for actual ownership and release instead of guessing a shutdown delay.
  const coachRunning = async () => (await (await fetch("/api/jobs")).json()).some(j => j.action === "coach");
  for (let i = 0; i < 80 && !await coachRunning(); i++) await wait(25);
  check(await coachRunning(), "Slow Coach worker started");
  el("btnCoachStop").click();
  for (let i = 0; i < 100 && await coachRunning(); i++) await wait(25);
  check(!await coachRunning(), "Coach worker exited before retry");
  check(el("comicCoachView").hidden && !el("comicReaderBody").hidden, "Stop during thinking restored full answer");

  // 9. Failed coach call shows 1-line error AND keeps full answer on screen
  await fetch("/_test/coach/mode/fail", { method: "POST" });
  el("btnReaderExplain").click();
  for (let i = 0; i < 60 && el("comicCoachError").hidden; i++) await wait(40);
  check(!el("comicCoachError").hidden && el("comicCoachError").textContent.includes("offline"), "1-line error shown on failed coach call");
  check(!el("comicReaderBody").hidden && el("comicReaderBody").textContent.includes("syntax error on line 12"), "Failed coach call kept full answer on screen");
  await fetch("/_test/coach/mode/normal", { method: "POST" });
  el("btnReaderClose").click();
  await wait(50);

  // 10. List view: Explain it to me button sits next to Play and works
  setViewMode("list");
  await wait(80);
  const explainListBtn = document.querySelector("#messagesList .msg-explain-btn");
  check(Boolean(explainListBtn), "List view has Explain it to me button next to Play");
  explainListBtn.click();
  for (let i = 0; i < 60 && !el("comicCoachText"); i++) await wait(40);
  check(el("comicReader").classList.contains("open") && Boolean(el("comicCoachText")), "List view Explain opens Coach reader");
  stopSpeaking();
  el("btnCoachGotIt").click();
  await wait(50);
  check(!el("comicReader").classList.contains("open"), "Got it from List view closes reader back to List");
  setViewMode("comic");
  await wait(80);

  // 11. Where was I? in More menu -> uses big_brother in Auto mode
  el("btnComicMore").click();
  await wait(50);
  check(Boolean(el("comicMoreWhereWasI")), "Where was I? button present in More menu");
  const sBeforeWhere = await stats();
  el("comicMoreWhereWasI").click();
  for (let i = 0; i < 60 && !el("comicCoachText"); i++) await wait(40);
  let sAfterWhere = await stats();
  for (let i = 0; i < 40 && sAfterWhere.el_calls <= sBeforeWhere.el_calls; i++) {
    await wait(40);
    sAfterWhere = await stats();
  }
  check((el("comicCoachText")?.textContent || "").includes("wandered off"), "Where was I? coach reply shown");
  check(sAfterWhere.el_texts[sAfterWhere.el_texts.length - 1].startsWith("[relaxed, teasing, quick] "), "Auto style used big_brother for Where was I?");
  stopSpeaking();
  el("btnCoachGotIt").click();
  await wait(50);

  setViewMode("list");
  const recap = el("btnWhereWasI");
  if (recap?.checkVisibility()) {
    recap.click();
    for (let i=0;i<60 && !el("comicCoachText");i++) await wait(40);
    check(el("comicCoachText")?.innerText.includes("wandered off"), "List recap opens");
    stopSpeaking();
    el("btnCoachGotIt")?.click();
    check(document.activeElement === recap, "List recap restores focus");
  } else failures.push("List recap missing");
  setViewMode("comic");

  // 12. Host panel shows Where was I? when last message is older than 3 hours
  await fetch("/_test/coach/age-last-message", { method: "POST" });
  await selectProject(currentProjectId);
  await wait(120);
  const hostWhereBtn = document.querySelector('#comicGrid .comic-panel[data-seat="host"] [data-comic-where-was-i]');
  check(Boolean(hostWhereBtn), "Host panel shows Where was I? when last message > 3 hours old");

  // 13. Sound panel Test buttons call Coach 12 with the two fixed lines & styles
  setSoundOpen(true);
  await wait(60);
  const sBeforeTests = await stats();
  el("btnTestCoachBigBrother").click();
  for (let i = 0; i < 40 && (await stats()).el_calls === sBeforeTests.el_calls; i++) await wait(40);
  stopSpeaking();
  el("btnTestCoachDryCalm").click();
  for (let i = 0; i < 40 && (await stats()).el_calls <= sBeforeTests.el_calls + 1; i++) await wait(40);
  stopSpeaking();
  const sAfterTests = await stats();
  check(sAfterTests.el_calls >= sBeforeTests.el_calls + 2, "Both Coach test buttons called /api/voice/speak");
  check(sAfterTests.el_texts.some((t) => t.startsWith("[relaxed, teasing, quick] Okay, you wandered off.")), "Big brother fixed test line sent");
  check(sAfterTests.el_texts.some((t) => t.startsWith("[calm, dry, amused] The computer is upset about one missing bracket.")), "Dry and calm fixed test line sent");

  // Change Coach style & Auto-speak to verify reload persistence
  el("coachStyle").value = "big_brother";
  el("coachStyle").dispatchEvent(new Event("change"));
  el("chkCoachAutoSpeak").click();
  setSoundOpen(false);

  return failures;
}

async function checkCoachLayoutAtSize(width, height) {
  const issues = [];
  await document.fonts.ready;
  syncLayoutMode();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    issues.push(`horizontal overflow at ${width}x${height}: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
  }
  const frame = el("comicReaderFrame");
  const talk = el("comicCoachText");
  const bubble = frame.querySelector(".comic-reader-bubble");
  const hosts = [...frame.querySelectorAll("img")].filter(img => img.checkVisibility() && img.height > 0);
  if (hosts.length !== 1 || !hosts[0].classList.contains("comic-reader-host-img")) issues.push("Duplicate or missing host " + width);
  if (parseFloat(getComputedStyle(talk).fontSize) < (width < 500 ? 21 : 26)) issues.push("Small coach text " + width);
  if (!frame.innerText.includes("Dry and calm") || bubble.clientHeight > el("comicCoachView").scrollHeight + 60 + el("comicCoachError").offsetHeight)
    issues.push("Coach style or bubble " + width);
  const btnIds = ["btnCoachGotIt", "btnCoachSimpler", "btnCoachPlay", "btnCoachFullAnswer", "btnReaderClose"];
  for (const id of btnIds) {
    const b = el(id);
    if (!b) {
      issues.push(`missing ${id} at ${width}x${height}`);
      continue;
    }
    const r = b.getBoundingClientRect();
    if (!b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) issues.push(id + " unreachable at " + width + "x" + height);
    if (r.height < 43) issues.push(`${id} height < 44px at ${width}x${height}: ${r.height}`);
    if (r.right > window.innerWidth + 2) issues.push(`${id} clipped right at ${width}x${height}`);
  }
  return issues;
}

(async () => {
  const { targetId } = await command("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await command("Target.attachToTarget", { targetId, flatten: true }));
  await command("Page.enable");
  await command("Runtime.enable");
  await command("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

  // Pre-seed legacy splitdeck.hostVoice.enabled="1" BEFORE first boot to prove it NEVER brings echo back!
  await command("Page.navigate", { url });
  await waitForApp();
  await evaluate(() => {
    localStorage.setItem("splitdeck.hostVoice.enabled", "1");
    localStorage.removeItem("splitdeck.hostVoice.myVoiceEnabled");
    localStorage.removeItem("splitdeck.voice.choice");
    localStorage.removeItem("splitdeck.voice.speed");
    localStorage.removeItem("splitdeck.coach.style");
    localStorage.removeItem("splitdeck.coach.autoSpeak");
  });
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();

  const errors = [];
  errors.push(...(await evaluate(runTests)));

  // Verify settings persistence across reload (and legacy hostVoice.enabled="1" still does NOT check hostCharacter!)
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();
  const persisted = await evaluate(() => ({
    hostCharOff: !el("hostCharacter").checked,
    speed: el("voiceSpeed").value,
    style: el("coachStyle").value,
    autoSpeak: el("chkCoachAutoSpeak").checked,
  }));
  if (!persisted.hostCharOff || Number(persisted.speed) !== 1.25 || persisted.style !== "big_brother" || persisted.autoSpeak !== false) {
    errors.push("coach settings did not persist cleanly across reload: " + JSON.stringify(persisted));
  }

  // Restore clean Auto defaults and open Coach reader for 5-size layout checks & required screenshots
  await evaluate(async () => {
    el("coachStyle").value = "auto";
    el("coachStyle").dispatchEvent(new Event("change"));
    el("voiceSpeed").value = "1.10";
    el("voiceSpeed").dispatchEvent(new Event("input"));
    if (!el("chkCoachAutoSpeak").checked) el("chkCoachAutoSpeak").click();
    stopSpeaking();
    document.querySelector('#comicGrid .comic-panel[data-seat="claude"]').click();
    await new Promise((r) => setTimeout(r, 60));
    el("btnReaderExplain").click();
    for (let i = 0; i < 60 && !el("comicCoachText"); i++) await new Promise((r) => setTimeout(r, 40));
    stopSpeaking();
  });

  const sizes = [
    [390, 660],
    [390, 844],
    [829, 1036],
    [907, 1053],
    [1280, 860],
    [1920, 1000],
  ];
  for (const [w, h] of sizes) {
    await command("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
    await new Promise((r) => setTimeout(r, 140));
    errors.push(...(await evaluate(new Function(`return (${checkCoachLayoutAtSize.toString()})(${w}, ${h})`))));
    if (w === 390 && h === 844) await captureShot("coach-reader-390x844.png");
    if (w === 829) await captureShot("coach-reader-829x1036.png");
    if (w === 907 && h === 1053) await captureShot("coach-reader-907x1053.png");
  }

  // Capture Sound panel screenshot (1280x860, scrolled neatly so Voice + Coach sections are both clear)
  await command("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await evaluate(async () => {
    el("btnReaderClose").click();
    await new Promise((r) => setTimeout(r, 60));
    setSoundOpen(true);
    await new Promise((r) => setTimeout(r, 120));
    // Scroll slightly so Coach section + Voice choice + Speed are all clearly framed
    const sec = el("coachSection");
    if (sec) sec.scrollIntoView({ block: "nearest" });
  });
  await new Promise((r) => setTimeout(r, 150));
  const soundOverflow = await evaluate(() => {
    const p = el("soundPanel");
    const btns = [el("btnTestCoachBigBrother"), el("btnTestCoachDryCalm")];
    const errs = [];
    if (p.scrollWidth > p.clientWidth + 2) errs.push("soundPanel horizontal overflow");
    for (const b of btns) {
      if (b.getBoundingClientRect().height < 43) errs.push(b.id + " < 44px");
    }
    return errs;
  });
  errors.push(...soundOverflow);
  await captureShot("coach-sound-panel.png");

  if (errors.length) throw Error(errors.join("\n"));
  chrome.kill();
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
