// Run with test_comic_view.py. Always runs headless with --mute-audio.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [, , browser, profile, url, shotDir] = process.argv;
const chrome = spawn(
  browser,
  [
    "--headless=new",
    "--disable-gpu",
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

async function checkSize(width, height) {
  const issues = [];
  await document.fonts.ready;
  syncLayoutMode();
  // ResizeObserver draws after layout. Check the painted frame, even on a
  // slow resize or a simultaneous usage refresh.
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const globe = el("btnAttach");
  const rect = globe.getBoundingClientRect();
  if (rect.width < 44 || rect.height < 44 || !globe.contains(document.elementFromPoint(rect.x+22, rect.y+22))) {
    issues.push("Plus button not reachable at " + width);
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    issues.push(`horizontal overflow ${width}x${height}: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
  }
  const formRect = el("chatForm").getBoundingClientRect();
  if (formRect.bottom > window.innerHeight + 2) {
    issues.push(`composer cut off at ${width}x${height}: bottom ${formRect.bottom} > ${window.innerHeight}`);
  }
  const stageRect = document.querySelector(".comic-stage").getBoundingClientRect();
  if (stageRect.bottom > formRect.top + 2) {
    issues.push(`comic stage covered by composer at ${width}x${height}: ${stageRect.bottom} > ${formRect.top}`);
  }
  if (stageRect.height < 120) {
    issues.push(`comic stage too short at ${width}x${height}: ${stageRect.height}`);
  }
  // Check bubble readability (Rule 11: Atkinson >= 18px, no italics, line-height >= 1.4, no overflow)
  const bubbles = [...document.querySelectorAll("#comicGrid .comic-say")];
  for (const b of bubbles) {
    const cs = getComputedStyle(b);
    const fs = parseFloat(cs.fontSize);
    const lh = parseFloat(cs.lineHeight);
    if (fs < 17.9) issues.push(`bubble font too small at ${width}x${height}: ${fs}px`);
    if (lh / fs < 1.38) issues.push(`bubble line-height too tight at ${width}x${height}: ${(lh / fs).toFixed(2)}`);
    if (cs.fontStyle !== "normal") issues.push(`bubble italic at ${width}x${height}: ${cs.fontStyle}`);
    if (b.scrollWidth > b.clientWidth + 2) issues.push(`bubble text overflow at ${width}x${height}`);
  }
  // Fixed places on wide/tablet (>720px): Claude left of Gemini, GPT below them, Host below GPT
  if (width > 720) {
    const pC = document.querySelector('.comic-panel[data-seat="claude"]');
    const pG = document.querySelector('.comic-panel[data-seat="gemini"]');
    const pP = document.querySelector('.comic-panel[data-seat="gpt"]');
    const pH = document.querySelector('.comic-panel[data-seat="host"]');
    if (pC && pG && pP && pH) {
      const rC = pC.getBoundingClientRect();
      const rG = pG.getBoundingClientRect();
      const rP = pP.getBoundingClientRect();
      const rH = pH.getBoundingClientRect();
      if (rC.left >= rG.left) issues.push(`Claude not left of Gemini at ${width}x${height}`);
      if (rP.top < Math.min(rC.bottom, rG.bottom) - 4) issues.push(`GPT not below Claude/Gemini at ${width}x${height}`);
      if (rH.top < rP.bottom - 4) issues.push(`Host not below GPT at ${width}x${height}`);
    }
  }
  // Check Do this now bar Approve button is visible & >= 44px when approval exists
  const apBtn = document.querySelector("#comicNowBar [data-comic-approve]");
  if (apBtn) {
    const r = apBtn.getBoundingClientRect();
    if (r.height < 43) issues.push(`Approve button < 44px at ${width}x${height}: ${r.height}`);
    if (r.right > window.innerWidth + 1 || r.bottom > formRect.top + 1) {
      issues.push(`Approve button obscured at ${width}x${height}`);
    }
  }
  const c = document.querySelector('.comic-panel[data-seat="claude"]');
  const outline = c.querySelector("mask polygon")?.points;
  if (c.querySelector(".comic-outline") || !c.querySelector("feGaussianBlur"))
    issues.push("Alien needs a soft edge without outlines");
  if (!outline || outline[2].y === outline[3].y ||
      (width > 720 ? outline[1].x === outline[2].x : outline[1].x !== outline[2].x)) {
    issues.push("Fix 8 - missing slanted panel outline at " + width + "x" + height);
  }
  const orb = c.querySelector("img");
  const host = document.querySelector(".comic-host-img");
  if (orb.width < 72 || host.height < 150) issues.push("Fix 9 - small cast");
  if (!c.querySelector(".comic-bubble path[d*='Q']") || document.querySelector('[data-seat="gpt"] .comic-say').clientWidth > 680) issues.push("Fix 10 - tail or reading width at " + width + "x" + height);
  if (width === 390) {
    const cap = el("comicCaptionText");
    cap.textContent = "What did the team decide? ".repeat(12);
    const h = cap.offsetHeight;
    cap.click();
    if (cap.clientWidth < 270 || h > 45 || cap.offsetHeight <= h) issues.push("Fix 15 - phone caption");
    cap.click();
    comicView.render();
  }
  return issues;
}

async function checkRealWindow() {
  const issues = [];
  const stage = document.querySelector(".comic-stage");
  const grid = el("comicGrid");
  const paint = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  const hit = node => {
    const r = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
  };
  const original = currentState.messages;
  const approvals = currentState.approvals;
  currentState.messages = [
    {sender:"zilla",kind:"chat",content:"Can we export the mix now?"},
    {sender:"claude",kind:"chat",content:"The vocals sound clear. I would lower the room echo before exporting the final mix."},
    {sender:"gemini",kind:"chat",content:"The levels look good. I can check the new mix on headphones once the echo is lower."},
    {sender:"gpt",kind:"chat",content:"Turn the room setting down from 47 to 10. That should keep the voice clear on small speakers."},
    {sender:"claude",kind:"speaker_summary",content:"We agree the echo needs to come down. Gemini will check the mix on headphones. Please approve the change."}
  ];
  comicView.render();
  await paint();
  await Promise.all(grid.getAnimations({subtree:true}).filter(a => a.animationName === "comicPanelIn").map(a => a.finished.catch(() => {})));
  if (innerWidth === 829) {
    const [left,right] = grid.children;
    if (left.offsetTop !== right.offsetTop || stage.scrollHeight > stage.clientHeight + 1)
      issues.push("829px round overflow " + (stage.scrollHeight-stage.clientHeight));
    for (const node of [left,right]) {
      if (node.querySelector(".comic-say").clientWidth < 200) issues.push("829px narrow text");
    }
  }
  for (const name of ["hood","roadie","tape"]) {
    const img = grid.querySelector(".comic-host-img");
    await img.decode();
    stage.scrollTop = stage.scrollHeight;
    await paint();
    const a = img.getBoundingClientRect();
    for (const other of grid.querySelectorAll('.comic-panel:not([data-seat="host"]) :is(.comic-bubble,button:not([hidden]))')) {
      const b = other.getBoundingClientRect();
      if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
        issues.push(name + " overlaps " + other.className + " at " + innerWidth);
    }
    el("comicMoreSwapHost").click();
  }
  currentState.approvals = [];
  currentState.missing_cards = [{id:100,raised_by:"Claude",question:"Which folder should we use for the new exports? ".repeat(15)}];
  comicView.render();
  await paint();
  const qToggle = el("questionsToggle");
  if (!qToggle || !hit(qToggle) || qToggle.getBoundingClientRect().height > 44.5) issues.push("Quiet questions line size " + innerWidth);
  if (el("comicNowBar").classList.contains("has-items")) issues.push("Questions must not open Do this now bar " + innerWidth);
  qToggle.click();
  await paint();
  const row = document.querySelector("#questionsList [data-missing-id]");
  const input = row && row.querySelector("input");
  const saveBtn = row && row.querySelector("[data-save-missing]");
  const dismissBtn = row && row.querySelector("[data-dismiss-missing]");
  if (!row || !input || !saveBtn || !dismissBtn) {
    issues.push("Missing controls absent in quiet drawer " + innerWidth);
  } else {
    input.value = "exports";
    if (!hit(input) || !hit(saveBtn) || !hit(dismissBtn) || input.value !== "exports") {
      issues.push("Missing controls clipped in quiet drawer " + innerWidth);
    }
  }
  qToggle.click();
  await paint();
  currentState.messages = original;
  currentState.approvals = approvals;
  currentState.missing_cards = [];
  comicView.render();
  stage.scrollTop = 0;
  await paint();
  return issues;
}

async function checkMoreMenu() {
  const issues = [];
  const panel = el("comicMorePanel");
  const more = el("btnComicMore");
  function hit(button) {
    if (!button || button.disabled || !button.checkVisibility({opacityProperty:true})) return false;
    const r = button.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && button.contains(document.elementFromPoint(r.x+r.width/2, r.y+r.height/2));
  }
  function click(button) {
    if (!hit(button)) { issues.push("Unreachable " + button?.id + " at " + innerWidth); return; }
    button.click();
  }
  // A reviewed project enables Fix Loop. Probe click delivery without launching jobs.
  const stage = currentState.project.stage;
  currentState.project.stage = "reviewed";
  renderState();
  if (!hit(more)) {
    const r = more.getBoundingClientRect();
    issues.push("More position " + JSON.stringify(r) + " under " + document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.outerHTML.slice(0,120));
  }
  click(more);
  if (!panel.getClientRects().length) issues.push("More invisible at " + innerWidth);
  for (const b of panel.querySelectorAll("button")) {
    if (b.id === "btnCloseComicMore") continue;
    // These three live in Settings now. Their buttons must stay hidden here.
    if (["comicMoreReading", "comicMoreSwapHost"].includes(b.id)) {
      if (b.checkVisibility()) issues.push("Still in More " + b.id);
      continue;
    }
    let received = false;
    const probe = e => { received = true; e.stopImmediatePropagation(); };
    b.addEventListener("click", probe, true);
    click(b);
    b.removeEventListener("click", probe, true);
    if (!received) issues.push("Missed click " + b.id);
  }
  const closeMoreRect = el("btnCloseComicMore").getBoundingClientRect();
  if (closeMoreRect.height < 43.5 || closeMoreRect.width < 43.5) {
    issues.push(`More Close button < 44px at ${width}x${height}: ${Math.round(closeMoreRect.width)}x${Math.round(closeMoreRect.height)}`);
  }
  click(el("btnCloseComicMore"));
  if (panel.getClientRects().length || document.activeElement !== more) issues.push("Close did not restore focus");
  for (const escape of [true,false]) {
    comicView.setMoreOpen(false);
    click(more);
    if (escape) document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
    else el("comicPageCount").click();
    if (panel.getClientRects().length || document.activeElement !== more) issues.push("More dismissal/focus " + escape);
  }
  comicView.setMoreOpen(false);
  const host = document.querySelector('#comicGrid [data-seat="host"]');
  const swap = host.querySelector('button[aria-label="Change host"]');
  if (!swap) issues.push("Missing host swap");
  else {
    const stageEl = document.querySelector(".comic-stage");
    stageEl.scrollTop = stageEl.scrollHeight;
    await Promise.all(host.getAnimations().map(a => a.finished.catch(() => {})));
    const r = swap.getBoundingClientRect();
    const bubble = host.querySelector(".comic-bubble").getBoundingClientRect();
    if (r.height !== 44 || r.width !== 44 || (r.bottom > bubble.top && r.left < bubble.right))
      issues.push("Host swap size or overlap " + JSON.stringify({width:innerWidth, r, bubble}));
    for (const image of ["robots/roadie_still.webp","robots/tape_still.webp","alien_blank.webp"]) {
      click(swap);
      const avatar = host.querySelector(".comic-host-img");
      await avatar.decode();
      if (!avatar.src.endsWith(image) || !avatar.checkVisibility() || el("comicReader").getClientRects().length)
        issues.push("Swap failed " + image);
    }
  }
  currentState.project.stage = stage;
  setViewMode("list");
  await new Promise(requestAnimationFrame);
  if (!hit(el("btnWhereWasI"))) issues.push("List recap unreachable at " + innerWidth);
  setViewMode("comic");
  renderState();
  return issues;
}

async function runComicChecks() {
  const failures = [];
  const check = (ok, label) => {
    if (!ok) failures.push(label);
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // 1. Starts in Comic view by default, Do this now bar hidden when nothing waits
  check(document.body.classList.contains("view-comic"), "Comic view ON by default");
  check(!el("comicNowBar").classList.contains("has-items"), "Do this now hidden when nothing waits");

  // 2. Single-AI turn (@gpt) -> ONLY 1 solo panel shown (other two not shown)
  await sendLiveChat("Solo GPT check", "gpt");
  const soloSeats = [...document.querySelectorAll("#comicGrid .comic-panel")].map((p) => p.dataset.seat);
  check(soloSeats.length === 1 && soloSeats[0] === "gpt", "Solo GPT shows only GPT panel: " + soloSeats.join(","));
  check(document.querySelector("#comicGrid .comic-panel").classList.contains("is-solo"), "Solo panel has is-solo");

  // 3. Who is big when two stream at once (Rule 4)
  await fetch("/_test/gates/reset", { method: "POST" });
  // Sample every painted frame, including the final saved-state refresh.
  const seen = new Map();
  const opacity = {frames:0, samples:0, minimum:1, replacements:0, missing:0};
  let frameId;
  function watch() {
    if (el("comicCaptionText").textContent === "DUAL_STREAM_TEST") {
      opacity.frames++;
      const nodes = [...el("comicGrid").children];
      for (const seat of seen.keys()) {
        if (!nodes.some(n => n.dataset.seat === seat)) opacity.missing++;
      }
      for (const node of nodes) {
        const seat = node.dataset.seat;
        if (seen.has(seat) && seen.get(seat) !== node) opacity.replacements++;
        seen.set(seat, node);
        opacity.samples++;
        opacity.minimum = Math.min(opacity.minimum, Number(getComputedStyle(node).opacity));
      }
    }
    frameId = requestAnimationFrame(watch);
  }
  async function samplePhase() {
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
  }
  watch();
  const dualPromise = sendLiveChat("DUAL_STREAM_TEST", "all");
  // Wait for both Claude and GPT to be actively streaming
  for (let i = 0; i < 60; i++) {
    const st = await (await fetch("/_test/gates/status")).json();
    if (st.claude_started && st.gpt_started) break;
    await wait(50);
  }
  await samplePhase();
  const finished = document.querySelector('.comic-panel[data-seat="gemini"] .comic-say')?.firstChild;
  const dbgDuringBoth = comicView.getDebugState();
  const cBig1 = document.querySelector('.comic-panel[data-seat="claude"]')?.classList.contains("is-big");
  const gBig1 = document.querySelector('.comic-panel[data-seat="gpt"]')?.classList.contains("is-big");
  const cMetaTalking = document.querySelector('.comic-panel[data-seat="claude"] .comic-tag-meta');
  const cStatusTalking = document.querySelector('.comic-panel[data-seat="claude"] .comic-tag-status')?.textContent;
  check(dbgDuringBoth.bigAgent === "claude" && cBig1 && !gBig1, "Claude stays big while both Claude and GPT stream");
  check(!cMetaTalking && cStatusTalking === "talking now", "While Claude talks, tag shows only name and 'talking now' without model name");

  // Release Claude -> GPT becomes big next!
  await fetch("/_test/gates/release/claude", { method: "POST" });
  for (let i = 0; i < 60; i++) {
    if (comicView.getDebugState().bigAgent === "gpt") break;
    await wait(50);
  }
  const dbgAfterClaude = comicView.getDebugState();
  const gBig2 = document.querySelector('.comic-panel[data-seat="gpt"]')?.classList.contains("is-big");
  const cMetaAfter = document.querySelector('.comic-panel[data-seat="claude"] .comic-tag-meta');
  check(
    dbgAfterClaude.bigAgent === "gpt" && gBig2,
    `GPT becomes big once Claude finishes (got ${JSON.stringify(dbgAfterClaude)}, gBig2=${gBig2})`
  );
  check(Boolean(cMetaAfter && cMetaAfter.textContent.trim()), "Claude model name returns after it finishes talking");

  await samplePhase();
  check(finished && finished === document.querySelector('.comic-panel[data-seat="gemini"] .comic-say')?.firstChild,
    "Finished Gemini text changed during speaker handoff");
  // Release GPT -> round finishes -> NO AI panel is big!
  await fetch("/_test/gates/release/gpt", { method: "POST" });
  await dualPromise;
  await samplePhase();
  cancelAnimationFrame(frameId);
  window.opacityResult = {...opacity, panels:seen.size};
  check(seen.size === 4 && opacity.frames >= 18 && opacity.minimum === 1 &&
    opacity.replacements === 0 && opacity.missing === 0, "Panel stability " + JSON.stringify(window.opacityResult));
  const anyBigAfter = [...document.querySelectorAll("#comicGrid .comic-panel.is-big")].length;
  check(anyBigAfter === 0 && comicView.getDebugState().bigAgent === null, "No AI panel big when all done");

  // 4. Switching Comic <-> List during a live streaming answer
  const switchPromise = sendLiveChat("MID_SWITCH_TEST", "gpt");
  await wait(140);
  el("btnViewList").click();
  check(document.body.classList.contains("view-list"), "Switched to List mid-stream");
  const liveDeadline = performance.now() + 3000;
  while (hasRequests() && !el("feed").innerText.includes("Live") && performance.now() < liveDeadline) await wait(16);
  check(hasRequests() && el("feed").innerText.includes("Live"), "List view shows live streaming text mid-stream");
  el("btnViewComic").click();
  check(document.body.classList.contains("view-comic"), "Switched back to Comic mid-stream");
  await switchPromise;
  check(el("comicGrid").innerText.includes("survives Comic and List switch!"), "Comic shows full finished reply after mid-stream switch");

  // 5. XSS safety + Read all + One at a time + Escape voice order + focus restore (Rules 5, 6, 14)
  window.__comicXss = undefined;
  await sendLiveChat("XSS_AND_LONG_TEST", "all");
  check(window.__comicXss === undefined, "XSS did not execute in Comic view");
  check(!el("comicGrid").querySelector("script") && !el("comicGrid").querySelector("img[src='x']"), "No XSS elements in comic grid");

  const claudePanel = document.querySelector('.comic-panel[data-seat="claude"]');
  const readAllBtn = claudePanel?.querySelector('[data-read-all="claude"]');
  check(Boolean(readAllBtn), "Read all shown for long/code Claude reply");
  readAllBtn.click();
  await wait(50);
  check(el("comicReader").classList.contains("open"), "One at a time reader opens");
  check(el("comicReaderBody").innerText.includes("<script>window.__comicXss=1</script>"), "Script text stayed literal text in reader");
  check(Boolean(el("comicReaderBody").querySelector("pre code")), "Full code block rendered in reader");
  check(el("comicReaderCount").textContent === "1 of 4", "Reader progress shows 1 of 4");

  // Step Next -> 2 of 4 -> 3 of 4 -> Back -> 2 of 4
  el("btnReaderNext").click();
  check(el("comicReaderCount").textContent === "2 of 4", "Reader Next moves to 2 of 4");
  el("btnReaderNext").click();
  check(el("comicReaderCount").textContent === "3 of 4", "Reader Next moves to 3 of 4");
  check(Boolean(el("comicReaderBody").querySelector("table")), "Full table rendered in GPT reader");
  el("btnReaderBack").click();
  check(el("comicReaderCount").textContent === "2 of 4", "Reader Back moves to 2 of 4");

  // Rule 6 Escape order: if voice is speaking, 1st Esc stops voice & keeps reader open; 2nd Esc closes reader & restores focus!
  voiceSpeaking = true;
  syncVoiceUI();
  check(el("comicStopVoiceBar").classList.contains("active"), "Comic Stop speaking bar visible while speaking");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  check(!voiceSpeaking, "First Esc stopped voice");
  check(el("comicReader").classList.contains("open"), "First Esc kept One at a time open");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  check(!el("comicReader").classList.contains("open"), "Second Esc closed One at a time");
  check(document.activeElement?.dataset?.seat === "claude", "Focus returned to the panel that was tapped");

  // 6. Page turning: Earlier / Later buttons + ArrowLeft / ArrowRight (blocked while typing!)
  const pageBefore = el("comicPageCount").textContent;
  const totalPages = Number((pageBefore.match(/of (\d+)/) || [])[1] || 0);
  check(totalPages >= 4 && pageBefore === `Page ${totalPages} of ${totalPages}`, "Shows newest round: " + pageBefore);
  el("btnComicEarlier").click();
  check(el("comicPageCount").textContent === `Page ${totalPages - 1} of ${totalPages}`, "Earlier turns page back");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  check(el("comicPageCount").textContent === `Page ${totalPages - 2} of ${totalPages}`, "ArrowLeft turns page back");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  check(el("comicPageCount").textContent === `Page ${totalPages - 1} of ${totalPages}`, "ArrowRight turns page forward");
  // While typing in #chatInput, ArrowLeft MUST NOT turn pages
  el("chatInput").focus();
  el("chatInput").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  check(el("comicPageCount").textContent === `Page ${totalPages - 1} of ${totalPages}`, "ArrowLeft ignored while typing");
  el("chatInput").blur();
  el("btnComicLater").click();
  check(el("comicPageCount").textContent === `Page ${totalPages} of ${totalPages}`, "Later returns to newest round");

  // 7. Approvals in "Do this now" bar; Missing facts in quiet 1-line drawer
  await triggerPlan();
  check(el("comicNowBar").classList.contains("has-items"), "Do this now bar visible when approval waits");
  const firstNowItem = el("comicNowBar").firstElementChild;
  check(Boolean(firstNowItem?.dataset.approvalId), "Approval shown on top in Do this now bar");
  check(!el("comicNowBar").querySelector("[data-missing-id]"), "Missing facts stay out of Do this now bar");
  check(!el("questionsWrap").hidden && el("questionsDrawer").hidden, "Quiet questions line visible and closed at start");
  // Open quiet questions line and resolve missing fact
  el("questionsToggle").click();
  check(!el("questionsDrawer").hidden, "Clicking quiet line opens questions drawer");
  const missInp = el("questionsList").querySelector(".questions-input");
  const missSave = el("questionsList").querySelector("[data-save-missing]");
  check(Boolean(missInp && missSave), "Missing fact input and Save Fact button in quiet questions drawer");
  missInp.value = "C:\\exports\\final";
  missSave.click();
  for (let i = 0; i < 40; i++) {
    await wait(50);
    if (el("questionsWrap").hidden) break;
  }
  check(el("questionsWrap").hidden, "Missing fact resolved from quiet questions drawer");
  // Approve directly from the Do this now bar!
  const approveBtn = el("comicNowBar").querySelector("[data-comic-approve]");
  check(Boolean(approveBtn), "Approve button present in Do this now bar");
  approveBtn.click();
  for (let i = 0; i < 60; i++) {
    await wait(80);
    if (!hasRequests() && !el("comicNowBar").classList.contains("has-items")) break;
  }
  check(!el("comicNowBar").classList.contains("has-items"), "Approval completed from Do this now bar and bar hid cleanly");

  // 8. Calm mode stops animations (Rule 12)
  el("btnComicMore").click();
  check(el("comicMorePanel").classList.contains("open"), "More menu opens");
  el("comicMoreCalm").click();
  check(document.body.classList.contains("calm"), "Calm mode toggled from More menu");
  const panelAnim = getComputedStyle(document.querySelector("#comicGrid .comic-panel")).animationName;
  check(panelAnim === "none", "Calm mode stops comic panel animation");
  el("comicMoreCalm").click(); // turn Calm back off for screenshots
  el("btnCloseComicMore").click();

  return failures;
}

function checkFixes(warnings) {
  const errors = [];
  const check = (n, ok, label) => { if (!ok) errors.push("Fix " + n + " - " + label); };
  const C = SplitDeckComic;
  const preview = text => C.makeShortPreview(text).preview;
  for (const lead of ["Use version 0.4 now.", "It costs $29.90.", "Open app.js!", "Try https://a.b/c?q=3.5?", "Use e.g. blue.", "Read i.e. this.", "Step 1. Start."]) {
    check(1, preview(lead + " Good. More.") === lead + " Good.", lead);
  }
  check(7, preview("## My plan\nSpeed first.") === "My plan: Speed first.", "heading");
  const msg = (sender, kind, content) => ({sender, kind, content});
  const question = msg("zilla", "chat", "What should we do about the echo? ".repeat(6));
  const show = (...messages) => {
    currentState.messages = [question, ...messages];
    comicView.render({forceRebuild:true});
  };
  const panel = seat => document.querySelector('.comic-panel[data-seat="' + seat + '"]');
  const host = () => panel("host")?.innerText || "";
  show();
  check(16, host().includes("No answer yet."), "unanswered");
  // A new project: the host says hello. A start button fills the box, never sends, and never writes over my draft.
  {
  const input = el("chatInput"), draft = input.value, target = el("chatTarget").value, count = requests.size;
  currentState.messages = [msg("zilla", "brief", "A new song")];
  comicView.render({forceRebuild:true});
  const start = name => [...panel("host").querySelectorAll(".comic-btn")].find(b => b.checkVisibility() && b.innerText === name);
  check(17, host().includes("What are we working on?") && !start("Read all") && start("Talk out loud"), "hello");
  input.value = "";
  start("Ask all three").click();
  check(17, input.value === "What should I do first?" && el("chatTarget").value === "all" && document.activeElement === input && requests.size === count, "start button fills the box");
  input.value = "my own words";
  start("Find the weak spots").click();
  check(17, input.value === "my own words", "my draft stays");
  input.value = draft;
  pickTarget(target);
  // List: what is for all three stands there once.
  if (innerWidth >= 1000) {
    setViewMode("list");
    renderLanes([msg("zilla", "chat", "Q"), {sender:"system", kind:"speaker_summary", content:"One summary", id:7001}], true);
    const seen = [...document.querySelectorAll('[data-msg-id="7001"]')].filter(n => n.checkVisibility());
    check(17, seen.length === 1 && seen[0].closest("#laneShared") && seen[0].innerText.includes("Host summary"), "one summary in List, got " + seen.length);
    setViewMode("comic");
  }
  }
  const asked = {...question, id: 9001, audience: "gemini"};
  currentState.messages = [asked];
  comicView.render({forceRebuild:true});
  check(16, !host() && panel("gemini")?.innerText.includes("Gemini did not answer this one."), "says and shows who was stopped");
  currentState.jobs = [{agents: ["gemini"], question_id: 9001, project_id: currentProjectId}];
  comicView.render({forceRebuild:true});
  check(16, panel("gemini")?.innerText.includes("Gemini is still working."), "says who still works");
  currentState.jobs = [];
  const page = (id, seat) => [{...question, id, audience: seat}, {id: id + 1, sender: seat, kind: "chat", content: "From " + seat, question_id: id}];
  currentState.messages = [...page(9010, "gpt"), ...page(9020, "claude"), asked];
  comicView.render({forceRebuild:true});
  comicView.showTarget("claude");
  check(16, panel("claude")?.innerText.includes("From claude"), "picking an AI opens its page");
  comicView.showTarget("gpt");
  check(16, panel("gpt")?.innerText.includes("From gpt"), "picking another AI opens its page");
  comicView.showTarget("gemini");
  check(16, panel("gemini") && !panel("gpt") && !host(), "an unanswered AI still shows its own avatar");
  currentState.messages = [...page(9010, "gpt")];
  comicView.render({forceRebuild:true});
  comicView.showTarget("claude");
  check(16, panel("claude")?.innerText.includes("Nothing from Claude"), "an AI without a page shows its avatar too");
  comicView.showCover("host", "Hello");
  hostFace.refresh();
  const was = hostChoice, swap = el("hostSwap");
  check(16, swap?.closest('[data-seat="host"]') && swap.offsetHeight >= 44, "one small host button next to the avatar");
  swap.click();
  check(16, hostChoice !== was && host().includes("Hello"), "the button changes the host and stays on the page");
  while (hostChoice !== was) el("hostSwap").click();
  comicView.showTarget("gpt");
  check(16, panel("gpt")?.innerText.includes("From gpt") && !host(), "back to an AI");
  currentState.messages = [{...question, id: 9040}, ...["claude","gemini","gpt"].map((seat, i) => ({id: 9041 + i, sender: seat, kind: "chat", content: "Old " + seat})), ...page(9050, "gpt")];
  comicView.render({forceRebuild:true});
  comicView.showTarget("all");
  check(16, panel("claude")?.innerText.includes("Old claude"), "All 3 finds older questions");
  comicView.showTarget("gpt");
  comicView.showTarget("note");
  check(16, panel("gpt"), "a note keeps the page");
  comicView.turnPage(comicView.getDebugState().totalRounds - 1 - comicView.getDebugState().roundIndex);
  show(msg("zilla", "note", "Remember this"));
  check(16, host().includes("Note saved."), "note");
  show(msg("claude","plan","First"), msg("gemini","build","Second"),
       msg("claude","review_plan","Third"), msg("gpt","fix","Fourth"));
  check(2, panel("claude").innerText.includes("Third") && panel("claude").innerText.includes("2 messages"), "newest and count");
  panel("claude").click();
  for (const [name, text] of [["Plan","First"],["Build","Second"],["Check","Third"],["Fix","Fourth"]]) {
    check(2, el("comicReaderSpeaker").innerText.includes(name) && el("comicReaderBody").innerText.includes(text), name);
    el("btnReaderNext").click();
  }
  comicView.closeReader();
  show(msg("gpt","chat","Done"),msg("system","notice","File saved."),msg("system","error","Disk full."));
  check(3, host().includes("File saved.") && host().includes("Disk full."), "host notices");
  show(msg("system","gate_verdict","MERGE GATE: NOT SAFE — checks failed."),msg("claude","speaker_summary","Try again."));
  check(4, panel("host").querySelector(".comic-say").innerText.startsWith("NOT SAFE") && host().includes("Try again."), "verdict first");
  const originalSpeak = speakText;
  const spoken = [];
  try {
    speakText = text => spoken.push(text);
    const globe = el("btnWeb");
    check("web", !webOn() && globe.hidden, "no globe in normal use");
    setWeb(true);
    check("web", webOn() && !globe.hidden, "visible on");
    globe.click();
    show(msg("gpt","chat","I cannot check the web in quick chat."));
    const retry = [...panel("host").querySelectorAll("button")].find(b => b.innerText === "Search the web for this");
    const send = sendLiveChat;
    let sent;
    try {
      sendLiveChat = (...args) => { sent = args; };
      retry.click();
      check("retry", !webOn() && sent[0] === question.content && sent[1] === "gpt" && sent[4], "same question with web");
    } finally {
      sendLiveChat = send;
    }
    const failure = "GPT is out of usage. Back at 10:49.";
    show({...msg("system", "error", failure), error_agent: "gpt", details: "codex exit 1"});
    const failed = panel("gpt");
    check("limit", failed.innerText.includes(failure) && !failed.innerText.includes("codex exit"), "plain failure");
    failed.querySelector("[data-comic-play]").click();
    check("limit", spoken.pop() === failure, "only plain text spoken");
    failed.querySelector("[data-read-all]").click();
    check("limit", el("comicReaderBody").innerText.includes("codex exit 1"), "technical details on demand");
    comicView.closeReader();
    focusController.enter();
    check("limit", el("focusBody").innerText.includes(failure) && !el("focusBody").innerText.includes("codex exit"), "Focus");
    focusController.leave();
    for (const [line, expected] of Object.entries(warnings)) {
      check("warning", C.hasWarning(line) === expected, line);
    }
    show(msg("claude","chat","A beat. A loop. Call a doctor. Get emergency help. You could lose money."));
    const say = panel("claude").querySelector(".comic-say");
    check("warning", !say.innerText.includes("lose money") && panel("claude").innerText.includes("Important warning inside"), "two extras");
    panel("claude").querySelector("[data-comic-play]").click();
    const voice = spoken.pop();
    check("warning", voice === say.innerText, "screen order");
    readAlongController.start({container:say, spoken:voice});
    readAlongController.highlightByCharIndex(voice.indexOf("emergency"));
    check("warning", say.querySelector(".is-spoken")?.innerText.includes("emergency"), "matching light");
    readAlongController.stop();
    for (const warning of [
      "Get emergency help right away for chest pain.",
      "You could lose your money.",
      "This can cause data loss.",
      "Danger! Do not touch live wires.",
    ]) {
      const answer = "We checked. Here is our answer. " + warning + " More details. Check again.";
      show(...["claude", "gemini", "gpt"].map(a => msg(a, "chat", answer)), msg("claude", "speaker_summary", answer));
      for (const seat of ["claude", "gemini", "gpt", "host"]) {
        const bubble = panel(seat).querySelector(".comic-say");
        check("warning", bubble.checkVisibility() && bubble.innerText.includes(warning), seat + " " + warning);
        panel(seat).querySelector("[data-comic-play]").click();
        check("warning", spoken.pop().includes(warning), "speech " + seat + " " + warning);
      }
    }
    show(msg("claude", "chat", "Details below.\n| Risk | Danger of data loss |"));
    const alert = panel("claude").querySelector("[data-read-all]");
    check("warning", alert.checkVisibility() && alert.innerText.includes("Important warning inside. Read all"), "table alert");
    alert.click();
    check("warning", el("comicReaderBody").innerText.includes("Danger of data loss"), "full warning");
    comicView.closeReader();
    for (const verdict of ["NOT SAFE", "SAFE", "SAFE TO MERGE"]) {
      show(msg("system","gate_verdict","MERGE GATE: " + verdict),msg("claude","speaker_summary","Two agree."));
      const expected = verdict + ". Two agree.";
      const plain = text => text.replace(/\s+/g, " ").trim();
      check("2b", plain(panel("host").querySelector(".comic-say").textContent) === expected, "bubble " + verdict);
      panel("host").querySelector("[data-comic-play]").click();
      panel("host").click();
      check("2b", plain(el("comicReaderBody").innerText) === expected, "reader " + verdict);
      el("btnReaderPlay").click();
      comicView.closeReader();
      check("2b", plain(spoken.pop()) === expected && plain(spoken.pop()) === expected, "speech " + verdict);
    }
    show(msg("claude","speaker_summary","We have a plan. GPT will test it. The build is NOT SAFE. Please wait."));
    const warning = panel("host").querySelector(".comic-say").innerText;
    panel("host").querySelector("[data-comic-play]").click();
    check("warning", warning.startsWith("NOT SAFE.") && spoken.pop() === warning, "middle verdict survives shortening");
    const summary = "We agreed to test. Gemini will check the mix. Claude will compare levels. Please approve the test.";
    show(msg("system","gate_verdict","MERGE GATE: NOT SAFE"), msg("claude","speaker_summary",summary));
    const bubble = panel("host").querySelector(".comic-say");
    const short = "NOT SAFE. We agreed to test. Gemini will check the mix. Please approve the test.";
    check("host", bubble.innerText === short, "team preview includes last action");
    panel("host").querySelector("[data-comic-play]").click();
    check("host", spoken.pop() === short, "speech matches preview");
    panel("host").querySelector("[data-read-all]").click();
    check("host", el("comicReaderBody").innerText.includes(summary), "complete talk in reader");
    comicView.closeReader();
    show(msg("claude","speaker_summary","## What each one said\nEveryone replied.\n## What you need to do\nChoose a folder."));
    check("host", panel("host").querySelector(".comic-say").innerText.startsWith("Choose a folder."), "legacy action first");
    show(msg("claude","speaker_summary","We agreed. " + "More details here ".repeat(30) + "today. Please choose a folder."));
    const long = panel("host").querySelector(".comic-say").innerText;
    check("host", long.length <= 220 && long.endsWith("Please choose a folder."), "reserve action space");
  } finally {
    speakText = originalSpeak;
  }
  currentState.missing_cards = [{id:13,question:"Folder?",raised_by:"Claude"}];
  currentState.approvals = [{id:14,status:"pending",summary:"Check the output. ".repeat(90)}];
  show();
  el("questionsToggle").click();
  const input = document.querySelector("#questionsList .questions-input");
  input.value = "exports";
  input.focus();
  input.setSelectionRange(2,4);
  comicView.render({forceRebuild:true});
  check(5, document.activeElement === input && input.value === "exports" && input.selectionStart === 2 && input.selectionEnd === 4, "draft and selection");
  el("questionsToggle").click();
  const bar = el("comicNowBar");
  bar.scrollTop = 0;
  const text = bar.querySelector(".comic-now-text");
  const more = [...bar.querySelectorAll("button")].find(b => b.innerText === "Read all");
  check(14, more && text.offsetHeight <= 3 * parseFloat(getComputedStyle(text).lineHeight) + 1, "three lines");
  more?.click();
  check(14, more && [...bar.querySelectorAll("[data-comic-approve],[data-comic-reject]")].every(b => b.getBoundingClientRect().bottom <= bar.getBoundingClientRect().bottom), "actions visible");
  currentState.approvals = [];
  currentState.missing_cards = [];
  show();
  el("comicMoreSwapHost").click();
  check(13, panel("host").querySelector("img").src.endsWith("/robots/roadie_still.webp"), "Roadie selected");
  while (hostChoice !== "hood") el("comicMoreSwapHost").click();
  comicView.startLiveTurn("note");
  comicView.onLiveEvent({type:"user_message",target:"note",message:{...question,id:12345}});
  currentState.messages = [{...question,id:12345}];
  comicView.finishLiveTurn();
  check(16, host().includes("Note saved."), "note after server refresh");
  check(17, ["btnViewList","btnViewComic"].every(id => el(id).offsetHeight >= 44), "44px switches");
  comicView.startLiveTurn("all");
  const event = e => comicView.onLiveEvent(e);
  event({type:"user_message",message:{...question,id:321}});
  event({type:"thinking",agents:["claude","gemini","gpt"]});
  const delta = (agent, delta) => event({type:"agent_delta",agent,delta});
  delta("claude","One long line.\n\n".repeat(120));
  delta("gemini","I can check these files for you.");
  const gem = panel("gemini").querySelector(".comic-say");
  check(11, gem.clientWidth >= 200, "neighbour width " + gem.clientWidth);
  check(9, panel("claude").querySelector("img").width >= 72, "talking size");
  panel("claude").click();
  const body = el("comicReaderBody");
  body.scrollTop = 180;
  const first = body.firstChild;
  const close = el("btnReaderClose");
  close.focus();
  delta("gemini"," New text.");
  check(6, body.scrollTop === 180 && first === body.firstChild && close === document.activeElement, "unrelated stream");
  delta("claude","New part");
  check(6, body.scrollTop === 180 && first === body.firstChild && close === document.activeElement && body.innerText.includes("New part"), "open stream");
  check(12, getComputedStyle(el("comicReaderFrame"),"::before").backgroundSize.includes("320%") &&
    !getComputedStyle(el("comicReaderFrame")).backgroundImage.includes("shell.webp") &&
    !getComputedStyle(el("comicReader")).backgroundImage.includes("shell.webp"), "socket-free reader");
  comicView.closeReader();
  comicView.finishLiveTurn();
  return errors;
}

async function checkLook(look, errors) {
  await evaluate(() => new Promise(resolve => setTimeout(resolve, 700)));
  await evaluate(() => {
    calmPref = true;
    hostChoice = "hood";
    syncMediaMotion();
    pickTarget("all");
    currentState.project.name = "Team Test";
    currentState.project.last_gate = null;
    currentState.approvals = [];
    currentState.missing_cards = [];
    currentState.messages = [
      ["zilla","Previous question"], ["gpt","Previous answer"],
      ["zilla","Another question"], ["gpt","Another answer"],
      ["zilla","How do I open my looping set?"],
      ["claude","Open with noise. Hold one distorted note, loop it, and let it grow before the drums come in.","Sonnet 5.6"],
      ["gemini","Start with a heartbeat kick. Loop it for one minute, then add your voice."],
      ["gpt","Record the crowd first. Loop their claps and build the whole song on top.","GPT-6.3 Astra","low"],
      ["system","GPT has the boldest idea: loop the crowd. Try the claps tonight."]
    ].map(([sender,content,model="",strength=""],i) => ({
      id:90000+i,sender,content,model,strength,kind:sender==="system"?"speaker_summary":"chat"
    }));
    renderState();
    comicView.render({forceRebuild:true});
    window.fitFixture = structuredClone(currentState);
  });
  for (const [width,height] of [[829,1036],[907,1053],[1198,818],[1366,768],[1920,1000]]) {
    await command("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    errors.push(...await evaluate(async look => {
      currentState = structuredClone(window.fitFixture);
      const issues = [], original = currentState.messages;
      for (const mode of ["normal","web","error","warning","approval"]) {
        currentState.approvals = mode === "approval" ? [{id:777,status:"pending",kind:"plan",summary:"Release the mix?"}] : [];
        currentState.messages = original.map((m,i) => {
          const copy = {...m,id:m.id+100};
          if (i < 5 || i > 7) return copy;
          if (mode === "error" && i===5) return {...copy,kind:"error",content:"Claude did not answer."};
          if (mode === "warning" && i===6) return {...copy,content:"NOT SAFE. Never touch live wires."};
          if (mode === "web") Object.assign(copy,{kind:"web",total_ms:38000,
            content:m.content+" More information about developers and new versions. ".repeat(5),
            sources:["developer.example.org","news.example.com","software.example.org"].map(site=>({site,url:"https://"+site}))});
          return copy;
        });
        renderState();
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))));
        const stage = document.querySelector(".comic-stage");
        const label = [look,innerWidth,mode].join(" ");
        if (!stage.innerText.includes(mode === "error" ? "did not answer" : "Open with noise") ||
            (mode === "web" && stage.querySelectorAll(".web-sources a").length !== 9)) issues.push(label+" invalid fixture");
        if (stage.scrollHeight > stage.clientHeight+1) issues.push(label+" overflow "+(stage.scrollHeight-stage.clientHeight)+" "+[...el("comicGrid").children].map(p=>p.offsetHeight));
        for (const node of stage.querySelectorAll(".comic-say,button,a")) {
          if (!node.offsetWidth) continue;
          const r = node.getBoundingClientRect();
          if (r.left < 0 || r.right > innerWidth+1 || r.bottom > stage.getBoundingClientRect().bottom+1 ||
              node.scrollWidth>node.clientWidth+1) issues.push(label+" covered "+node.className+" "+node.innerText.slice(0,20));
        }
      }
      currentState.messages = original;
      currentState.approvals = [];
      renderState();
      return issues;
    },look));
  }
  for (const [width,height] of [[829,1036],[390,844],[907,1053],[1366,900],[1920,1000]]) {
    await command("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
    errors.push(...await evaluate(async () => {
      const issues = [];
      await document.fonts.ready;
      currentState = structuredClone(window.fitFixture);
      renderState();
      await new Promise(r=>setTimeout(r,300));
      const stage = document.querySelector(".comic-stage");
      stage.scrollTop = 0;
      const grid = el("comicGrid");
      if (grid.children.length !== 4 || !grid.innerText.includes("Open with noise")) issues.push("look fixture missing");
      if (document.documentElement.scrollWidth > innerWidth)
        issues.push("look width " + innerWidth);
      for (const item of document.querySelectorAll("#comicGrid .comic-say, #comicGrid button, .deck-header button, .composer-pill button")) {
        if (!item.checkVisibility() || item.disabled) continue;
        const text = item.classList.contains("comic-say");
        if (text && (item.scrollWidth > item.clientWidth+1 || item.getBoundingClientRect().right > innerWidth || item.getBoundingClientRect().left < 0)) issues.push("clipped text " + innerWidth);
        if (text) continue;
        item.scrollIntoView({block:"nearest",behavior:"instant"});
        const r=item.getBoundingClientRect();
        if (r.width<43.9 || r.height<43.9 || !item.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))
          issues.push("tap " + innerWidth + " " + (item.id||item.className) + " " + r.width + "x" + r.height);
      }
      stage.scrollTop=0;
      return issues;
    }));
    if (width <= 907) await captureShot(look+"-"+width+".png");
  }
}

async function main() {
  const { targetInfos } = await command("Target.getTargets");
  const targetId = targetInfos.find((t) => t.type === "page").targetId;
  ({ sessionId } = await command("Target.attachToTarget", { targetId, flatten: true }));
  await command("Network.setBypassServiceWorker", { bypass: true });
  await command("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await command("Page.navigate", { url });
  await waitForApp();

  const errors = [];
  errors.push(...(await evaluate(runComicChecks)));
  await evaluate(async () => {
    hostChoice = "hood";
    calmPref = true;
    syncMediaMotion();
    hostFace.speak("gemini");
    await new Promise(r => setTimeout(r,150));
    const face = document.querySelector(".living-face");
    if (face?.dataset.face !== "speak" || !face.offsetWidth) throw Error("Missing speaking face");
    const pixels = face.toDataURL();
    await new Promise(r => setTimeout(r,160));
    if (pixels !== face.toDataURL()) throw Error("Calm face moved");
    hostFace.speak("");
    hostFace.busy(true);
    if (face.dataset.face !== "think") throw Error("Missing thinking face");
    hostFace.busy(false);
  });
  console.log("Opacity test", JSON.stringify(await evaluate(() => window.opacityResult)));

  await command("Emulation.setDeviceMetricsOverride", {width:907,height:1053,deviceScaleFactor:1,mobile:false});
  errors.push(...await evaluate(checkFixes, JSON.parse(fs.readFileSync(path.join(__dirname,"warnings.json"),"utf8"))));


  // Prepare a clean rich 3-AI + Host summary round + pending approval for all 5 size checks & screenshots!
  await evaluate(async () => {
    await sendLiveChat("XSS_AND_LONG_TEST", "all");
    // Also inject a realistic visual pending approval card in state for the Do-this-now layout check
    currentState.approvals = [
      { id: 777, kind: "plan", status: "pending", summary: "Turn the room echo down before final export." },
    ];
    currentState.project.name = "Team Test";
    currentState.project.last_gate = null;
    renderState();
  });

  // 907px with an approval, short replies and either top speaker on its own row.
  for (const speaker of ["claude","gemini"]) {
    const layout = await evaluate(async speaker => {
      const emit = e => comicView.onLiveEvent(e);
      comicView.startLiveTurn("all");
      emit({type:"user_message",message:{id:990,sender:"zilla",content:"Is the mix ready?"}});
      emit({type:"thinking",agents:["claude","gemini","gpt"]});
      emit({type:"agent_delta",agent:speaker,delta:"Almost ready. Turn the echo down first."});
      for (const agent of ["claude","gemini","gpt"].filter(a => a !== speaker)) {
        emit({type:"agent_reply",agent,ok:true,message:{sender:agent,kind:"chat",content:"The levels sound good."}});
      }
      await new Promise(r => setTimeout(r, 350));
      const stage = document.querySelector(".comic-stage");
      const panels = [...el("comicGrid").children];
      return {overflow:stage.scrollHeight-stage.clientHeight,
        seats:panels.map(p=>p.dataset.seat).join(","),
        rows:new Set(panels.map(p=>p.offsetTop)).size,
        big:el("comicGrid").querySelector(".is-big")?.dataset.seat};
    }, speaker);
    console.log("907x1053", speaker, JSON.stringify(layout));
    if (layout.overflow > 1 || layout.rows !== 4 || layout.big !== speaker || layout.seats !== "claude,gemini,gpt,host") {
      errors.push("Short round does not fit for " + speaker);
    }
    if (speaker === "claude") await captureShot("claude-907x1053.png");
    await evaluate(() => comicView.finishLiveTurn());
  }

  // Check ALL 5 required sizes (Rule 15): 390x660, 390x844, 907x1053, 1280x860, 1920x1000
  const sizes = [
    [390, 660],
    [390, 844],
    [829, 1036],
    [907, 1053],
    [1280, 860],
    [1920, 1000],
  ];
  for (const [w, h] of sizes) {
    await command("Emulation.setDeviceMetricsOverride", {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: w <= 420,
    });
    await new Promise((r) => setTimeout(r, 160));
    errors.push(...await evaluate(checkMoreMenu));
    errors.push(...await evaluate(checkRealWindow));
    const sizeIssues = await evaluate(new Function(`return (${checkSize.toString()})(${w}, ${h})`));
    errors.push(...sizeIssues);
    // Keep the long/code/URL checks above. For visual comparison use the
    // drawing's conversation, rendered by the real controller with fake data.
    if (shotDir) {
      await evaluate(() => {
        window.testMessages = currentState.messages;
        currentState.messages = [
          {sender:"zilla",kind:"chat",content:"Is the mix ready?"},
          {sender:"claude",kind:"chat",content:"The vocals sound clear. I would lower the room echo before exporting the final mix.", model:"claude-opus-4"},
          {sender:"gemini",kind:"chat",content:"The levels look good. I can check the new mix on headphones once the echo is lower.", model:"gemini-4-neon-high"},
          {sender:"gpt",kind:"chat",content:"Wait. Turn the echo down first. The room is at 47, and 10 is enough."},
          {sender:"claude",kind:"speaker_summary",content:"We agree the echo needs to come down. Gemini will check the mix on headphones. Please approve the change."}
        ];
        comicView.render({forceRebuild:true});
        document.querySelector(".comic-stage").scrollTop = 0;
      });
      await new Promise(r => setTimeout(r, 350));
    }
    await captureShot(`comic-${w}x${h}.png`);
    if (shotDir && w === 907) {
      await evaluate(() => {
        const [question, claude, gemini, gpt] = currentState.messages;
        comicView.startLiveTurn("all");
        comicView.onLiveEvent({type:"user_message",message:{...question,id:500}});
        comicView.onLiveEvent({type:"thinking",agents:["claude","gemini","gpt"]});
        for (const message of [claude,gemini]) {
          comicView.onLiveEvent({type:"agent_reply",agent:message.sender,message,ok:true});
        }
        comicView.onLiveEvent({type:"agent_delta",agent:"gpt",delta:gpt.content});
      });
      await new Promise(r => setTimeout(r, 400));
      await captureShot("comic-talking-907x1053.png");
      await evaluate(() => comicView.finishLiveTurn());
    }
    if (shotDir && w !== 1920) await evaluate(() => {
      currentState.messages = window.testMessages;
      comicView.render({forceRebuild:true});
    });
  }

  // Also capture One-at-a-time screenshot at 1280x860
  if (shotDir) {
    await command("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await evaluate(() => {
      const p = document.querySelector('.comic-panel[data-seat="gpt"]');
      if (p) p.click();
    });
    await new Promise((r) => setTimeout(r, 200));
    await captureShot("comic-one-at-a-time-1280x860.png");
    await evaluate(() => comicView.closeReader({ restoreFocus: false }));
  }

  // Use the real form and streaming endpoint with the offline web adapters.
  for (const [width, height] of [[829,1036], [390,844]]) {
    await command("Emulation.setDeviceMetricsOverride", {width,height,deviceScaleFactor:1,mobile:false});
    errors.push(...await evaluate(async () => {
      const issues = [];
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      const click = node => {
        node.scrollIntoView({block: "nearest"});
        const r = node.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x+r.width/2, r.y+r.height/2);
        if (!node.contains(hit)) throw Error(node.id + " is covered by " + hit?.id);
        node.click();
      };
      voiceEnabled = false;
      click(el("btnComicMore"));
      await delay(250);
      click(el("comicMoreUseTools"));
      click(el("comicMoreWeb"));
      if (!webOn() || !el("comicMoreUseTools").checked || !el("chkUseTools").checked) issues.push("Files and web together");
      click(el("comicMoreUseTools"));
      click(el("btnCloseComicMore"));
      pickTarget("all");
      el("chatInput").value = "When did Apollo 11 land on the Moon?";
      click(el("btnSend"));
      const until = performance.now() + 10000;
      const grid = el("comicGrid");
      while (hasRequests() && !grid.innerText.includes("Apollo 11 landed") && performance.now() < until) await delay(30);
      if (!hasRequests() || !grid.innerText.includes("Apollo 11 landed") ||
          !el("webProgress").innerText.includes("Searching the web...") || !el("btnStop").checkVisibility()) {
        issues.push("first answer, progress and Stop visible while Gemini still searching");
      }
      while (hasRequests() && performance.now() < until) await delay(30);
      await delay(350);
      if (hasRequests() || !webOn() || !/\d+\.\ds/.test(el("webProgress").innerText)) issues.push("elapsed time or Web state");
      const panel = name => grid.querySelector('.comic-panel[data-seat="' + name + '"]');
      const links = [...grid.querySelectorAll(".web-sources a")];
      if (innerWidth <= 520 && links.some(a => a.getBoundingClientRect().height < 44)) issues.push("phone source targets under 44px");
      if (links.length !== 3 || links.some(a => !a.checkVisibility() || !a.href.startsWith("https:"))) issues.push("clickable sources");
      if (!panel("gemini")?.innerText.includes("No sources given")) issues.push("missing source label");
      if (/worked this time|check NASA|available now/.test(grid.innerText)) issues.push("preamble in preview");
      const full = panel("claude").querySelector("[data-read-all]");
      click(full);
      if (!el("comicReaderBody").innerText.includes("worked this time")) issues.push("full answer must keep intro");
      comicView.closeReader();
      const saved = speakText;
      let spoken = "";
      try {
        speakText = text => { spoken = text; };
        click(panel("gpt").querySelector("[data-comic-play]"));
      } finally { speakText = saved; }
      if (!spoken.includes("Apollo") || /https?:|nasa\.gov/i.test(spoken)) issues.push("voice read URLs");
      const attach = panel("gpt").querySelector(".web-sources button");
      click(attach);
      const label = el("withAnswer");
      if (!label.checkVisibility() || !label.innerText.includes("With the web answer from GPT") ||
          webOn() || !el("chkUseTools").checked) issues.push("attach web answer");
      click(label.querySelector("button"));
      if (label.checkVisibility() || el("chkUseTools").checked) issues.push("remove web answer");
      click(attach);
      const beforePick = (currentState?.messages || []).length;
      el("chatInput").value = "What does this project do?";
      click(el("btnSend"));
      const pickUntil = performance.now() + 4000;
      while (!el("roundNotice").querySelector(".file-pick-chip") && performance.now() < pickUntil) await delay(30);
      if (!el("roundNotice").innerText.includes("Which file?") ||
          !el("roundNotice").innerText.includes("readme.md") ||
          !el("roundNotice").querySelector(".file-pick-chip") ||
          hasRequests() || !label.checkVisibility() ||
          (currentState?.messages || []).length !== beforePick) {
        issues.push("web answer without file name must show file list and not send");
      }
      el("chatInput").value = "Compare with readme.md";
      click(el("btnSend"));
      const attachedUntil = performance.now() + 10000;
      while (hasRequests() && performance.now() < attachedUntil) await delay(30);
      if (label.checkVisibility() || el("chkUseTools").checked) issues.push("one use only");
      const beforeNormal = (currentState?.messages || []).length;
      el("chkUseTools").checked = true;
      el("chatInput").value = "What does this project do?";
      click(el("btnSend"));
      const normalUntil = performance.now() + 10000;
      while (hasRequests() && performance.now() < normalUntil) await delay(30);
      await delay(100);
      const afterNormal = currentState?.messages || [];
      if (el("roundNotice").innerText.includes("Which file?") ||
          el("roundNotice").querySelector(".file-pick-chip") ||
          afterNormal.length <= beforeNormal ||
          !afterNormal.some(m => m.sender === "zilla" && m.content === "What does this project do?")) {
        issues.push("normal Use files without file name must send");
      }
      el("chkUseTools").checked = false;
      return issues;
    }));
    await captureShot("web-" + width + "x" + height + ".png");
    await evaluate(() => setWeb(false));
  }

  // Check Comic / List persistence across full page reload
  await evaluate(() => setViewMode("list"));
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();
  const listPersisted = await evaluate(() => document.body.classList.contains("view-list"));
  if (!listPersisted) errors.push("List view mode did not persist after reload");

  await evaluate(() => setViewMode("comic"));
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();
  const comicPersisted = await evaluate(() => document.body.classList.contains("view-comic"));
  if (!comicPersisted) errors.push("Comic view mode did not persist after reload");

  await checkLook("alien", errors);
  // Keep the other animations still to isolate the resting host.
  await evaluate(() => {
    document.body.classList.remove("calm");
    hostFace.busy(false);
    hostFace.refresh();
  });
  await command("Performance.enable");
  const sampleCPU = async () => {
    const {metrics} = await command("Performance.getMetrics");
    return Object.fromEntries(metrics.map(m=>[m.name,m.value]));
  };
  const startCPU = await sampleCPU();
  await new Promise(resolve => setTimeout(resolve,5000));
  const endCPU = await sampleCPU();
  console.log("Resting host renderer CPU percent",100*(endCPU.ThreadTime-startCPU.ThreadTime)/(endCPU.Timestamp-startCPU.Timestamp));
  await command("Performance.disable");
  await evaluate(() => {
    el("btnViewList").click();
    el("btnComicMore").click();
    el("comicMoreSettings").click();
    document.querySelector('[data-settings-section="look"]').click();
    const look = document.querySelector('[data-look-choice="alien"]');
    if (!look.checkVisibility() || !look.classList.contains("on") || el("deckLook").value !== "alien")
      throw Error("Default look in Settings");
    document.querySelector('[data-look-choice="punk"]').click();
    if (!document.body.classList.contains("comic-theme-punk")) throw Error("List look");
    el("settingsClose").click();
    el("btnViewComic").click();
  });
  await command("Page.enable");
  await command("Page.addScriptToEvaluateOnNewDocument", {source:
    "requestAnimationFrame(function frame(){if(!document.body?.querySelector('main')) return requestAnimationFrame(frame); window.firstLook=document.body.className;})"});
  await command("Page.reload", {ignoreCache:true});
  await waitForApp();
  await evaluate(async () => {
    await new Promise(requestAnimationFrame);
    if (!window.firstLook?.includes("comic-theme-punk") || el("deckLook").value !== "punk")
      throw Error("Punk missing on first rendered frame " + window.firstLook + "/" + el("deckLook").value);
    el("btnFocus").click();
    if (!focusController.isActive() || !document.body.classList.contains("comic-theme-punk")) throw Error("Focus look");
    focusController.leave({restoreFocus:false});
  });
  await checkLook("punk", errors);
  await evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r,ms));
    while (hostChoice !== "roadie") swapHost();
    const canvas = document.querySelector(".living-face");
    const pose = async (want, why) => {
      for (let i=0; i<80 && canvas.dataset.pose !== want; i++) await wait(50);
      if (canvas.dataset.pose !== want) throw Error(why+", got "+canvas.dataset.pose);
    };
    for (let i=0; i<100 && !hostRobots.ready("roadie"); i++) await wait(50);
    const calmState = {messages: [], project: {id: -1}, missing_cards: []};
    const update = hostFace.update;
    hostFace.update = () => {}; // the page keeps polling, it must not change this state
    update({...calmState, approvals: []});
    const wasCalm = document.body.classList.contains("calm");
    document.body.classList.remove("calm");
    // The hands follow the mood.
    for (const [mood,hands] of [["happy","thumb"],["roll","palm"],["conf","shrug"],["music","rock"]]) {
      hostFace.pulse(mood);
      await pose(hands,"Roadie's hands for "+mood);
    }
    update({...calmState, approvals: [{status: "pending"}]});
    hostFace.speak("claude");
    await pose("talk","No hands while talking");
    document.body.classList.add("calm");
    await wait(200);
    if (canvas.dataset.pose !== "rest") throw Error("Calm mode moves, got "+canvas.dataset.pose);
    // One quiet change of the face is fine, when a mood ends or on a slow computer. Then he stands still.
    let still = canvas.toDataURL(), changes = 0;
    for (let calmFor=0; calmFor<5; calmFor++) {
      await wait(200);
      if (still === canvas.toDataURL()) continue;
      if (++changes > 3) throw Error("Calm mode moves");
      still = canvas.toDataURL();
      calmFor = -1;
    }
    document.body.classList.remove("calm");
    update({...calmState, approvals: [], messages: [{id: 1, sender: "system", kind: "error", content: "Failed"}]});
    hostFace.speak("gpt");
    for (let i=0; i<50; i++) {
      await wait(50);
      if (i > 8 && canvas.dataset.pose !== "rest") throw Error("Hands next to an error");
    }
    // The lamp stands still. When he turns, the light moves over his helmet.
    const helmet = side => {
      const c = document.createElement("canvas");
      c.width = 472;
      c.height = 560;
      const x = c.getContext("2d");
      x.scale(.5,.5);
      hostRobots.draw(x,{who:"roadie",f:{m:{},cup:0},t:performance.now()/1000,still:false,L:0,speaking:"",color:"#c0708c",pose:"",scale:.5,gx:0,move:{turn:0,side},face() {}});
      const light = left => x.getImageData(left,215,30,30).data.reduce((sum,v,i) => i%4 === 3 ? sum : sum+v,0);
      const shift = side*.35;
      return light(Math.round(176+shift))/light(Math.round(266+shift));
    };
    const before = hostRobots.light();
    const canMove = hostRobots.light("moving") === "moving"; // not without WebGL
    const [turnedLeft,turnedRight] = [helmet(-40),helmet(40)];
    hostRobots.light("still");
    const fixed = helmet(0);
    hostRobots.light(before);
    window.robotLight = [canMove,turnedLeft,turnedRight,fixed];
    if ((canMove && Math.abs(turnedLeft-turnedRight) < .3) || !(fixed > 1)) throw Error("Light does not move: "+[turnedLeft,turnedRight,fixed]);
    // The tape machine has no arms.
    swapHost();
    for (let i=0; i<100 && !hostRobots.ready("tape"); i++) await wait(50);
    update({...calmState, approvals: []});
    hostFace.speak("");
    hostFace.pulse("happy");
    await wait(400);
    if (hostChoice !== "tape" || canvas.dataset.pose !== "rest") throw Error("Tape machine "+hostChoice+" "+canvas.dataset.pose);
    hostFace.update = update;
    document.body.classList.toggle("calm", wasCalm);
    swapHost();
    if (hostChoice !== "hood") throw Error("Three hosts, then the first again");
  });
  console.log("Robot light: moving, turned left, turned right, still", await evaluate(() => window.robotLight));
  await evaluate(() => {
    const grid = el("comicGrid");
    const paper = grid.querySelector(".comic-paper");
    if (!getComputedStyle(paper).filter.includes("rough") || !paper.children[1].getAttribute("d").startsWith("M8 ") ||
        !grid.querySelector(".comic-host-img").src.endsWith("/punk_blank.webp") ||
        !grid.querySelector(".comic-outline") || grid.querySelector(".comic-art mask") ||
        !grid.querySelector(".comic-art image").getAttribute("href").includes("shell_punk3") ||
        !getComputedStyle(grid.querySelector(".comic-tag-picker")).fontFamily.includes("Permanent Marker") ||
        !getComputedStyle(grid.querySelector(".comic-say")).fontFamily.includes("Atkinson")) throw Error("Punk artwork");
  });
  await evaluate(() => {
    const visible = node => node.checkVisibility() && node.getBoundingClientRect().width > 0;
    for (const [open, selector, close] of [
      ["btnMap","aside.right","btnCloseMap"], ["btnSound","#soundPanel","btnCloseSound"],
      ["btnComicMore","#comicMorePanel","btnCloseComicMore"]
    ]) {
      el(open).click();
      const panel = document.querySelector(selector);
      if (!visible(panel) || getComputedStyle(panel).backgroundColor !== "rgb(18, 5, 31)") throw Error(selector);
      el(close).click();
    }
    el("btnComicMore").click();
    el("comicMoreSettings").click();
    document.querySelector('[data-settings-section="read"]').click();
    const preview = el("settingsReadingPreview");
    if (!visible(preview)) throw Error("Reading preview");
    for (const [paper, color] of [["cream","rgb(246, 241, 228)"],["white","rgb(255, 255, 255)"],["dark","rgb(21, 10, 32)"]]) {
      document.querySelector('[data-read-mirror-attr="read-paper"][data-read-mirror-val="'+paper+'"]').click();
      if (getComputedStyle(preview).backgroundColor !== color) throw Error("Reading " + paper);
    }
    document.querySelector('[data-read-mirror-attr="read-font"][data-read-mirror-val="lexend"]').click();
    document.querySelector('[data-read-mirror-attr="read-size"][data-read-mirror-val="xl"]').click();
    const style = getComputedStyle(document.querySelector(".comic-say"));
    if (!style.fontFamily.includes("Lexend") || parseFloat(style.fontSize)<=18) throw Error("Reading font override");
    document.querySelector('[data-read-mirror-attr="read-font"][data-read-mirror-val="atkinson"]').click();
    document.querySelector('[data-read-mirror-attr="read-size"][data-read-mirror-val="md"]').click();
    el("settingsClose").click();
  });
  await evaluate(async () => {
    if (getComputedStyle(el("btnViewComic")).boxShadow === "none" ||
        getComputedStyle(el("btnSend")).boxShadow === "none" ||
        getComputedStyle(el("btnViewList")).boxShadow !== "none") throw Error("Button glow");
    const saved = {fetch,Audio,MediaSource};
    const choice = voiceChoice;
    voiceChoice = "coach12";
    window.MediaSource = undefined;
    window.fetch = async () => new Response(new Blob(["offline"],{type:"audio/mpeg"}));
    window.Audio = class extends EventTarget {
      async play() { this.dispatchEvent(new Event("playing")); }
      pause() { this.dispatchEvent(new Event("pause")); }
    };
    try {
      for (const [seat,color] of [["claude","255, 145, 66"],["gemini","143, 182, 255"],["gpt","95, 220, 162"]]) {
        const panel = document.querySelector('.comic-panel[data-seat="'+seat+'"]');
        const filter = () => getComputedStyle(panel.querySelector(".comic-paper")).filter;
        const idle = filter();
        panel.querySelector("[data-comic-play]").click();
        await new Promise(r=>setTimeout(r,100));
        if (!filter().includes(color) || idle===filter()) throw Error("Missing speaking glow " + seat + filter());
        if (seat==="gemini") activeVoiceAudio.onended();
        else stopSpeaking();
        if (filter()!==idle) throw Error("Stuck glow " + seat);
      }
      const title = el("projTitle");
      title.textContent = "Very long project ".repeat(20);
      if (title.scrollWidth <= title.clientWidth || getComputedStyle(title).textOverflow!=="ellipsis" ||
          getComputedStyle(title.parentElement).filter==="none" || getComputedStyle(el("topLogo")).filter==="none")
        throw Error("Title overflow or logo glow");
    } finally {
      stopSpeaking();
      Object.assign(window,saved);
      voiceChoice = choice;
    }
  });
  if (errors.length) throw Error(errors.join("; "));
  console.log("Comic View Chrome tests passed across all 6 sizes (390x660, 390x844, 829x1036, 907x1053, 1280x860, 1920x1000)");
}

process.exitCode = 1;
main()
  .then(() => (process.exitCode = 0))
  .catch(console.error)
  .finally(() => {
    sessionId = undefined;
    command("Browser.close").catch(() => {});
  });
