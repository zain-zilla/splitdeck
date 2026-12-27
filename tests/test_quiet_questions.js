const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const [, , browser, profile, url] = process.argv;
if (!browser || !profile || !url) {
  console.error("Usage: node test_quiet_questions.js <browser> <profile> <url>");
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
    "--window-size=907,1053",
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

async function pressKey(key) {
  const vk = key === "Enter" ? 13 : key === "Escape" ? 27 : 0;
  const base = { key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await cmd("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  if (key === "Enter") {
    await cmd("Input.dispatchKeyEvent", { type: "char", text: "\r", unmodifiedText: "\r", ...base });
  }
  await cmd("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

(async () => {
  const { targetId } = await cmd("Target.createTarget", { url: "about:blank" });
  ({ sessionId: sid } = await cmd("Target.attachToTarget", { targetId, flatten: true }));
  await cmd("Page.enable");
  await cmd("Runtime.enable");
  await setViewport(907, 1053);

  await cmd("Page.navigate", { url });
  await waitFor(
    () => typeof currentProjectId !== "undefined" && !hasRequests() && Boolean(currentProjectId && currentState && document.getElementById("comicGrid")),
    "initial project loaded"
  );

  // --- 1. Quick chat with a question makes NO card, removes uppercase "MISSING:" on screen and in voice, keeps "- Missing: a backup" ---
  await evalFn(() => {
    el("chatTarget").value = "claude";
    el("chatInput").value = "Help pick a drum kit";
  });
  await realClick("#btnSend", "Send quick chat");
  await waitFor(
    () => !hasRequests() && document.querySelector('#comicGrid .comic-panel[data-seat="claude"] .comic-say')?.textContent?.includes("What gear do you use?"),
    "quick chat reply shown"
  );

  const chatCheck = await evalFn(() => {
    const say = document.querySelector('#comicGrid .comic-panel[data-seat="claude"] .comic-say')?.textContent || "";
    const listText = document.getElementById("messagesList")?.textContent || "";
    const saved = (currentState.messages || []).find((m) => m.sender === "claude" && m.kind === "chat")?.content || "";
    const qHidden = document.getElementById("questionsWrap").hidden;
    const nowHas = document.getElementById("comicNowBar").classList.contains("has-items");
    const ctrlDisp = getComputedStyle(document.getElementById("controlCount")).display;
    const cards = (currentState.missing_cards || []).filter((c) => !c.resolved);
    const fmtKeep = window.SplitDeckFormat.stripMissingPrefix("- Missing: a backup");
    const fmtStrip = window.SplitDeckFormat.stripMissingPrefix("MISSING: What gear do you use?");
    return { say, listText, saved, qHidden, nowHas, ctrlDisp, openCards: cards.length, fmtKeep, fmtStrip };
  });
  assert.equal(chatCheck.openCards, 0, "Quick chat must make 0 cards");
  assert.equal(chatCheck.qHidden, true, "Quiet questions line stays hidden when 0 cards");
  assert.equal(chatCheck.nowHas, false, "Do this now bar stays hidden when 0 approvals");
  assert.equal(chatCheck.ctrlDisp, "none", "Control room badge hidden when 0 approvals & 0 questions");
  assert.equal(chatCheck.fmtKeep, "- Missing: a backup", "format.js must keep normal-case '- Missing: a backup'");
  assert.equal(chatCheck.fmtStrip, "What gear do you use?", "format.js must strip uppercase 'MISSING:'");
  assert.ok(chatCheck.saved.includes("- Missing: a backup"), `Saved text must keep '- Missing: a backup', got: ${chatCheck.saved}`);
  assert.ok(chatCheck.saved.includes("What gear do you use?"), `Saved text must keep question, got: ${chatCheck.saved}`);
  assert.ok(!chatCheck.saved.includes("MISSING:"), `Saved text must strip uppercase MISSING:, got: ${chatCheck.saved}`);
  assert.ok(chatCheck.say.includes("Missing: a backup"), `Comic screen must keep 'Missing: a backup', got: ${chatCheck.say}`);
  assert.ok(chatCheck.say.includes("What gear do you use?"), "Chat keeps the question itself");
  assert.ok(!chatCheck.say.includes("MISSING:"), `Chat screen must strip uppercase MISSING:, got: ${chatCheck.say}`);
  assert.ok(chatCheck.listText.includes("Missing: a backup"), `List view must keep 'Missing: a backup', got: ${chatCheck.listText}`);
  assert.ok(!chatCheck.listText.includes("MISSING:"), `List view must strip uppercase MISSING:, got: ${chatCheck.listText}`);

  // Play voice for the chat message -> spoken text must NOT contain uppercase MISSING:, MUST keep "Missing: a backup" and "What gear do you use?"
  await realClick('#comicGrid .comic-panel[data-seat="claude"] [data-comic-play="claude"]', "Play chat answer voice");
  await waitFor(async () => {
    const r = await fetch("/api/test/voice-texts");
    const d = await r.json();
    return d.texts.length > 0;
  }, "mock voice called");
  const voiceTexts = await evalFn(async () => (await (await fetch("/api/test/voice-texts")).json()).texts);
  assert.ok(voiceTexts[0].includes("Missing: a backup"), `Voice must keep 'Missing: a backup': ${voiceTexts[0]}`);
  assert.ok(voiceTexts[0].includes("What gear do you use?"), `Voice must keep the question: ${voiceTexts[0]}`);
  assert.ok(!voiceTexts[0].includes("MISSING:"), `Voice must strip uppercase MISSING:: ${voiceTexts[0]}`);
  await evalFn(() => stopSpeaking());

  // --- 2. Plan with missing facts makes 1 approval + 3 questions; approval is on top, questions are closed 1-line <= 44px ---
  await evalFn(() => triggerPlan());
  await waitFor(() => !hasRequests() && (currentState.approvals || []).some((a) => a.status === "pending"), "plan finished with approval + 3 questions");

  // Check across ALL 3 requested viewports: 829x1036, 907x1053, 390x844
  for (const [w, h] of [[829, 1036], [907, 1053], [390, 844]]) {
    await setViewport(w, h);

    // 2a. Comic view checks
    const comicCheck = await evalFn(() => {
      const bar = document.getElementById("comicNowBar");
      const qWrap = document.getElementById("questionsWrap");
      const qToggle = document.getElementById("questionsToggle");
      const qDrawer = document.getElementById("questionsDrawer");
      const ctrl = document.getElementById("controlCount");
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const barHasApproval = Boolean(bar.querySelector("[data-comic-approve]"));
      const barHasMissing = Boolean(bar.querySelector("[data-missing-id]"));
      const qRect = qToggle.getBoundingClientRect();
      return {
        overflow,
        barHasItems: bar.classList.contains("has-items"),
        barHasApproval,
        barHasMissing,
        qHidden: qWrap.hidden,
        drawerHidden: qDrawer.hidden,
        qText: document.getElementById("questionsLineText").textContent.trim(),
        qHeight: qRect.height,
        ctrlText: ctrl.textContent.trim(),
        ctrlQuiet: ctrl.classList.contains("quiet"),
        ctrlBg: getComputedStyle(ctrl).backgroundColor,
      };
    });
    assert.equal(comicCheck.overflow, false, `No horizontal overflow in Comic at ${w}x${h}`);
    assert.equal(comicCheck.barHasItems, true, `Approval box always visible at ${w}x${h}`);
    assert.equal(comicCheck.barHasApproval, true, `Approval button present at ${w}x${h}`);
    assert.equal(comicCheck.barHasMissing, false, `Questions must NOT appear in Do this now bar at ${w}x${h}`);
    assert.equal(comicCheck.qHidden, false, `Quiet questions line visible at ${w}x${h}`);
    assert.equal(comicCheck.drawerHidden, true, `Questions drawer starts CLOSED at ${w}x${h}`);
    assert.equal(comicCheck.qText, "3 questions for you", `Quiet line text at ${w}x${h}`);
    assert.ok(comicCheck.qHeight <= 44.5, `Quiet line must be at most 44px high at ${w}x${h}, got ${comicCheck.qHeight}`);
    assert.equal(comicCheck.ctrlText, "1", `Control room pill counts approvals first (1, not 4) at ${w}x${h}`);
    assert.equal(comicCheck.ctrlQuiet, false, `Control room pill stays orange when approval waits at ${w}x${h}`);

    // Opening the line MUST NOT rebuild any comic panels and MUST NOT shift panels (no flash!)
    await evalFn(async () => {
      const deadline = performance.now() + 3000;
      let previous, stable = 0;
      while (stable < 5) {
        await new Promise(requestAnimationFrame);
        const rects = [...document.querySelectorAll("#comicGrid .comic-panel")]
          .map(panel => panel.getBoundingClientRect().toJSON());
        const current = JSON.stringify(rects);
        stable = rects.length && current === previous ? stable + 1 : 0;
        previous = current;
        if (performance.now() > deadline) throw new Error("Comic panels did not settle");
      }
      window.__panelsBefore = [...document.querySelectorAll("#comicGrid .comic-panel")];
      window.__rectsBefore = window.__panelsBefore.map((p) => {
        const r = p.getBoundingClientRect();
        return { top: Math.round(r.top), h: Math.round(r.height) };
      });
    });
    await realClick("#questionsToggle", `Open quiet questions in Comic at ${w}x${h}`);
    await waitFor(() => !document.getElementById("questionsDrawer").hidden, `drawer opened at ${w}x${h}`);

    const openCheck = await evalFn(() => {
      const panelsAfter = [...document.querySelectorAll("#comicGrid .comic-panel")];
      const sameNodes =
        panelsAfter.length === window.__panelsBefore.length &&
        panelsAfter.every((p, i) => p === window.__panelsBefore[i]);
      const rectsAfter = panelsAfter.map((p) => {
        const r = p.getBoundingClientRect();
        return { top: Math.round(r.top), h: Math.round(r.height) };
      });
      const sameRects = JSON.stringify(rectsAfter) === JSON.stringify(window.__rectsBefore);
      const dismissBtns = [...document.querySelectorAll("#questionsList [data-dismiss-missing]")].map((b) => {
        const r = b.getBoundingClientRect();
        return { aria: b.getAttribute("aria-label"), w: r.width, h: r.height };
      });
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const closeAllText = document.getElementById("btnCloseAllQuestions").textContent.trim();
      return { sameNodes, sameRects, dismissBtns, overflow, closeAllText };
    });
    assert.equal(openCheck.sameNodes, true, `Opening questions must NOT rebuild comic panels at ${w}x${h}`);
    assert.equal(openCheck.sameRects, true, `Opening questions must NOT shift/flash comic panels at ${w}x${h}`);
    assert.equal(openCheck.overflow, false, `No horizontal overflow with drawer open at ${w}x${h}`);
    assert.equal(openCheck.closeAllText, "Close all", "Close all button text");
    assert.equal(openCheck.dismissBtns.length, 3, "3 dismiss buttons");
    for (const b of openCheck.dismissBtns) {
      assert.equal(b.aria, "Close this question", "Screen reader name must be 'Close this question'");
      assert.ok(b.w >= 43.5 && b.h >= 43.5, `Dismiss x button must be 44px at ${w}x${h}, got ${b.w}x${b.h}`);
    }

    // Click quiet line again closes it
    await realClick("#questionsToggle", `Close quiet questions in Comic at ${w}x${h}`);
    await waitFor(() => document.getElementById("questionsDrawer").hidden, `drawer closed at ${w}x${h}`);

    // 2b. List view checks (1 quiet line <= 44px, closed at start, no missing cards in #missingList, approval still visible)
    await evalFn(() => setViewMode("list", { persist: false }));
    await evalFn(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const listCheck = await evalFn(() => {
      const mListCount = document.getElementById("missingList").childElementCount;
      const aListCount = document.getElementById("approvalList").childElementCount;
      const qToggle = document.getElementById("questionsToggle");
      const qRect = qToggle.getBoundingClientRect();
      const drawerHidden = document.getElementById("questionsDrawer").hidden;
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      return { mListCount, aListCount, qHeight: qRect.height, qWidth: qRect.width, drawerHidden, overflow };
    });
    assert.equal(listCheck.mListCount, 0, `List #missingList must stay empty at ${w}x${h}`);
    assert.equal(listCheck.aListCount, 1, `List #approvalList still shows approval at ${w}x${h}`);
    assert.equal(listCheck.drawerHidden, true, `List questions start closed at ${w}x${h}`);
    assert.ok(listCheck.qHeight > 0 && listCheck.qHeight <= 44.5, `List quiet line <= 44px at ${w}x${h}, got ${listCheck.qHeight}`);
    assert.equal(listCheck.overflow, false, `No horizontal overflow in List at ${w}x${h}`);
    await realClick("#questionsToggle", `Open quiet questions in List at ${w}x${h}`);
    await waitFor(() => !document.getElementById("questionsDrawer").hidden, `List drawer opened at ${w}x${h}`);
    await realClick("#questionsToggle", `Close quiet questions in List at ${w}x${h}`);

    // 2c. Focus view checks ("1 thing needs your OK" counts ONLY approvals; quiet line shows 3 questions <= 44px)
    await evalFn(() => {
      setViewMode("comic", { persist: false });
      focusController.enter();
    });
    await waitFor(() => document.body.classList.contains("focus-mode"), `Focus entered at ${w}x${h}`);
    const focusCheck = await evalFn(() => {
      const apprBtn = document.getElementById("focusApprovalBtn");
      const qToggle = document.getElementById("questionsToggle");
      const qRect = qToggle.getBoundingClientRect();
      const drawerHidden = document.getElementById("questionsDrawer").hidden;
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      return {
        apprHidden: apprBtn.hidden,
        apprText: apprBtn.textContent.trim(),
        qText: document.getElementById("questionsLineText").textContent.trim(),
        qHeight: qRect.height,
        drawerHidden,
        overflow,
      };
    });
    assert.equal(focusCheck.apprHidden, false, `Focus approval line visible at ${w}x${h}`);
    assert.equal(focusCheck.apprText, "1 thing needs your OK", `Focus OK line counts ONLY approvals at ${w}x${h}`);
    assert.equal(focusCheck.qText, "3 questions for you", `Focus quiet line text at ${w}x${h}`);
    assert.ok(focusCheck.qHeight > 0 && focusCheck.qHeight <= 44.5, `Focus quiet line <= 44px at ${w}x${h}`);
    assert.equal(focusCheck.drawerHidden, true, `Focus questions start closed at ${w}x${h}`);
    assert.equal(focusCheck.overflow, false, `No horizontal overflow in Focus at ${w}x${h}`);

    // Keyboard check in Focus: Enter opens drawer, Escape closes drawer WITHOUT leaving Focus!
    await evalFn(() => document.getElementById("questionsToggle").focus());
    await pressKey("Enter");
    await waitFor(() => !document.getElementById("questionsDrawer").hidden, `Keyboard Enter opened drawer in Focus at ${w}x${h}`);
    await pressKey("Escape");
    await waitFor(() => document.getElementById("questionsDrawer").hidden, `Keyboard Escape closed drawer in Focus at ${w}x${h}`);
    const stillInFocus = await evalFn(() => ({
      inFocus: document.body.classList.contains("focus-mode"),
      activeId: document.activeElement?.id,
    }));
    assert.equal(stillInFocus.inFocus, true, `Escape with drawer open must stay in Focus at ${w}x${h}`);
    assert.equal(stillInFocus.activeId, "questionsToggle", `Escape returns focus to questionsToggle at ${w}x${h}`);

    await evalFn(() => focusController.leave());
    await waitFor(() => !document.body.classList.contains("focus-mode"), `Focus left at ${w}x${h}`);
  }

  // --- 3. Point 4: Questions alone do NOT make Control room badge orange! ---
  await setViewport(907, 1053);
  const rejectResult = await evalFn(async () => {
    const ap = currentState.approvals.find((a) => a.status === "pending");
    await decideApproval(ap.id, "rejected");
    const ctrl = document.getElementById("controlCount");
    return {
      ctrlText: ctrl.textContent.trim(),
      ctrlQuiet: ctrl.classList.contains("quiet"),
      ctrlBg: getComputedStyle(ctrl).backgroundColor,
      barHasItems: document.getElementById("comicNowBar").classList.contains("has-items"),
    };
  });
  assert.equal(rejectResult.ctrlText, "3", "With 0 approvals and 3 questions, Control room shows 3");
  assert.equal(rejectResult.ctrlQuiet, true, "Questions must give Control room pill quiet styling");
  assert.notEqual(rejectResult.ctrlBg, "rgb(245, 158, 11)", "Questions must NOT make Control room pill orange");
  assert.equal(rejectResult.barHasItems, false, "Do this now bar hides when 0 approvals remain");

  // --- 4. Point 3a: Dismiss ONE question with x -> closes card, saves NO fact, writes NO message, no panel rebuild ---
  await realClick("#questionsToggle", "Open questions drawer for x test");
  await waitFor(() => !document.getElementById("questionsDrawer").hidden, "drawer opened for x");
  const beforeDismiss = await evalFn(() => {
    window.__panelsBeforeDismiss = [...document.querySelectorAll("#comicGrid .comic-panel")];
    return {
      msgCount: currentState.messages.length,
      firstId: currentState.missing_cards.find((c) => !c.resolved).id,
    };
  });
  await realClick(`[data-dismiss-missing="${beforeDismiss.firstId}"]`, "Click x on first question");
  await waitFor(() => document.getElementById("questionsLineText").textContent.trim() === "2 questions for you", "count dropped 3 -> 2");
  const afterDismiss = await evalFn((dismissedId) => {
    const panelsNow = [...document.querySelectorAll("#comicGrid .comic-panel")];
    const samePanels =
      panelsNow.length === window.__panelsBeforeDismiss.length &&
      panelsNow.every((p, i) => p === window.__panelsBeforeDismiss[i]);
    const card = currentState.missing_cards.find((c) => c.id === dismissedId);
    return {
      samePanels,
      msgCount: currentState.messages.length,
      resolved: card?.resolved,
      answer: card?.answer,
      drawerStillOpen: !document.getElementById("questionsDrawer").hidden,
      ctrlText: document.getElementById("controlCount").textContent.trim(),
    };
  }, beforeDismiss.firstId);
  assert.equal(afterDismiss.samePanels, true, "Dismissing with x must NOT rebuild comic panels");
  assert.equal(afterDismiss.msgCount, beforeDismiss.msgCount, "Dismissing with x must write NO message to AIs");
  assert.equal(afterDismiss.resolved, 1, "Dismissed card marked resolved");
  assert.equal(afterDismiss.answer, "", "Dismissed card saves NO fact");
  assert.equal(afterDismiss.drawerStillOpen, true, "Drawer stays open while more questions remain");
  assert.equal(afterDismiss.ctrlText, "2", "Control room badge updates to 2");

  // --- 5. Point 3b: Close all requires one more click ("Close 2 questions?"), writes NO message ---
  const msgsBeforeCloseAll = await evalFn(() => currentState.messages.length);
  await realClick("#btnCloseAllQuestions", "First click on Close all");
  const confirmState = await evalFn(() => ({
    btnText: document.getElementById("btnCloseAllQuestions").textContent.trim(),
    openCount: currentState.missing_cards.filter((c) => !c.resolved).length,
  }));
  assert.equal(confirmState.btnText, "Close 2 questions?", "First click asks 'Close 2 questions?'");
  assert.equal(confirmState.openCount, 2, "First click does not dismiss yet");

  await realClick("#btnCloseAllQuestions", "Second click confirms Close 2 questions?");
  await waitFor(() => document.getElementById("questionsWrap").hidden, "all questions dismissed");
  const afterCloseAll = await evalFn(() => ({
    msgCount: currentState.messages.length,
    openCount: currentState.missing_cards.filter((c) => !c.resolved).length,
    allEmptyAnswers: currentState.missing_cards.every((c) => c.answer === ""),
    ctrlDisp: getComputedStyle(document.getElementById("controlCount")).display,
  }));
  assert.equal(afterCloseAll.msgCount, msgsBeforeCloseAll, "Close all writes NO message to AIs");
  assert.equal(afterCloseAll.openCount, 0, "All open questions closed");
  assert.equal(afterCloseAll.allEmptyAnswers, true, "Close all saves NO facts");
  assert.equal(afterCloseAll.ctrlDisp, "none", "Control room badge hides when 0 open");

  // --- 6. Reload persistence: dismissed questions stay closed after full page reload! ---
  await cmd("Page.reload", { ignoreCache: true });
  await waitFor(
    () => typeof currentProjectId !== "undefined" && Boolean(currentProjectId && currentState && document.getElementById("comicGrid")),
    "reloaded cleanly"
  );
  const afterReload = await evalFn(() => ({
    qHidden: document.getElementById("questionsWrap").hidden,
    openCount: (currentState.missing_cards || []).filter((c) => !c.resolved).length,
    ctrlDisp: getComputedStyle(document.getElementById("controlCount")).display,
  }));
  assert.equal(afterReload.qHidden, true, "Quiet line stays hidden after reload");
  assert.equal(afterReload.openCount, 0, "Dismissed questions stay closed after reload");
  assert.equal(afterReload.ctrlDisp, "none", "Control badge stays hidden after reload");

  console.log("ALL_QUIET_QUESTIONS_PASSED");
  chrome.kill();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  chrome.kill();
  process.exit(1);
});
