// Run with test_live_browser.py. Always runs headless with --mute-audio.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [, , browser, profile, url] = process.argv;
const chrome = spawn(
  browser,
  [
    "--headless=new",
    "--mute-audio",
    "--autoplay-policy=no-user-gesture-required",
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

// Runs inside the page. The microphone is a quiet tone from the browser, the ears and the AIs are pretend ones.
async function liveChecks() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push(name + " " + JSON.stringify(liveMode.state()) + " " + el("liveLine")?.textContent); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (fn, ms = 6000) => { for (let i = 0; i < ms / 40 && !fn(); i++) await wait(40); return fn(); };
  const st = () => liveMode.state();
  const key = (type, code, more = {}) => window.dispatchEvent(new KeyboardEvent(type, { code, key: code === "Escape" ? "Escape" : " ", bubbles: true, cancelable: true, ...more }));
  const say = async ms => { key("keydown", "Space"); await until(() => st().phase === "recording"); await wait(ms ?? 450); key("keyup", "Space"); };
  const count = async () => (await api("/api/projects/1")).messages.length;

  await until(() => typeof liveMode !== "undefined" && currentProjectId);
  const ctx = new AudioContext(), tone = ctx.createOscillator(), out = ctx.createMediaStreamDestination();
  const loud = ctx.createGain(); tone.connect(loud); loud.connect(out); tone.start();
  let asked = 0, refuse = false, slowMic = 0, sentWords = "";
  const tracks = [];
  navigator.mediaDevices.getUserMedia = async () => {
    asked++;
    await wait(slowMic);
    if (refuse) throw new DOMException("no", "NotAllowedError");
    const stream = out.stream.clone();
    tracks.push(...stream.getTracks());
    return stream;
  };
  navigator.mediaDevices.enumerateDevices = async () => [["a", "Headphones"], ["b", "Laptop microphone"]].map(([deviceId, label]) => ({ kind: "audioinput", deviceId, label }));
  const spoken = [];
  let speaking = 0;
  window.realSpeak = speakText;
  speakText = async text => {            // a pretend voice, 600 ms long
    stopSpeaking();
    const seq = voicePlaySeq;
    spoken.push(text);
    voiceSpeaking = true;
    speaking++;
    setTimeout(() => { if (seq === voicePlaySeq) stopSpeaking(); }, 600);
  };
  const realFetch = window.fetch;
  let heard = null;
  window.fetch = (path, options) => {
    if (path === "/api/live/hear") sentWords = decodeURIComponent(options.headers["X-Live-Words"]);
    return heard && path === "/api/live/hear" ? Promise.resolve(Response.json(heard)) : realFetch(path, options);
  };

  // names count only when I really speak to them
  for (const [text, want] of [["Claude, what is next?", "claude"], ["Ask Gemini to search", "gemini"], ["Hey ChatGPT, hello", "gpt"], ["Tell Codex to stop", "gpt"],
      ["Gemini is low this week", ""], ["What does Claude think?", ""], ["I told Claude, stop", ""]]) check(liveMode.named(text) === want, "name: " + text);

  pickTarget("gpt");
  el("btnLive").click();
  check(st().open && !st().mic && asked === 0, "opening does not touch the microphone");
  check(el("layout").inert && document.activeElement.id === "liveHold", "page below is closed");
  const pedal = el("liveHold").getBoundingClientRect();
  check(el("liveHold").innerText === "Hold to talk" && pedal.width > 250 && Math.abs(pedal.width / pedal.height - 4) < .1, "the pedal keeps its shape");

  // A microphone needs a moment. Only ask for permission when there is none yet.
  const permission = navigator.permissions.query;
  refuse = true; slowMic = 250;
  for (const [state, want] of [["granted", "Starting the microphone"], ["prompt", "Please allow"]]) {
    navigator.permissions.query = async () => ({ state });
    key("keydown", "Space"); await wait(120);
    check(el("liveLine").textContent.startsWith(want), "slow microphone, " + state + ": " + el("liveLine").textContent);
    key("keyup", "Space"); await wait(250);
  }
  navigator.permissions.query = permission; slowMic = 0;

  refuse = true;
  key("keydown", "Space"); await wait(80); key("keyup", "Space");
  check(!st().mic && el("liveLine").textContent.includes("allow it"), "refused microphone");
  refuse = false;

  let before = await count();
  await say();
  check(await until(() => st().phase === "speaking"), "speaks");
  check(st().mic && el("liveMic").textContent.startsWith("Microphone is on"), "microphone sign");
  check(el("liveWords").textContent === "What is a looper?", "my words are shown");
  check(document.querySelector(".living-face")?.previousElementSibling?.id === "liveHost", "host is here");
  check(await until(() => st().phase === "idle"), "gets quiet again");
  check(spoken.length === 2 && spoken[0].trim() === "A looper repeats what you play." && spoken[1].trim().startsWith("You press once"), "first sentence first, nothing twice: " + JSON.stringify(spoken));
  check(await count() === before + 2, "one question, one answer");
  check(sentWords.startsWith("Roadie, "), "the host's name is a known word: " + sentWords);
  check(!completionQueue.length, "no 'is done' line");

  // I can see and change the microphone, and the bar moves with the sound
  check(!el("liveDevice").hidden && el("liveDevice").options.length === 2, "list of microphones");
  el("liveDevice").value = "b"; el("liveDevice").dispatchEvent(new Event("change"));
  check(!st().mic && readStorage("splitdeck.live.device", "") === "b", "changing turns the old microphone off");
  key("keydown", "Space"); await until(() => st().phase === "recording"); await wait(250);
  check(parseInt(el("liveLevel").firstChild.style.width) > 20, "level bar " + el("liveLevel").firstChild.style.width);
  loud.gain.value = 0; key("keydown", "Escape"); key("keyup", "Space");
  key("keydown", "Space"); await until(() => st().phase === "recording");
  check(await until(() => el("liveLine").textContent.includes("gives no sound"), 3000), "says at once that it is silent");
  key("keydown", "Escape"); key("keyup", "Space");
  loud.gain.value = 1;

  // cut in while it talks: silence at once
  await say();
  await until(() => voiceSpeaking);
  const t0 = performance.now();
  key("keydown", "Space");
  check(!voiceSpeaking && performance.now() - t0 < 150, "silence after pressing");
  await until(() => st().phase === "recording"); await wait(400); key("keyup", "Space");
  check(await until(() => st().phase === "speaking"), "second question is answered");
  el("liveAgain").click();
  check(!voiceSpeaking && st().phase === "idle", "say it again");

  // cut in while the AI still writes
  heard = { status: "ok", text: "slow please" };
  await say();
  check(await until(() => conflictFor("gpt")), "AI is writing");
  heard = null;
  await say();
  check(await until(() => st().phase === "speaking", 9000), "answer after cutting in");
  check(el("liveWords").textContent === "What is a looper?", "newest words");
  await until(() => st().phase === "idle");

  // nothing may be sent
  before = await count();
  for (let i = 0; i < 10; i++) { key("keydown", "Space"); key("keyup", "Space"); }
  await wait(300);
  key("keydown", "Space"); await until(() => st().phase === "recording"); await wait(400);
  key("keydown", "Escape");
  check(st().open && st().phase === "idle", "Esc throws the recording away");
  key("keyup", "Space");
  key("keydown", "Space"); await until(() => st().phase === "recording"); await wait(400);
  window.dispatchEvent(new Event("blur"));
  key("keyup", "Space");
  for (const [status, words] of [["nothing", "no words"], ["silent", "Pick another one"], ["full", "graphics card is full"], ["not_set_up", "not set up"], ["failed", "did not work"]]) {
    heard = { status };
    await say();
    check(await until(() => el("liveLine").textContent.includes(words)) && st().phase === "idle", "problem: " + status);
  }
  await wait(300);
  check(await count() === before, "nothing was sent");

  // the chosen AI is busy with another job, which is not disturbed
  heard = { status: "ok", text: "Gemini, hello" };
  const other = sendLiveChat("slow please", "gemini");
  await until(() => conflictFor("gemini"));
  pickTarget("gpt");
  await say();
  check(await until(() => st().waiting, 9000), "waits for a free AI");
  document.querySelector('[data-live-seat="claude"]').click();
  check(await until(() => st().phase === "speaking") && currentChatTarget() === "claude", "goes to the one I tap");
  await until(() => st().phase === "idle");
  await other;
  const all = (await api("/api/projects/1")).messages;
  check(all.some(m => m.sender === "gemini"), "the other job ended well");

  // the right key, and sizes in both looks
  heard = null;
  writeStorage("splitdeck.live.key", "ControlRight");
  key("keydown", "Space"); await wait(60);
  check(!st().pressed, "space is off now");
  key("keyup", "Space");
  key("keydown", "ControlRight"); await until(() => st().phase === "recording");
  check(st().phase === "recording", "right Ctrl");
  key("keydown", "Escape"); key("keyup", "ControlRight");

  // a key pad: F13 taps, once to start and once to send
  writeStorage("splitdeck.live.key", "F13"); writeStorage("splitdeck.live.tap", "on");
  before = await count();
  key("keydown", "F13"); key("keyup", "F13");
  check(await until(() => st().phase === "recording"), "tap starts");
  await wait(450);
  check(st().phase === "recording", "still listening after the tap");
  key("keydown", "F13"); key("keyup", "F13");
  check(await until(() => st().phase === "speaking"), "second tap sends");
  await until(() => st().phase === "idle");
  writeStorage("splitdeck.live.key", "Space"); writeStorage("splitdeck.live.tap", "off");

  // typing or Wispr Flow
  el("liveType").focus(); el("liveType").value = "What is reverb?";
  el("liveType").dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }));
  check(!st().pressed, "space in the text field is only a space");
  el("liveForm").requestSubmit();
  check(await until(() => st().phase === "speaking") && el("liveWords").textContent === "What is reverb?", "typed words are answered aloud");
  await until(() => st().phase === "idle");
  check(await count() === before + 4, "two questions, two answers");
  return failures;
}

function layoutCheck() {
  const p = el("livePanel"), bad = [];
  if (p.scrollWidth > p.clientWidth + 1 || p.scrollHeight > p.clientHeight + 1) bad.push("panel does not fit");
  for (const b of p.querySelectorAll("button")) if (b.offsetParent && (b.offsetHeight < 44 || b.scrollWidth > b.clientWidth + 1 || parseFloat(getComputedStyle(b).fontSize) < 16)) bad.push(b.id || b.textContent);
  if (document.querySelector(".live-stage").clientHeight < 120) bad.push("host too small");
  if (document.querySelector(".live-talk").clientHeight < 80) bad.push("no space for words");
  return bad.map(x => innerWidth + "x" + innerHeight + " " + document.body.className + ": " + x);
}

async function closing() {
  const failures = [];
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const got = [];
  const ask = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = async o => { const s = await ask(o); got.push(...s.getTracks()); return s; };
  el("liveClose").click();
  if (liveMode.state().mic || !el("livePanel").hidden || el("layout").inert || document.activeElement.id !== "btnLive") failures.push("close");
  SplitDeckSettings.init().open({ section: "voice" });
  await wait(300);
  const box = el("settingsLiveWords");
  box.value = " Looper \n\nBoss RC-5"; box.dispatchEvent(new Event("change"));
  if (JSON.stringify(liveMode.words()) !== '["Looper","Boss RC-5"]') failures.push("my words " + JSON.stringify(liveMode.words()));
  el("settingsLiveKey").click();
  window.dispatchEvent(new KeyboardEvent("keydown", { code: "F14", key: "F14", bubbles: true, cancelable: true }));
  if (readStorage("splitdeck.live.key", "") !== "F14" || el("settingsLiveKey").textContent !== "F14") failures.push("pick a key");
  const n = (await api("/api/projects/1")).messages.length;
  el("settingsLiveTest").click();
  liveMode.press();
  for (let i = 0; i < 50 && liveMode.state().phase !== "recording"; i++) await wait(30);
  await wait(400);
  liveMode.release();
  for (let i = 0; i < 100 && !el("liveLine").textContent.includes("what I heard"); i++) await wait(40);
  if (!el("liveLine").textContent.includes("Nothing was sent") || (await api("/api/projects/1")).messages.length !== n) failures.push("test sends nothing");
  el("liveClose").click();
  if (!got.length || got.some(t => t.readyState !== "ended")) failures.push("microphone still open");
  await wait(400);
  return failures;
}

async function keysCheck() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push("keys: " + name); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const press = (code, more = {}, target = document.body) => {
    const e = new KeyboardEvent("keydown", { code, key: more.key || code, bubbles: true, cancelable: true, ...more });
    target.dispatchEvent(e);
    target.dispatchEvent(new KeyboardEvent("keyup", { code, key: code, bubbles: true, ...more }));
    return e.defaultPrevented;
  };
  const choose = async (id, code, more) => {
    SplitDeckSettings.init().open({ section: "keys" });
    await wait(80);
    document.querySelector('[data-key-for="' + id + '"]').click();
    press(code, more);
    return el("settingsKeysNote").textContent;
  };
  const leave = async () => { SplitDeckSettings.init().close(); await wait(150); document.activeElement.blur?.(); };

  writeStorage("splitdeck.live.key", "F8");
  await choose("claude", "KeyC");
  await choose("gemini", "KeyG", { ctrlKey: true, altKey: true });
  await choose("list", "KeyL");
  await choose("comic", "KeyK");
  check((await choose("gpt", "Enter")).includes("needed for other things") && !keyPad.keyFor("gpt"), "Enter is refused");
  check((await choose("gpt", "KeyW", { ctrlKey: true })).includes("browser"), "browser keys are refused");
  await choose("gpt", "Escape");
  check(!keyPad.keyFor("gpt"), "Esc keeps it as it was");
  await choose("gpt", "KeyC");
  check(keyPad.keyFor("gpt") === "KeyC" && !keyPad.keyFor("claude"), "one key has one action");
  await choose("claude", "KeyC"); await choose("gpt", "F9");
  pickTarget("all");
  press("F9");
  check(currentChatTarget() === "all", "nothing happens while settings are open");
  for (const b of document.querySelectorAll(".st-key button")) if (b.checkVisibility() && (b.offsetHeight < 44 || parseFloat(getComputedStyle(b).fontSize) < 16)) check(false, "size of " + b.textContent);
  check(document.documentElement.scrollWidth <= innerWidth + 1, "fits");
  await leave();

  press("KeyC"); check(currentChatTarget() === "claude", "letter picks Claude");
  press("KeyG", { ctrlKey: true, altKey: true }); check(currentChatTarget() === "gemini", "Ctrl Alt G picks Gemini");
  el("chatInput").focus();
  check(!press("KeyC", {}, el("chatInput")) && currentChatTarget() === "gemini", "a letter while typing stays a letter");
  check(press("F9", {}, el("chatInput")) && currentChatTarget() === "gpt", "F key also works while typing");
  el("chatInput").blur();
  press("KeyL"); check(viewMode === "list", "list");
  press("KeyK"); check(viewMode === "comic", "comic");
  el("searchCheck").showModal();
  press("KeyC"); check(currentChatTarget() === "gpt", "not while a question is open");
  el("searchCheck").close();
  press("F8"); check(liveMode.state().open && !liveMode.state().pressed, "talk key opens live mode");
  press("KeyC"); check(currentChatTarget() === "claude" && document.querySelector('[data-live-seat=claude]').getAttribute("aria-pressed") === "true", "picks inside live mode");
  liveMode.setOpen(false);
  const labels = [...document.querySelectorAll("[data-key-for]")].map(b => b.dataset.keyFor);
  check(!labels.some(l => /approve|search|run|delete|merge/.test(l)), "no key for risky buttons");
  return failures;
}

async function pixelCheck() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push("pixels: " + name); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const lit = () => { const c = document.getElementById("livePixels"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) n += d[i] > 0; return n; };
  const shot = () => document.getElementById("livePixels").toDataURL();
  const calm = calmPref;
  calmPref = false;
  pickTarget("claude"); liveMode.setOpen(true); await wait(600);
  check(livePixels.running() && lit() > 20, "rest: " + lit());
  const a = shot(); await wait(400); check(a !== shot(), "moves");
  const middle = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  check(middle?.id !== "livePixels" && getComputedStyle(document.getElementById("livePixels")).pointerEvents === "none", "never in the way");
  check(document.getElementById("livePanel").scrollHeight <= innerHeight + 1, "fits");
  await liveMode.press(); await wait(900);
  check(livePixels.mix().in > .9, "my voice flows in");
  await liveMode.release(); 
  let out = false;
  for (let i = 0; i < 100 && !out; i++) { await wait(60); out = livePixels.mix().out > .5; }
  check(out, "the answer goes out");
  liveMode.setOpen(false);
  check(!livePixels.running(), "stops when closed");
  const seen = [livePixels.pattern()];
  check(seen[0].in !== seen[0].out, "the answer moves in another way than my voice");
  for (let i = 0; i < 2; i++) {
    liveMode.setOpen(true); await wait(150);
    await liveMode.press(); await wait(500); await liveMode.release();
    for (let j = 0, out = false; j < 100 && !out; j++) { await wait(60); out = livePixels.mix().out > .5; }
    liveMode.setOpen(false); seen.push(livePixels.pattern());
  }
  for (let i = 1; i < seen.length; i++) for (const kind of ["in", "out"]) check(seen[i][kind] !== seen[i - 1][kind], "another pattern each time: " + JSON.stringify(seen));
  calmPref = true;
  liveMode.setOpen(true); await wait(300);
  const b = shot(); await wait(400); check(b === shot() && lit() > 20, "calm mode stands still");
  liveMode.setOpen(false); calmPref = false;
  writeStorage("splitdeck.live.pixels", "off");
  liveMode.setOpen(true); await wait(200);
  check(!livePixels.running(), "can be turned off");
  liveMode.setOpen(false); writeStorage("splitdeck.live.pixels", "on"); calmPref = calm;
  return failures;
}

async function shareCheck() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push("share: " + name); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const until = async (test, ms = 6000) => { for (let i = 0; i < ms / 50 && !test(); i++) await wait(50); return Boolean(test()); };
  const names = () => shareFiles.list().map(f => f.name + ":" + f.kind).join(",");
  const ready = () => until(() => shareFiles.list().every(f => f.id));
  const text = (name, body = "hello") => new File([body], name, { type: "text/plain" });
  const picture = (w, h, type) => new Promise(done => {
    const c = Object.assign(document.createElement("canvas"), { width: w, height: h });
    c.getContext("2d").fillRect(0, 0, w / 2, h);
    c.toBlob(b => done(new File([b], "image.png", { type })), type);
  });
  const carry = (...items) => { const d = new DataTransfer(); for (const i of items) typeof i === "string" ? d.setData("text/plain", i) : d.items.add(i); return d; };
  const paste = data => { const e = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }); el("chatInput").dispatchEvent(e); return e.defaultPrevented; };
  const drag = (type, data) => { const e = new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true }); document.body.dispatchEvent(e); return e.defaultPrevented; };
  const send = () => el("chatForm").requestSubmit();
  const clear = () => { for (const b of document.querySelectorAll("#shareRow button")) b.click(); };
  setViewMode("list"); pickTarget("claude"); setWeb(true);

  check(!paste(carry("just words")) && !names(), "text stays text");
  check(paste(carry(await picture(3000, 1500, "image/png"))), "a screenshot is taken");
  check(!webOn(), "web search goes off");
  await ready();
  check(/^Screenshot \d+-\d\d\.png:picture$/.test(names()), "screenshot name " + names());
  const pic = await new Promise(done => { const i = new Image(); i.onload = () => done(i.naturalWidth); i.onerror = () => done(0); i.src = "/api/projects/" + currentProjectId + "/shared/" + shareFiles.list()[0].id; });
  check(pic === 2000, "big picture gets smaller: " + pic);
  check(drag("dragover", carry(text("a.md"))) && !el("shareDrop").hidden, "drop place shows");
  check(drag("drop", carry(text("a.md"))) && el("shareDrop").hidden, "drop is taken");
  check(!drag("dragover", carry("words")), "dragging words is not touched");
  await ready();
  check(names().endsWith("a.md:text"), "dropped file");

  pickTarget("gemini"); el("chatInput").value = "What is this"; send(); await wait(200);
  check(shareFiles.list().length === 2 && el("chatInput").value === "What is this" && el("roundNotice").textContent.includes("Gemini cannot read pictures"), "Gemini is stopped before sending");
  pickTarget("claude"); setWeb(true); send(); await wait(200);
  check(shareFiles.list().length === 2 && el("roundNotice").textContent.includes("no web search"), "never with web");
  setWeb(false);
  const real = window.fetch;
  window.fetch = async (u, o) => String(u).endsWith("/chat/stream") ? new Response(JSON.stringify({ detail: "Not now." }), { status: 400 }) : real(u, o);
  send(); await wait(500);
  check(shareFiles.list().length === 2 && el("chatInput").value === "What is this", "files and words come back");
  let body = null;
  window.fetch = async (u, o) => { if (String(u).endsWith("/chat/stream")) body = JSON.parse(o.body); return real(u, o); };
  const before = document.querySelectorAll(".shared-files").length;
  send();
  await until(() => document.querySelectorAll(".shared-files").length > before);
  check(body.files.length === 2 && body.web === false && !shareFiles.list().length && el("shareRow").hidden, "both go along once");
  await until(() => !conflictFor("claude"));
  el("chatInput").value = "Next"; send(); await wait(300);
  check(body.files.length === 0, "the next question carries nothing");
  await until(() => !conflictFor("claude"));

  document.querySelector(".shared-files button").click();
  check(el("shareBig").open, "picture opens big"); el("shareBig").close();

  shareFiles.add(Array.from({ length: 7 }, (_, i) => text(i + ".txt"))); await ready();
  check(shareFiles.list().length === 5, "5 at most");
  clear(); check(!shareFiles.list().length, "remove");
  shareFiles.add([text("bad.exe"), text("empty.txt", "")]); await ready(); await wait(200);
  check(!shareFiles.list().length && el("roundNotice").textContent.length > 10, "refused files say why");

  let open; const gate = new Promise(r => { open = r; });
  window.fetch = async (u, o) => { if (String(u).endsWith("/shared")) await gate; return real(u, o); };
  shareFiles.add([text("slow.txt")]); await wait(100);
  el("chatInput").value = "Too early"; send(); await wait(100);
  check(el("chatInput").value === "Too early" && el("roundNotice").textContent.includes("still being copied"), "waits for the copy");
  clear(); open(); await wait(500);
  check(!shareFiles.list().length, "removed while it was copied");
  window.fetch = async (u, o) => { if (String(u).endsWith("/shared")) throw new TypeError("x"); return real(u, o); };
  shareFiles.add([text("gone.txt")]); await wait(200);
  check(!shareFiles.list().length && el("roundNotice").textContent.includes("does not answer"), "server gone");
  window.fetch = real;

  shareFiles.add([text("mine.txt")]); await ready(); await wait(450);
  const here = currentProjectId;
  currentProjectId = here + 1000; await wait(450);
  check(el("shareRow").hidden, "files stay with their project");
  currentProjectId = here; await wait(450);
  check(!el("shareRow").hidden && names() === "mine.txt:text", "and are there again");
  for (const target of ["all", "gpt"]) {
    pickTarget(target); await wait(450);
    check(el("shareRow").innerText.includes(target === "all" ? "All three will see it" : "Only GPT will see it"), "says who sees it: " + el("shareRow").innerText);
  }
  check(document.documentElement.scrollWidth <= innerWidth + 1, "fits");
  let words = null;
  window.fetch = async (u, o) => { if (String(u).endsWith("/chat/stream")) words = JSON.parse(o.body); return real(u, o); };
  await sendLiveChat("Say something", "claude", "Say something", false, false, null, { onEvent() {} });
  check(words.spoken && words.files.length === 1 && !shareFiles.list().length, "a spoken question takes the file along");
  window.fetch = real;
  el("chatInput").value = "";
  return failures;
}

async function voiceCheck() {
  const failures = [];
  const check = (ok, name) => { if (!ok) failures.push("hands and voice: " + name); };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const real = window.fetch, host = hostChoice, pretend = speakText;
  speakText = window.realSpeak;
  const poses = text => hostFace.gestures(text).map(c => c.pose).join(" ");

  check(poses("Hello Zilla. The tests passed.") === "wave thumb", "hello, passed: " + poses("Hello Zilla. The tests passed."));
  check(!poses("The tests did not pass, so this is not ready.").includes("thumb"), "no thumb for bad news");
  check(poses("Sorry, that was my mistake.") === "palm", "a mistake");
  check(poses("The drums are too loud in the second song.") === "rock", "music");
  const text = "Hello there, this first sentence is long enough. The tests passed.";
  const thumb = hostFace.gestures(text).find(c => c.pose === "thumb"), word = text.indexOf("passed");
  check(thumb.from <= word && word < thumb.to, "the thumb is up while he says the word");
  check(hostFace.gestures(text).every((c, i, all) => !i || all[i - 1].to <= c.from), "one hand pose at a time");

  // The dots: another pattern every time, and the answer does not copy my voice.
  for (const [kind, set] of Object.entries(livePixels.KINDS)) check(Object.keys(set).length >= 3, kind + " has several patterns");

  // The voices: hood = the chosen voice, robot = his own, coach = always the coach voice.
  const asked = [];
  window.fetch = (path, opts) => {
    if (path !== "/api/voice/speak") return real(path, opts);
    asked.push(JSON.parse(opts.body));
    return Promise.resolve(new Response(JSON.stringify({ mode: "empty", reason: "" }), { headers: { "Content-Type": "application/json" } }));
  };
  const box = el("robotVoice"), was = robotVoiceOn;
  const ask = async (who, on, extra = {}) => {
    hostChoice = who; box.checked = on; box.onchange();
    await speakText("Hello.", { manual: true, ...extra });
    return asked.at(-1);
  };
  check((await ask("hood", true)).voice === voiceChoice, "the hood keeps the chosen voice");
  for (const robot of ["roadie", "tape"]) check((await ask(robot, true)).voice === "robot", robot + " has his own voice");
  check((await ask("roadie", false)).voice === voiceChoice, "it can be switched off");
  const coach = await ask("roadie", true, { speaker: "coach" });
  check(coach.speaker === "coach" && coach.voice !== "robot", "the coach stays the coach");
  el("btnTestRobotVoice").click(); await wait(50);
  check(asked.at(-1).voice === "robot" && asked.at(-1).text.length < 120, "the test button");
  hostChoice = host; box.checked = was; box.onchange();

  // While a project is loading there is no hello page and no host. A project that can not be loaded says why.
  const here = currentProjectId;
  let go; const gate = new Promise(r => { go = r; });
  window.fetch = async (u, o) => { if (u === "/api/projects/" + here) await gate; return real(u, o); };
  const opening = selectProject(here); await wait(150);
  setViewMode("comic", { persist: false }); await wait(50);
  check(!document.querySelector("#comicGrid .comic-panel"), "nothing to see before the project is here");
  go(); await opening; await wait(150);
  check(document.querySelector("#comicGrid .comic-panel"), "then the page comes");
  window.fetch = async (u, o) => u === "/api/projects/" + here ? new Response('{"detail":"Gone."}', { status: 404 }) : real(u, o);
  await selectProject(here);
  check(document.querySelector("#comicGrid .comic-panel") && el("roundNotice").textContent === "Gone.", "an error does not leave an empty page");
  window.fetch = real; await selectProject(here);

  // After an update the same window loads the new files, but never while I write.
  let loads = 0;
  const reload = reloadPage;
  reloadPage = () => { loads++; };
  await checkForUpdate();
  check(loads === 0, "same version, nothing happens");
  window.fetch = (path, opts) => path === "/api/health" ? Promise.resolve(new Response('{"code_version":"newer"}')) : real(path, opts);
  el("chatInput").value = "half a thought"; await checkForUpdate();
  check(loads === 0 && el("roundNotice").textContent.includes("update"), "my draft is safe");
  el("chatInput").value = ""; drafts.clear(); await checkForUpdate();
  check(loads === 1, "loads the new files");
  window.fetch = () => Promise.reject(new TypeError("off")); await checkForUpdate();
  check(loads === 1, "server off, nothing happens");
  window.fetch = real; reloadPage = reload; speakText = pretend; showRoundNotice("");
  return failures;
}

async function main() {
  const { targetId } = await command("Target.createTarget", { url: "about:blank" });
  sessionId = (await command("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  const size = (width, height) => command("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await size(829, 1036);
  await command("Page.enable");
  await command("Page.navigate", { url });
  await new Promise(r => setTimeout(r, 1500));
  await evaluate(async () => { await selectProject(1); el("chkUseTools").checked = false; setWeb(false); });
  const failures = await evaluate(liveChecks);
  for (const look of ["punk", "alien"]) for (const [w, h] of [[390, 844], [390, 660], [829, 1036], [1366, 768]]) {
    await size(w, h);
    await evaluate(look => { el("deckLook").value = look; el("deckLook").onchange(); return new Promise(r => setTimeout(r, 150)); }, look);
    failures.push(...await evaluate(layoutCheck));
  }
  failures.push(...await evaluate(closing));
  await size(829, 1036);
  failures.push(...await evaluate(keysCheck));
  await size(390, 844);
  failures.push(...await evaluate(pixelCheck));
  failures.push(...await evaluate(shareCheck));
  failures.push(...await evaluate(voiceCheck));
  if (failures.length) throw Error(failures.join("\n"));
}

const limit = setTimeout(() => { console.error("live mode browser test took too long"); chrome.kill(); process.exit(1); }, 100000);
main().then(() => 0, e => { console.error(e.message); return 1; }).then(code => { clearTimeout(limit); chrome.kill(); process.exit(code); });
