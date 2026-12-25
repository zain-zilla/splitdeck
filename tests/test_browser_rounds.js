// Run with test_browser_rounds.py. DevTools pipe is private to this Chrome instance.
const {spawn} = require("node:child_process");
const [, , browser, profile, url] = process.argv;
const chrome = spawn(browser, ["--remote-debugging-pipe", "--no-first-run",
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
    expression: "(" + fn.toString() + ")()", awaitPromise: true, returnByValue: true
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

async function rounds() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push(name); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const real = window.fetch;
  const base = "/api/projects/1";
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
  feed.scrollTop = 45;
  syncActiveRoundBanner({action:"chat"});
  await wait(1900);
  check(Math.abs(feed.scrollTop - 45) < 3, "poll scroll");
  let attempts = 0;
  window.fetch = async (path,...args) => {
    if (path === base && ++attempts === 1) throw Error("transient");
    return real(path,...args);
  };
  syncActiveRoundBanner({action:"chat"});
  await wait(3600);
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
  const feed2 = el("feed");
  feed2.scrollTop = 0;
  check(feed2.scrollTop === 0 && feed2.scrollHeight > feed2.clientHeight + 80, "feed scrollable");
  await sendLiveChat("scroll to me now", "claude");
  check(nearBottom(feed2), "send scrolls to user message from top");

  return failures;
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
  for (const width of [1400,900,390]) {
    await command("Emulation.setDeviceMetricsOverride",{width,height:900,deviceScaleFactor:1,mobile:false});
    const masks = await evaluate(layout);
    if (masks.length) errors.push("layout " + width + " masks " + masks);
  }
  errors.push(...await evaluate(rounds));
  if (errors.length) throw Error(errors.join("; "));
  console.log("Chrome: 24 layouts, unlocked rounds, chat recovery, switch isolation and polling passed");
}
process.exitCode = 1;
main().then(()=>process.exitCode=0).catch(console.error).finally(()=>{
  sessionId = undefined;
  command("Browser.close").catch(()=>{});
});
