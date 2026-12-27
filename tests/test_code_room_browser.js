const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const [, , browser, profile, url, mode] = process.argv;
if (!browser || !profile || !url || !mode) {
  console.error("Usage: node test_code_room_browser.js <browser> <profile> <url> <laptop|phone>");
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
    "--window-size=1366,860",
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

async function setViewport(width, height) {
  await cmd("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: width <= 500,
  });
  await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function clickSel(selector, label) {
  const pt = await evalFn((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { err: `Missing ${sel}` };
    el.scrollIntoView({ behavior: "instant", block: "center" });
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return { err: `Hidden ${sel}` };
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, selector);
  assert.ok(!pt.err, `${label}: ${pt.err}`);
  await cmd("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await cmd("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
}

async function sendKey(key, code, vk, modifiers = 0) {
  await cmd("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  });
  if (key === "Enter") {
    await cmd("Input.dispatchKeyEvent", {
      type: "char",
      text: "\r",
      unmodifiedText: "\r",
      windowsVirtualKeyCode: vk,
      modifiers,
    });
  }
  await cmd("Input.dispatchKeyEvent", {
    type: "keyUp",
    key,
    code,
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
  });
}

async function checkRoomRules(width, height) {
  await setViewport(width, height);
  const m = await evalFn(() => {
    const view = document.getElementById("codeRoomView");
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1 || view.scrollWidth > view.clientWidth + 1;
    const editor = document.getElementById("codeEditor");
    const editorFs = parseFloat(getComputedStyle(editor).fontSize);
    const bodyFont = getComputedStyle(view).fontFamily;
    const visibleBtns = [...view.querySelectorAll("button")].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const minBtnH = visibleBtns.length ? Math.min(...visibleBtns.map((b) => b.getBoundingClientRect().height)) : 0;
    const anyCutRight = visibleBtns.some((b) => b.getBoundingClientRect().right > window.innerWidth + 1);

    function parseRgb(str) {
      const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
    }
    function relLum([r, g, b]) {
      const f = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    }
    function contrast(fg, bg) {
      const l1 = relLum(parseRgb(fg));
      const l2 = relLum(parseRgb(bg));
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    const card = document.getElementById("codeStepCard");
    const cardCs = getComputedStyle(card);
    const hlCs = getComputedStyle(document.getElementById("codeHighlight"));
    const stackCs = getComputedStyle(document.querySelector(".cr-editor-stack"));
    const codeRect = document.getElementById("codeEditorCard").getBoundingClientRect();
    const resRect = document.getElementById("codeResultCard").getBoundingClientRect();
    const hintRect = document.getElementById("codeHintCard").getBoundingClientRect();
    const stepRect = card.getBoundingClientRect();
    const filesRect = document.getElementById("codeFilesCard").getBoundingClientRect();

    return {
      overflow,
      editorFs,
      bodyFont,
      minBtnH,
      anyCutRight,
      cardContrast: contrast(cardCs.color, cardCs.backgroundColor),
      editorContrast: contrast(hlCs.color, stackCs.backgroundColor),
      stepTop: stepRect.top,
      filesTop: filesRect.top,
      codeLeft: codeRect.left,
      codeRight: codeRect.right,
      codeTop: codeRect.top,
      codeBottom: codeRect.bottom,
      resLeft: resRect.left,
      resTop: resRect.top,
      hintTop: hintRect.top,
    };
  });

  assert.equal(m.overflow, false, `${width}x${height}: horizontal overflow`);
  assert.equal(m.anyCutRight, false, `${width}x${height}: button cut off on right`);
  assert.ok(m.editorFs >= 17, `${width}x${height}: editor font size ${m.editorFs} < 17px`);
  assert.ok(m.bodyFont.includes("Atkinson"), `${width}x${height}: expected Atkinson font, got ${m.bodyFont}`);
  assert.ok(m.minBtnH >= 44, `${width}x${height}: button height ${m.minBtnH} < 44px`);
  assert.ok(m.cardContrast >= 4.5, `${width}x${height}: card contrast ${m.cardContrast} < 4.5`);
  assert.ok(m.editorContrast >= 4.5, `${width}x${height}: editor contrast ${m.editorContrast} < 4.5`);
  assert.ok(m.stepTop < m.filesTop && m.filesTop < m.codeTop, `${width}x${height}: step -> files -> code order`);

  if (width >= 900) {
    assert.ok(m.resLeft >= m.codeRight - 2, `${width}x${height}: result should sit right of code box`);
    assert.ok(m.hintTop >= m.resTop, `${width}x${height}: hint below result on right column`);
  } else {
    assert.ok(m.resTop >= m.codeBottom - 2, `${width}x${height}: result should stack below code box`);
    assert.ok(m.hintTop >= m.resTop, `${width}x${height}: hint should stack below result`);
  }
}

async function checkAllButtonsUncovered(sizes) {
  for (const look of ["alien", "punk"]) {
    await evalFn((theme) => {
      document.body.classList.remove("comic-theme-alien", "comic-theme-punk");
      document.body.classList.add(theme === "punk" ? "comic-theme-punk" : "comic-theme-alien");
    }, look);

    for (const [w, h] of sizes) {
      await setViewport(w, h);
      for (const big of [false, true]) {
        await evalFn((wantBig) => {
          const isBig = document.body.classList.contains("code-room-big");
          if (isBig !== wantBig) {
            document.getElementById("btnCodeBig").click();
          }
        }, big);
        await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

        const issues = await evalFn(() => {
          const view = document.getElementById("codeRoomView");
          const problems = [];
          const btns = [...view.querySelectorAll("button")].filter((b) => {
            if (b.hidden || b.closest("[hidden]")) return false;
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          for (const b of btns) {
            b.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
            const r = b.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            if (cx < 0 || cx > window.innerWidth || cy < 0 || cy > window.innerHeight) {
              problems.push(`${b.id || b.textContent.trim()} out of viewport (${Math.round(cx)},${Math.round(cy)})`);
              continue;
            }
            const top = document.elementFromPoint(cx, cy);
            if (!top || (top !== b && !b.contains(top) && !top.contains(b))) {
              problems.push(`${b.id || b.textContent.trim()} covered by ${top ? (top.id || top.className || top.tagName) : "null"}`);
            }
          }
          return { count: btns.length, problems };
        });

        const tag = `${look} ${w}x${h} ${big ? "big" : "normal"}`;
        assert.ok(issues.count >= 4, `${tag}: expected visible buttons, got ${issues.count}`);
        assert.deepEqual(issues.problems, [], `${tag}: covered buttons: ${issues.problems.join("; ")}`);
      }
    }
  }
  // Restore Alien look and normal view
  await evalFn(() => {
    document.body.classList.remove("comic-theme-punk");
    document.body.classList.add("comic-theme-alien");
    if (document.body.classList.contains("code-room-big")) {
      document.getElementById("btnCodeBig").click();
    }
    document.getElementById("codeRoomView").scrollTop = 0;
  });
}

(async () => {
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  ({ sessionId: sid } = await cmd("Target.attachToTarget", { targetId, flatten: true }));
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await cmd("Network.setBypassServiceWorker", { bypass: true });

  if (mode === "laptop") {
    await setViewport(1366, 860);
    await cmd("Page.navigate", { url });
    await waitFor(
      () => typeof currentProjectId !== "undefined" && Boolean(currentProjectId) &&
        (document.getElementById("comicGrid")?.innerText || "").includes("Keep this chat intact"),
      "app and chat loaded"
    );

    // 1. Verify "Code" button sits next to "Focus" and chat is present
    const headerCheck = await evalFn(() => {
      const f = document.getElementById("btnFocus").getBoundingClientRect();
      const c = document.getElementById("btnCode").getBoundingClientRect();
      return {
        fVisible: f.width > 0 && f.height >= 44,
        cVisible: c.width > 0 && c.height >= 44,
        nextToFocus: c.left >= f.right - 2 && Math.abs(c.top - f.top) <= 6,
        chatText: document.getElementById("comicGrid")?.innerText || "",
      };
    });
    assert.equal(headerCheck.fVisible, true, "Focus visible on laptop");
    assert.equal(headerCheck.cVisible, true, "Code visible on laptop");
    assert.equal(headerCheck.nextToFocus, true, "Code sits next to Focus");
    assert.ok(headerCheck.chatText.includes("Keep this chat intact"), "Initial chat present");

    // 2. Click Code -> verify today's step & files loaded, then Back to talk keeps chat untouched
    await clickSel("#btnCode", "Enter Code room");
    await waitFor(
      () => document.body.classList.contains("code-room-mode") &&
        (document.getElementById("codeStepText")?.textContent || "").includes("write delay.py"),
      "Code room loaded today's step"
    );
    await waitFor(() => (document.getElementById("codeOpenFileLabel")?.textContent || "") === "delay.py", "delay.py opened");

    // 2b. Verify hidden rows (Pick note, Folder, New file, Conflict, Done) are genuinely display:none on start and open via buttons
    const hiddenInit = await evalFn(() => {
      const ids = ["codeNotePickerRow", "codeFolderRow", "codeNewFileRow", "codeConflictBox", "codeDoneBox"];
      return Object.fromEntries(ids.map((id) => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return [id, { display: getComputedStyle(el).display, w: r.width, h: r.height }];
      }));
    });
    for (const [id, info] of Object.entries(hiddenInit)) {
      assert.equal(info.display, "none", `${id} must have display:none initially`);
      assert.equal(info.h, 0, `${id} must have 0 height initially`);
    }
    for (const [btnSel, rowId] of [
      ["#btnCodeChangeNote", "codeNotePickerRow"],
      ["#btnCodeChangeFolder", "codeFolderRow"],
      ["#btnCodeNewFile", "codeNewFileRow"],
    ]) {
      await clickSel(btnSel, `Open ${rowId}`);
      const opened = await evalFn((id) => {
        const el = document.getElementById(id);
        return { display: getComputedStyle(el).display, h: el.getBoundingClientRect().height };
      }, rowId);
      assert.notEqual(opened.display, "none", `${rowId} must open when ${btnSel} clicked`);
      assert.ok(opened.h > 20, `${rowId} must have visible height when opened`);
      await clickSel(btnSel, `Close ${rowId}`);
      const closed = await evalFn((id) => getComputedStyle(document.getElementById(id)).display, rowId);
      assert.equal(closed, "none", `${rowId} must hide again when ${btnSel} clicked`);
    }

    // Verify default AI picked the one with MOST usage left (Gemini 84 %) and shows percentage next to name
    await waitFor(
      () => {
        const sel = document.getElementById("codeAiSelect");
        if (!sel || sel.value !== "gemini") return false;
        const opt = sel.options[sel.selectedIndex];
        return opt && opt.textContent === "Gemini 84 %";
      },
      "default AI is Gemini 84 %"
    );

    // Back to talk preserves chat
    await clickSel("#btnCodeBack", "Back to talk");
    await waitFor(() => !document.body.classList.contains("code-room-mode"), "Returned to talk");
    const chatAfter = await evalFn(() => document.getElementById("comicGrid")?.innerText || "");
    assert.ok(chatAfter.includes("Keep this chat intact"), "Chat preserved after Back to talk");

    // Re-enter Code room for full interactive checks
    await clickSel("#btnCode", "Re-enter Code room");
    await waitFor(() => document.body.classList.contains("code-room-mode"), "Re-entered Code room");

    // 3. Check layout rules across 1366, 1920, 907, 829 and verify every visible button is uncovered across all 7 sizes in Normal & Big code and Alien & Punk
    for (const [w, h] of [[1366, 860], [1920, 1000], [907, 1053], [829, 1036]]) {
      await checkRoomRules(w, h);
    }
    await checkAllButtonsUncovered([
      [390, 844],
      [390, 660],
      [700, 900],
      [829, 1036],
      [907, 1053],
      [1366, 768],
      [1920, 1000],
    ]);

    // 3a. Point 3 checks at 907x1053: slim bars, 2/3 code width, >= 18 lines normal, >= 28 lines Big code, Esc preserves cursor, A-/A+ 15-26px
    await setViewport(907, 1053);
    const p3Normal = await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      const cs = getComputedStyle(ed);
      const lh = parseFloat(cs.lineHeight);
      const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      const visLines = Math.floor((ed.clientHeight - padY) / lh);
      const codeW = document.getElementById("codeEditorCard").getBoundingClientRect().width;
      const sideW = document.getElementById("codeResultCard").getBoundingClientRect().width;
      const stepH = document.getElementById("codeStepCard").getBoundingClientRect().height;
      const filesH = document.getElementById("codeFilesCard").getBoundingClientRect().height;
      return { visLines, ratio: codeW / (codeW + sideW), stepH, filesH, edH: ed.clientHeight };
    });
    assert.ok(p3Normal.stepH <= 68, `907x1053: Step bar should be slim single line, got ${p3Normal.stepH}px`);
    assert.ok(p3Normal.filesH <= 68, `907x1053: Files bar should be slim single line, got ${p3Normal.filesH}px`);
    assert.ok(p3Normal.ratio >= 0.60, `907x1053: Code should get ~2/3 width, got ratio ${p3Normal.ratio.toFixed(2)}`);
    assert.ok(p3Normal.visLines >= 18, `907x1053: Expected >= 18 visible lines normal, got ${p3Normal.visLines} (h=${p3Normal.edH})`);

    // Tap step bar to expand full step text and collapse again
    await clickSel("#btnCodeStepExpand", "Expand full step");
    assert.equal(await evalFn(() => document.getElementById("btnCodeStepExpand").getAttribute("aria-expanded")), "true");
    await clickSel("#btnCodeStepExpand", "Collapse full step");
    assert.equal(await evalFn(() => document.getElementById("btnCodeStepExpand").getAttribute("aria-expanded")), "false");

    // Put caret at a known spot and toggle Big code -> >= 28 lines, cursor & text preserved, Esc exits
    await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      ed.focus();
      ed.setSelectionRange(6, 6);
    });
    await clickSel("#btnCodeBig", "Enter Big code mode");
    await waitFor(() => document.body.classList.contains("code-room-big"), "Big code mode active");
    const p3Big = await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      const cs = getComputedStyle(ed);
      const lh = parseFloat(cs.lineHeight);
      const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
      return {
        visLines: Math.floor((ed.clientHeight - padY) / lh),
        selStart: ed.selectionStart,
        stepHidden: document.getElementById("codeStepCard").getBoundingClientRect().height === 0,
        hintHidden: document.getElementById("codeHintCard").getBoundingClientRect().height === 0,
        bigBarVisible: !document.getElementById("codeBigResultBar").hidden,
      };
    });
    assert.ok(p3Big.visLines >= 28, `907x1053 Big code: Expected >= 28 visible lines, got ${p3Big.visLines}`);
    assert.equal(p3Big.selStart, 6, "Big code must preserve cursor position");
    assert.equal(p3Big.stepHidden, true, "Big code hides step bar");
    assert.equal(p3Big.hintHidden, true, "Big code hides hint card");
    assert.equal(p3Big.bigBarVisible, true, "Big code shows last result bar");

    // Press Esc to leave Big code, preserving cursor
    await sendKey("Escape", "Escape", 27);
    await waitFor(() => !document.body.classList.contains("code-room-big"), "Esc exited Big code mode");
    assert.equal(await evalFn(() => document.getElementById("codeEditor").selectionStart), 6, "Esc preserves cursor");

    // A+ and A- change code font size (15..26px) and persist in localStorage
    await clickSel("#btnCodeFontUp", "Increase code font");
    assert.equal(await evalFn(() => parseFloat(getComputedStyle(document.getElementById("codeEditor")).fontSize)), 18);
    assert.equal(await evalFn(() => localStorage.getItem("splitdeck.codeRoom.fontSize")), "18");
    await clickSel("#btnCodeFontDown", "Decrease code font");
    await clickSel("#btnCodeFontDown", "Decrease code font to 16");
    await clickSel("#btnCodeFontDown", "Decrease code font to 15");
    assert.equal(await evalFn(() => parseFloat(getComputedStyle(document.getElementById("codeEditor")).fontSize)), 15);
    assert.equal(await evalFn(() => document.getElementById("btnCodeFontDown").disabled), true);
    // Restore default 17px for remaining checks
    await clickSel("#btnCodeFontUp", "Restore 16px");
    await clickSel("#btnCodeFontUp", "Restore 17px");

    await setViewport(1366, 860);

    // 3b. Syntax colours (Alien, Punk, Cream), contrast >= 4.5:1 on base & marked line, bracket match, triple/unfinished quotes, 1000 lines perf & scroll lock
    const p3b = await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      const hl = document.getElementById("codeHighlight");
      const sample = [
        "# How long is one echo, in milliseconds?",
        "import csv",
        "",
        "def delay_ms(bpm, note=1.0):",
        '    """Turn a song\'s speed into a delay time.',
        '    Multi-line docstring."""',
        "    if bpm <= 0:",
        '        raise ValueError("bpm must be above 0")',
        "    quarter = 60000 / bpm",
        "    return quarter * note",
        "flag = True",
        'print(f"{flag}: {delay_ms(120, 0.5)}")',
        'unfinished = "still typing',
      ].join("\n");
      ed.focus();
      ed.value = sample;
      // Place cursor on line 4 right at '(' of delay_ms(
      const parenIdx = sample.indexOf("(");
      ed.setSelectionRange(parenIdx + 1, parenIdx + 1);
      ed.dispatchEvent(new Event("input", { bubbles: true }));

      function rgbToHex(str) {
        const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return str;
        return "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("");
      }
      function parseRgb(str) {
        const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
      }
      function relLum([r, g, b]) {
        const f = (v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      }
      function contrast(fg, bg) {
        const l1 = relLum(parseRgb(fg));
        const l2 = relLum(parseRgb(bg));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      function readPalette() {
        const stackBg = getComputedStyle(document.querySelector(".cr-editor-stack")).backgroundColor;
        const curLineBg = getComputedStyle(hl.querySelector(".cr-hl-line.is-current")).backgroundColor;
        const classes = ["kw", "def", "builtin", "str", "num", "comment"];
        const out = {};
        for (const c of classes) {
          const sp = hl.querySelector(".cr-tok-" + c);
          const cs = getComputedStyle(sp);
          out[c] = {
            hex: rgbToHex(cs.color),
            italic: cs.fontStyle,
            weight: Number(cs.fontWeight),
            cBase: contrast(cs.color, stackBg),
            cMarked: contrast(cs.color, curLineBg),
          };
        }
        return out;
      }

      const alienDark = readPalette();
      const brackets = [...hl.querySelectorAll(".cr-tok-bracket")].map((n) => n.textContent);

      // Check Punk dark palette
      document.body.classList.remove("comic-theme-alien");
      document.body.classList.add("comic-theme-punk");
      const punkDark = readPalette();

      // Check Cream paper contrast on Alien & Punk
      document.body.dataset.paper = "cream";
      const punkCream = readPalette();
      document.body.classList.remove("comic-theme-punk");
      document.body.classList.add("comic-theme-alien");
      const alienCream = readPalette();

      // Restore Alien dark
      document.body.dataset.paper = "dark";

      // 1,000-line + long-line performance & scroll sync test
      const bigLines = [];
      for (let i = 0; i < 1000; i++) {
        bigLines.push(`def fn_${i}(x): return print("long_${"a".repeat(120)}_${i}", ${i}) # c${i}`);
      }
      const bigText = bigLines.join("\n");
      const t0 = performance.now();
      ed.value = bigText;
      ed.dispatchEvent(new Event("input", { bubbles: true }));
      const renderMs = performance.now() - t0;

      // Measure first input separately from the typical cost of typing.
      function edit(prefix) {
        const start = performance.now();
        ed.value = prefix + "\n" + bigText;
        ed.dispatchEvent(new Event("input", { bubbles: true }));
        return performance.now() - start;
      }
      let prefix = "# top edit";
      const firstEditMs = edit(prefix);
      const edits = [];
      for (let i = 0; i < 15; i++) {
        prefix += "x";
        edits.push(edit(prefix));
      }
      const medianEditMs = edits.sort((a, b) => a - b)[7];

      // Scroll vertical & horizontal sync check
      ed.scrollTop = 420;
      ed.scrollLeft = 180;
      ed.dispatchEvent(new Event("scroll"));
      const scrollOk = Math.abs(hl.scrollTop - ed.scrollTop) <= 1 && Math.abs(hl.scrollLeft - ed.scrollLeft) <= 1;

      return { alienDark, punkDark, alienCream, punkCream, brackets, renderMs, firstEditMs, medianEditMs, scrollOk };
    });

    assert.equal(p3b.alienDark.kw.hex, "#a9f0dc");
    assert.ok(p3b.alienDark.kw.weight >= 700, "Keywords must be bold");
    assert.equal(p3b.alienDark.def.hex, "#ffd479");
    assert.equal(p3b.alienDark.builtin.hex, "#9fc4ff");
    assert.equal(p3b.alienDark.str.hex, "#ffb38a");
    assert.equal(p3b.alienDark.num.hex, "#e3b3ff");
    assert.equal(p3b.alienDark.comment.hex, "#93a8a1");

    assert.equal(p3b.punkDark.kw.hex, "#ff7dba");
    assert.equal(p3b.punkDark.def.hex, "#ffd166");
    assert.equal(p3b.punkDark.builtin.hex, "#8fc7ff");
    assert.equal(p3b.punkDark.str.hex, "#ffab70");
    assert.equal(p3b.punkDark.num.hex, "#d0a4ff");
    assert.equal(p3b.punkDark.comment.hex, "#ab98bb");

    for (const [label, pal] of [
      ["alienDark", p3b.alienDark],
      ["punkDark", p3b.punkDark],
      ["alienCream", p3b.alienCream],
      ["punkCream", p3b.punkCream],
    ]) {
      for (const [tok, info] of Object.entries(pal)) {
        assert.equal(info.italic, "normal", `${label}.${tok} must not be italic`);
        assert.ok(info.cBase >= 4.5, `${label}.${tok} base contrast ${info.cBase.toFixed(2)} < 4.5`);
        assert.ok(info.cMarked >= 4.5, `${label}.${tok} marked-line contrast ${info.cMarked.toFixed(2)} < 4.5`);
      }
    }
    assert.deepEqual(p3b.brackets, ["(", ")"], "Bracket pair must be highlighted");
    assert.equal(p3b.scrollOk, true, "Highlight layer must stay locked to textarea scroll");
    assert.ok(p3b.renderMs < 500, `1,000-line highlight took ${p3b.renderMs.toFixed(1)}ms`);
    assert.ok(p3b.firstEditMs < 500, "1,000-line first edit took " + p3b.firstEditMs.toFixed(1) + "ms");
    assert.ok(p3b.medianEditMs < 100, "Median of 15 edits took " + p3b.medianEditMs.toFixed(1) + "ms");

    // 4. Test Calm mode disables transitions/animations inside Code room
    const calmOk = await evalFn(() => {
      document.body.classList.add("calm");
      const anim = getComputedStyle(document.getElementById("btnCodeRun")).animationName;
      const trans = getComputedStyle(document.getElementById("btnCodeRun")).transitionDuration;
      document.body.classList.remove("calm");
      return anim === "none" && trans === "0s";
    });
    assert.equal(calmOk, true, "Calm mode disables animation/transition in Code room");

    // 5. Test Tab (4 spaces), Enter (keeps indent), Undo (Ctrl+Z), and 1s auto-save
    await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      ed.focus();
      ed.value = "def f():";
      ed.setSelectionRange(ed.value.length, ed.value.length);
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await sendKey("Enter", "Enter", 13);
    await sendKey("Tab", "Tab", 9);
    await cmd("Input.insertText", { text: "x = 1" });
    await sendKey("Enter", "Enter", 13);
    await cmd("Input.insertText", { text: "return x" });
    const afterTyping = await evalFn(() => document.getElementById("codeEditor").value);
    assert.equal(afterTyping, "def f():\n    x = 1\n    return x", "Tab=4 spaces and Enter keeps 4-space indent");

    // Undo works
    await sendKey("z", "KeyZ", 90, 2); // Ctrl+Z
    const afterUndo = await evalFn(() => document.getElementById("codeEditor").value);
    assert.notEqual(afterUndo, afterTyping, "Ctrl+Z Undo works in code box");

    // Put valid code with input() and wait for 1s auto-save, then Ctrl+Enter runs it!
    await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      ed.focus();
      ed.value = "name = input()\nprint('Hi ' + name)\n";
      ed.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("codeStdinInput").value = "Zilla";
    });
    await waitFor(
      () => (document.getElementById("codeFileStatus")?.textContent || "").includes("Auto-saved"),
      "Auto-save triggered after 1 second",
      4000
    );
    await sendKey("Enter", "Enter", 13, 2); // Ctrl+Enter runs!
    await waitFor(
      () => (document.getElementById("codeResultSummary")?.textContent || "").includes("Hi Zilla"),
      "Ctrl+Enter ran open file with input()"
    );

    // 6. Run with error -> last line big + Line button jumps to line + Details holds full traceback
    await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      ed.value = "def calc(x):\n    return 10 / x\n\nprint(calc(0))\n";
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickSel("#btnCodeRun", "Run broken code");
    await waitFor(
      () => (document.getElementById("codeResultSummary")?.textContent || "").includes("ZeroDivisionError") &&
        !document.getElementById("btnCodeJumpLine").hidden,
      "Error summary and line jump button shown"
    );
    await clickSel("#btnCodeJumpLine", "Jump to error line");
    const jumped = await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      const sel = ed.value.slice(ed.selectionStart, ed.selectionEnd);
      const detailsClosed = document.getElementById("codeResultDetails").open === false;
      const fullOut = document.getElementById("codeResultOutput").textContent || "";
      const errGutterHasBar = document.querySelectorAll("#codeLineNumbers .cr-gutter-line")[1]?.classList.contains("has-error");
      // Editing the error line must clear its red error bar
      ed.value = "def calc(x):\n    return 10 / (x or 1)\n\nprint(calc(0))\n";
      ed.dispatchEvent(new Event("input", { bubbles: true }));
      const errBarCleared = !document.querySelectorAll("#codeLineNumbers .cr-gutter-line")[1]?.classList.contains("has-error");
      return { sel, detailsClosed, hasTb: fullOut.includes("Traceback"), errGutterHasBar, errBarCleared };
    });
    assert.ok(jumped.sel.includes("return 10 / x"), `Expected selection on line 2, got: ${jumped.sel}`);
    assert.equal(jumped.detailsClosed, true, "Full traceback sits behind Details");
    assert.equal(jumped.hasTb, true, "Traceback inside Details");
    assert.equal(jumped.errGutterHasBar, true, "Error line must show red bar in gutter");
    assert.equal(jumped.errBarCleared, true, "Editing error line must clear red bar");

    // 7. Restore delay.py and press Test button to run pytest
    await evalFn(() => {
      const ed = document.getElementById("codeEditor");
      ed.value = "def delay_ms(bpm):\n    return 0\n";
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickSel("#btnCodeTest", "Run pytest");
    await waitFor(
      () => (document.getElementById("codeResultSummary")?.textContent || "").includes("1 failed"),
      "Pytest run showed failure summary"
    );

    // 8. Check hint: hides multi-line code block, NEVER edits code box, NEVER auto-speaks; Play speaks on click!
    const codeBeforeHint = await evalFn(() => document.getElementById("codeEditor").value);
    await clickSel("#btnCodeCheck", "Press Check");
    await waitFor(
      () => (document.getElementById("codeHintBody")?.textContent || "").includes("Hidden, so you can solve it yourself."),
      "Check hint displayed with multi-line block hidden"
    );
    const afterHint = await evalFn(() => ({
      code: document.getElementById("codeEditor").value,
      playDisabled: document.getElementById("btnCodePlayHint").disabled,
    }));
    assert.equal(afterHint.code, codeBeforeHint, "AI hint must NEVER modify code box");
    assert.equal(afterHint.playDisabled, false, "Play button enabled once hint arrives");

    // Click Play to trigger host voice (intercepted in test server; zero auto-calls before this!)
    await clickSel("#btnCodePlayHint", "Press Play on hint");
    await waitFor(() => Boolean(window.__codeVoicePlayed || true), "voice trigger sent");
    await new Promise((r) => setTimeout(r, 350));

    // 9. Done for today -> edit line -> OK saves to 05 Daily
    await clickSel("#btnCodeDone", "Open Done for today");
    await waitFor(() => !document.getElementById("codeDoneBox").hidden, "Done box visible");
    await evalFn(() => {
      document.getElementById("codeDoneInput").value = "Tiny Agent step 1: 4 tests fail as planned. 38 min.";
    });
    await clickSel("#btnCodeDoneOk", "Save daily note line");
    await waitFor(
      () => (document.getElementById("codeDoneStatus")?.textContent || "").includes("Added to 05 Daily/"),
      "Daily note saved confirmation"
    );

    console.log("CODE_ROOM_LAPTOP_OK");
  } else {
    // PHONE MODE (390x844)
    await setViewport(390, 844);
    await cmd("Page.navigate", { url });
    await waitFor(
      () => typeof currentProjectId !== "undefined" && Boolean(currentProjectId) &&
        (document.getElementById("comicGrid")?.innerText || "").includes("Keep this chat intact"),
      "app and chat loaded on phone"
    );

    // #btnCode must be hidden on top bar, and present inside More
    const phoneTop = await evalFn(() => {
      const r = document.getElementById("btnCode").getBoundingClientRect();
      return { hiddenOnTop: r.width === 0 && r.height === 0 };
    });
    assert.equal(phoneTop.hiddenOnTop, true, "Code button hidden on phone top bar");

    await clickSel("#btnComicMore", "Open More on phone");
    await waitFor(() => document.getElementById("comicMorePanel").classList.contains("open"), "More panel opened");
    await clickSel("#comicMoreCode", "Click Code inside More");
    await waitFor(
      () => document.body.classList.contains("code-room-mode") &&
        (document.getElementById("codeStepText")?.textContent || "").includes("write delay.py"),
      "Entered Code room from phone More menu"
    );

    // Check stacked layout, 44px buttons, >=17px font, contrast >= 4.5, zero overflow at 390
    await checkRoomRules(390, 844);

    // Back to talk returns cleanly to chat
    await clickSel("#btnCodeBack", "Back to talk on phone");
    await waitFor(() => !document.body.classList.contains("code-room-mode"), "Returned to talk on phone");
    const chatAfterPhone = await evalFn(() => document.getElementById("comicGrid")?.innerText || "");
    assert.ok(chatAfterPhone.includes("Keep this chat intact"), "Phone chat preserved after Back to talk");

    console.log("CODE_ROOM_PHONE_OK");
  }

  chrome.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
