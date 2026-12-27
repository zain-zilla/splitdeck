const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");

const RA = require(path.join(__dirname, "..", "static", "read-along.js"));

// 1. Pure JS unit tests for sentenceEnds, splitSentences, and short-version / cutoff mapping
(function testPureReadAlongLogic() {
  const sample = "Version 0.4 costs $29.90 in app.js today. Check e.g. item 1. still same sentence! Final one?";
  const sents = RA.splitSentences(sample);
  assert.equal(sents.length, 3, `Expected 3 sentences, got ${JSON.stringify(sents)}`);
  assert.equal(sents[0].text, "Version 0.4 costs $29.90 in app.js today.");
  assert.equal(sents[1].text, "Check e.g. item 1. still same sentence!");
  assert.equal(sents[2].text, "Final one?");

  // Short version / 900-char cutoff: only sentences really on screen map; unknown/cutoff map to null!
  const domGroups = [
    { idx: 0, text: "Version 0.4 costs $29.90 in app.js today.", spans: [{}] },
    { idx: 1, text: "Second sentence confirms the backup finished safely.", spans: [{}] },
  ];
  const spokenShort = RA.splitSentences(
    "Version 0.4 costs $29.90 in app.js today. Completely invented summary line. The rest is on screen."
  );
  const mapped = RA.mapSpokenToDom(spokenShort, domGroups);
  assert.equal(mapped[0], domGroups[0], "Matching sentence must map");
  assert.equal(mapped[1], null, "Unmatched sentence must light NOTHING (never wrong sentence)");
  assert.equal(mapped[2], null, "'The rest is on screen.' must light NOTHING");
})();

const [, , browser, profile, url] = process.argv;
if (!browser || !profile || !url) {
  console.log("Pure read-along unit checks passed.");
  process.exit(0);
}

const chrome = spawn(
  browser,
  [
    "--headless=new",
    "--mute-audio",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=900,1000",
    "--user-data-dir=" + profile,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
);

const pending = new Map();
let sid = undefined;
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
  const expr = arg === undefined
    ? `(${fn.toString()})()`
    : `(${fn.toString()})(${JSON.stringify(arg)})`;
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

async function waitFor(predicate, label, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await evalFn(predicate);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function realClick(selector, label) {
  const pt = await evalFn((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { err: `Missing ${sel}` };
    el.scrollIntoView({ block: "center", inline: "center" });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { err: `Hidden ${sel}` };
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const top = document.elementFromPoint(cx, cy);
    if (!top || (top !== el && !el.contains(top))) {
      return { err: `${sel} covered by ${top ? top.outerHTML.slice(0, 120) : "null"}` };
    }
    return { x: cx, y: cy };
  }, selector);
  assert.ok(!pt.err, `${label}: ${pt.err}`);
  await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
}

(async () => {
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  ({ sessionId: sid } = await cmd("Target.attachToTarget", { targetId, flatten: true }));
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await cmd("Emulation.setDeviceMetricsOverride", { width: 907, height: 1053, deviceScaleFactor: 1, mobile: false });
  await cmd("Page.navigate", { url });

  await waitFor(() => Boolean(document.querySelector('#comicGrid .comic-panel[data-seat="host"] .comic-panel-play')), "comic panels loaded");

  // --- TEST 1: Play Host bubble at speed 1.0 -> exact sentence highlights + visible mint styling ---
  await realClick('#comicGrid .comic-panel[data-seat="host"] .comic-panel-play', "Host Play button");
  await waitFor(
    () => Boolean(
      activeVoiceAudio &&
      activeVoiceAudio.currentTime > 0 &&
      activeVoiceAudio.buffered.length > 0 &&
      activeVoiceAudio.buffered.end(0) >= 2.0 &&
      readAlongController &&
      readAlongController.getDebugState().sentenceTimings.filter(Boolean).length === 3
    ),
    "all 3 host sentence timings & audio playing"
  );

  const speed10 = await evalFn(async () => {
    const hostSay = document.querySelector('#comicGrid .comic-panel[data-seat="host"] .comic-say');
    const spans = [...hostSay.querySelectorAll("span.read-along-sent")];
    window.__hostFirstSpanRef = spans[0];
    const audio = activeVoiceAudio;
    if (!audio) throw new Error("activeVoiceAudio null before seek; note=" + (el("voiceNote")?.textContent || ""));
    audio.pause();
    const dbg = readAlongController.getDebugState();
    const timings = dbg.sentenceTimings;
    const seen = [];
    const seekTo = (t) => new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      audio.addEventListener("seeked", finish, { once: true });
      audio.currentTime = t;
      setTimeout(finish, 180);
    });
    for (let i = 0; i < timings.length; i++) {
      const seg = timings[i];
      if (!seg) continue;
      await seekTo((seg.start + seg.end) / 2);
      audio.dispatchEvent(new Event("timeupdate"));
      await new Promise((r) => setTimeout(r, 30));
      const lit = [...hostSay.querySelectorAll("span.read-along-sent.is-spoken")];
      lit.forEach((node) => node.getAnimations().forEach((a) => a.finish()));
      const cs = lit[0] ? getComputedStyle(lit[0]) : null;
      seen.push({
        idx: i,
        t: audio.currentTime,
        paused: audio.paused,
        readyState: audio.readyState,
        dbgNow: readAlongController.getDebugState(),
        allLit: document.querySelectorAll(".is-spoken").length,
        seg,
        litCount: lit.length,
        litText: lit.map((s) => s.textContent).join(" "),
        bg: cs ? cs.backgroundColor : "",
        hlVar: cs ? cs.getPropertyValue("--read-hl-bg").trim() : "",
        weight: cs ? parseInt(cs.fontWeight, 10) : 0,
      });
    }
    return { spanCount: spans.length, texts: spans.map((s) => s.textContent), dbg, seen, readState: readingController?.getState() };
  });

  assert.equal(speed10.spanCount, 3, `Expected 3 wrapped sentences in Host bubble, got ${JSON.stringify(speed10.texts)}`);
  assert.ok(speed10.texts[0].includes("0.4") && speed10.texts[0].includes("$29.90") && speed10.texts[0].includes("app.js"), "0.4 / $29.90 / app.js stay inside one sentence");
  for (let i = 0; i < 3; i++) {
    assert.equal(speed10.seen[i].litCount, 1, `Sentence ${i} should be the single lit span: ${JSON.stringify(speed10)}`);
    assert.equal(speed10.seen[i].litText, speed10.texts[i], `Sentence ${i} text mismatch`);
    assert.ok(speed10.seen[i].bg && speed10.seen[i].bg !== "rgba(0, 0, 0, 0)", `Expected visible mint highlight bg at idx=${i}, got ${JSON.stringify(speed10.seen[i])}`);
    assert.ok(speed10.seen[i].weight >= 700, `Expected bold >= 700, got ${speed10.seen[i].weight}`);
  }

  // --- TEST 2: Stop clears highlight at once ---
  await evalFn(() => stopSpeaking());
  const afterStop = await evalFn(() => document.querySelectorAll("span.read-along-sent.is-spoken").length);
  assert.equal(afterStop, 0, "Stop must clear highlight immediately");

  // --- TEST 3: Replay at speed 1.3 -> cached (0 new ElevenLabs calls!), spans NOT rebuilt, right sentence lights up ---
  const elCountBeforeReplay = await evalFn(async () => (await (await fetch("/api/test/el-calls")).json()).count);
  assert.equal(elCountBeforeReplay, 1, "First play must make exactly 1 ElevenLabs call");

  await evalFn(() => {
    voiceSpeed = 1.3;
  });
  await realClick('#comicGrid .comic-panel[data-seat="host"] .comic-panel-play', "Host Play replay at 1.3x");
  await waitFor(
    () => Boolean(
      activeVoiceAudio &&
      activeVoiceAudio.currentTime > 0 &&
      activeVoiceAudio.buffered.length > 0 &&
      activeVoiceAudio.buffered.end(0) >= 2.0 &&
      readAlongController.getDebugState().sentenceTimings.filter(Boolean).length === 3
    ),
    "replay timings"
  );

  const replayCheck = await evalFn(async () => {
    const hostSay = document.querySelector('#comicGrid .comic-panel[data-seat="host"] .comic-say');
    const spans = [...hostSay.querySelectorAll("span.read-along-sent")];
    const sameSpanIdentity = spans[0] === window.__hostFirstSpanRef;
    const audio = activeVoiceAudio;
    const playbackRate = audio.playbackRate;
    audio.pause();
    const timings = readAlongController.getDebugState().sentenceTimings;
    // Check middle sentence at 1.3x
    const seg1 = timings[1];
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      audio.addEventListener("seeked", finish, { once: true });
      audio.currentTime = (seg1.start + seg1.end) / 2;
      setTimeout(finish, 180);
    });
    audio.dispatchEvent(new Event("timeupdate"));
    await new Promise((r) => setTimeout(r, 25));
    const litText = [...hostSay.querySelectorAll("span.read-along-sent.is-spoken")].map((s) => s.textContent).join(" ");
    stopSpeaking();
    const calls = (await (await fetch("/api/test/el-calls")).json()).count;
    return { sameSpanIdentity, playbackRate, litText, expected1: spans[1].textContent, calls };
  });
  assert.equal(replayCheck.sameSpanIdentity, true, "Replay must NOT rebuild sentence spans");
  assert.ok(Math.abs(replayCheck.playbackRate - 1.3) < 0.01, `Expected 1.3x playbackRate, got ${replayCheck.playbackRate}`);
  assert.equal(replayCheck.litText, replayCheck.expected1, "Right sentence must light up at 1.3x");
  assert.equal(replayCheck.calls, 1, "Replay must hit cache with 0 new ElevenLabs calls");

  // --- TEST 4: Text with HTML (<script>, <img>) stays literal text, zero XSS, highlights cleanly ---
  await realClick('#comicGrid .comic-panel[data-seat="gemini"] .comic-panel-play', "Gemini Play button with HTML text");
  await waitFor(
    () => Boolean(
      activeVoiceAudio &&
      activeVoiceAudio.currentTime > 0 &&
      activeVoiceAudio.buffered.length > 0 &&
      activeVoiceAudio.buffered.end(0) >= 1.5 &&
      readAlongController.getDebugState().sentenceTimings.filter(Boolean).length >= 1
    ),
    "gemini timings"
  );
  const xssCheck = await evalFn(async () => {
    const say = document.querySelector('#comicGrid .comic-panel[data-seat="gemini"] .comic-say');
    const audio = activeVoiceAudio;
    audio.pause();
    const seg0 = readAlongController.getDebugState().sentenceTimings[0];
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      audio.addEventListener("seeked", finish, { once: true });
      audio.currentTime = (seg0.start + seg0.end) / 2;
      setTimeout(finish, 180);
    });
    audio.dispatchEvent(new Event("timeupdate"));
    await new Promise((r) => setTimeout(r, 25));
    const res = {
      xssVar: window.__raXss ?? null,
      scriptsInside: say.querySelectorAll("script").length,
      imgsInside: say.querySelectorAll("img").length,
      text: say.textContent,
      litText: [...say.querySelectorAll("span.read-along-sent.is-spoken")].map((s) => s.textContent).join(" "),
    };
    stopSpeaking();
    return res;
  });
  assert.equal(xssCheck.xssVar, null, "HTML in text must never execute");
  assert.equal(xssCheck.scriptsInside, 0, "No <script> element allowed inside say");
  assert.equal(xssCheck.imgsInside, 0, "No <img> element allowed inside say");
  assert.ok(xssCheck.text.includes("<script>"), "Literal <script> tag must stay visible as text");
  assert.ok(xssCheck.litText.includes("Literal script tag stays plain text."), `Expected first HTML-text sentence lit, got ${xssCheck.litText}`);

  // --- TEST 5: Calm mode has no transition fade ---
  const calmDur = await evalFn(() => {
    document.body.classList.add("calm");
    const sp = document.querySelector('#comicGrid .comic-panel[data-seat="host"] span.read-along-sent');
    const dur = getComputedStyle(sp).transitionDuration;
    document.body.classList.remove("calm");
    return dur;
  });
  assert.equal(calmDur, "0s", `Calm mode must have 0s transition, got ${calmDur}`);

  // --- TEST 6: No-alignment fallback (raw audio/mpeg) still highlights by character share ---
  const noAlignRes = await evalFn(async () => {
    const box = document.createElement("div");
    box.id = "tmpNoAlignBox";
    box.textContent = "NO_ALIGN_TEST first sentence. Second half sentence here.";
    document.body.appendChild(box);
    await speakText(box.textContent, { manual: true, targetEl: box });
    await new Promise((r) => setTimeout(r, 120));
    activeVoiceAudio.pause();
    const dur = Number.isFinite(activeVoiceAudio.duration) && activeVoiceAudio.duration > 0 ? activeVoiceAudio.duration : 2.0;
    const idxEarly = readAlongController.pickSentenceAtTime(0.1 * dur, dur);
    const idxLate = readAlongController.pickSentenceAtTime(0.8 * dur, dur);
    stopSpeaking();
    box.remove();
    return { hasTimings: readAlongController.getDebugState().hasTimings, idxEarly, idxLate };
  });
  assert.equal(noAlignRes.idxEarly, 0, "No-alignment fallback should pick sentence 0 early");
  assert.equal(noAlignRes.idxLate, 1, "No-alignment fallback should pick sentence 1 late");

  // --- TEST 7: Free Windows voice fallback (speechSynthesis boundary + estimate) ---
  const freeVoiceRes = await evalFn(() => {
    const box = document.createElement("div");
    box.textContent = "First free sentence. Second free sentence.";
    document.body.appendChild(box);
    const ctrl = SplitDeckReadAlong.createReadAlongController({ isEnabled: () => true, isCalm: () => true });
    ctrl.start({ container: box, spoken: box.textContent });
    const fakeUtt = {};
    ctrl.attachUtterance(fakeUtt, 1.0);
    fakeUtt.onstart();
    const afterStart = [...box.querySelectorAll(".is-spoken")].map((s) => s.textContent).join("");
    fakeUtt.onboundary({ charIndex: 24 });
    const afterBoundary = [...box.querySelectorAll(".is-spoken")].map((s) => s.textContent).join("");
    ctrl.stop();
    const afterStop2 = box.querySelectorAll(".is-spoken").length;
    box.remove();
    return { afterStart, afterBoundary, afterStop2 };
  });
  assert.equal(freeVoiceRes.afterStart, "First free sentence.");
  assert.equal(freeVoiceRes.afterBoundary, "Second free sentence.");
  assert.equal(freeVoiceRes.afterStop2, 0);

  // A silent gap holds the last highlight. Unmatched speech clears it.
  const pauseFrames = await evalFn(async () => {
    const box = document.querySelector('#comicGrid [data-seat="host"] .comic-say');
    const spoken = "First line. Second line. Offscreen words. Last line.";
    box.textContent = "First line. Second line. Last line.";
    const ctrl = SplitDeckReadAlong.createReadAlongController({ isEnabled: () => true });
    ctrl.start({ container: box, spoken });
    const starts = [...spoken].map((_, i) => i * 0.04 + (i >= spoken.indexOf("Second") ? 0.6 : 0));
    ctrl.pushAlignment({ characters: [...spoken], character_start_times_seconds: starts,
      character_end_times_seconds: starts.map(t => t + 0.04) });
    const audio = Object.assign(new EventTarget(), { duration: 3, currentTime: 0 });
    ctrl.attachAudio(audio);
    const frames = [];
    for (const time of [0.2, 0.55, 0.8, 1.05, 1.1, 1.8, 2.4, 3]) {
      audio.currentTime = time;
      audio.dispatchEvent(new Event("timeupdate"));
      await new Promise(requestAnimationFrame);
      await Promise.all(box.getAnimations({ subtree: true }).map(a => a.finished));
      frames.push([...box.querySelectorAll("span.read-along-sent")].filter(n =>
        n.getBoundingClientRect().width && getComputedStyle(n).backgroundColor !== "rgba(0, 0, 0, 0)"
      ).map(n => n.innerText).join(""));
    }
    ctrl.stop();
    return frames;
  });
  assert.deepEqual(pauseFrames, ["First line.", "First line.", "First line.", "First line.",
    "Second line.", "", "Last line.", ""]);

  // --- TEST 8: Reader auto-scroll respects 5-second manual scroll ---
  await realClick('#comicGrid .comic-panel[data-seat="gpt"] [data-read-all="gpt"]', "Open GPT Read all");
  await waitFor(() => document.getElementById("comicReader").classList.contains("open"), "reader open");
  const scrollRes = await evalFn(async () => {
    const body = document.getElementById("comicReaderBody");
    body.style.maxHeight = "180px";
    body.style.overflowY = "auto";
    // Start read along on reader body
    readAlongController.start({ container: body, spoken: body.textContent });
    // Simulate manual user scroll to top (wheel event marks lastUserScrollAt = now)
    body.scrollTop = 0;
    body.dispatchEvent(new WheelEvent("wheel", { deltaY: 10 }));
    // Highlight last sentence right away -> MUST NOT scroll because user just scrolled (< 5s)!
    const count = readAlongController.getDebugState().spokenCount;
    readAlongController.highlightSpokenIndex(count - 1);
    await new Promise((r) => setTimeout(r, 80));
    const scrollAfterManual = body.scrollTop;
    readAlongController.stop();
    return { count, scrollAfterManual };
  });
  assert.ok(scrollRes.count >= 20, "Long GPT answer should have 20+ sentences");
  assert.equal(scrollRes.scrollAfterManual, 0, "Reader must NOT auto-scroll within 5s of manual user scroll");
  await realClick("#btnReaderClose", "Close reader");

  // --- TEST 9: Read along switch in Reading panel turns highlight off & persists across reload ---
  await realClick("#btnComicMore", "Open More menu");
  await waitFor(() => document.getElementById("comicMorePanel").classList.contains("open"), "More menu open");
  await realClick("#comicMoreSettings", "Open Settings");
  await waitFor(() => document.body.classList.contains("settings-open"), "Settings open");
  await realClick('[data-settings-section="read"]', "Open Reading");
  await waitFor(() => document.getElementById("settingsReadingPreview")?.checkVisibility(), "Reading open");
  await realClick('[data-mirror-for="chkReadAlong"]', "Toggle Read along OFF");
  const offChecked = await evalFn(() => document.getElementById("chkReadAlong").checked);
  assert.equal(offChecked, false, "Read along switch should be OFF");

  await cmd("Page.reload");
  await waitFor(
    () => Boolean(typeof readingController !== "undefined" && readingController && document.body.dataset.readAlong !== undefined),
    "reloaded and reading controller booted"
  );
  const persistedOff = await evalFn(() => document.getElementById("chkReadAlong").checked);
  assert.equal(persistedOff, false, "Read along OFF must persist after reload");

  console.log("ALL_READ_ALONG_BROWSER_CHECKS_PASSED");
  chrome.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
