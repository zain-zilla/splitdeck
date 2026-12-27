// Run with test_reading_settings.py. Always runs headless with --mute-audio.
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

async function testReadingInteractions() {
  const failures = [];
  const check = (ok, label) => {
    if (!ok) failures.push(label);
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const hitClick = (node, label) => {
    if (!node) return failures.push("missing " + label);
    node.scrollIntoView({ block: "nearest", inline: "nearest" });
    const r = node.getBoundingClientRect();
    if (r.height < 43.5 || r.width < 43.5) {
      failures.push(`${label} under 44px: ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!top || (top !== node && !node.contains(top))) {
      failures.push(`${label} covered by ${top ? top.outerHTML.slice(0, 80) : "nothing"}`);
    }
    node.click();
  };
  const parseRgb = (str) => {
    const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  };
  const lum = ([r, g, b]) => {
    const lin = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  const contrast = (fg, bg) => {
    const l1 = lum(parseRgb(fg));
    const l2 = lum(parseRgb(bg));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  await document.fonts.ready;

  // Capture panel node identity BEFORE changing any reading settings (must never rebuild!)
  const claudePanelBefore = document.querySelector('#comicGrid .comic-panel[data-seat="claude"]');
  const sayBefore = claudePanelBefore.querySelector(".comic-say");
  const baseFontSize = parseFloat(getComputedStyle(sayBefore).fontSize);
  const titleFontBefore = getComputedStyle(el("projTitle")).fontFamily;

  // 1. Open Reading from More menu (real hit-tested click!)
  hitClick(el("btnComicMore"), "More button");
  await wait(80);
  const openReading = async () => {
    hitClick(el("comicMoreSettings"), "More -> Settings");
    await wait(80);
    hitClick(document.querySelector('[data-settings-section="read"]'), "Settings -> Reading");
    await wait(580);
    check(el("settingsView").getAttribute("aria-hidden") === "false" &&
      el("settingsReadingPreview").checkVisibility(), "Reading opened in Settings");
  };
  await openReading();

  // 2. Test all 3 papers for real >= 7:1 contrast on actual rendered surfaces (and AI accent colors unchanged!)
  const aiAccentBefore = getComputedStyle(claudePanelBefore).getPropertyValue("--panel-accent").trim();
  for (const paper of ["cream", "gray", "dark"]) {
    hitClick(document.querySelector(`[data-read-mirror-attr="read-paper"][data-read-mirror-val="${paper}"]`), `Paper ${paper}`);
    await wait(60);
    const exStyle = getComputedStyle(el("settingsReadingPreview"));
    const ratioEx = contrast(exStyle.color, exStyle.backgroundColor);
    check(ratioEx >= 7.0, `Paper ${paper} example contrast >= 7:1 (got ${ratioEx.toFixed(2)})`);
    const nowStyle = getComputedStyle(el("comicNowBar"));
    const ratioNow = contrast(nowStyle.color, nowStyle.backgroundColor);
    check(ratioNow >= 7.0, `Paper ${paper} Do-this-now contrast >= 7:1 (got ${ratioNow.toFixed(2)})`);
    const aiAccentAfter = getComputedStyle(claudePanelBefore).getPropertyValue("--panel-accent").trim();
    check(aiAccentAfter === aiAccentBefore, `Paper ${paper} kept Claude AI color unchanged`);
  }
  hitClick(document.querySelector('[data-read-mirror-attr="read-paper"][data-read-mirror-val="cream"]'), "Paper cream restore");
  await wait(40);

  // 3. Test Easy read preset: Lexend, A+ (115%), More line (1.65), More letter (0.04em), Short (45ch)
  hitClick(document.querySelector('[data-read-mirror-attr="read-preset"][data-read-mirror-val="easy_read"]'), "Easy read preset");
  await wait(120);
  const csEasy = getComputedStyle(sayBefore);
  check(csEasy.fontFamily.toLowerCase().includes("lexend"), "Easy read switched text font to Lexend");
  check(parseFloat(csEasy.fontSize) > baseFontSize * 1.1, "Easy read enlarged text size (A+)");
  check(Math.abs(parseFloat(csEasy.lineHeight) / parseFloat(csEasy.fontSize) - 1.65) < 0.08, "Easy read set 1.65 line space");
  check(parseFloat(csEasy.letterSpacing) > 0.5, "Easy read widened letter space");
  check(csEasy.fontStyle === "normal" && csEasy.textAlign === "left", "No italics and never justified");
  check(getComputedStyle(el("projTitle")).fontFamily === titleFontBefore, "Title font stayed Unbounded");

  // 4. Test Short vs Wide line width visibly changes rendered width on GPT wide bubble
  const gptSay = document.querySelector('.comic-panel[data-seat="gpt"] .comic-say');
  const shortWidth = gptSay.getBoundingClientRect().width;
  hitClick(document.querySelector('[data-read-mirror-attr="read-measure"][data-read-mirror-val="wide"]'), "Wide line width");
  await wait(80);
  const wideWidth = gptSay.getBoundingClientRect().width;
  check(wideWidth > shortWidth + 40, `Wide line width grew rendered text (${Math.round(shortWidth)} -> ${Math.round(wideWidth)})`);
  check(document.querySelector('[data-read-mirror-attr="read-preset"][data-read-mirror-val="my_own"]').getAttribute("aria-pressed") === "true", "Tweaking activated My own preset");

  // 5. Test A++ and Most line space + verify input box and reader also reflect settings
  hitClick(document.querySelector('[data-read-mirror-attr="read-size"][data-read-mirror-val="xl"]'), "Text size A++");
  hitClick(document.querySelector('[data-read-mirror-attr="read-leading"][data-read-mirror-val="most"]'), "Line space Most");
  await wait(80);
  const csBig = getComputedStyle(sayBefore);
  check(parseFloat(csBig.fontSize) >= baseFontSize * 1.25, "A++ visibly scaled text to ~130%");
  check(Math.abs(parseFloat(csBig.lineHeight) / parseFloat(csBig.fontSize) - 1.85) < 0.08, "Most set 1.85 line space");
  const csInput = getComputedStyle(el("chatInput"));
  check(csInput.fontFamily.toLowerCase().includes("lexend") && parseFloat(csInput.fontSize) >= 21, "Message box uses reading font and A++ size");

  // 6. Verify ZERO panel rebuilds & opacity stayed 100%
  const claudePanelAfter = document.querySelector('#comicGrid .comic-panel[data-seat="claude"]');
  check(claudePanelBefore === claudePanelAfter, "Changing settings did NOT rebuild panels");
  check(Number(getComputedStyle(claudePanelAfter).opacity) === 1, "Panel opacity stayed 100%");

  // 7. Close Reading panel via Esc, then verify opening from Sound panel top button
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await wait(60);
  check(el("settingsView").getAttribute("aria-hidden") === "true", "Esc closed Settings");

  setSoundOpen(true);
  await wait(580);
  hitClick(el("btnSoundOpenReading"), "Sound -> Reading button");
  await wait(580);
  check(el("readingPanel").classList.contains("open") && !el("soundPanel").classList.contains("open"), "Reading button in Sound panel opened Reading");
  hitClick(el("btnCloseReading"), "Close Reading");
  await wait(120);

  // 8. List view: Reading opens from More, and List uses the selected paper.
  setViewMode("list");
  await wait(120);
  hitClick(el("btnComicMore"), "List More");
  await wait(100);
  await openReading();
  hitClick(document.querySelector('[data-read-mirror-attr="read-paper"][data-read-mirror-val="dark"]'), "Paper Dark in List");
  await wait(80);
  const listBody = document.querySelector("#messagesList .msg-body");
  const listCs = getComputedStyle(listBody);
  check(listCs.fontFamily.toLowerCase().includes("lexend"), "List body uses Lexend");
  check(contrast(listCs.color, listCs.backgroundColor) >= 7.0, "List Dark paper contrast >= 7:1");
  hitClick(el("settingsClose"), "Close Settings in List");
  await wait(60);
  setViewMode("comic");
  await wait(100);

  return failures;
}

async function checkBiggestAtSize(width, height) {
  const issues = [];
  await document.fonts.ready;
  syncLayoutMode();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  await new Promise((r) => setTimeout(r, 80));

  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    issues.push(`horizontal overflow at ${width}x${height}: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
  }
  const formRect = el("chatForm").getBoundingClientRect();
  if (formRect.bottom > window.innerHeight + 2) {
    issues.push(`composer cut off at ${width}x${height}: ${formRect.bottom} > ${window.innerHeight}`);
  }
  const panels = [...document.querySelectorAll("#comicGrid .comic-panel")];
  for (const p of panels) {
    const say = p.querySelector(".comic-say");
    const bubble = p.querySelector(".comic-bubble");
    if (say && say.scrollWidth > say.clientWidth + 2) {
      issues.push(`say horizontal overflow in ${p.dataset.seat} at ${width}x${height}`);
    }
    if (bubble && !bubble.querySelector(".comic-paper path[d*='Q']")) {
      issues.push(`missing bubble tail in ${p.dataset.seat} at ${width}x${height}`);
    }
    if (!p.querySelector(document.body.classList.contains("comic-theme-punk") ? ".comic-outline" : ".comic-art mask polygon")) {
      issues.push(`missing panel shape in ${p.dataset.seat} at ${width}x${height}`);
    }
    // Check no text bubble sits under orb or host picture
    const pic = p.querySelector(".comic-orb-img, .comic-host-img");
    if (bubble && pic) {
      const br = bubble.getBoundingClientRect();
      const pr = pic.getBoundingClientRect();
      const overlapX = Math.max(0, Math.min(br.right, pr.right) - Math.max(br.left, pr.left));
      const overlapY = Math.max(0, Math.min(br.bottom, pr.bottom) - Math.max(br.top, pr.top));
      if (overlapX > 24 && overlapY > 24) {
        issues.push(`text bubble overlaps picture in ${p.dataset.seat} at ${width}x${height} (${Math.round(overlapX)}x${Math.round(overlapY)})`);
      }
    }
  }
  return issues;
}

(async () => {
  const { targetId } = await command("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await command("Target.attachToTarget", { targetId, flatten: true }));
  await command("Page.enable");
  await command("Runtime.enable");
  await command("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

  await command("Page.navigate", { url });
  await waitForApp();
  await evaluate(() => localStorage.removeItem("splitdeck.reading.v2"));
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();

  const errors = [];
  errors.push(...(await evaluate(testReadingInteractions)));

  // Reload and verify ALL chosen settings persisted (Lexend, A++, Most line, More letter, Wide, Dark)!
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();
  const persisted = await evaluate(() => {
    const say = document.querySelector('#comicGrid .comic-panel[data-seat="claude"] .comic-say');
    const cs = getComputedStyle(say);
    return {
      paper: document.body.dataset.paper,
      font: cs.fontFamily,
      leading: Number((parseFloat(cs.lineHeight) / parseFloat(cs.fontSize)).toFixed(2)),
      scale: document.body.style.getPropertyValue("--read-scale").trim(),
      measure: document.body.style.getPropertyValue("--read-measure").trim(),
    };
  });
  if (persisted.paper !== "dark" || !persisted.font.toLowerCase().includes("lexend") || persisted.scale !== "1.3" || persisted.measure !== "75ch" || Math.abs(persisted.leading - 1.85) > 0.08) {
    errors.push("Reading settings did not persist after reload: " + JSON.stringify(persisted));
  }

  // Check biggest text (A++ + Most + More + Wide + Dark) at ALL SIX viewport sizes!
  const sixSizes = [
    [390, 660],
    [390, 844],
    [829, 1036],
    [907, 1053],
    [1280, 860],
    [1920, 1000],
  ];
  for (const [w, h] of sixSizes) {
    await command("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
    await new Promise((r) => setTimeout(r, 150));
    errors.push(...(await evaluate(new Function(`return (${checkBiggestAtSize.toString()})(${w}, ${h})`))));
  }

  // Also test Reset returns everything to Normal + Dark and persists!
  await command("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await evaluate(async () => {
    setReadingOpen(true);
    await new Promise((r) => setTimeout(r, 80));
    el("btnReadingReset").click();
    await new Promise((r) => setTimeout(r, 60));
    el("btnCloseReading").click();
  });
  await command("Page.reload", { ignoreCache: true });
  await waitForApp();
  const afterReset = await evaluate(() => ({
    paper: document.body.dataset.paper,
    font: document.body.style.getPropertyValue("--read-font"),
    scale: document.body.style.getPropertyValue("--read-scale"),
    leading: document.body.style.getPropertyValue("--read-leading"),
    tracking: document.body.style.getPropertyValue("--read-tracking"),
    measure: document.body.style.getPropertyValue("--read-measure"),
  }));
  if (afterReset.paper !== "dark" || !afterReset.font.includes("Atkinson") || afterReset.scale !== "1" || afterReset.leading !== "1.45" || afterReset.tracking !== "0.01em" || afterReset.measure !== "60ch") {
    errors.push("Reset did not restore all defaults: " + JSON.stringify(afterReset));
  }

  if (errors.length) throw Error(errors.join("\n"));
  chrome.kill();
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
