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
