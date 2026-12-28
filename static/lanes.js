// List owns the message nodes, including the placeholders used by live streams.
const compactLanes = matchMedia("(max-width: 999px)");
const singleLane = () => compactLanes.matches || document.body.classList.contains("sideSplit");
let selectedLane = "gpt";
const unreadLanes = new Set();
const laneKey = agent => currentProjectId + "/" + agent;
const laneBody = agent => el("lane-" + agent)?.querySelector(".lane-body");
const laneVisible = agent => viewMode === "list" && !document.hidden &&
  (!singleLane() || selectedLane === agent);

function syncLaneSelection() {
  if (seats.includes(currentChatTarget())) selectedLane = currentChatTarget();
  for (const agent of seats) {
    const lane = el("lane-" + agent);
    if (!lane) continue;
    const selected = selectedLane === agent;
    const hidden = singleLane() && !selected;
    const wasHidden = lane.hidden;
    lane.hidden = hidden;
    lane.classList.toggle("selected", selected);
    if (wasHidden && !hidden) laneBody(agent).scrollTop = laneBody(agent).scrollHeight;
    if (laneVisible(agent)) unreadLanes.delete(laneKey(agent));
    const unread = unreadLanes.has(laneKey(agent));
    for (const button of document.querySelectorAll('[data-orb-target="' + agent + '"]')) {
      button.classList.toggle("unread", unread);
      button.title = unread ? AGENT_META[agent].name + ", new answer" : "";
    }
  }
}

function createLanes() {
  const list = el("messagesList");
  list.replaceChildren();
  list.classList.add("lanes");
  for (const agent of seats) {
    const {name, color} = AGENT_META[agent];
    const lane = document.createElement("section");
    lane.id = "lane-" + agent;
    lane.className = "lane";
    lane.style.setProperty("--ink", color);
    lane.setAttribute("aria-label", name + " jobs");
    lane.innerHTML = '<header><button class="lane-name"></button><span class="lane-meta"></span>' +
      '<button class="lane-stop">Stop</button><button class="lane-title"></button></header>' +
      '<div class="lane-body"></div>';
    const choose = lane.querySelector(".lane-name");
    choose.textContent = name;
    choose.onclick = () => pickTarget(agent);
    lane.querySelector(".lane-stop").onclick = () => triggerStop(agent, lane.dataset.job);
    lane.querySelector(".lane-title").onclick = () => renameJob(agent);
    list.append(lane);
  }
  // What is meant for all three, like the host summary, stands once under the lanes. The phone shows one lane, so there it stays inside.
  const shared = document.createElement("section");
  shared.id = "laneShared";
  shared.className = "lane-shared";
  shared.hidden = true;
  shared.setAttribute("aria-label", "For all three");
  list.append(shared);
  syncLaneSelection();
}

const forAll = m => m.sender !== "zilla" && messageLanes(m).length === seats.length;
function laneMessage(m) {
  const node = createMessageElement(m);
  node.classList.toggle("for-all", forAll(m));
  return node;
}
function renderShared(messages, newest) {
  const box = el("laneShared"), all = messages.filter(forAll), ids = all.map(m => m.id).join(",");
  box.hidden = !all.length;
  if (box.dataset.ids === ids) return;
  const follow = newest || nearBottom(box), oldTop = box.scrollTop;
  box.replaceChildren(...all.map(createMessageElement));
  box.dataset.ids = ids;
  box.scrollTop = follow && all.length ? box.lastElementChild.offsetTop - box.offsetTop : oldTop;
}

function messageLanes(m) {
  if (seats.includes(m.sender)) return [m.sender];
  if (seats.includes(m.error_agent)) return [m.error_agent];
  return m.audience ? m.audience.split(",") : seats;
}

function appendLaneMessage(m) {
  for (const agent of messageLanes(m)) {
    const body = laneBody(agent);
    if (body && !body.querySelector('[data-msg-id="' + m.id + '"]')) {
      body.append(laneMessage(m));
    }
  }
}

function renderLanes(messages, newest) {
  if (!laneBody("gpt")) createLanes();
  const following = new Set(seats.filter(a => newest || nearBottom(laneBody(a))));
  const grouped = {claude: [], gemini: [], gpt: []};
  for (const m of messages) for (const a of messageLanes(m)) grouped[a]?.push(m);
  for (const agent of seats) {
    const body = laneBody(agent);
    const oldTop = body.scrollTop;
    const ids = grouped[agent].map(m => m.id).join(",");
    const stopped = stoppedAgentsNotice.includes(agent);
    if (body.dataset.ids !== ids || body.dataset.stopped !== String(stopped) || body.querySelector(".msg.thinking")) {
      const live = [...body.querySelectorAll('[id^="think-"]')].filter(n =>
        [...requests].some(r => r.view === selection && r.agents.includes(agent) && !r.answered?.has(agent)));
      body.replaceChildren(...grouped[agent].map(laneMessage), ...live);
      if (stopped) body.append(createStoppedElement(agent));
      body.dataset.ids = ids;
      body.dataset.stopped = String(stopped);
      body.scrollTop = following.has(agent) ? body.scrollHeight : oldTop;
    }
  }
  renderShared(messages, newest);
  syncLaneSelection();
  updateLanes();
}

function updateLanes() {
  if (!currentState) return;
  const jobs = jobsNow();
  for (const agent of seats) {
    const lane = el("lane-" + agent);
    if (!lane) continue;
    const job = jobs.find(j => j.agents.includes(agent));
    const here = job?.project_id === currentProjectId;
    const messages = currentState.messages;
    const question = messages.findLast(m => m.sender === "zilla" && m.audience?.split(",").includes(agent));
    const answer = question && messages.findLast(m => m.sender === agent && m.question_id === question.id && m.kind !== "speaker_summary");
    const title = lane.querySelector(".lane-title");
    const label = job && !here ? "Working in another project" : job?.title || question?.job_title || "No job yet";
    if (title.textContent !== label) title.textContent = label;
    title.disabled = job ? !here || !(job.question_id || job.id) : !question;
    title.title = title.disabled ? label : "Rename job";
    title.setAttribute("aria-label", title.disabled ? label : "Rename job " + label);
    lane.dataset.job = job?.id || "";
    lane.dataset.question = (job ? job.question_id : question?.id) || "";
    const stop = lane.querySelector(".lane-stop");
    stop.disabled = !here || job.finishing || job.stopping_agents?.includes(agent);
    stop.title = job && !here ? "Working in another project" : "Stop " + AGENT_META[agent].name;
    lane.classList.toggle("running", Boolean(job));
    const level = job ? job.levels?.[agent] : answer?.auto_info?.level || answer?.strength;
    const ms = job ? Math.max(0, Date.now() - job.started_at * 1000) : answer?.total_ms;
    const time = ms == null ? "" : Math.floor(ms/60000) + ":" + String(Math.floor(ms/1000)%60).padStart(2,"0");
    lane.querySelector(".lane-meta").textContent = [job && !here ? "Elsewhere" : level || "Auto", time].filter(Boolean).join(" · ");
  }
}

async function renameJob(agent) {
  const lane = el("lane-" + agent);
  const view = selection;
  const name = prompt("Job name (up to six words)", lane.querySelector(".lane-title").textContent);
  if (!name?.trim()) return;
  try {
    const result = await api(`/api/projects/${currentProjectId}/job-title`, {
      method: "PATCH", body: JSON.stringify({ title:name, question_id:Number(lane.dataset.question) || null, job_id:lane.dataset.job })
    });
    if (view !== selection) return;
    const q = currentState.messages.find(m => m.id === result.question_id);
    if (q) q.job_title = result.title;
    for (const job of jobsNow()) {
      if (job.id === result.job_id || (result.question_id && job.question_id === result.question_id)) job.title = result.title;
    }
    updateLanes();
  } catch (err) {
    if (view === selection) showRoundNotice(err.message);
  }
}

compactLanes.addEventListener("change", syncLaneSelection);
document.addEventListener("visibilitychange", syncLaneSelection);
setInterval(() => { if (currentState && jobsNow().length) updateLanes(); }, 1000);

let quietUntil = 0;
let cuePlaying = false;
const completionQueue = [];
function playNextCompletion() {
  if (!completionQueue.length || cuePlaying) return;
  if (!voiceEnabled || document.hidden) { completionQueue.length = 0; return; }
  if (voiceSpeaking || Date.now() < quietUntil) {
    setTimeout(playNextCompletion, 400);
    return;
  }
  cuePlaying = true;
  const line = completionQueue.shift();
  const spoken = speakText(line); // the host's own voice, like every answer
  const seq = voicePlaySeq;       // speakText has just started a new one
  spoken.finally(() => {
    const check = () => {
      if (voiceSpeaking && seq === voicePlaySeq) return setTimeout(check, 150);
      cuePlaying = false;
      playNextCompletion();
    };
    check();
  });
}

function jobCompleted(agent, title) {
  if (!laneVisible(agent)) unreadLanes.add(laneKey(agent));
  syncLaneSelection();
  hostFace.pulse("happy"); // thumbs up; stays away when something needs me
  if (voiceEnabled && title) {
    completionQueue.push(AGENT_META[agent].name + " is done: " + title.replace(/[.!?]+$/, "") + ".");
    playNextCompletion();
  }
}

document.addEventListener("input", event => {
  if (!event.target.matches("input[type=text], textarea, [contenteditable]")) return;
  quietUntil = Date.now() + 1800;
  if (cuePlaying) stopSpeaking();
});
