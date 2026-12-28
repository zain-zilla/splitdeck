const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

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

async function sendKey(key, code, vk) {
  await cmd("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  });
  await cmd("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
  });
}

async function captureShot(filename) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const r = await cmd("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, filename), Buffer.from(r.data, "base64"));
}

const EXPECTED_SECTION_COLORS = {
  look: "rgb(255, 138, 192)",
  voice: "rgb(255, 176, 92)",
  read: "rgb(255, 226, 122)",
  ais: "rgb(143, 232, 189)",
  web: "rgb(141, 195, 255)",
  code: "rgb(196, 165, 255)",
  help: "rgb(217, 210, 220)",
};

const SIX_SIZES = [
  [390, 780],
  [700, 900],
  [829, 1036],
  [907, 1053],
  [1366, 768],
  [1920, 1000],
];

async function checkAccessibilityAndLayoutMatrix() {
  const sectionKeys = Object.keys(EXPECTED_SECTION_COLORS);

  for (const look of ["alien", "punk"]) {
    await evalFn((theme) => {
      const sel = document.getElementById("deckLook");
      sel.value = theme;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }, look);

    for (const [w, h] of SIX_SIZES) {
      await setViewport(w, h);

      // On <700px check list-first behavior: Back hidden, nav visible, main hidden
      if (w < 700) {
        await evalFn(() => {
          window.SplitDeckSettings.getController().open({ section: "look" });
        });
        await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const listCheck = await evalFn(() => {
          const view = document.getElementById("settingsView");
          const backR = document.getElementById("settingsBack").getBoundingClientRect();
          const navR = view.querySelector(".st-nav").getBoundingClientRect();
          const mainR = document.getElementById("settingsSectionBody").getBoundingClientRect();
          const pageNoScroll = view.scrollHeight <= view.clientHeight + 1 && view.scrollWidth <= view.clientWidth + 1;
          const navBtns = [...view.querySelectorAll(".st-nav button")];
          const problems = [];
          for (const b of navBtns) {
            const r = b.getBoundingClientRect();
            if (r.height < 44) problems.push(`nav ${b.dataset.settingsSection} height ${r.height} < 44`);
            if (r.right > window.innerWidth + 1 || r.left < -1) problems.push(`nav ${b.dataset.settingsSection} cut off`);
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            if (!top || (top !== b && !b.contains(top))) problems.push(`nav ${b.dataset.settingsSection} covered`);
          }
          return {
            backHidden: backR.width === 0 && backR.height === 0,
            navVisible: navR.width > 100 && navR.height > 100,
            mainHidden: mainR.width === 0 && mainR.height === 0,
            pageNoScroll,
            problems,
          };
        });
        assert.equal(listCheck.backHidden, true, `${look} ${w}x${h}: Back must be hidden while list shows`);
        assert.equal(listCheck.navVisible, true, `${look} ${w}x${h}: Nav list must show first`);
        assert.equal(listCheck.mainHidden, true, `${look} ${w}x${h}: Main section hidden while list shows`);
        assert.equal(listCheck.pageNoScroll, true, `${look} ${w}x${h}: Outer page must not scroll`);
        assert.deepEqual(listCheck.problems, [], `${look} ${w}x${h} nav problems: ${listCheck.problems.join("; ")}`);
      }

      // Inspect every section at this size & look
      for (const sec of sectionKeys) {
        if (w < 700) {
          await evalFn(() => window.SplitDeckSettings.getController().backToList());
          await realClick(`[data-settings-section="${sec}"]`, `${look} ${w}x${h} open ${sec}`);
        } else {
          await realClick(`[data-settings-section="${sec}"]`, `${look} ${w}x${h} select ${sec}`);
        }
        await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const audit = await evalFn(
          ({ secKey, expectColor, isNarrow, themeName }) => {
            const view = document.getElementById("settingsView");
            const main = document.getElementById("settingsSectionBody");
            const nav = view.querySelector(".st-nav");
            const backBtn = document.getElementById("settingsBack");
            const h1 = document.getElementById("settingsMainTitle");
            const h2 = document.getElementById("settingsSectionTitle");
            const problems = [];

            // 1. No outer page scroll or horizontal overflow
            if (document.documentElement.scrollWidth > window.innerWidth + 1) {
              problems.push(`document horizontal overflow (${document.documentElement.scrollWidth} > ${window.innerWidth})`);
            }
            if (view.scrollHeight > view.clientHeight + 1) {
              problems.push(`settingsView vertical scroll (${view.scrollHeight} > ${view.clientHeight})`);
            }
            if (view.scrollWidth > view.clientWidth + 1) {
              problems.push(`settingsView horizontal scroll (${view.scrollWidth} > ${view.clientWidth})`);
            }
            if (main.scrollWidth > main.clientWidth + 2) {
              problems.push(`main horizontal scroll (${main.scrollWidth} > ${main.clientWidth})`);
            }

            // 2. Responsive split vs narrow Back visibility
            const backR = backBtn.getBoundingClientRect();
            const navR = nav.getBoundingClientRect();
            const mainR = main.getBoundingClientRect();
            if (isNarrow) {
              if (backR.width < 44 || backR.height < 44) problems.push(`Back button missing or <44px on narrow (${backR.width}x${backR.height})`);
              if (navR.width > 0) problems.push("Nav should be hidden when viewing section on <700px");
            } else {
              if (backR.width > 0 || backR.height > 0) problems.push("Back button must be hidden at >=700px");
              if (navR.right > mainR.left + 2) problems.push(`Nav overlaps main (${navR.right} > ${mainR.left})`);
            }

            // 3. Fonts, size >= 16px, left alignment, zero italics
            const h1Font = getComputedStyle(h1).fontFamily;
            const h2Font = getComputedStyle(h2).fontFamily;
            const wantHead = themeName === "punk" ? "Rubik Dirt" : "Unbounded";
            if (!h1Font.includes(wantHead)) problems.push(`h1 font ${h1Font} missing ${wantHead}`);
            if (!h2Font.includes(wantHead)) problems.push(`h2 font ${h2Font} missing ${wantHead}`);

            const bodyFont = getComputedStyle(view).fontFamily;
            if (!bodyFont.includes("Atkinson")) problems.push(`body font ${bodyFont} missing Atkinson`);

            for (const node of view.querySelectorAll("*")) {
              const r = node.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const cs = getComputedStyle(node);
              if (cs.fontStyle !== "normal") {
                problems.push(`italic text found on ${node.tagName}.${node.className}`);
              }
            }
            for (const node of main.querySelectorAll("b, span, p, button, select, input")) {
              if (node.closest("#settingsReadingPreview")) continue;
              const r = node.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const fs = parseFloat(getComputedStyle(node).fontSize);
              if (fs < 15.9) problems.push(`small font ${fs}px on ${node.tagName} "${node.textContent.trim().slice(0, 20)}"`);
            }

            // 4. Section color check
            const mainTopBorder = getComputedStyle(main).borderTopColor;
            if (mainTopBorder !== expectColor) {
              problems.push(`section border color ${mainTopBorder} !== ${expectColor}`);
            }

            // 5. Contrast >= 4.5:1 (composite rgba over dark backdrop)
            function parseRgba(str) {
              const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
              if (!m) return [0, 0, 0, 1];
              return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
            }
            function composite(fg, bg) {
              const a = fg[3];
              return [
                Math.round(fg[0] * a + bg[0] * (1 - a)),
                Math.round(fg[1] * a + bg[1] * (1 - a)),
                Math.round(fg[2] * a + bg[2] * (1 - a)),
              ];
            }
            function relLum([r, g, b]) {
              const f = (v) => {
                const s = v / 255;
                return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
              };
              return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
            }
            function contrastRatio(fgStr, bgStr) {
              const base = themeName === "punk" ? [13, 4, 24] : [5, 11, 10];
              const bgRgb = composite(parseRgba(bgStr), base);
              const fgRgb = composite(parseRgba(fgStr), bgRgb);
              const l1 = relLum(fgRgb);
              const l2 = relLum(bgRgb);
              return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            }
            const mainBg = getComputedStyle(main).backgroundColor;
            const checkC = (el, bgOverride, label) => {
              if (!el) return;
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return;
              const cs = getComputedStyle(el);
              const ratio = contrastRatio(cs.color, bgOverride || cs.backgroundColor);
              if (ratio < 4.5) problems.push(`low contrast ${ratio.toFixed(2)} on ${label}`);
            };
            checkC(h2, mainBg, "h2");
            for (const rowText of main.querySelectorAll(".st-row-text b, .st-row-text span")) {
              checkC(rowText, mainBg, `text "${rowText.textContent.trim().slice(0, 18)}"`);
            }
            const activeNav = nav.querySelector('button[aria-current="page"]');
            if (activeNav && !isNarrow) {
              checkC(activeNav, null, `active nav ${secKey}`);
            }

            // 6. ARIA switches & >= 44px controls & real elementFromPoint taps
            for (const sw of main.querySelectorAll(".st-sw")) {
              if (sw.getAttribute("role") !== "switch") problems.push("switch missing role=switch");
              const ac = sw.getAttribute("aria-checked");
              if (ac !== "true" && ac !== "false") problems.push(`switch invalid aria-checked=${ac}`);
            }

            const interactives = [...view.querySelectorAll("button, select, input")].filter((el) => {
              if (el.hidden || el.closest("[hidden]")) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            for (const el of interactives) {
              el.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
              const r = el.getBoundingClientRect();
              if (r.height < 43.5) {
                problems.push(`${el.id || el.textContent.trim().slice(0, 20)} height ${r.height.toFixed(1)} < 44px`);
              }
              if (r.left < -1 || r.right > window.innerWidth + 1 || r.top < -1 || r.bottom > window.innerHeight + 1) {
                problems.push(`${el.id || el.textContent.trim().slice(0, 20)} cut off (${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)})`);
                continue;
              }
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const top = document.elementFromPoint(cx, cy);
              if (!top || (top !== el && !el.contains(top) && !top.contains(el))) {
                problems.push(`${el.id || el.textContent.trim().slice(0, 20)} covered by ${top ? top.tagName + "#" + top.id + "." + top.className : "null"}`);
              }
            }
            main.scrollTop = 0;

            return problems;
          },
          {
            secKey: sec,
            expectColor: EXPECTED_SECTION_COLORS[sec],
            isNarrow: w < 700,
            themeName: look,
          }
        );

        assert.deepEqual(audit, [], `${look} ${w}x${h} [${sec}] failed:\n  ${audit.join("\n  ")}`);
      }
    }
  }

  // Restore Alien look after matrix
  await evalFn(() => {
    const sel = document.getElementById("deckLook");
    sel.value = "alien";
    sel.dispatchEvent(new Event("change", { bubbles: true }));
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

  if (testMode === "smart") {
    await require("./smart_browser.js")({ evalFn, waitFor, setViewport, realClick });
    testCompleted = true;
    chrome.kill();
    process.exit(0);
  }

  if (testMode === "no_project") {
    await waitFor(() => document.getElementById("projectList")?.textContent.includes("No projects yet"), "empty project list loaded");

    await evalFn(() => window.SplitDeckSettings.getController().open({ section: "ais" }));
    await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened without project");

    const aisNoProj = await evalFn(() =>
      ["claude", "gemini", "gpt"].map((k) => {
        const card = document.querySelector(`[data-settings-ai="${k}"]`);
        const btn = document.querySelector(`[data-settings-model-btn="${k}"]`);
        return { key: k, locked: card.classList.contains("is-locked"), disabled: btn.disabled, text: card.textContent };
      })
    );
    for (const c of aisNoProj) {
      assert.equal(c.locked, true, `${c.key} card must be greyed without a project`);
      assert.equal(c.disabled, true, `${c.key} model button must be disabled without a project`);
      assert.ok(c.text.includes("Open a project first"), `${c.key} card must say 'Open a project first'`);
    }

    await realClick('[data-settings-section="web"]', "Open Web section without project");
    const webNoProj = await evalFn(() => {
      const row = document.querySelector('[data-settings-row="comicMoreUseTools"]');
      const sw = document.querySelector('[data-mirror-for="comicMoreUseTools"]');
      return { locked: row.classList.contains("is-locked"), disabled: sw.disabled, text: row.textContent };
    });
    assert.equal(webNoProj.locked, true);
    assert.equal(webNoProj.disabled, true);
    assert.ok(webNoProj.text.includes("Open a project first"));

    await realClick('[data-settings-section="help"]', "Open Help section without key");
    await waitFor(() => document.getElementById("settingsVoiceKeyState")?.textContent === "Not found", "Voice key Not found");
    const helpCheck = await evalFn(() => ({
      keyText: document.getElementById("settingsVoiceKeyState").textContent,
      hasInput: document.querySelectorAll("#settingsSectionBody input").length > 0,
      version: document.getElementById("settingsAppVersion").textContent,
    }));
    assert.equal(helpCheck.keyText, "Not found");
    assert.equal(helpCheck.hasInput, false);
    assert.equal(helpCheck.version, "0.3.0");

    testCompleted = true;
    chrome.kill();
    console.log("Settings no-project tests passed!");
    process.exit(0);
  }

  await waitFor(() => typeof currentProjectId !== "undefined" && Boolean(currentProjectId), "project loaded");

  // Step 1: Triggers, Escape focus & voice/draft preservation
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
  await sendKey("Escape", "Escape", 27);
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
  // Settings and Sound live inside More, also in List.
  await realClick("#btnComicMore", "Open More in List");
  await realClick("#comicMoreSettings", "Open Settings from More in List");
  await waitFor(() => document.body.classList.contains("settings-open"), "Settings opened from List header");

  // Step 2 & 3: All 7 sections one-truth tests
  // 1. Look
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

    document.querySelector('[data-host-choice="roadie"]').click();
    await tick();
    const host1 = localStorage.getItem("splitdeck.host");
    document.getElementById("comicMoreSwapHost").click();
    await tick();
    const uiTapeOn = document.querySelector('[data-host-choice="tape"]').classList.contains("on");
    document.querySelector('[data-host-choice="hood"]').click();
    await tick();
    const uiHoodOn = uiTapeOn && localStorage.getItem("splitdeck.host") === "hood" && document.querySelector('[data-host-choice="hood"]').classList.contains("on");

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
  assert.equal(lookSync.host1, "roadie");
  assert.equal(lookSync.uiHoodOn, true);
  assert.equal(lookSync.isComic1, true);
  assert.equal(lookSync.uiListOn, true);
  assert.equal(lookSync.calmReal1, "true");
  assert.equal(lookSync.calmUi2, "false");

  // Keyboard toggle test on Calm switch (Space activates switch + focus-visible ring visible)
  await evalFn(() => document.querySelector('[data-mirror-for="btnCalm"]').focus());
  await sendKey(" ", "Space", 32);
  await waitFor(() => document.getElementById("btnCalm").getAttribute("aria-pressed") === "true", "Space toggled Calm switch");
  await sendKey(" ", "Space", 32);
  await waitFor(() => document.getElementById("btnCalm").getAttribute("aria-pressed") === "false", "Space toggled Calm off");

  // 2. Voice and sound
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
  assert.equal(voiceSync.speakApiCalled, false);
  assert.equal(voiceSync.spokenLocal?.local, true);
  assert.equal(voiceSync.realLimit, "35000");
  assert.ok(voiceSync.limitRowText.includes("Used so far:"));

  // 3. Reading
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
  assert.equal(readSync.creamBg, "rgb(246, 241, 228)");
  assert.equal(readSync.realCream, true);
  assert.equal(readSync.uiLexend, true);
  assert.equal(readSync.realLeading, true);
  assert.equal(readSync.realTracking, true);
  assert.equal(readSync.realMeasure, true);
  assert.equal(readSync.realRA, false);
  assert.equal(readSync.afterResetDark, true);

  // 4. The three AIs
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
  assert.equal(aisCheck.claudeState, "Log in again");
  assert.equal(aisCheck.claudeStateHidden, false);
  assert.equal(aisCheck.claudePct, "not known");
  assert.equal(aisCheck.geminiState, "");
  assert.equal(aisCheck.geminiStateHidden, true);
  assert.equal(aisCheck.geminiPct, "64% left");
  assert.equal(aisCheck.gptState, "");
  assert.equal(aisCheck.gptStateHidden, true);
  assert.equal(aisCheck.gptPct, "not known");

  await realClick('[data-settings-model-btn="gemini"]', "Open Gemini model picker from Settings");
  await waitFor(() => document.getElementById("modelPickerPanel").classList.contains("open"), "Model picker opened");
  const pickerOnTop = await evalFn(() => {
    const picker = document.getElementById("modelPickerPanel");
    const r = picker.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { visible: r.width > 100 && r.height > 100, onTop: Boolean(top && (top === picker || picker.contains(top))) };
  });
  assert.equal(pickerOnTop.visible, true);
  assert.equal(pickerOnTop.onTop, true);

  await sendKey("Escape", "Escape", 27);
  await waitFor(() => !document.getElementById("modelPickerPanel").classList.contains("open"), "Escape closed model picker");
  assert.equal(await evalFn(() => document.body.classList.contains("settings-open")), true);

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
  // The page also looks for running jobs every 1.5 seconds. That is not part of this click.
  assert.deepEqual(checkNowRes.filter((u) => !/^\/api\/projects\/\d+$/.test(u)), ["/api/usage"]);

  // 5. Web and files (plus inverted #trustSearch verification)
  await realClick('[data-settings-section="web"]', "Select Web and files");
  const webCheck = await evalFn(async () => {
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const hasToolsMaster = Boolean(document.querySelector('[data-mirror-for="toolsMaster"]'));
    const hasTrustSearch = Boolean(document.querySelector('[data-mirror-for="trustSearch"]'));
    const bodyText = document.getElementById("settingsSectionBody").textContent;
    const swFiles = document.querySelector('[data-mirror-for="comicMoreUseTools"]');
    const swWeb = document.querySelector('[data-mirror-for="comicMoreWeb"]');

    swFiles.click();
    await tick();
    const filesOn1 = document.getElementById("comicMoreUseTools").checked;
    swWeb.click();
    await tick();
    const webOn2 = document.getElementById("comicMoreWeb").checked;
    const bothOn = document.getElementById("comicMoreUseTools").checked && swFiles.getAttribute("aria-checked") === "true";
    swFiles.click();
    await tick();
    const filesOff2 = !document.getElementById("comicMoreUseTools").checked;
    const uiFilesOff2 = swFiles.getAttribute("aria-checked");
    swWeb.click();
    await tick();

    // Verify the inverted switch against the live project control.
    const trust = document.getElementById("trustSearch");
    if (!trust.checked) trust.click();
    await tick();
    const swAsk = document.querySelector('[data-mirror-for="trustSearch"]');
    const askWhenTrustOn = swAsk ? swAsk.getAttribute("aria-checked") : null;
    if (swAsk) swAsk.click();
    await tick();
    const trustAfterAskOn = trust.checked;
    window.SplitDeckSettings.getController().selectSection("web");
    await tick();

    return {
      hasToolsMaster,
      hasTrustSearch,
      bodyText,
      bothOn, filesOn1,
      webOn2,
      filesOff2,
      uiFilesOff2,
      askWhenTrustOn,
      trustAfterAskOn,
    };
  });
  assert.equal(webCheck.hasToolsMaster, true);
  assert.equal(webCheck.hasTrustSearch, true);
  assert.ok(webCheck.bodyText.includes("No AI ever gets your files and the web at the same time."));
  assert.equal(webCheck.bothOn, true);
  assert.equal(webCheck.filesOn1, true);
  assert.equal(webCheck.webOn2, true);
  assert.equal(webCheck.filesOff2, true);
  assert.equal(webCheck.uiFilesOff2, "false");
  assert.equal(webCheck.askWhenTrustOn, "false");
  assert.equal(webCheck.trustAfterAskOn, false);

  // 6. Code room (Step 4)
  await realClick('[data-settings-section="code"]', "Select Code room");
  await waitFor(() => Boolean(document.getElementById("settingsCodeFolderInput")?.value), "Default folder loaded");

  const folderStep4 = await evalFn(async (targetAlt) => {
    const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));
    const inp = document.getElementById("settingsCodeFolderInput");
    const saveBtn = document.getElementById("settingsCodeFolderSave");
    const status = document.getElementById("settingsCodeFolderStatus");
    const initialFolder = inp.value;

    inp.value = "C:\\should\\not\\save\\while\\typing";
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    await tick(40);
    const savedAfterTyping = localStorage.getItem("splitdeck.codeRoom.folder");

    inp.value = initialFolder + "\\..\\secret";
    saveBtn.click();
    await tick(180);
    const errDotDot = status.textContent;
    const isErrDotDot = status.classList.contains("is-error");
    const keptAfterDotDot = localStorage.getItem("splitdeck.codeRoom.folder");

    inp.value = initialFolder + "\\.env";
    saveBtn.click();
    await tick(180);
    const errEnv = status.textContent;
    const isErrEnv = status.classList.contains("is-error");
    const keptAfterEnv = localStorage.getItem("splitdeck.codeRoom.folder");

    document.querySelector('[data-code-font-choice="big"]').click();
    await tick(30);
    const storedPx = localStorage.getItem("splitdeck.codeRoom.fontSize");

    document.getElementById("settingsOpenCodeRoom").click();
    await tick(350);
    const codeActive1 = document.body.classList.contains("code-room-mode");
    const openFile1 = document.getElementById("codeOpenFileLabel").textContent;
    const editorFont1 = parseFloat(getComputedStyle(document.getElementById("codeEditor")).fontSize);

    const ed = document.getElementById("codeEditor");
    ed.value = "print('unsaved edit preserved')\n";
    ed.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("btnCodeBack").click();
    await tick(40);

    window.SplitDeckSettings.getController().open({ section: "code" });
    await tick(40);
    const inp2 = document.getElementById("settingsCodeFolderInput");
    inp2.value = targetAlt;
    document.getElementById("settingsCodeFolderSave").click();
    await tick(180);

    const unsavedBox = document.getElementById("settingsCodeUnsavedBox");
    const promptedUnsaved = Boolean(unsavedBox && !unsavedBox.hidden && unsavedBox.textContent.includes("unsaved"));
    const folderBeforeConfirm = localStorage.getItem("splitdeck.codeRoom.folder");

    document.getElementById("settingsCodeCancelSwitch").click();
    await tick(40);
    const stillDirtyAfterCancel = window.SplitDeckCodeRoom.getActiveController().hasUnsavedCode();

    inp2.value = targetAlt;
    document.getElementById("settingsCodeFolderSave").click();
    await tick(180);
    document.getElementById("settingsCodeSaveAndSwitch").click();
    await tick(250);
    const savedNewFolder = localStorage.getItem("splitdeck.codeRoom.folder");

    document.getElementById("settingsOpenCodeRoom").click();
    await tick(350);
    const openFile2 = document.getElementById("codeOpenFileLabel").textContent;
    const editorFont2 = parseFloat(getComputedStyle(document.getElementById("codeEditor")).fontSize);
    document.getElementById("btnCodeBack").click();
    await tick(40);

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

  assert.equal(folderStep4.savedAfterTyping, null);
  assert.equal(folderStep4.isErrDotDot, true);
  assert.ok(folderStep4.errDotDot.includes(".."));
  assert.equal(folderStep4.keptAfterDotDot, null);
  assert.equal(folderStep4.isErrEnv, true);
  assert.ok(folderStep4.errEnv.toLowerCase().includes("secret"));
  assert.equal(folderStep4.keptAfterEnv, null);
  assert.equal(folderStep4.storedPx, "21");
  assert.equal(folderStep4.codeActive1, true);
  assert.equal(folderStep4.openFile1, "hello.py");
  assert.equal(folderStep4.editorFont1, 21);
  assert.equal(folderStep4.promptedUnsaved, true);
  assert.equal(folderStep4.folderBeforeConfirm, null);
  assert.equal(folderStep4.stillDirtyAfterCancel, true);
  assert.ok(String(folderStep4.savedNewFolder || "").toLowerCase().endsWith("practice_b"));
  assert.equal(folderStep4.openFile2, "second.py");
  assert.equal(folderStep4.editorFont2, 21);

  // 7. Help
  await realClick('[data-settings-section="help"]', "Select Help");
  await waitFor(() => {
    const k = document.getElementById("settingsVoiceKeyState")?.textContent;
    const v = document.getElementById("settingsAppVersion")?.textContent;
    return k === "Found" && v && v !== "...";
  }, "Voice key Found and version loaded");
  const helpCheck = await evalFn(() => ({
    text: document.getElementById("settingsSectionBody").textContent,
    keyText: document.getElementById("settingsVoiceKeyState").textContent,
    version: document.getElementById("settingsAppVersion").textContent,
    inputCount: document.querySelectorAll("#settingsSectionBody input").length,
  }));
  assert.equal(helpCheck.keyText, "Found");
  assert.equal(helpCheck.version, "0.3.0");
  assert.equal(helpCheck.inputCount, 0);
  assert.ok(!helpCheck.text.includes("sk_test_never_reveal"));
  assert.ok(helpCheck.text.includes("claude auth login"));
  assert.ok(helpCheck.text.includes("Close SplitDeck and start it again"));

  // Step 5: Full 6-size x 2-look x 7-section layout, contrast, font, ARIA, and real tap matrix!
  await checkAccessibilityAndLayoutMatrix();

  // Capture screenshots of all 7 sections at 829x1036 when shotDir is provided
  if (shotDir) {
    await setViewport(829, 1036);
    const shotPlan = [
      ["look", "punk", "1-look.png"],
      ["voice", "punk", "2-voice.png"],
      ["read", "alien", "3-reading.png"],
      ["ais", "alien", "4-three-ais.png"],
      ["web", "alien", "5-web-files.png"],
      ["code", "alien", "6-code-room.png"],
      ["help", "alien", "7-help.png"],
    ];
    for (const [sec, look, fname] of shotPlan) {
      await evalFn(({ s, l }) => {
        const sel = document.getElementById("deckLook");
        sel.value = l;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        window.SplitDeckSettings.getController().selectSection(s);
      }, { s: sec, l: look });
      if (sec === "help") {
        await waitFor(() => {
          const k = document.getElementById("settingsVoiceKeyState")?.textContent;
          const v = document.getElementById("settingsAppVersion")?.textContent;
          return k === "Found" && v && v !== "...";
        }, "Help shot ready");
      }
      if (sec === "ais") {
        await waitFor(() => document.querySelector('[data-ai-pct="gemini"]')?.textContent === "64% left", "AIs shot ready");
      }
      await captureShot(fname);
    }
  }

  // Close restores focus to More, where Settings lives
  await setViewport(1280, 860);
  await realClick("#settingsClose", "Close Settings");
  await waitFor(() => !document.body.classList.contains("settings-open"), "Settings closed");
  const focusAfterClose = await evalFn(() => document.activeElement?.id || "");
  assert.equal(focusAfterClose, "btnComicMore");

  testCompleted = true;
  chrome.kill();
  console.log("Settings page Step 5 full verification passed!");
  process.exit(0);
})().catch((err) => {
  testCompleted = true;
  console.error(err);
  chrome.kill();
  process.exit(1);
});
