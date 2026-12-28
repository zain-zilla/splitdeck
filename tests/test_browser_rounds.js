// Run with test_browser_rounds.py. DevTools pipe is private to this Chrome instance.
const {spawn} = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [, , browser, profile, url, shotDir] = process.argv;
const chrome = spawn(browser, ["--headless=new", "--mute-audio", "--remote-debugging-pipe", "--no-first-run",
  "--no-default-browser-check", "--disable-background-networking", "--disable-extensions",
  "--user-data-dir=" + profile, "about:blank"], {stdio: ["ignore","ignore","ignore","pipe","pipe"]});
const pending = new Map();
let sessionId, seq = 0, buffer = "";
function command(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, {resolve, reject});
    chrome.stdio[3].write(JSON.stringify({id, method, params, sessionId}) + "\0");
  });
}
chrome.stdio[4].setEncoding("utf8").on("data", chunk => {
  const parts = (buffer + chunk).split("\0");
  buffer = parts.pop();
  for (const part of parts) {
    const {id, result, error} = JSON.parse(part);
    if (!pending.has(id)) continue;
    const request = pending.get(id);
    pending.delete(id);
    if (error) request.reject(Error(error.message));
    else request.resolve(result);
  }
});
async function evaluate(fn) {
  const r = await command("Runtime.evaluate", {
    expression: "(" + fn.toString() + ")()", awaitPromise: true, returnByValue: true, userGesture: true
  });
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function layout() {
  await selectProject(2);
  const errors = [];
  for (let mask = 0; mask < 8; mask++) {
    ["rolesBar","gateBanner","roundNotice"].forEach((id,i) => {
      el(id).style.display = mask & (1 << i) ? "flex" : "none";
    });
    const rect = e => e.getBoundingClientRect();
    const form = rect(el("chatForm"));
    const main = rect(document.querySelector("main"));
    const feed = rect(el("feed"));
    if (Math.abs(main.bottom - form.bottom) > 1 || feed.height < 50 ||
        Math.abs(feed.bottom - rect(mask & 4 ? el("roundNotice") : el("chatForm")).top) > 1)
      errors.push(mask);
  }
  return errors;
}

async function ownJobs() {
  const failures = [];
  const check = (ok, label) => { if (!ok) failures.push(label); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  await selectProject(2);
  voiceEnabled = false;
  setWeb(false);
  el("chkUseTools").checked = false;
  setViewMode("list", {persist:false});
  // A separate browser context, with its own selection and polling timer.
  const peer = document.createElement("iframe");
  peer.style.display = "none";
  const loaded = new Promise(resolve => peer.onload = resolve);
  peer.src = "/";
  document.body.append(peer);
  await loaded;
  const other = peer.contentWindow;
  await other.selectProject(2);
  const initial = currentState.messages.at(-1)?.id || 0;
  const submit = text => {
    const input = el("chatInput");
    input.value = text;
    input.dispatchEvent(new Event("input", {bubbles:true}));
    return el("chatForm").onsubmit({preventDefault(){}});
  };
  const first = submit("@gpt SLOW_STOP_TEST menu");
  await submit("keep this draft");
  check(el("chatInput").value === "keep this draft" && el("btnSend").disabled &&
    el("roundNotice").textContent === "GPT is still working. Wait, or ask Claude?", "busy draft preserved");
  await submit("@all no partial launch");
  check(el("chatInput").value === "@all no partial launch", "shared draft preserved");
  const second = submit("@gemini SLOW_STOP_TEST files");
  const third = submit("@claude SLOW_STOP_TEST plan");
  for (let i=0; i<80 && !seats.every(a => el("think-"+a)); i++) await wait(20);
  check(seats.every(a => laneBody(a).querySelector("#think-"+a)), "three live lanes");
  await other.selectProject(2);
  await other.pickTarget("gpt");
  check(other.document.getElementById("btnSend").disabled, "second window sees occupied worker");
  await other.selectProject(1);
  await other.pickTarget("gemini");
  check(other.document.getElementById("btnSend").disabled, "worker reserved across projects");
  peer.remove();
  check(currentChatTarget() === "claude", "address remains visible after sending");
  setViewMode("comic", {persist:false});
  setViewMode("list", {persist:false});
  el("lane-gemini").querySelector(".lane-stop").click();
  await Promise.all([first, second, third]);
  const saved = (await api("/api/projects/2")).messages.filter(m => m.id > initial);
  const users = saved.filter(m => m.sender === "zilla");
  check(users.length === 3 && saved.length === 5, "two replies after single stop");
  for (const a of ["gpt", "claude"]) {
    const answer = saved.find(m => m.sender === a);
    check(answer && users.find(q => q.id === answer.question_id)?.audience === a, "own question " + a);
    check(laneBody(a).textContent.includes("Hotel"), "completed lane " + a);
  }
  check(!saved.some(m => m.sender === "gemini"), "stopped lane");
  const seat = document.querySelector('.phone-orb-btn[data-orb-target="gpt"]');
  check(seat.classList.contains("unread"), "unread dot");
  seat.click();
  check(!seat.classList.contains("unread") && !el("lane-gpt").hidden, "read dot cleared");
  const spoken = [];
  const original = speakText;
  let overlap = false;
  try {
    speakText = async text => {
      if (voiceSpeaking) overlap = true;
      voiceSpeaking = true;
      spoken.push(text);
      await wait(40);
      voiceSpeaking = false;
    };
    voiceEnabled = true;
    el("chatInput").dispatchEvent(new Event("input", {bubbles:true}));
    jobCompleted("gpt", "menu fixed");
    jobCompleted("claude", "plan ready");
    await wait(120);
    check(!spoken.length, "silent while typing");
    for (let i=0; i<70 && spoken.length < 2; i++) await wait(50);
    check(!overlap && spoken.join(" ") === "GPT is done: menu fixed. Claude is done: plan ready.", "serialized host lines");
  } finally {
    voiceEnabled = false;
    speakText = original;
  }
  return failures;
}

async function rounds() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push(name); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const real = window.fetch;
  const base = "/api/projects/1";
  const loading = selectProject(1);
  check(!el("btnStop").offsetHeight, "Stop hidden while loading");
  await loading;
  for (const [phase, message] of [["stopping", "Waiting for shutdown"], ["finishing", "Finishing."]]) {
    syncActiveRoundBanner({action:"fix", [phase]:true});
    check(el("roundNotice").innerText.startsWith(message) && !el("btnStop").offsetHeight, phase);
  }
  syncActiveRoundBanner(null);
  window.fetch = async (path, ...args) => path === base + "/plan"
    ? Response.json({state:currentState, stopped:true}) : real(path, ...args);
  await triggerPlan();
  check(el("roundNotice").innerText === "Stopped. Some files may already have changed.", "stopped warning");
  let failStop;
  window.fetch = (path, ...args) => path === base + "/stop"
    ? new Promise((_, reject) => failStop = reject) : real(path, ...args);
  const stopping = triggerStop();
  await selectProject(2);
  failStop(Error("A failed to stop"));
  await stopping;
  check(!el("roundNotice").textContent.includes("A failed"), "late Stop error stays in A");
  window.fetch = real;
  const post = async (path, text) => real(base + path, {method:"POST",
    headers: {"Content-Type":"application/json"}, body:JSON.stringify({text})});
  await selectProject(1);
  for (const action of ["/chat","/chat/stream","/plan","/approve","/fix"]) {
    const path = action === "/approve" ? action + "/" + currentState.approvals[0].id : action;
    const res = await post(path, "@claude first");
    const last = JSON.parse((await res.text()).trim().split("\n").pop());
    check(last.state.active_round === null, action + " final lock");
    check((await post("/chat", "@note next")).ok, action + " immediate follow-up");
    await selectProject(1);
  }
  for (const status of [409,500,0]) {
    window.fetch = async (path,...args) => {
      if (!path.endsWith("/chat/stream")) return real(path,...args);
      if (!status) throw Error("offline");
      return new Response(JSON.stringify({detail:"try later"}), {status});
    };
    el("chatInput").value = "draft " + status;
    await el("chatForm").onsubmit({preventDefault(){}});
    check(el("chatInput").value === "draft " + status && el("roundNotice").offsetHeight > 0,
          "draft and notice " + status);
  }
  window.fetch = async (path,...args) => {
    const res = await real(path,...args);
    if (!path.endsWith("/chat/stream")) return res;
    await res.text();
    return new Response("");
  };
  await sendLiveChat("saved despite cutoff", "claude");
  check(el("feed").innerText.includes("saved despite cutoff"), "missing done reload");
  window.fetch = real;
  await selectProject(1);

  // Hold back each response until B is visible, including the entire NDJSON stream.
  for (const action of ["chat","plan","approve","fix","poll"]) {
    let release, started;
    const barrier = new Promise(r => release = r);
    const requested = new Promise(r => started = r);
    let finished;
    window.fetch = async (path,...args) => {
      const response = real(path,...args);
      if (path === base || path.startsWith(base + "/")) {
        started();
        await barrier;
      }
      return response;
    };
    const before = currentState.messages.length;
    if (action === "chat") finished = sendLiveChat("A only","claude");
    if (action === "plan") finished = triggerPlan();
    if (action === "approve") finished = decideApproval(currentState.approvals.find(a=>a.status==="pending").id,"approved");
    if (action === "fix") finished = triggerFix();
    if (action === "poll") syncActiveRoundBanner({action:"chat"});
    await requested;
    await selectProject(2);
    let leaked = false;
    const observer = new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes].some(n => n.textContent.includes("A only")))) leaked = true;
    });
    observer.observe(el("feed"), {childList:true});
    release();
    if (finished) await finished;
    else await wait(400);
    observer.disconnect();
    check(!leaked && currentState.project.id === 2 && el("projTitle").innerText === "B" &&
          !el("feed").innerText.includes("A only"), action + " switched project");
    window.fetch = real;
    await selectProject(1);
    if (action !== "poll") check(currentState.messages.length > before, action + " saved");
  }

  const feed = el("feed");
  const scrollLane = laneBody("gpt");
  scrollLane.scrollTop = 45;
  syncActiveRoundBanner({action:"chat"});
  await wait(1900);
  check(Math.abs(scrollLane.scrollTop - 45) < 3, "poll scroll");
  let attempts = 0;
  window.fetch = async (path,...args) => {
    if (path === base && ++attempts === 1) throw Error("transient");
    return real(path,...args);
  };
  syncActiveRoundBanner({action:"chat"});
  // Bounded wait loop (up to 10s) instead of fixed 3.6s so busy laptops never flake!
  const retryDeadline = Date.now() + 10000;
  while (Date.now() < retryDeadline) {
    if (attempts >= 2 && !el("btnSend").disabled) break;
    await wait(150);
  }
  check(attempts >= 2 && !el("btnSend").disabled, "poll retry");

  // --- v0.3 Speed tests in real Chromium/Edge ---
  await selectProject(2);
  // 1. Default Quick target is @gpt, Use tools is off, Auto-summary is on
  check(el("chatTarget").value === "gpt", "default target gpt");
  check(el("chkUseTools") && el("chkUseTools").checked === false, "use tools default off");
  check(el("chkAutoSummary") && el("chkAutoSummary").checked === true, "auto summary default on");

  // 2. Slow streaming: observe partial words appearing BEFORE final reply + timing badge on completion
  let sawPartial = false;
  const streamObs = new MutationObserver(() => {
    const txt = el("feed").innerText;
    if (txt.includes("Streamed ") && !txt.includes("word!")) sawPartial = true;
  });
  streamObs.observe(el("feed"), {childList: true, subtree: true, characterData: true});
  await sendLiveChat("SLOW_STREAM_TEST", "gpt");
  streamObs.disconnect();
  check(sawPartial, "saw partial streamed words");
  check(el("feed").innerText.includes("Streamed word by word!"), "final streamed text");
  check(el("feed").innerText.includes("first word") && el("feed").innerText.includes("total"), "timing label shown");

  // 3. Stop button mid-stream: shows Stopped, never saves stopped answer to DB, unlocks project!
  const beforeStopMsgs = currentState.messages.length;
  const stopPromise = sendLiveChat("SLOW_STOP_TEST", "gpt");
  for (let i = 0; i < 40; i++) {
    await wait(50);
    if (el("btnStop").style.display !== "none" && el("feed").innerText.includes("Alpha ")) break;
  }
  check(el("btnStop").style.display !== "none", "stop button visible during stream");
  el("btnStop").click();
  await stopPromise;
  check(el("feed").innerText.includes("Stopped"), "stopped label shown");
  check(!el("btnSend").disabled, "unlocked after stop");
  const reloaded = await api("/api/projects/2");
  const savedAlpha = reloaded.messages.filter(m => m.sender === "gpt" && m.content.includes("Alpha"));
  check(savedAlpha.length === 0, "stopped answer never saved to DB");
  check(reloaded.messages.length === beforeStopMsgs + 1, "only user message saved on stop");

  // 4. Smart scroll: when scrolled to top, sending ALWAYS scrolls to user's message!
  for (let i = 0; i < 12; i++) {
    await post("/chat", "@note filler line " + i + " " + "x".repeat(120));
  }
  await selectProject(1);
  const feed2 = laneBody("claude");
  feed2.scrollTop = 0;
  check(feed2.scrollTop === 0 && feed2.scrollHeight > feed2.clientHeight + 80, "feed scrollable");
  await sendLiveChat("scroll to me now", "claude");
  check(nearBottom(feed2), "send scrolls to user message from top");

  // --- v0.3 Part C2 Look tests in real Chromium/Edge ---
  await selectProject(2);

  // 5. Picking an orb changes chat target & host line
  const claudeOrb = document.querySelector('[data-orb-target="claude"]');
  const allOrb = document.querySelector('[data-orb-target="all"]');
  claudeOrb.click();
  await wait(80);
  check(el("chatTarget").value === "claude", "orb click sets target claude");
  check(el("hostLine").textContent.includes("Claude"), "host line updates to Claude");
  allOrb.click();
  await wait(80);
  check(el("chatTarget").value === "all", "core orb sets target all");
  check(el("hostLine").textContent.includes("all three"), "host line updates to all three");

  // 6. Lazy host loading + Host choice & Calm mode remembered in localStorage
  check(!el("hostMask").getAttribute("src"), "mask image not loaded before swap");
  el("btnSwapHost").click();
  check(el("hostMask").getAttribute("src") && localStorage.getItem("splitdeck.host") === "roadie", "host swapped and remembered");
  el("btnCalm").click();
  check(document.body.classList.contains("calm") && localStorage.getItem("splitdeck.calm") === "1", "calm mode toggled and remembered");
  check(el("hostMask").getAttribute("src").endsWith("/robots/roadie_still.webp"), "calm mode uses resting robot");

  // 7. No ring and no percent when no real usage number exists
  const claudeRing = document.querySelector('[data-ring="claude"]');
  const claudePct = document.querySelector('[data-pct="claude"]');
  check(claudeRing.dataset.hasRing === "0" && claudePct.textContent === "", "no ring or percent without real number");

  // 8. Tightest (lowest) limit of 5-hour & weekly is used for the ring, ignoring 'not available'
  renderUsagePanel({
    gpt_mode: "codex",
    providers: {
      claude: {
        available: true,
        as_of_local: "11:00 PM",
        note: "No extra credits. Claude stops when the limit runs out.",
        windows: [
          { label: "5-hour", status: "ok", percent_left: 82, reset_at_local: "2:00 AM", display: "82% left" },
          { label: "weekly", status: "ok", percent_left: 31, reset_at_local: "Mon 9:00 AM", display: "31% left" },
        ],
        today: { turns: 2, fake_turns: 0, tokens_reported: true, input_tokens: 100, cache_read_tokens: 500, output_tokens: 40 },
      },
      gemini: {
        available: true,
        note: "",
        windows: [
          { label: "5-hour", status: "not available", percent_left: null, reset_at_local: null, display: "not available" },
          { label: "weekly", status: "ok", percent_left: 64, reset_at_local: "Tue 1:00 PM", display: "64% left" },
        ],
        today: { turns: 1, fake_turns: 0, tokens_reported: false },
      },
      gpt: { available: false, note: "", windows: [], today: { turns: 0, fake_turns: 0, tokens_reported: false } },
    },
  });
  check(claudeRing.dataset.hasRing === "1" && claudeRing.dataset.pctValue === "31", "lowest limit (31) used for Claude ring");
  check(document.querySelector('[data-pct="claude"]').textContent === "31%", "Claude label shows tightest 31%");
  check(document.querySelector('[data-ring="gemini"]').dataset.pctValue === "64", "Gemini ignores not available and uses 64");
  check(document.querySelector('[data-ring="gpt"]').dataset.hasRing === "0", "GPT with no windows shows no ring");
  el("btnEnergy").click();
  check(el("energyPanel").classList.contains("open"), "Energy panel opens");
  check(el("usagePanel").innerText.includes("5-hour") && el("usagePanel").innerText.includes("weekly"), "Energy panel shows both windows");
  check(el("usagePanel").innerText.includes("No extra credits"), "Energy panel shows Claude credit note");
  const vial = () => el("energyVials").firstElementChild;
  check(vial().innerText.includes("weekly") && vial().innerText.includes("Mon 9:00 AM") &&
        !vial().innerText.includes("2:00 AM"), "weekly reset belongs to lowest limit");
  renderUsagePanel({providers:{claude:{windows:[
    {label:"weekly", status:"ok", percent_left:5.4, reset_at_local:"Monday"},
    {label:"5-hour", status:"ok", percent_left:5.1}
  ]}}});
  const label = getComputedStyle(vial().querySelector(".vial-pct"));
  check(vial().innerText.includes("5-hour") && !vial().innerText.includes("Monday") &&
        label.color === "rgb(255, 255, 255)" && label.backgroundColor === "rgb(5, 10, 8)", "5% contrast and no borrowed reset");
  el("btnEnergy").click();

  // 9. Safe Markdown formatting + XSS (<script> and <img onerror>)
  window.__xss = undefined;
  await sendLiveChat("SAFE_MD_XSS_TEST", "gpt");
  const lastMsgBody = laneBody("gpt").lastElementChild.querySelector(".msg-body");
  check(Boolean(lastMsgBody.querySelector("strong")), "bold rendered as strong");
  check(Boolean(lastMsgBody.querySelector("ul li")), "bullets rendered as ul/li");
  check(Boolean(lastMsgBody.querySelector("pre code")), "fenced code rendered as pre/code");
  check(!lastMsgBody.innerText.includes("**bold**"), "raw stars removed");
  check(!lastMsgBody.querySelector("script") && !lastMsgBody.querySelector("img"), "no XSS elements in DOM");
  check(window.__xss === undefined, "XSS did not execute");
  const sample = document.createElement("div");
  renderSafeBody(sample, "# Plan\n1. First\n\n2. Second\n   - detail\n\n5. Last\n| A | B |\n| --- | --- |\n| **ok** | <img src=x> |");
  check(sample.querySelector("h1")?.textContent === "Plan", "heading");
  check([...sample.querySelectorAll(":scope > ol > li")].map(li => li.value).join() === "1,2,5", "explicit numbering");
  check(sample.querySelector("ol > li:nth-child(2) > ul > li")?.textContent === "detail", "nested bullet");
  check(sample.querySelectorAll("th").length === 2 && sample.querySelector("td strong") &&
        !sample.querySelector("img") && sample.textContent.includes("<img src=x>"), "safe table");

  // 10. Pending approvals visible without opening a menu + VERY LONG approval + scrolled up + streaming long answer while approval is open!
  await triggerPlan();
  const longText = "VERY LONG APPROVAL PLAN: " + "Check file safety and formatting carefully before approving. ".repeat(35);
  currentState.approvals[0].summary = longText;
  renderState();

  const feedRect = el("feed").getBoundingClientRect();
  const dockRect = el("inlineDock").getBoundingClientRect();
  const approveBtn = el("approvalList").querySelector("button.good");
  const rejectBtn = el("approvalList").querySelector("button.danger");
  check(Boolean(approveBtn) && Boolean(rejectBtn), "approval buttons rendered inline without menu");
  check(dockRect.height <= feedRect.height * 0.38 + 4, "approval dock capped near 35% of chat height");
  const okRect = approveBtn.getBoundingClientRect();
  check(okRect.top >= feedRect.top && okRect.bottom <= feedRect.bottom + 2, "Approve button visible inside chat viewport on very long approval");

  // Scroll all the way up -> sticky approval MUST still be visible inside feed!
  el("feed").scrollTop = 0;
  await wait(50);
  const okRectScrolledUp = el("approvalList").querySelector("button.good").getBoundingClientRect();
  check(okRectScrolledUp.bottom <= el("feed").getBoundingClientRect().bottom + 2 && okRectScrolledUp.height >= 36, "approval still visible when scrolled up");

  // Stream a long answer while the approval stays open -> approval buttons stay visible and formatted answer streams cleanly!
  let approvalVisibleMidStream = false;
  const longStreamPromise = sendLiveChat("SLOW_LONG_APPROVAL_TEST", "gpt");
  for (let i = 0; i < 40; i++) {
    await wait(50);
    if (el("feed").innerText.includes("Paragraph 2")) {
      const btn = el("approvalList").querySelector("button.good");
      if (btn && btn.getBoundingClientRect().height > 0) approvalVisibleMidStream = true;
      break;
    }
  }
  await longStreamPromise;
  check(approvalVisibleMidStream, "approval remained visible while long answer streamed");
  check(el("messagesList").innerText.includes("Paragraph 8"), "long streamed answer completed cleanly");

  // --- v0.4 Part D (Model/Strength Picker, Voice, Sounds) tests in real Chromium/Edge ---
  await selectProject(2);

  // 11. Model & strength picker under orb: opens, shows warning, saves, updates orb label, Back to Auto works
  const claudePickerBtn = document.querySelector('[data-model-picker="claude"]');
  check(Boolean(claudePickerBtn) && claudePickerBtn.textContent === "Auto · last: Medium", "Claude orb starts Auto");
  claudePickerBtn.click();
  await wait(50);
  check(el("modelPickerPanel").classList.contains("open"), "model picker opens");
  check(
    el("modelPickerNote").textContent.includes("High thinks longer, answers slower and uses more of your limit."),
    "model picker shows exact strength warning"
  );
  el("pickerModelSelect").value = "sonnet";
  el("pickerModelSelect").dispatchEvent(new Event("change"));
  el("pickerStrengthSelect").value = "high";
  await el("btnPickerSave").onclick();
  check(!el("modelPickerPanel").classList.contains("open"), "model picker closes on save");
  check(document.querySelector('[data-model-picker="claude"]').textContent.includes("Sonnet") &&
        document.querySelector('[data-model-picker="claude"]').textContent.includes("high"), "orb shows Sonnet · high");
  // Error card for overridden AI shows "Back to Auto" button
  const fakeErrEl = createMessageElement({
    id: 9999, sender: "system", kind: "error", content: "CLAUDE did not answer (chat): model refused"
  });
  check(Boolean(fakeErrEl.querySelector('[data-back-to-auto="claude"]')), "error card shows Back to Auto for overridden AI");
  // Reset Claude back to Auto
  claudePickerBtn.click();
  await wait(40);
  await el("btnPickerResetAuto").onclick();
  check(claudePickerBtn.textContent === "Auto · last: Medium", "Back to Auto restores Auto");

  const auto = {model:"auto", strength:"auto"};
  const savedMessages = currentState.messages;
  currentState.messages = [];
  check(formatModelPrefPill("claude", auto) === "Auto" &&
        formatModelPrefPill("gemini", auto) === "Auto" &&
        formatModelPrefPill("gpt", auto) === "Auto", "honest Auto defaults");
  currentState.messages = [
    {sender:"gpt", model:"gpt-6.3-astra", strength:"low", kind:"chat", used_auto:1, auto_info:{level:"low"}},
    {sender:"gpt", model:"FAKE GPT", kind:"chat", used_auto:1, auto_info:{level:"high"}},
    {sender:"claude", model:"claude-sonnet-5-6", kind:"chat", used_auto:1, auto_info:{level:"medium"}},
    {sender:"claude", model:"haiku", kind:"speaker_summary", used_auto:1, auto_info:{level:"low"}},
    {sender:"claude", model:"opus", strength:"high", used_auto:0},
    {sender:"gemini", model:"gemini-4-neon-high", strength:"high", used_auto:0}
  ];
  check(formatModelPrefPill("gpt", auto) === "Auto · last: Low", "project Auto report");
  check(formatReportedModelLabel("claude", "claude-sonnet-5-6") === "Sonnet 5.6" &&
        formatModelPrefPill("claude", auto) === "Auto · last: Medium", "Claude version");
  check(formatModelPrefPill("gemini", auto) === "Auto", "manual Neon excluded after reset");
  currentState.messages.push({sender:"gemini", model:"neon", used_auto:1, auto_info:{level:"high"}}, {sender:"gemini", model:"", used_auto:1});
  check(formatModelPrefPill("gemini", auto) === "Auto", "newest unnamed Auto wins");
  const answerLabel = createMessageElement({id: 9998, sender:"claude", kind:"chat", content:"Hello",
    model:"claude-haiku-5-5", used_auto:1, auto_info:{level:"low", label:"Low, short question"}});
  check(answerLabel.querySelector(".msg-model-meta").textContent === "Haiku 5.5 · Low, short question",
        "List shows the actual model and Auto reason");
  currentState.messages = savedMessages;
  await sendLiveChat("sk_" + "x".repeat(32), "gpt");
  check(el("roundNotice").textContent === "Chat blocked: remove the secret before sending.", "plain blocked notice");
  el("chatInput").value = "";
  const originalGPT = modelCatalog.gpt;
  modelCatalog.gpt = [{id:"test", strengths:["low","persistent","other","max","ultra"]}];
  populateStrengthSelect("gpt", "test", "auto");
  const choices = [...el("pickerStrengthSelect").options];
  check(choices.map(o => o.value).join() === "auto,low,max,ultra" &&
        choices.slice(-2).every(o => o.text.includes("Can use a lot of your limit.")), "safe effort options");
  check(!allowedStrengthsForSelection("gpt", "auto").length, "no guessed default effort list");
  modelCatalog.gpt = originalGPT;

  const originalCatalog = modelCatalog;
  modelCatalog = {...modelCatalog, loaded:true, loading:false, gemini:[]};
  window.fetch = (path, opts) => path === "/api/models?retry=true"
    ? Promise.resolve(Response.json({...modelCatalog, gemini:[{id:"neon",label:"Neon"}]})) : real(path, opts);
  await openModelPicker("gemini");
  check(Boolean(el("pickerModelSelect").querySelector('option[value="neon"]')), "empty catalog retries on open");
  closeModelPicker();
  modelCatalog = originalCatalog;
  window.fetch = real;

  const answer = sendLiveChat("SLOW_STREAM_TEST", "gpt");
  for (let i=0; i<60 && !el("think-gpt")?.dataset.rawText; i++) await wait(15);
  const partial = el("think-gpt");
  await saveAgentModelPref("claude", "sonnet", "high");
  check(partial && el("think-gpt") === partial && !el("roundNotice").offsetHeight,
        "model save preserves live reply");
  await answer;
  await saveAgentModelPref("claude", "auto", "auto");

  // 12. Unified Sound panel (Voice starts OFF, Sounds starts ON at 0.25) + persistence
  check(el("chkVoiceEnabled").checked === false, "voice starts OFF");
  check(el("voiceTone").value === "professional", "Professional is the initial voice tone");
  check(el("chkSoundsEnabled").checked === true, "sounds start ON");
  el("btnSound").click();
  await wait(80);
  check(el("soundPanel").classList.contains("open"), "Sound panel opens with Voice + Sounds");
  check(Boolean(el("voiceSection")) && Boolean(el("soundsSection")), "Voice and Sounds together in Sound panel");
  el("chkVoiceEnabled").checked = true;
  el("chkVoiceEnabled").dispatchEvent(new Event("change"));
  el("soundsVolume").value = "0.4";
  el("soundsVolume").dispatchEvent(new Event("input"));
  check(localStorage.getItem("splitdeck.voice.enabled") === "1", "voice toggle saved");
  check(localStorage.getItem("splitdeck.sounds.volume") === "0.4", "sounds volume saved");
  const previews = [...el("soundPreviews").querySelectorAll("button")];
  const labels = ["Message sent", "Claude answered", "Gemini answered", "GPT answered",
                  "All finished", "Needs your OK", "Problem"];
  check(previews.length === 7 && previews.every((button,i) => button.parentElement.textContent.startsWith(labels[i])),
        "all sound meanings listed");
  const previewAll = () => {
    window.SplitDeckSounds.clearHistory();
    previews.forEach(button => button.click());
    return window.SplitDeckSounds.getHistory().map(item => item.name).join();
  };
  check(previewAll() === "sent,reply_claude,reply_gemini,reply_gpt,all_done,approve,error", "play each sound");

  // 13. Voice Play + localService only + Stop / Escape / never two voices at once
  let synthSpoken = [];
  let synthCancels = 0;
  const origSynth = window.speechSynthesis;
  const origUtt = window.SpeechSynthesisUtterance;
  try {
    window.SpeechSynthesisUtterance = function FakeUtterance(text) {
      this.text = text;
      this.voice = null;
      this.volume = 1;
    };
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        getVoices: () => [
          { name: "Cloud Voice", lang: "en-US", localService: false },
          { name: "Microsoft David", lang: "en-US", localService: true },
        ],
        speak: (u) => { synthSpoken.push({ text: u.text, voice: u.voice?.name, local: u.voice?.localService }); },
        cancel: () => { synthCancels += 1; },
      },
    });
    const playBtn = el("messagesList").querySelector(".msg-play-btn");
    check(Boolean(playBtn), "Play button rendered on AI answers");
    hostChoice = "hood"; // the robots have their own voice, see test_live_browser.js
    await speakText("Hello [calm] [badtag] world! Check https://example.com", { manual: true });
    check(synthSpoken.length === 1 && synthSpoken[0].local === true, "fallback uses localService Windows voice only");
    check(synthSpoken.length === 1 && !synthSpoken[0].text.includes("badtag") && !synthSpoken[0].text.includes("https://"), "voice text cleaned before speaking");
    check(!synthSpoken[0].text.includes("[calm]") && el("voiceWhatRead").textContent === synthSpoken[0].text,
          "free voice omits allowed tags");
    check(el("btnStopSpeaking").style.display !== "none", "Stop speaking button visible while speaking");
    const stopStyle = getComputedStyle(el("btnStopSpeaking"));
    check(stopStyle.alignItems === "center" && stopStyle.justifyContent === "center", "Stop speaking centered");
    check(previewAll() === "approve,error", "only important alerts during speech");
    // Second play cancels first (never two voices at once)
    const cancelsBefore = synthCancels;
    check(synthSpoken[0].text === "Hello world. Check", "professional punctuation");
    el("voiceTone").value = "friendly";
    el("voiceTone").dispatchEvent(new Event("change"));
    await speakText("[upbeat] Second answer!! 🎉", { manual: true });
    check(synthSpoken.at(-1).text === "Second answer!! 🎉", "Friendly keeps punctuation and emoji");
    check(synthCancels > cancelsBefore, "starting second voice cancels first");
    // Escape stops speaking
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    check(el("btnStopSpeaking").style.display === "none", "Escape stops speaking");
    const synth = window.speechSynthesis;
    const events = new EventTarget();
    synth.addEventListener = events.addEventListener.bind(events);
    synth.removeEventListener = events.removeEventListener.bind(events);
    const before = synthSpoken.length;
    synth.getVoices = () => [];
    const pending = speakWithLocalBrowserVoice("Delayed", voicePlaySeq);
    check(synthSpoken.length === before, "never speak with browser default");
    synth.getVoices = () => [{name:"Local", localService:true, lang:"en"}];
    events.dispatchEvent(new Event("voiceschanged"));
    await pending;
    check(synthSpoken.at(-1)?.voice === "Local", "wait for local voice");
    synth.getVoices = () => [];
    await speakWithLocalBrowserVoice("Unavailable", voicePlaySeq);
    check(synthSpoken.length === before + 1 && el("voiceStatusNote").textContent.includes("No local"),
          "empty voice list stays silent");
    const late = speakWithLocalBrowserVoice("Cancelled", voicePlaySeq);
    stopSpeaking();
    synth.getVoices = () => [{name:"Late", localService:true}];
    events.dispatchEvent(new Event("voiceschanged"));
    await late;
    check(synthSpoken.length === before + 1, "cancel delayed voice");
  } finally {
    window.SpeechSynthesisUtterance = origUtt;
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: origSynth });
  }
  setSoundOpen(false);

  // 14. Sounds never play for old messages when switching projects, only for live actions!
  window.SplitDeckSounds.clearHistory();
  await selectProject(1);
  await selectProject(2);
  check(window.SplitDeckSounds.getHistory().length === 0, "zero sounds played when switching projects");
  await sendLiveChat("sound check live", "gpt");
  const cues = window.SplitDeckSounds.getHistory().map((h) => h.name);
  check(cues.includes("sent") && cues.includes("reply_gpt"), "live chat plays sent and reply_gpt cues");

  // Feed silent MPEG-1 Layer III frames to real Chrome, keeping the response open.
  const character = el("hostCharacter");
  const settings = el("hostVoiceSettings");
  const vChoice = el("voiceChoice");
  const line = "Host voice: me 40, pitch -1, shadow 16, trio 1, metal 5, mask 25, space 47";
  check(!character.checked && vChoice.value === "coach12" && character.disabled && settings.value === line,
        "defaults: Coach 12 voice, host character OFF");
  // Verify Coach 12 plays clean with zero WebAudio effect and pitch-preserved 1.1x speed even if legacy key exists
  localStorage.setItem("splitdeck.hostVoice.enabled", "1");
  const paste = text => {
    settings.value = text;
    settings.dispatchEvent(new Event("input"));
  };
  const custom = line.replace("me 40", "me 65");
  for (const named of [
    "Host voice: Just me (changed). me 40, pitch -1, shadow 16, trio 1, metal 5, mask 25, space 47",
    line.replace("Host voice:", "Host voice: Three minds."),
    line.replace("Host voice:", "Host voice: Hooded (changed)."),
  ]) {
    paste(named);
    check(el("hostVoiceError").hidden && JSON.stringify(parseHostVoice(named)) === JSON.stringify(HOST_VOICE),
          "lab preset name accepted " + named);
  }
  paste(custom);
  check(el("hostVoiceError").hidden && localStorage.getItem("splitdeck.hostVoice.settings") === custom,
        "accept lab settings");
  for (const bad of ["", line + ", echo 3", line.replace("mask", "metal"), line.replace("40", "101"),
                     line.replace("-1", "-8"), line.replace("-1", "6"), line.replace("trio 1", "trio NaN")]) {
    paste(bad);
    check(!el("hostVoiceError").hidden && localStorage.getItem("splitdeck.hostVoice.settings") === custom,
          "reject invalid lab settings " + bad);
  }
  paste(custom);
  const changeVolume = value => {
    el("voiceVolume").value = String(value);
    el("voiceVolume").dispatchEvent(new Event("input"));
  };
  const makeFx = makeVoiceFx;
  const connect = AudioNode.prototype.connect;
  let graph, master, meter, builds = 0;
  // Observe the real Web Audio output, with a silent sink for the test signal.
  AudioNode.prototype.connect = function(target, ...args) {
    if (target === this.context.destination && this instanceof GainNode) {
      master = this;
      meter = this.context.createAnalyser();
      meter.fftSize = 256;
      const sink = this.context.createGain();
      sink.gain.value = 0;
      connect.call(this, meter);
      connect.call(meter, sink);
      connect.call(sink, target);
      return target;
    }
    return connect.call(this, target, ...args);
  };
  const peak = () => {
    const samples = new Float32Array(meter.fftSize);
    meter.getFloatTimeDomainData(samples);
    return Math.max(...samples.map(Math.abs));
  };
  const mp3 = new Uint8Array(417 * 100);
  for (let i = 0; i < mp3.length; i += 417) mp3.set([0xff, 0xfb, 0x90, 0x64], i);
  try {
    // First confirm Coach 12 (default) plays clean with NO Host character effect and 1.1x speed
    {
      let coachSource;
      window.fetch = (path, opts) => {
        if (path !== "/api/voice/speak") return real(path, opts);
        return Promise.resolve(new Response(new ReadableStream({
          start(c) { coachSource = c; c.enqueue(mp3); }
        }), {headers: {"Content-Type":"audio/mpeg", "X-Voice-Spoken-B64":btoa("Clean coach host.")}}));
      };
      const cleanPlay = speakText("Clean coach host");
      for (let i = 0; i < 60 && !activeVoiceAudio?.currentTime; i++) await wait(50);
      check(builds === 0 && hostVoice.tailMs === 0 && Math.abs((activeVoiceAudio?.playbackRate || 0) - 1.1) < 0.01 && activeVoiceAudio?.preservesPitch === true,
            "Coach 12 plays clean at 1.1x with no effect");
      stopSpeaking();
      try { coachSource?.close(); } catch { /* ignore */ }
      await Promise.race([cleanPlay, wait(1000)]);
    }
    // Now switch to My voice + enable Host character to verify the preserved DSP chain
    vChoice.value = "my_voice";
    vChoice.dispatchEvent(new Event("change"));
    check(!character.disabled, "My voice enables Host character toggle");
    character.click();
    check(character.checked, "Host character enabled for My voice test");
    for (const cancel of ["fallback", "stop", "escape", "send"]) {
      makeVoiceFx = (context, params) => {
        if (cancel === "fallback") throw Error("test effect unavailable");
        builds++;
        graph = makeFx(context, params);
        return graph;
      };
      let source, signal;
      window.fetch = (path, opts) => {
        if (path !== "/api/voice/speak") return real(path, opts);
        signal = opts.signal;
        return Promise.resolve(new Response(new ReadableStream({
          start(c) { source = c; c.enqueue(mp3); }
        }), {headers: {"Content-Type":"audio/mpeg", "X-Voice-Spoken-B64":btoa("[calm] Stream me.")}}));
      };
      let playback = speakText("Stream me");
      for (let i = 0; i < 60 && !activeVoiceAudio?.currentTime; i++) await wait(50);
      if (cancel === "send") {
        const oldAudio = activeVoiceAudio;
        const oldSignal = signal;
        const first = playback;
        playback = speakText("Next answer");
        check(oldSignal.aborted && oldAudio?.paused && master.gain.value === 0, "new answer cuts off previous voice");
        await first;
        for (let i = 0; i < 60 && !activeVoiceAudio?.currentTime; i++) await wait(50);
        check(activeVoiceAudio !== oldAudio && builds === 1, "sequential answers share the effect");
      }
      const audio = activeVoiceAudio;
      check(el("voiceWhatRead").textContent === "Stream me.", "audio preview hides tone tags");
      check(audio?.currentTime > 0, "MP3 plays before EOF " + [cancel, audio?.readyState, el("voiceStatusNote").textContent]);
      if (cancel === "fallback") {
        changeVolume(0.5);
        check(audio?.volume === 0.5, "plain playback when effect construction fails");
        stopSpeaking();
      } else {
        check(audio?.volume === 1 && builds === 1 && hostVoice.tailMs > 0, "reuse one chain " + cancel);
        check(Math.abs(master.gain.value - 0.745) < 0.001, "compensated slider gain");
      }
      if (cancel === "stop") {
        changeVolume(0);
        check(master.gain.value === 0 && audio.volume === 1, "mute after effect");
        changeVolume(0.5);
        const osc = master.context.createOscillator();
        osc.connect(graph.input);
        osc.start();
        await wait(180);
        osc.stop();
        audio.onended();
        await wait(220);
        check(peak() > 0.00001 && voiceSpeaking, "natural ending lets room ring");
        el("btnStopSpeaking").click();
        await wait(75);
        check(master.gain.value === 0 && peak() < 0.00001, "Stop cuts room within 100ms");
      }
      if (cancel === "escape") {
        check(peak() < 0.00001, "silent next answer has no old room echo");
        paste(line);
        check(Math.abs(master.gain.value - 0.92) < 0.001, "live preset gain at me 40");
        paste(custom);
        character.click();
        check(hostVoice.tailMs === 0 && master.gain.value === 0.5 && audio.volume === 1, "plain bypass");
        character.click();
      }
      if (cancel === "escape") document.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape"}));
      if (cancel === "send") {
        window.fetch = real;
        el("chatInput").value = "@note next";
        await el("chatForm").onsubmit({preventDefault(){}});
      }
      check(signal.aborted && audio?.paused && !activeVoiceAudio, "stream cancelled on " + cancel);
      try { source.close(); } catch { /* cancelled reader */ }
      await Promise.race([playback, wait(2000).then(() => { throw Error("voice did not stop on " + cancel); })]);
    }
  } finally {
    AudioNode.prototype.connect = connect;
    makeVoiceFx = makeFx;
    window.fetch = real;
    stopSpeaking();
    if (character.checked) character.click();
    el("voiceVolume").value = "0";
    el("voiceVolume").dispatchEvent(new Event("input"));
  }
  return failures;
}

async function checkViewportRules(width, height) {
  const issues = [];
  const wideExpected = width >= 900 && width >= height * 1.2 && height >= 620;
  syncLayoutMode();
  const actual = el("layout").dataset.layout;
  const picker = document.querySelector(wideExpected ? ".wide-orb-slot [data-model-picker=claude]" :
    ".phone-orb-slot [data-model-picker=gemini]");
  const saved = modelCatalog.gemini;
  modelCatalog.gemini = [{id:"gemini-4-neon",label:"Gemini Neon"}];
  picker.textContent = wideExpected ? "Auto · Sonnet 5.6 · high" :
    formatModelPrefPill("gemini", {model:"gemini-4-neon",strength:"high"});
  const bounds = picker.getBoundingClientRect();
  const core = document.querySelector(".core-orb-btn").getBoundingClientRect();
  const logo = document.querySelector(wideExpected ? ".core-orb-btn .team-still" : ".phone-orb-btn .team-still");
  const logoBox = logo.getBoundingClientRect();
  if (logoBox.width < (wideExpected ? 59.5 : 51.5) || logoBox.height < logoBox.width * 1.28)
    issues.push("All logo is too small at " + width + "x" + height);
  if (wideExpected) for (const item of document.querySelectorAll(".wide-orb-slot :is(.orb-label,.orb-model-trigger)")) {
    const r = item.getBoundingClientRect();
    if (r.right > core.left && r.left < core.right && r.bottom > core.top && r.top < core.bottom)
      issues.push("All covers " + item.innerText + " at " + width + "x" + height);
  }
  if (bounds.height < 32 || picker.scrollWidth > picker.clientWidth || picker.scrollHeight > picker.clientHeight ||
      document.elementFromPoint(bounds.x + bounds.width/2, bounds.y + bounds.height/2) !== picker ||
      (!wideExpected && picker.textContent !== "Neon · high") ||
      (wideExpected && bounds.right > core.left && bounds.left < core.right &&
       bounds.bottom > core.top && bounds.top < core.bottom)) issues.push("model picker overlap or clipping " + width);
  modelCatalog.gemini = saved;
  syncModelTriggers();
  if (!el("btnCalm").closest(wideExpected ? ".header-actions" : ".drawer.right"))
    issues.push("Calm placement " + width);
  el("chatInput").focus();
  if (getComputedStyle(el("chatInput")).outlineStyle !== "none" ||
      getComputedStyle(document.querySelector(".composer-pill")).outlineStyle === "none")
    issues.push("composer focus " + width);
  el("chatInput").blur();
  if (actual !== (wideExpected ? "wide" : "phone")) {
    issues.push(`layout mismatch at ${width}x${height}: got ${actual}, expected ${wideExpected ? "wide" : "phone"}`);
  }
  if (document.documentElement.scrollWidth > window.innerWidth + 1) {
    issues.push(`horizontal overflow at ${width}x${height}: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
  }
  const feedH = el("feed").getBoundingClientRect().height;
  if (feedH < 80) {
    issues.push(`feed too short at ${width}x${height}: ${feedH}`);
  }
  if (!wideExpected) {
    const mainH = document.querySelector("main").getBoundingClientRect().height;
    if (mainH < height * 0.45) {
      issues.push(`phone chat main < 45% at ${width}x${height}: ${mainH}/${height}`);
    }
    if (height < 760) {
      const stH = el("stage").getBoundingClientRect().height;
      if (stH > 160) issues.push(`compact host did not shrink at ${width}x${height}: ${stH}`);
    }
    if (width <= 390) {
      el("btnComicMore").click();
      await new Promise(r => requestAnimationFrame(r));
      for (const id of ["btnComicMore", "comicMoreEnergy", "comicMoreControl", "comicMoreCalm", "comicMoreSettings", "comicMoreSound"]) {
        const b = el(id);
        const r = b.getBoundingClientRect();
        if (r.height < 44 || !b.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2))) {
          issues.push("Unreachable List action " + id + " at " + width + "x" + height);
        }
      }
      el("comicMoreControl").click();
      if (!el("layout").classList.contains("map-drawer-open")) issues.push("Control room did not open");
      for (const id of ["btnCalm", "btnPlan", "btnFix", "btnSummarise"]) {
        const b = el(id);
        const h = b ? b.getBoundingClientRect().height : 0;
        if (h < 43) issues.push(`phone button ${id} too short at ${width}x${height}: ${h}`);
      }
      closeDrawers();
    }
  }
  return issues;
}

async function cardLayout(count) {
  const errors = [];
  syncLayoutMode();
  showRoundNotice("");
  el("gateBanner").style.display = "none";
  el("projTitle").textContent = "Team Studio";
  const long = " Check the export folder before saving the final mix.".repeat(30);
  const items = Array.from({length:count}, (_, i) => ({
    id:i+1, kind:"export", status:"pending", raised_by:"Claude",
    summary:"Save a new stereo mix as Midnight.wav." + long, target_path:"x".repeat(200),
    question:"Which folder should hold the finished track?" + long
  }));
  el("messagesList").replaceChildren(createMessageElement({
    id:1, sender:"gpt", kind:"chat", content:"The mix is ready. Choose a folder and approve the export."
  }));
  renderInlineCards(items, items);
  await document.fonts.ready;
  el("feed").scrollTop = el("feed").scrollHeight;
  const cards = [...document.querySelectorAll(".inline-dock .card")];
  if (cards.length !== count) errors.push("card count");
  const qToggle = el("questionsToggle");
  if (!qToggle || el("questionsWrap").hidden || qToggle.getBoundingClientRect().height > 44.5) {
    errors.push("quiet questions line");
  }
  const boxes = cards.map(c => c.getBoundingClientRect());
  boxes.forEach((a,i) => {
    if (boxes.slice(i+1).some(b => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom))
      errors.push("overlap");
  });
  const feed = el("feed").getBoundingClientRect();
  const buttons = [...el("approvalList").querySelectorAll("button")];
  if (buttons.length !== count * 2) errors.push("button count");
  const originalDecision = decideApproval;
  const clicks = [];
  decideApproval = (id, decision) => clicks.push([id, decision]);
  for (const b of buttons) {
    const r = b.getBoundingClientRect();
    const hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
    if (b.disabled || r.top < feed.top || r.bottom > feed.bottom || hit !== b ||
        document.elementFromPoint(r.right - 8, r.y + r.height/2) !== b)
      errors.push(b.textContent + " blocked " + [r.top, r.bottom, feed.top, feed.bottom, hit?.id]);
    if (hit === b) hit.click();
  }
  decideApproval = originalDecision;
  const expected = items.flatMap(({id}) => [[id,"approved"], [id,"rejected"]]);
  if (JSON.stringify(clicks) !== JSON.stringify(expected)) errors.push("wrong approval action");
  if (el("projTitle").scrollWidth > el("projTitle").clientWidth) errors.push("short title clipped");
  return errors;
}

async function captureShot(name) {
  if (!shotDir) return;
  fs.mkdirSync(shotDir, { recursive: true });
  const r = await command("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shotDir, name), Buffer.from(r.data, "base64"));
}

async function main() {
  const {targetInfos} = await command("Target.getTargets");
  const targetId = targetInfos.find(t=>t.type==="page").targetId;
  ({sessionId} = await command("Target.attachToTarget",{targetId,flatten:true}));
  await command("Network.setBypassServiceWorker",{bypass:true});
  await command("Page.navigate",{url});
  for (let i=0;i<100;i++) {
    await new Promise(r=>setTimeout(r,100));
    if (await evaluate(()=>typeof currentState !== "undefined" && !!currentState)) break;
  }
  const errors = [];

  // Comic is ON at first; switch to List so all existing List-view assertions run unchanged
  const bootComic = await evaluate(() => document.body.classList.contains("view-comic"));
  if (!bootComic) errors.push("Comic view did not start ON by default");
  await evaluate(() => setViewMode("list"));

  // Test ALL required widths/heights including Part D required 390x660, 390x844, 907x1053, 1920x1000
  const matrix = [
    [390, 660], [390, 700], [390, 844], [390, 1000],
    [768, 700], [768, 1000],
    [907, 1053],
    [1024, 700], [1024, 1000],
    [1280, 700], [1280, 860], [1280, 1000],
    [1440, 700], [1440, 1000],
    [1920, 700], [1920, 1000],
  ];
  for (const [width, height] of matrix) {
    await command("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:width<=420});
    const masks = await evaluate(layout);
    if (masks.length) errors.push(`layout ${width}x${height} masks ${masks}`);
    const vpIssues = await evaluate(new Function(`return (${checkViewportRules.toString()})(${width}, ${height})`));
    errors.push(...vpIssues);
    for (const count of [1,2]) {
      const failures = await evaluate(new Function(`return (${cardLayout.toString()})(${count})`));
      errors.push(...failures.map(f => `${width}x${height} ${count}+${count} ${f}`));
    }
  }

  errors.push(...await evaluate(async () => {
    const issues = [];
    const saved = currentChatTarget();
    mediaUpgraded = true;
    calmPref = false;
    syncMediaMotion();
    pickTarget("all");
    await new Promise(r=>setTimeout(r,300));
    const cv = el("teamLogo");
    if (!cv || cv.dataset.mode !== "pick" || getComputedStyle(cv).pointerEvents !== "none") return ["All logo not active"];
    for (const [agents,bits] of [[["gemini","claude","gpt"],"111"],[["claude","gpt"],"011"],[["claude"],"010"],[[],"000"]]) {
      answeringAgents = new Set(agents);
      syncOrbStates();
      if (cv.dataset.busy !== bits || cv.dataset.mode !== (agents.length ? "work" : "done")) issues.push("Wrong team eyes "+bits);
    }
    await new Promise(r=>setTimeout(r,2150));
    if (cv.dataset.mode !== "pick") issues.push("Smile did not end");
    if (performance.getEntriesByType("resource").some(e=>e.name.includes("orb_all"))) issues.push("Swirl loaded");
    pickTarget(saved);
    return issues;
  }));
  // Run full functional rounds + C2 assertions at standard laptop size (1280x860)
  await command("Emulation.setDeviceMetricsOverride",{width:1280,height:860,deviceScaleFactor:1,mobile:false});
  errors.push(...await evaluate(rounds));

  // Verify host & calm persistence across full page reload!
  await command("Page.reload", { ignoreCache: true });
  for (let i=0;i<100;i++) {
    await new Promise(r=>setTimeout(r,100));
    if (await evaluate(()=>typeof currentState !== "undefined" && !!currentState)) break;
  }
  const persisted = await evaluate(() => ({
    hostOff: !el("hostCharacter").checked && el("hostVoiceSettings").value.includes("me 65"),
    calm: document.body.classList.contains("calm"),
    maskVisible: !el("hostMask").classList.contains("hidden-host"),
    voiceOn: el("chkVoiceEnabled").checked === true,
    voiceVol: Number(el("voiceVolume").value),
    tone: el("voiceTone").value,
    soundsVol: Number(el("soundsVolume").value),
  }));
  if (persisted.tone !== "friendly" || !persisted.hostOff || !persisted.calm || !persisted.maskVisible || !persisted.voiceOn || persisted.voiceVol !== 0 || Math.abs(persisted.soundsVol - 0.4) > 0.01) {
    errors.push("host/calm/voice/sounds not remembered after reload: " + JSON.stringify(persisted));
  }

  // Optional visual screenshots (when SPLITDECK_SCREENSHOT_DIR is provided)
  if (shotDir) {
    // Reset to primary Hood host + wake mode + realistic usage limits for clean visual review shots
    await evaluate(async () => {
      localStorage.setItem("splitdeck.host", "hood");
      localStorage.setItem("splitdeck.calm", "0");
      hostChoice = "hood";
      calmPref = false;
      mediaUpgraded = true;
      syncMediaMotion();
      await selectProject(2);
      renderUsagePanel({
        gpt_mode: "codex",
        providers: {
          claude: {
            available: true, as_of_local: "11:40 PM",
            note: "No extra credits. Claude stops when the limit runs out.",
            windows: [
              { label: "5-hour", status: "ok", percent_left: 73, reset_at_local: "1:20 AM", display: "73% left" },
              { label: "weekly", status: "ok", percent_left: 88, reset_at_local: "Mon 9:00 AM", display: "88% left" },
            ],
            today: { turns: 4, fake_turns: 0, tokens_reported: true, input_tokens: 1800, cache_read_tokens: 14200, output_tokens: 420 },
          },
          gemini: {
            available: true, note: "",
            windows: [
              { label: "5-hour", status: "ok", percent_left: 95, reset_at_local: "2:21 AM", display: "95% left" },
              { label: "weekly", status: "ok", percent_left: 97, reset_at_local: "Tue 1:00 PM", display: "97% left" },
            ],
            today: { turns: 2, fake_turns: 0, tokens_reported: true, input_tokens: 3200, cache_read_tokens: 15800, output_tokens: 190 },
          },
          gpt: {
            available: true, note: "",
            windows: [
              { label: "5-hour", status: "ok", percent_left: 76, reset_at_local: "9:55 PM", display: "76% left" },
              { label: "weekly", status: "ok", percent_left: 91, reset_at_local: "Wed 4:00 PM", display: "91% left" },
            ],
            today: { turns: 5, fake_turns: 0, tokens_reported: true, input_tokens: 1100, cache_read_tokens: 22400, output_tokens: 310 },
          },
        },
      });
    });

    for (const [width,height] of [[390,844],[1024,1000],[1280,860]]) {
      await command("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:width<=420});
      await evaluate(() => { closeDrawers(); setEnergyOpen(false); });
      await evaluate(new Function(`return (${cardLayout.toString()})(1)`));
      await new Promise(r=>setTimeout(r,600));
      await captureShot(`cards-${width}x${height}.png`);
    }
    await evaluate(async () => { await selectProject(2); });
    // Shot 1: 1280x860 with open approval
    await command("Emulation.setDeviceMetricsOverride",{width:1280,height:860,deviceScaleFactor:1,mobile:false});
    await evaluate(() => { syncLayoutMode(); closeDrawers(); setEnergyOpen(false); });
    await new Promise(r=>setTimeout(r,350));
    await captureShot("c2-1280x860-approval.png");

    // Shot 2: 1280x860 with Control room open
    await evaluate(() => { toggleMapPanel(); });
    await new Promise(r=>setTimeout(r,250));
    await captureShot("c2-1280x860-control-room.png");

    // Clean shots without open approval (use project 1)
    await evaluate(async () => { closeDrawers(); await selectProject(1); });
    for (const [w, h, fname] of [
      [390, 844, "c2-390x844.png"],
      [1024, 700, "c2-1024x700.png"],
      [1280, 860, "c2-1280x860.png"],
      [1920, 1000, "c2-1920x1000.png"],
    ]) {
      await command("Emulation.setDeviceMetricsOverride",{width:w,height:h,deviceScaleFactor:1,mobile:w<=420});
      await evaluate(() => { syncLayoutMode(); el("feed").scrollTop = el("feed").scrollHeight; });
      await new Promise(r=>setTimeout(r,350));
      await captureShot(fname);
    }
  }

  await command("Emulation.setDeviceMetricsOverride",{width:390,height:860,deviceScaleFactor:1,mobile:true});
  errors.push(...await evaluate(ownJobs));
  if (errors.length) throw Error(errors.join("; "));
  console.log("Chrome: 16 viewports, Auto history, blocked messages, host voice settings, gain, bypass, early MP3 playback, echo cancellation, local voices, cards, Stop, Energy, orbs, persistence and safe Markdown passed");
}
process.exitCode = 1;
main().then(()=>process.exitCode=0).catch(console.error).finally(()=>{
  sessionId = undefined;
  command("Browser.close").catch(()=>{});
});
