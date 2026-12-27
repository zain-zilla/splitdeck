const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [, , browser, profile, url, shotDir] = process.argv;
if (!browser || !profile || !url) {
  console.error("Usage: node test_top_logo.js <browser> <profile> <url> [shotDir]");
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

async function captureShot(filename) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  const r = await cmd("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, filename), Buffer.from(r.data, "base64"));
}

const LONG_NAME = "SplitDeck Very Long Project Name That Must End With Ellipsis Cleanly On Every Screen Width";

(async () => {
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  ({ sessionId: sid } = await cmd("Target.attachToTarget", { targetId, flatten: true }));
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await setViewport(1280, 860);

  await cmd("Page.navigate", { url });
  await waitFor(
    () => typeof currentProjectId !== "undefined" && Boolean(currentProjectId && document.getElementById("topLogo")?.complete),
    "app and top logo loaded"
  );

  // 1. Structural & style checks: inside #btnProjects, left of #projTitle, alt="", no glow/shadow/box/motion, 148x192 natural size
  const baseCheck = await evalFn(() => {
    const btn = document.getElementById("btnProjects");
    const logo = document.getElementById("topLogo");
    const title = document.getElementById("projTitle");
    const cs = getComputedStyle(logo);
    const lr = logo.getBoundingClientRect();
    const tr = title.getBoundingClientRect();
    return {
      insideBtn: btn.contains(logo),
      leftOfTitle: lr.right <= tr.left + 1,
      altAttr: logo.getAttribute("alt"),
      natW: logo.naturalWidth,
      natH: logo.naturalHeight,
      boxShadow: cs.boxShadow,
      filter: cs.filter,
      borderTopWidth: cs.borderTopWidth,
      bg: cs.backgroundColor,
      anim: cs.animationName,
    };
  });
  assert.equal(baseCheck.insideBtn, true, "Logo must sit inside #btnProjects");
  assert.equal(baseCheck.leftOfTitle, true, "Logo must sit to the left of project name");
  assert.equal(baseCheck.altAttr, "", 'Logo must have alt=""');
  assert.equal(baseCheck.natW, 148, "Natural width must be 148");
  assert.equal(baseCheck.natH, 192, "Natural height must be 192");
  assert.equal(baseCheck.boxShadow, "none", "No shadow on logo");
  assert.equal(baseCheck.filter, "none", "No glow/filter on logo");
  assert.equal(baseCheck.borderTopWidth, "0px", "No box/border around logo");
  assert.equal(baseCheck.bg, "rgba(0, 0, 0, 0)", "No background box around logo");
  assert.equal(baseCheck.anim, "none", "Logo must not move/animate");

  // 2. Clicking the logo itself opens the Projects drawer!
  await realClick("#topLogo", "Click top logo");
  await waitFor(() => document.getElementById("layout").classList.contains("projects-drawer-open"), "Projects drawer opened by clicking logo");
  await evalFn(() => closeDrawers());

  // 3. Not shown in Focus mode
  await evalFn(() => focusController.enter());
  await waitFor(() => document.body.classList.contains("focus-mode"), "Focus entered");
  const focusLogoHidden = await evalFn(() => {
    const r = document.getElementById("topLogo").getBoundingClientRect();
    return r.width === 0 && r.height === 0;
  });
  assert.equal(focusLogoHidden, true, "Logo must NOT appear in Focus mode");
  await evalFn(() => focusController.leave());
  await waitFor(() => !document.body.classList.contains("focus-mode"), "Focus left");

  // 4. Check ALL 4 widths (390, 829, 907, 1280) in BOTH Comic and List with "Team Test" AND very long name!
  const sizes = [
    { w: 390, h: 844, isPhone: true, maxComicH: 62.5, maxListH: 56.5, expectedLogoH: 42 },
    { w: 829, h: 1036, isPhone: false, maxComicH: 82.0, maxListH: 76.5, expectedLogoH: 74 },
    { w: 907, h: 1053, isPhone: false, maxComicH: 82.0, maxListH: 76.5, expectedLogoH: 74 },
    { w: 1280, h: 860, isPhone: false, maxComicH: 82.0, maxListH: 76.5, expectedLogoH: 74 },
  ];

  for (const s of sizes) {
    await setViewport(s.w, s.h);
    for (const mode of ["comic", "list"]) {
      await evalFn((m) => {
        setViewMode(m, { persist: false });
        el("projTitle").textContent = "Team Test";
        syncLayoutMode();
      }, mode);
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      const checkHeader = async (label, expectTruncated) => {
        const m = await evalFn(() => {
          const hdr = document.querySelector(".deck-header");
          const hdrR = hdr.getBoundingClientRect();
          const logoR = document.getElementById("topLogo").getBoundingClientRect();
          const title = document.getElementById("projTitle");
          const titleR = title.getBoundingClientRect();
          const titleCs = getComputedStyle(title);
          const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
          const visibleBtns = [...hdr.querySelectorAll("button")].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const centersY = visibleBtns.map((b) => {
            const r = b.getBoundingClientRect();
            return r.top + r.height / 2;
          });
          const maxRowSpread = centersY.length ? Math.max(...centersY) - Math.min(...centersY) : 0;
          const anyClippedRight = visibleBtns.some((b) => b.getBoundingClientRect().right > hdrR.right + 1);
          const anyClippedBottom = visibleBtns.some((b) => b.getBoundingClientRect().bottom > hdrR.bottom + 1);
          return {
            hdrH: hdrR.height,
            logoH: logoR.height,
            logoW: logoR.width,
            titleW: titleR.width,
            titleScrollW: title.scrollWidth,
            titleClientW: title.clientWidth,
            textOverflow: titleCs.textOverflow,
            whiteSpace: titleCs.whiteSpace,
            overflow,
            maxRowSpread,
            anyClippedRight,
            anyClippedBottom,
          };
        });
        const maxH = mode === "comic" ? s.maxComicH : s.maxListH;
        assert.ok(Math.abs(m.logoH - s.expectedLogoH) <= 0.6, `${label}: expected logo height ${s.expectedLogoH}, got ${m.logoH}`);
        assert.ok(m.hdrH <= maxH, `${label}: top bar height ${m.hdrH} exceeded max ${maxH}`);
        assert.equal(m.overflow, false, `${label}: horizontal page overflow`);
        assert.ok(m.maxRowSpread <= 6, `${label}: top bar wrapped onto multiple rows (spread=${m.maxRowSpread})`);
        assert.equal(m.anyClippedRight, false, `${label}: header button clipped on right edge`);
        assert.equal(m.anyClippedBottom, false, `${label}: header button clipped on bottom edge`);
        if (!expectTruncated) {
          assert.ok(m.titleScrollW <= m.titleClientW + 1, `${label}: "Team Test" clipped (${m.titleScrollW} > ${m.titleClientW})`);
        } else {
          assert.equal(m.textOverflow, "ellipsis", `${label}: long name must use ellipsis`);
          assert.equal(m.whiteSpace, "nowrap", `${label}: long name must stay single line`);
          assert.ok(m.titleScrollW > m.titleClientW, `${label}: long name should truncate cleanly`);
          assert.ok(m.titleClientW >= 24, `${label}: truncated title still visible (width=${m.titleClientW})`);
        }
      };

      await checkHeader(`${mode} ${s.w}x${s.h} Team Test`, false);
      if (mode === "list") {
        const metrics = await evalFn(() => {
          const header = document.querySelector(".deck-header");
          const visible = [...header.querySelectorAll("*")].filter(n => n.getClientRects().length);
          const size = n => parseFloat(getComputedStyle(n).fontSize);
          const labels = visible.filter(n => [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim()));
          return {
            selectedPaper: getComputedStyle(el("btnViewList")).backgroundColor,
            smallest: Math.min(...labels.map(size)),
            title: size(el("projTitle")),
            height: Math.min(...visible.filter(n => n.matches("button")).map(n => n.getBoundingClientRect().height)),
            modes: [...header.querySelectorAll(".view-switch-btn")].filter(n => {
              const r = n.getBoundingClientRect();
              return n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
            }).map(n => n.getAttribute("aria-label")),
          };
        });
        assert.deepEqual(metrics.modes, ["Comic", "List"], "Both view buttons visible and clickable at " + s.w);
        assert.equal(metrics.selectedPaper, "rgb(169, 240, 220)", "Dark List label on mint background");
        assert.ok(metrics.height >= 44, "List buttons at least 44px tall");
        if (s.w >= 1280) {
          assert.ok(metrics.smallest >= 13 && metrics.title >= 20, JSON.stringify(metrics));
        }
        if (shotDir) await captureShot("list-" + s.w + "x" + s.h + ".png");
      }

      // Capture clean Comic screenshots at 829x1036 and 907x1053 (approval + 3 quiet questions closed & opened + top logo!)
      if (shotDir && mode === "comic" && (s.w === 829 || s.w === 907)) {
        await captureShot(`quiet-questions-logo-${s.w}x${s.h}-closed.png`);
        await realClick("#questionsToggle", `Open quiet questions for screenshot at ${s.w}x${s.h}`);
        await waitFor(() => !document.getElementById("questionsDrawer").hidden, "drawer opened for shot");
        await captureShot(`quiet-questions-logo-${s.w}x${s.h}-open.png`);
        await realClick("#questionsToggle", `Close quiet questions after screenshot at ${s.w}x${s.h}`);
        await waitFor(() => document.getElementById("questionsDrawer").hidden, "drawer closed after shot");
      }

      // Now test VERY LONG project name at every width & mode
      await evalFn((longName) => {
        el("projTitle").textContent = longName;
      }, LONG_NAME);
      await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      await checkHeader(`${mode} ${s.w}x${s.h} long name`, true);
    }
  }

  console.log("ALL_TOP_LOGO_PASSED");
  chrome.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
