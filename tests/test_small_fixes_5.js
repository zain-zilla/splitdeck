const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const [, , browser, profile, url] = process.argv;
if (!browser || !profile || !url) {
  console.error("Usage: node test_small_fixes_5.js <browser> <profile> <url>");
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

async function waitFor(predicate, label, timeoutMs = 10000) {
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
  await cmd("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

  // --- POINT 7a: Seed old splitdeck.reading.v1 = "cream", navigate fresh -> MUST start Dark with NO cream flash! ---
  await cmd("Page.navigate", { url });
  await waitFor(() => Boolean(document.getElementById("comicGrid")), "initial load");
  await evalFn(() => {
    localStorage.setItem("splitdeck.reading.v1", JSON.stringify({ paper: "cream", font: "atkinson" }));
    localStorage.removeItem("splitdeck.reading.v2");
  });
  await cmd("Page.reload", { ignoreCache: true });
  await waitFor(
    () => Boolean(document.querySelector('#comicGrid .comic-panel[data-seat="host"] .comic-panel-play')),
    "reloaded with v1 cream ignored"
  );

  const darkStart = await evalFn(() => {
    const paper = document.body.dataset.paper;
    const bubblePaper = getComputedStyle(document.body).getPropertyValue("--comic-paper").trim();
    const savedV2 = JSON.parse(localStorage.getItem("splitdeck.reading.v2") || "null");
    const font = document.body.style.getPropertyValue("--read-font");
    const scale = document.body.style.getPropertyValue("--read-scale");
    const leading = document.body.style.getPropertyValue("--read-leading");
    const tracking = document.body.style.getPropertyValue("--read-tracking");
    const measure = document.body.style.getPropertyValue("--read-measure");
    const htmlPaperAttr = document.body.getAttribute("data-paper");
    return { paper, htmlPaperAttr, bubblePaper, savedV2, font, scale, leading, tracking, measure };
  });
  assert.equal(darkStart.paper, "dark", "Start paper must be dark even when v1 had cream");
  assert.equal(darkStart.bubblePaper, "#141918", "Dark paper color must be #141918");
  assert.equal(darkStart.savedV2.paper, "dark", "v2 storage must save dark");
  assert.ok(darkStart.font.includes("Atkinson"), "Start font stays Atkinson");
  assert.equal(darkStart.scale, "1", "Start text size stays A (100%)");
  assert.equal(darkStart.leading, "1.45", "Start line space stays 1.45");
  assert.equal(darkStart.tracking, "0.01em", "Start letter space stays 0.01em");
  assert.equal(darkStart.measure, "60ch", "Start line width stays 60ch");

  // Also test Cream + Reset goes back to Dark (not cream!)
  await evalFn(() => {
    setReadingOpen(true);
  });
  await waitFor(() => document.getElementById("readingPanel").classList.contains("open"), "reading panel open");
  await realClick('[data-read-paper="cream"]', "Select Cream paper");
  assert.equal(await evalFn(() => document.body.dataset.paper), "cream", "Cream still works as a choice");
  await realClick("#btnReadingReset", "Reset reading settings");
  assert.equal(await evalFn(() => document.body.dataset.paper), "dark", "Reset must go back to dark");
  await realClick("#btnCloseReading", "Close reading panel");

  // --- POINT 1 & POINT 4 (updated by small fixes 6): Focus shows formatted markdown + counts ONLY approvals in OK line, questions in quiet line! ---
  await realClick("#btnFocus", "Open Focus from top bar");
  await waitFor(() => document.body.classList.contains("focus-mode"), "Focus open");

  const pt1And4 = await evalFn(() => {
    const body = document.getElementById("focusBody");
    const apprText = document.getElementById("focusApprovalBtn").textContent.trim();
    const apprHidden = document.getElementById("focusApprovalBtn").hidden;
    const qWrapHidden = document.getElementById("questionsWrap").hidden;
    const qLineText = document.getElementById("questionsLineText").textContent.trim();
    const strongTexts = [...body.querySelectorAll("strong")].map((s) => s.textContent);
    const pCount = body.querySelectorAll("p").length;
    const olItems = [...body.querySelectorAll("ol li")].map((li) => li.textContent.trim());
    return {
      text: body.textContent,
      hasRawStars: body.textContent.includes("**"),
      strongTexts,
      pCount,
      olItems,
      apprText,
      apprHidden,
      qWrapHidden,
      qLineText,
    };
  });
  assert.equal(pt1And4.hasRawStars, false, `Focus must not show raw ** stars: ${pt1And4.text}`);
  assert.ok(pt1And4.strongTexts.some((s) => s.includes("Why this works:")), `Expected bold 'Why this works:', got ${JSON.stringify(pt1And4.strongTexts)}`);
  assert.ok(pt1And4.pCount >= 2, `Expected >= 2 paragraphs in Focus, got ${pt1And4.pCount}`);
  assert.deepEqual(pt1And4.olItems, ["Open app.js.", "Change one line.", "Run the tests."], "Expected numbered list rendered as <ol><li>");
  assert.equal(pt1And4.apprHidden, false, "Approval line must show");
  assert.equal(pt1And4.apprText, "1 thing needs your OK", "Focus OK line counts only approvals");
  assert.equal(pt1And4.qWrapHidden, false, "Quiet questions line must show in Focus");
  assert.equal(pt1And4.qLineText, "1 question for you", "1 unresolved missing fact shows in quiet line");

  // --- POINT 5a: Clicking "1 thing needs your OK" leaves Focus and puts keyboard focus on Approve! ---
  await realClick("#focusApprovalBtn", "Click 1 thing needs your OK (Comic view)");
  await waitFor(() => !document.body.classList.contains("focus-mode"), "left Focus");
  await new Promise((r) => setTimeout(r, 80));
  const focusAfterApprComic = await evalFn(() => ({
    tag: document.activeElement?.tagName,
    text: document.activeElement?.textContent?.trim(),
    hasApproveAttr: document.activeElement?.hasAttribute("data-comic-approve"),
  }));
  assert.equal(focusAfterApprComic.hasApproveAttr, true, `Expected focus on Comic Approve button, got ${JSON.stringify(focusAfterApprComic)}`);

  // --- With ONLY a missing fact (0 approvals, 1 resolved:0 + 1 resolved:1), Focus hides approval line and shows quiet questions line! ---
  await evalFn(() => {
    window.__savedApprovals = currentState.approvals.slice();
    currentState.approvals = [];
    currentState.missing_cards = [
      { id: 501, raised_by: "Claude", question: "Which port?", resolved: 0 },
      { id: 502, raised_by: "GPT", question: "Already answered", resolved: 1 },
    ];
    renderState();
    focusController.enter();
  });
  await waitFor(() => document.body.classList.contains("focus-mode"), "Focus open with missing fact only");
  const missingOnlyLine = await evalFn(() => ({
    apprHidden: document.getElementById("focusApprovalBtn").hidden,
    qHidden: document.getElementById("questionsWrap").hidden,
    qText: document.getElementById("questionsLineText").textContent.trim(),
    drawerHidden: document.getElementById("questionsDrawer").hidden,
  }));
  assert.equal(missingOnlyLine.apprHidden, true, "Focus OK line must stay hidden when 0 approvals wait");
  assert.equal(missingOnlyLine.qHidden, false, "Quiet questions line must show in Focus");
  assert.equal(missingOnlyLine.qText, "1 question for you", "1 unresolved question shows in quiet line");
  assert.equal(missingOnlyLine.drawerHidden, true, "Questions drawer starts closed");

  await realClick("#questionsToggle", "Open quiet questions line in Focus");
  await waitFor(() => !document.getElementById("questionsDrawer").hidden, "questions drawer open in Focus");
  await realClick("#questionsToggle", "Close quiet questions line in Focus");
  await evalFn(() => focusController.leave());
  await waitFor(() => !document.body.classList.contains("focus-mode"), "left Focus");

  // Restore original approval for contrast + List checks
  await evalFn(() => {
    currentState.approvals = window.__savedApprovals;
    renderState();
  });

  // --- POINT 2: Read along lights up heading without period, numbered list with periods, AND bullet list without periods! ---
  await realClick('#comicGrid .comic-panel[data-seat="claude"] [data-read-all="claude"]', "Open Claude Read all");
  await waitFor(() => document.getElementById("comicReader").classList.contains("open"), "reader open for Claude");
  await realClick("#btnReaderPlay", "Play Claude in Read all");
  await waitFor(
    () => Boolean(
      activeVoiceAudio &&
      activeVoiceAudio.currentTime > 0 &&
      activeVoiceAudio.buffered.length > 0 &&
      readAlongController &&
      readAlongController.getDebugState().hasTimings
    ),
    "Claude reader timings ready"
  );

  const pt2Res = await evalFn(async () => {
    const body = document.getElementById("comicReaderBody");
    const audio = activeVoiceAudio;
    audio.pause();
    const dbg = readAlongController.getDebugState();
    const timings = dbg.sentenceTimings;
    const seekTo = (t) => new Promise((resolve) => {
      let done = false;
      const f = () => { if (!done) { done = true; resolve(); } };
      audio.addEventListener("seeked", f, { once: true });
      audio.currentTime = t;
      setTimeout(f, 180);
    });
    const litItems = [];
    for (let i = 0; i < timings.length; i++) {
      const seg = timings[i];
      if (!seg) continue;
      await seekTo((seg.start + seg.end) / 2);
      audio.dispatchEvent(new Event("timeupdate"));
      await new Promise((r) => setTimeout(r, 25));
      const lit = [...body.querySelectorAll("span.read-along-sent.is-spoken")];
      lit.forEach((n) => n.getAnimations().forEach((a) => a.finish()));
      const parentTag = lit[0]?.closest("h1,h2,h3,p,li")?.tagName || "";
      litItems.push({
        idx: i,
        parentTag,
        text: lit.map((s) => s.textContent).join("").trim(),
        bg: lit[0] ? getComputedStyle(lit[0]).backgroundColor : "",
      });
    }
    // Also verify dark-paper contrast on ALL elements inside Read all + Coach + Do this now + Focus!
    const parseRgba = (s) => {
      const m = String(s).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
      return m ? [+m[1], +m[2], +m[3], m[4] == null ? 1 : +m[4]] : [0, 0, 0, 1];
    };
    const composite = (fg, bg) => [
      fg[0] * fg[3] + bg[0] * (1 - fg[3]),
      fg[1] * fg[3] + bg[1] * (1 - fg[3]),
      fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      1,
    ];
    const lum = ([r, g, b]) => {
      const lin = [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const contrast = (fgRgb, bgRgb) => {
      const l1 = lum(fgRgb);
      const l2 = lum(bgRgb);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const darkBg = parseRgba(getComputedStyle(document.querySelector(".comic-reader-bubble")).backgroundColor);
    const strongEl = body.querySelector("strong");
    const codeEl = body.querySelector(".md-inline-code");
    const preEl = body.querySelector(".md-pre");
    const thEl = body.querySelector(".md-table th");
    const tdEl = body.querySelector(".md-table td");
    const litEl = body.querySelector("span.read-along-sent.is-spoken");
    // Add temporary link inside reader body to verify link contrast >= 7:1 on dark paper
    const tmpA = document.createElement("a");
    tmpA.href = "#check";
    tmpA.textContent = "Check link";
    body.appendChild(tmpA);
    const ratios = {
      bold: contrast(parseRgba(getComputedStyle(strongEl).color), darkBg),
      link: contrast(parseRgba(getComputedStyle(tmpA).color), darkBg),
      inlineCode: contrast(parseRgba(getComputedStyle(codeEl).color), parseRgba(getComputedStyle(codeEl).backgroundColor)),
      codeBlock: contrast(parseRgba(getComputedStyle(preEl).color), parseRgba(getComputedStyle(preEl).backgroundColor)),
      tableHead: contrast(parseRgba(getComputedStyle(thEl).color), parseRgba(getComputedStyle(thEl).backgroundColor)),
      tableCell: contrast(parseRgba(getComputedStyle(tdEl).color), darkBg),
      litSentence: contrast(parseRgba(getComputedStyle(litEl).color), composite(parseRgba(getComputedStyle(litEl).backgroundColor), darkBg)),
      doThisNow: contrast(
        parseRgba(getComputedStyle(document.getElementById("comicNowBar")).color),
        parseRgba(getComputedStyle(document.getElementById("comicNowBar")).backgroundColor)
      ),
    };
    tmpA.remove();
    stopSpeaking();
    return { litItems, ratios };
  });

  const litTexts = pt2Res.litItems.map((x) => x.text);
  assert.ok(litTexts.includes("My plan"), `Heading without period must light up: ${JSON.stringify(litTexts)}`);
  assert.ok(litTexts.includes("Open app.js.") && litTexts.includes("Change one line.") && litTexts.includes("Run the tests."), `Numbered list items with full stops must all light up: ${JSON.stringify(litTexts)}`);
  assert.ok(litTexts.includes("Check cache") && litTexts.includes("Keep it simple"), `Bullet list items without full stops must all light up: ${JSON.stringify(litTexts)}`);
  assert.ok(pt2Res.litItems.some((x) => x.parentTag === "H2" && x.text === "My plan"), "Heading <h2> itself lit up");
  assert.ok(pt2Res.litItems.filter((x) => x.parentTag === "LI").length >= 5, "All 5 <li> items lit up");

  // Verify ALL Dark paper contrast ratios >= 7:1 (Point 7)
  for (const [name, ratio] of Object.entries(pt2Res.ratios)) {
    assert.ok(ratio >= 7.0, `Dark paper contrast for ${name} must be >= 7:1, got ${ratio.toFixed(2)}`);
  }

  // Also check Coach + Focus dark paper contrast >= 7:1
  await realClick("#btnReaderExplain", "Open Coach Explain for contrast check");
  await waitFor(() => Boolean(document.getElementById("comicCoachText")?.textContent?.trim().length > 10), "Coach text shown");
  const coachContrast = await evalFn(() => {
    const parseRgba = (s) => {
      const m = String(s).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0];
    };
    const lum = ([r, g, b]) => {
      const lin = [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    const bubbleBg = parseRgba(getComputedStyle(document.querySelector(".comic-reader-bubble")).backgroundColor);
    const coachText = parseRgba(getComputedStyle(document.getElementById("comicCoachText")).color);
    const coachTag = document.querySelector(".comic-coach-tag");
    return {
      text: contrast(coachText, bubbleBg),
      tag: contrast(parseRgba(getComputedStyle(coachTag).color), parseRgba(getComputedStyle(coachTag).backgroundColor)),
    };
  });
  assert.ok(coachContrast.text >= 7.0, `Coach dark contrast >= 7:1, got ${coachContrast.text.toFixed(2)}`);
  assert.ok(coachContrast.tag >= 7.0, `Coach tag dark contrast >= 7:1, got ${coachContrast.tag.toFixed(2)}`);
  await realClick("#btnReaderClose", "Close reader");

  // --- POINT 5c + POINT 3: List view — Focus approval puts keyboard focus on List Approve, AND automatic @all voice lights up AFTER `done` rebuilds #messagesList with ONLY 1 ElevenLabs call! ---
  await realClick("#btnViewList", "Switch to List view");
  await waitFor(() => document.body.classList.contains("view-list"), "List view active");

  // Point 5c: List view Focus approval keyboard focus
  await realClick("#btnFocus", "Open Focus in List view");
  await waitFor(() => document.body.classList.contains("focus-mode"), "Focus open in List");
  await realClick("#focusApprovalBtn", "Click approval line in List Focus");
  await waitFor(() => !document.body.classList.contains("focus-mode"), "left List Focus");
  await new Promise((r) => setTimeout(r, 80));
  const listApprFocus = await evalFn(() => ({
    tag: document.activeElement?.tagName,
    insideApprovalList: Boolean(document.activeElement?.closest("#approvalList")),
    text: document.activeElement?.textContent?.trim(),
  }));
  assert.equal(listApprFocus.tag, "BUTTON", `Expected List Approve button focused, got ${JSON.stringify(listApprFocus)}`);
  assert.equal(listApprFocus.insideApprovalList, true, "Focused button must be inside #approvalList");

  // Point 3: Auto-read @all summary in List view stays lit on the LIVE DOM after `done` rebuilds #messagesList, with ONLY 1 ElevenLabs call!
  const elCountBeforeAll = await evalFn(async () => (await (await fetch("/api/test/el-calls")).json()).count);
  await evalFn(() => {
    voiceEnabled = true;
    el("chatTarget").value = "all";
    el("chatInput").value = "Run all three and auto-read summary";
  });
  await realClick("#btnSend", "Send @all in List view");

  // Wait until round finishes (`hasRequests() === false` & summary message is rendered in #messagesList) AND voice audio is playing!
  await waitFor(
    () => Boolean(
      !hasRequests() &&
      activeVoiceAudio &&
      activeVoiceAudio.currentTime > 0 &&
      readAlongController &&
      readAlongController.isActive() &&
      readAlongController.getDebugState().hasTimings
    ),
    "List auto-read summary playing after done rebuild"
  );

  const pt3Res = await evalFn(async () => {
    const audio = activeVoiceAudio;
    audio.pause();
    const timings = readAlongController.getDebugState().sentenceTimings;
    const seg1 = timings[1] || timings[0];
    await new Promise((resolve) => {
      let done = false;
      const f = () => { if (!done) { done = true; resolve(); } };
      audio.addEventListener("seeked", f, { once: true });
      audio.currentTime = (seg1.start + seg1.end) / 2;
      setTimeout(f, 180);
    });
    audio.dispatchEvent(new Event("timeupdate"));
    await new Promise((r) => setTimeout(r, 30));
    const litInLiveDom = [...document.querySelectorAll("#messagesList .msg-body span.read-along-sent.is-spoken")];
    litInLiveDom.forEach((n) => n.getAnimations().forEach((a) => a.finish()));
    const calls = (await (await fetch("/api/test/el-calls")).json()).count;
    const out = {
      liveLitCount: litInLiveDom.length,
      liveLitText: litInLiveDom.map((s) => s.textContent).join("").trim(),
      liveLitBg: litInLiveDom[0] ? getComputedStyle(litInLiveDom[0]).backgroundColor : "",
      activeConnected: Boolean(readAlongController.getActiveContainer() && document.contains(readAlongController.getActiveContainer())),
      calls,
    };
    stopSpeaking();
    return out;
  });

  assert.equal(pt3Res.activeConnected, true, "Read-along container must be connected to live document after done rebuild");
  assert.equal(pt3Res.liveLitCount, 1, `Live List summary must have 1 visibly lit sentence, got ${JSON.stringify(pt3Res)}`);
  assert.ok(pt3Res.liveLitText.includes("Second sentence stays lit"), `Expected live summary sentence lit, got: ${pt3Res.liveLitText}`);
  assert.ok(pt3Res.liveLitBg && pt3Res.liveLitBg !== "rgba(0, 0, 0, 0)", `Expected visible mint bg in List, got ${pt3Res.liveLitBg}`);
  assert.equal(pt3Res.calls - elCountBeforeAll, 1, "Auto-read in List must call ElevenLabs ONCE (never restart/double-call)");

  console.log("ALL_SMALL_FIXES_5_PASSED");
  chrome.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
