const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const [, , browser, profile, url, shotsDir] = process.argv;
if (!browser || !profile || !url) {
  console.error("Usage: node test_focus_view.js <browser> <profile> <url> [shotsDir]");
  process.exit(1);
}

const ALL_SIZES = [
  [390, 660],
  [390, 844],
  [829, 1036],
  [907, 1053],
  [1280, 860],
  [1920, 1000],
];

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

async function setViewport(width, height) {
  await cmd("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width < 720,
  });
  await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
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
    return { x: cx, y: cy, w: r.width, h: r.height };
  }, selector);
  assert.ok(!pt.err, `${label}: ${pt.err}`);
  await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  return pt;
}

async function captureShot(name) {
  if (!shotsDir) return;
  fs.mkdirSync(shotsDir, { recursive: true });
  const { data } = await cmd("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotsDir, name), Buffer.from(data, "base64"));
}

(async () => {
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  ({ sessionId: sid } = await cmd("Target.attachToTarget", { targetId, flatten: true }));
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await setViewport(1280, 860);
  await cmd("Page.navigate", { url });

  await waitFor(
    () => Boolean(document.querySelector('#comicGrid .comic-panel[data-seat="host"] .comic-panel-play')),
    "seeded comic view loaded"
  );

  // --- OPTIONAL: Capture all 10 required screenshots cleanly BEFORE mutating state ---
  if (shotsDir) {
    for (const [w, h] of [[829, 1036], [390, 844]]) {
      await setViewport(w, h);
      const tag = `${w}x${h}`;

      // 1. Easy read
      await evalFn(() => {
        readingController.reset();
        readingController.applyPreset("easy_read");
        const st = document.getElementById("comicStage");
        if (st) st.scrollTop = 0;
      });
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await captureShot(`reading-easy-read-${tag}.png`);

      // 2. A++
      await evalFn(() => {
        readingController.reset();
        readingController.applyPreset("big");
        const st = document.getElementById("comicStage");
        if (st) st.scrollTop = 0;
      });
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await captureShot(`reading-a-plus-plus-${tag}.png`);

      // 3. Dark paper
      await evalFn(() => {
        readingController.reset();
        readingController.applyPreset("easy_read");
        document.querySelector('[data-read-paper="dark"]').click();
        const st = document.getElementById("comicStage");
        if (st) st.scrollTop = 0;
      });
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await captureShot(`reading-dark-paper-${tag}.png`);

      // 4. A sentence lit up (Read along) on Cream paper so mint highlight pops clearly!
      await evalFn(() => {
        readingController.reset();
        readingController.applyPreset("easy_read");
      });
      await realClick('#comicGrid .comic-panel[data-seat="host"] .comic-panel-play', `Shot Host Play ${tag}`);
      await waitFor(
        () => Boolean(
          activeVoiceAudio &&
          activeVoiceAudio.buffered.length > 0 &&
          readAlongController &&
          readAlongController.getDebugState().sentenceTimings.filter(Boolean).length >= 2
        ),
        `shot read-along timings ${tag}`
      );
      await evalFn(async () => {
        activeVoiceAudio.pause();
        const seg = readAlongController.getDebugState().sentenceTimings[1];
        await new Promise((resolve) => {
          let done = false;
          const f = () => { if (!done) { done = true; resolve(); } };
          activeVoiceAudio.addEventListener("seeked", f, { once: true });
          activeVoiceAudio.currentTime = (seg.start + seg.end) / 2;
          setTimeout(f, 180);
        });
        activeVoiceAudio.dispatchEvent(new Event("timeupdate"));
        await new Promise((r) => setTimeout(r, 30));
        const lit = document.querySelectorAll("span.read-along-sent.is-spoken");
        lit.forEach((n) => n.getAnimations().forEach((a) => a.finish()));
        if (lit[0]) lit[0].scrollIntoView({ block: "center", inline: "nearest" });
      });
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await captureShot(`reading-read-along-${tag}.png`);
      await evalFn(() => stopSpeaking());

      // 5. Focus view
      await evalFn(() => {
        readingController.reset();
        readingController.applyPreset("easy_read");
        focusController.enter();
      });
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await captureShot(`reading-focus-${tag}.png`);
      await evalFn(() => focusController.leave());
    }
    await evalFn(() => readingController.reset());
  }

  // --- TEST 1: Laptop top bar has Focus button >= 44px; Phone hides it and puts Focus in More ---
  await setViewport(1280, 860);
  const topFocusRect = await realClick("#btnFocus", "Laptop top bar Focus button");
  assert.ok(topFocusRect.h >= 43.5 && topFocusRect.w >= 43.5, `Top Focus button < 44px: ${JSON.stringify(topFocusRect)}`);
  await waitFor(() => document.body.classList.contains("focus-mode"), "entered Focus from top bar");

  // --- TEST 2: Focus content, quiet background, no moving pictures, buttons >= 44px, approval line ---
  const focusCheck = await evalFn(() => {
    const layoutStyle = getComputedStyle(document.getElementById("layout"));
    const speaker = document.getElementById("focusSpeaker").textContent.trim();
    const bodyText = document.getElementById("focusBody").textContent.trim();
    const apprBtn = document.getElementById("focusApprovalBtn");
    const chatRect = document.getElementById("chatInput").getBoundingClientRect();
    const comicRect = document.getElementById("comicRoot").getBoundingClientRect();
    const btnRects = ["focusApprovalBtn", "btnFocusPlay", "btnFocusExplain", "btnFocusNext", "btnLeaveFocus"].map((id) => {
      const n = document.getElementById(id);
      const r = n.getBoundingClientRect();
      return { id, w: r.width, h: r.height, hidden: n.hidden, text: n.textContent.trim() };
    });
    return {
      bgImage: layoutStyle.backgroundImage,
      speaker,
      bodyText,
      apprText: apprBtn.textContent.trim(),
      apprHidden: apprBtn.hidden,
      chatVisible: chatRect.width > 100 && chatRect.height >= 30,
      comicHidden: comicRect.width === 0 && comicRect.height === 0,
      btnRects,
    };
  });
  assert.equal(focusCheck.bgImage, "none", "Focus background must be quiet with no shell picture");
  assert.equal(focusCheck.speaker, "Host summary", "Focus must default to Host summary when present");
  assert.ok(focusCheck.bodyText.includes("All three agree version 0.4"), "Host summary text shown in Focus");
  assert.equal(focusCheck.apprHidden, false, "Approval line must be visible in Focus");
  assert.equal(focusCheck.apprText, "1 thing needs your OK", "Approval line exact wording");
  assert.equal(focusCheck.chatVisible, true, "Message box must stay visible in Focus");
  assert.equal(focusCheck.comicHidden, true, "Comic grid must be hidden in Focus");
  for (const b of focusCheck.btnRects) {
    assert.ok(!b.hidden && b.h >= 43.5 && b.w >= 43.5, `Focus button ${b.id} must be visible and >= 44px: ${JSON.stringify(b)}`);
  }

  // --- TEST 3: Ordinary sounds OFF in Focus, approve & error stay ON ---
  const soundRes = await evalFn(() => {
    SplitDeckSounds.setEnabled(true);
    SplitDeckSounds.setVolume(0.4);
    return {
      isFocusMode: SplitDeckSounds.isFocusMode(),
      sent: SplitDeckSounds.play("sent"),
      claude: SplitDeckSounds.play("reply_claude"),
      gemini: SplitDeckSounds.play("reply_gemini"),
      gpt: SplitDeckSounds.play("reply_gpt"),
      allDone: SplitDeckSounds.play("all_done"),
      approve: SplitDeckSounds.play("approve"),
      error: SplitDeckSounds.play("error"),
    };
  });
  assert.equal(soundRes.isFocusMode, true);
  assert.equal(soundRes.sent, false, "sent must be muted in Focus");
  assert.equal(soundRes.claude, false, "reply_claude must be muted in Focus");
  assert.equal(soundRes.gemini, false, "reply_gemini must be muted in Focus");
  assert.equal(soundRes.gpt, false, "reply_gpt must be muted in Focus");
  assert.equal(soundRes.allDone, false, "all_done must be muted in Focus");
  assert.equal(soundRes.approve, true, "Needs your OK (approve) must stay ON in Focus");
  assert.equal(soundRes.error, true, "Problem (error) must stay ON in Focus");

  // --- TEST 4: Next cycles cleanly through answers ---
  await realClick("#btnFocusNext", "Focus Next button");
  const afterNext1 = await evalFn(() => document.getElementById("focusSpeaker").textContent.trim());
  assert.notEqual(afterNext1, "Host summary", `Next should move to next answer, still got ${afterNext1}`);

  // --- TEST 5: Tapping approval line leaves Focus and shows the approval ---
  await realClick("#focusApprovalBtn", "1 thing needs your OK line");
  await waitFor(() => !document.body.classList.contains("focus-mode"), "approval line leaves Focus");
  const approvalVisible = await evalFn(() => {
    const btn = document.querySelector("#comicNowBar [data-comic-approve]");
    if (!btn) return false;
    const r = btn.getBoundingClientRect();
    return r.width > 40 && r.height >= 43.5;
  });
  assert.equal(approvalVisible, true, "Leaving Focus via approval line must show the approval button");

  // --- TEST 6: Phone viewport hides top Focus button; More -> Focus enters Focus ---
  await setViewport(390, 844);
  const phoneTopHidden = await evalFn(() => getComputedStyle(document.getElementById("btnFocus")).display === "none");
  assert.equal(phoneTopHidden, true, "Top bar Focus button must be hidden on phone");
  await realClick("#btnComicMore", "Phone More button");
  await waitFor(() => document.getElementById("comicMorePanel").classList.contains("open"), "More panel open on phone");
  await realClick("#comicMoreFocus", "Phone More -> Focus");
  await waitFor(() => document.body.classList.contains("focus-mode"), "entered Focus from More on phone");

  // --- TEST 7: All 6 screen sizes in Focus with A++ + Most + More + Wide + Dark: zero horizontal overflow, all buttons reachable ---
  await evalFn(() => {
    readingController.applyPreset("big");
    document.querySelector('[data-read-leading="most"]').click();
    document.querySelector('[data-read-tracking="more"]').click();
    document.querySelector('[data-read-measure="wide"]').click();
    document.querySelector('[data-read-paper="dark"]').click();
  });
  for (const [w, h] of ALL_SIZES) {
    await setViewport(w, h);
    const geom = await evalFn(() => {
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const buttons = ["focusApprovalBtn", "btnFocusPlay", "btnFocusExplain", "btnFocusNext", "btnLeaveFocus"].map((id) => {
        const el = document.getElementById(id);
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          id,
          w: r.width,
          h: r.height,
          ok: Boolean(top && (top === el || el.contains(top))),
        };
      });
      const chat = document.getElementById("chatInput").getBoundingClientRect();
      return { overflow, buttons, chatOk: chat.width > 120 && chat.height >= 30 && chat.bottom <= window.innerHeight + 1 };
    });
    assert.equal(geom.overflow, false, `Horizontal overflow in Focus at ${w}x${h}`);
    assert.equal(geom.chatOk, true, `Message box clipped in Focus at ${w}x${h}`);
    for (const b of geom.buttons) {
      assert.ok(b.ok && b.h >= 43.5 && b.w >= 43.5, `Focus button ${b.id} unreachable or < 44px at ${w}x${h}: ${JSON.stringify(b)}`);
    }
  }
  await evalFn(() => readingController.reset());
  await setViewport(907, 1053);

  // --- TEST 8: Problems and NOT SAFE always show in full ---
  const notSafeFullText = "NOT SAFE: Found an unreviewed secret change in config.py and two failing checks that must be fixed in full before merge.";
  await evalFn((txt) => {
    currentState.gate = { verdict: "NOT SAFE", summary: txt, reviews: [] };
    currentState.messages.push({
      id: 9991,
      sender: "claude",
      kind: "error",
      content: txt,
    });
    focusController.render({ resetToNewest: true });
  }, notSafeFullText);
  const nsCheck = await evalFn(() => ({
    badge: document.getElementById("focusWarningBadge").textContent.trim(),
    body: document.getElementById("focusBody").textContent.trim(),
    banner: document.getElementById("focusAlertBanner").textContent.trim(),
  }));
  assert.ok(
    nsCheck.body.includes(notSafeFullText) || nsCheck.banner.includes(notSafeFullText),
    `NOT SAFE problem text must appear in full: ${JSON.stringify(nsCheck)}`
  );

  // --- TEST 9: New answer arrives live while in Focus -> updates automatically ---
  await evalFn(() => {
    const inp = document.getElementById("chatInput");
    inp.value = "Quick check inside Focus";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await realClick("#btnSend", "Send message from Focus");
  await waitFor(
    () => document.getElementById("focusBody").textContent.includes("Fresh GPT answer arrived live inside Focus view."),
    "new answer arrived live in Focus"
  );

  // --- TEST 10: Esc leaves Focus ---
  await cmd("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await cmd("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor(() => !document.body.classList.contains("focus-mode"), "Esc leaves Focus");

  // --- TEST 11: After a restart / page reload, Focus is ALWAYS OFF ---
  await realClick("#btnFocus", "Re-enter Focus before reload");
  await waitFor(() => document.body.classList.contains("focus-mode"), "Focus active before reload");
  await cmd("Page.reload");
  await waitFor(() => Boolean(typeof focusController !== "undefined" && focusController), "reloaded after Focus");
  const focusAfterReload = await evalFn(() => ({
    bodyClass: document.body.classList.contains("focus-mode"),
    ctrlActive: focusController.isActive(),
    soundFocus: SplitDeckSounds.isFocusMode(),
  }));
  assert.equal(focusAfterReload.bodyClass, false, "Focus must be OFF after reload");
  assert.equal(focusAfterReload.ctrlActive, false, "Focus controller must be OFF after reload");
  assert.equal(focusAfterReload.soundFocus, false, "Sound focus mode must be OFF after reload");

  console.log("ALL_FOCUS_VIEW_CHECKS_PASSED");
  chrome.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
