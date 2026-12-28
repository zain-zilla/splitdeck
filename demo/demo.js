// Uses the same animated host as the main app. Only fixed actions go to the server.
let hostChoice = "roadie";
const byId = id => document.getElementById(id);
const host = document.querySelector(".comic-host-img");
const names = {roadie: "Roadie", tape: "Tape machine", hood: "Hood"};
function swapHost() {
  hostChoice = {roadie: "tape", tape: "hood", hood: "roadie"}[hostChoice];
  host.alt = byId("hostName").textContent = names[hostChoice];
  hostFace.refresh();
}

const requestText = "Build a three-second countdown for my recording session.";
const replies = {
  plan: [["Claude", "I’ll make a job card for GPT. Count down from three, one tick at a time. Gemini will check that it stops at zero."]],
  built: [["GPT", "I added countdown.py on a new branch. Let’s run the tests before we use it in a session."]],
  bug: [["Gemini", "I found one extra tick. The countdown goes past zero to −1. GPT can fix the stopping point."]],
  ready: [
    ["GPT", "I moved the stopping point up by one. The countdown ends on zero now."],
    ["Gemini", "PASS. All three tests passed, including the last tick."],
    ["Host summary", "Ready to merge. A real project needs an independent check and your click in the OK box. This demo stops here."]
  ]
};
const nextStep = {start: "plan", plan: "build", built: "test", bug: "fix"};
const labels = {plan: "Plan and check", build: "Pass to GPT →", test: "Run tests →", fix: "Fix it →"};
const samples = {
  start: /\b(countdown|count down|timer|plan and check)\b/i,
  plan: /^(build|pass to gpt|send to gpt)( it)?[.!]?$/i,
  built: /^(run (the )?tests|test( it)?|check( it)?)[.!]?$/i,
  bug: /^fix( it)?[.!]?$/i
};
let question = requestText;
let state, busy = false, messages = [], position = 0;
const hint = text => { byId("hint").textContent = text; };
const view = () => document.body.dataset.view;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showAnswers() {
  const box = byId("answers");
  box.replaceChildren();
  const paged = view() !== "list";
  byId("pager").hidden = !paged || messages.length < 2;
  byId("page").textContent = (position + 1) + " of " + messages.length;
  byId("prev").disabled = busy || position === 0;
  byId("next").disabled = busy || position === messages.length - 1;
  let visible = messages;
  if (paged) visible = messages.slice(position, position + 1);
  const lanes = {};
  for (const msg of visible) {
    const seat = msg.name.split(" ")[0].toLowerCase();
    if (!lanes[seat]) {
      const panel = element("article", "", seat);
      const title = element("strong", msg.name);
      if (seat !== "host") {
        const orb = new Image();
        orb.src = "/static/look/orb_" + seat + "_still.webp";
        orb.alt = "";
        title.prepend(orb);
      }
      panel.append(title);
      box.append(panel);
      lanes[seat] = panel;
    }
    const line = element("p", msg.text);
    lanes[seat].append(line);
    msg.node = line;
  }
}

function playback(ticks) {
  const player = element("div", "", "player");
  const row = element("div", "", "ticks");
  for (const tick of ticks) row.append(element("span", tick, tick < 0 ? "fail" : ""));
  const play = element("button", "▶ Play countdown");
  play.onclick = async () => {
    play.disabled = true;
    for (const tick of row.children) {
      if (!player.isConnected || player.closest("[hidden]")) return;
      tick.classList.add("now");
      play.textContent = "Counting  ·  " + tick.textContent;
      await pause(1000);
      tick.classList.remove("now");
    }
    play.textContent = "▶ Replay";
    play.disabled = false;
  };
  player.append(row, play);
  return player;
}

function showCard() {
  const card = byId("card");
  const {stage, branch, head, code, ticks, passed, failed} = state;
  card.replaceChildren();
  card.hidden = busy;
  if (busy) return;
  const ready = stage === "ready";
  const title = ready ? "Ready to merge" : stage === "plan" ? "Job card" : "countdown.py";
  card.append(element("h2", title));
  if (stage === "plan") {
    card.append(element("p", "GPT · Build a countdown from 3 to 0. Gemini · Check the first tick, timing and last tick."));
  } else {
    card.append(element("code", branch + "  ·  " + head));
    card.append(element("pre", code.trim().split("\n").at(-1).trim()));
  }
  if (ticks) {
    card.append(element("b", (ready ? "PASS  ·  " : "") + passed + " passed  ·  " + failed.length + " failed", ready ? "pass" : "fail"));
    card.append(playback(ticks));
    if (!ready) card.append(element("code", failed[0] + "  ·  expected 0, got −1", "fail"));
    else card.append(element("p", "Needs your OK · Prepared checks can’t authorize a merge. Main stays unchanged."));
  }
  if (!ready) {
    const action = nextStep[stage];
    const button = element("button", labels[action], "primary");
    button.dataset.action = action;
    card.append(button);
  }
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// The free voice of this computer. Only voices that work offline, and only after a click.
let voice = null, speech = null;
const offlineVoice = () => window.speechSynthesis?.getVoices().find(v => v.localService && /^en/i.test(v.lang));
function say(name, text) {
  if (!voice) return null;
  speechSynthesis.cancel();
  return new Promise(resolve => {
    const words = text.replaceAll("−1", "minus one").replace("countdown.py", "countdown dot pie");
    const mine = speech = new SpeechSynthesisUtterance(words);
    const done = () => {
      clearTimeout(limit);
      if (speech === mine) { speech = null; hostFace.speak(""); }
      resolve();
    };
    const limit = setTimeout(done, 4000 + words.length * 120);   // some browsers forget to say that it ended
    mine.voice = voice;
    mine.pitch = hostChoice === "hood" ? .8 : .55;
    mine.onend = mine.onerror = done;
    mine.onboundary = event => hostFace.boundary(event);
    hostFace.speak(name.split(" ")[0].toLowerCase());
    hostFace.say(words);
    speechSynthesis.speak(mine);
  });
}
function setVoice(next) {
  voice = next;
  byId("voice").textContent = voice ? "Voice on" : "Voice off";
  byId("voice").setAttribute("aria-pressed", Boolean(voice));
  if (!voice) window.speechSynthesis?.cancel();
}
byId("voice").onclick = async () => {
  if (voice) return setVoice(null);
  for (let i = 0; i < 20 && !offlineVoice(); i++) await pause(100);   // the list of voices can come late
  if (!offlineVoice()) return hint("This browser has no offline voice. The demo works without it.");
  hint("");
  setVoice(offlineVoice());
  const last = messages.at(-1);
  if (!busy) say(last?.name || "Host", last?.text || "Hi. What are we working on?");
};
async function display(animate) {
  const {stage, branch} = state;
  const start = stage === "start";
  byId("branch").textContent = start ? "New project" : branch;
  byId("welcome").hidden = !start;
  byId("story").hidden = start;
  byId("chatInput").placeholder = start ? "Try “Build a countdown timer”" :
    stage === "ready" ? "Try “Start again”" : "Try “" + labels[nextStep[stage]].replace(" →", "") + "”";
  messages = [];
  if (start) {
    question = requestText;
    byId("card").replaceChildren();
    byId("question").textContent = "";
    byId("answers").replaceChildren();
    if (animate) window.scrollTo(0, 0);
    if (animate) hostFace.pulse("rest"); // a new start, no worry left from the bug
    return;
  }
  byId("question").textContent = "You  ·  " + question;
  byId("card").hidden = true;
  for (const [key, lines] of Object.entries(replies)) {
    for (const [name, text] of lines) {
      const stream = animate && key === stage && !matchMedia("(prefers-reduced-motion: reduce)").matches;
      const msg = {name, text: stream ? "" : text};
      messages.push(msg);
      position = messages.length - 1;
      if (stream) {
        showAnswers();
        hostFace.busy(true);
        const spoken = say(name, text);
        if (!spoken) {                               // without a voice he moves along with the words on the page
          hostFace.speak(name.split(" ")[0].toLowerCase());
          hostFace.say(text);
        }
        for (const word of text.match(/\S+\s*/g)) {
          msg.text += word;
          msg.node.textContent = msg.text;
          if (!spoken) hostFace.boundary({charIndex: msg.text.length});
          await pause(spoken ? 65 : 110);
        }
        await spoken;
        if (!spoken) hostFace.speak("");
        await pause(380);
      }
    }
    if (key === stage) break;
  }
}

async function act(action) {
  if (busy) return;
  busy = true;
  hint("");
  const buttons = document.querySelectorAll("#reset, #send, [data-action], #prev, #next");
  buttons.forEach(b => b.disabled = true);
  try {
    const ask = () => fetch(action ? "/story/" + action : "/story",
      action ? {method: "POST", headers: {"X-Story": state.revision}} : {});
    let response = await ask();
    if (response.status === 409) {
      // The demo is open in a second tab, or it was started again. Catch up in place of asking for a refresh.
      const latest = await (await fetch("/story")).json();
      const moved = latest.revision !== state.revision;
      if (moved) state = latest;
      if (moved && action === "reset") response = await ask();
      else if (moved) {
        await display(false);
        if (state.stage === "start") hostFace.pulse("rest");
        hint("The demo went on in another tab. This is where it is now.");
        return;
      }
    }
    const data = await response.json();
    if (!response.ok) {
      hint(data.detail);
      return;
    }
    state = data;
    byId("chatInput").value = "";
    await display(Boolean(action));
    if (state.stage === "ready") hostFace.pulse("happy");
    if (state.stage === "bug") hostFace.pulse("worry");
  } catch {
    hint("I lost the demo. Refresh the page or reopen the demo launcher.");
  } finally {
    busy = false;
    buttons.forEach(b => b.disabled = false);
    hostFace.busy(false);
    if (state && state.stage !== "start") {
      showAnswers();
      showCard();
      if (action) byId("card").scrollIntoView({block: "nearest"});
    }
  }
}

document.querySelectorAll("nav button").forEach(button => button.onclick = () => {
  for (const other of button.parentNode.children) other.setAttribute("aria-pressed", other === button);
  if (button.dataset.mode) {
    document.body.dataset.view = button.dataset.mode;
    showAnswers();
  } else {
    document.body.className = "comic-theme-" + button.dataset.look;
  }
});
byId("prev").onclick = () => { position--; showAnswers(); };
byId("next").onclick = () => { position++; showAnswers(); };
byId("reset").onclick = () => act("reset");
byId("scene").onclick = event => {
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action) act(action);
};
byId("composer").onsubmit = event => {
  event.preventDefault();
  if (busy || !state) return;
  const text = byId("chatInput").value.trim();
  const {stage} = state;
  if (/^start again[.!]?$/i.test(text)) return act("reset");
  if (samples[stage]?.test(text)) {
    if (stage === "start" && /count ?down|timer/i.test(text)) question = text;
    return act(nextStep[stage]);
  }
  const tip = stage === "ready" ? "Start again" : labels[nextStep[stage]].replace(" →", "");
  hint("We’re trying a studio countdown here. Choose “" + tip + "” to join in.");
  byId("chatInput").select();
  hostFace.pulse("conf");
};
hostFace.refresh();
act();
