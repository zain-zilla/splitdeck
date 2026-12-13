let currentProjectId = null;
let currentState = null;
let busy = false;

const el = (id) => document.getElementById(id);

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(err || `HTTP ${res.status}`);
  }
  return res.json();
}

function setBusy(flag, label = "") {
  busy = flag;
  el("btnPlan").disabled = flag || !currentProjectId;
  el("btnFix").disabled = flag || !currentProjectId;
  el("activeWorkerText").textContent = flag ? label || "Working..." : "Idle";
}

async function loadProjects() {
  const projects = await api("/api/projects");
  const list = el("projectList");
  list.innerHTML = "";
  if (!projects.length) {
    list.innerHTML = `<div class="hint">No projects yet. Click + /new.</div>`;
    return;
  }
  for (const p of projects) {
    const div = document.createElement("div");
    div.className = "proj-item" + (p.id === currentProjectId ? " active" : "");
    div.innerHTML = `<div class="proj-name">${escapeHtml(p.name)}</div>
      <div class="proj-meta">${escapeHtml(p.stage)}${p.last_review_score != null ? ` · ${p.last_review_score}/10` : ""}</div>`;
    div.onclick = () => selectProject(p.id);
    list.appendChild(div);
  }
  if (!currentProjectId && projects.length) {
    selectProject(projects[0].id);
  }
}

async function selectProject(id) {
  currentProjectId = id;
  currentState = await api(`/api/projects/${id}`);
  renderState();
  await loadProjects();
}

function renderState() {
  if (!currentState) return;
  const { project, messages, missing_cards, approvals, stats } = currentState;

  el("projTitle").textContent = project.name;
  el("projFolder").textContent = project.folder;
  const badge = el("stageBadge");
  badge.textContent = project.stage;
  badge.className = "badge " + (project.stage === "awaiting_approval" ? "warn" : "live");

  el("btnPlan").disabled = busy;
  el("btnFix").disabled = busy || !["reviewed", "building", "fixing"].includes(project.stage);

  // Feed
  const feed = el("feed");
  feed.innerHTML = "";
  for (const m of messages) {
    const div = document.createElement("div");
    div.className = `msg ${m.sender} ${m.kind === "error" ? "error" : ""}`;
    const meta = `${m.sender.toUpperCase()}${m.kind !== "chat" ? " · " + m.kind : ""}${m.model ? " · " + m.model : ""}`;
    div.innerHTML = `<div class="msg-head"><span>${escapeHtml(meta)}</span><span>#${m.id}</span></div><div>${escapeHtml(m.content)}</div>`;
    feed.appendChild(div);
  }
  feed.scrollTop = feed.scrollHeight;

  // Stats /map panel
  el("savingsPct").textContent = `${stats.context_savings_pct}%`;
  el("deltaChars").textContent = `${stats.delta_chars.toLocaleString()} chars`;
  el("fullChars").textContent = `${stats.full_chars.toLocaleString()} chars`;
  el("totalTurns").textContent = String(stats.total_turns);
  el("lastScore").textContent = project.last_review_score != null ? `${project.last_review_score}/10` : "—";

  const models = Object.entries(stats.model_counts);
  el("modelCounts").innerHTML = models.length
    ? models.map(([k, v]) => `<div class="stat-row"><span>${escapeHtml(k)}</span><span>${v}x</span></div>`).join("")
    : "No turns yet";

  const agents = Object.entries(stats.by_agent);
  el("cacheStats").innerHTML = agents.length
    ? agents
        .map(([ag, s]) => {
          const cache = s.cache_hit_pct != null ? `${s.cache_hit_pct}% cache` : "CLI text mode";
          return `<div class="stat-row"><span>${escapeHtml(ag)} (${s.turns}t)</span><span>${cache}</span></div>`;
        })
        .join("")
    : "Runs on subscriptions (no API bill).";

  // MISSING cards
  const mList = el("missingList");
  mList.innerHTML = "";
  const openMissing = missing_cards.filter((c) => !c.resolved);
  if (!openMissing.length) {
    mList.innerHTML = `<div class="hint" style="margin-bottom:10px;">None open. Models ask here instead of guessing.</div>`;
  } else {
    for (const c of openMissing) {
      const card = document.createElement("div");
      card.className = "card";
      card.innerHTML = `
        <div class="card-title">MISSING · asked by ${escapeHtml(c.raised_by)}</div>
        <div style="font-size:13px;">${escapeHtml(c.question)}</div>
        <input id="miss-${c.id}" placeholder="Type the real fact..." />
        <button class="primary" data-miss="${c.id}">Save Fact</button>
      `;
      card.querySelector("button").onclick = async () => {
        const val = el(`miss-${c.id}`).value.trim();
        if (!val) return;
        const r = await api(`/api/projects/${currentProjectId}/missing/${c.id}`, {
          method: "POST",
          body: JSON.stringify({ answer: val }),
        });
        currentState = r.state;
        renderState();
      };
      mList.appendChild(card);
    }
  }

  // Approvals
  const aList = el("approvalList");
  aList.innerHTML = "";
  const pending = approvals.filter((a) => a.status === "pending");
  if (!pending.length) {
    aList.innerHTML = `<div class="hint">No pending approvals.</div>`;
  } else {
    for (const a of pending) {
      const card = document.createElement("div");
      card.className = "card approval";
      card.innerHTML = `
        <div class="card-title">APPROVAL NEEDED · ${escapeHtml(a.kind)}</div>
        <div style="font-size:13px; margin-bottom:8px;">${escapeHtml(a.summary)}</div>
        ${a.target_path ? `<div class="hint" style="margin-bottom:8px;">${escapeHtml(a.target_path)}</div>` : ""}
        <div style="display:flex; gap:8px;">
          <button class="good">Approve</button>
          <button class="danger">Reject</button>
        </div>
      `;
      const [btnOk, btnNo] = card.querySelectorAll("button");
      btnOk.onclick = () => decideApproval(a.id, "approved");
      btnNo.onclick = () => decideApproval(a.id, "rejected");
      aList.appendChild(card);
    }
  }
}

async function decideApproval(approvalId, decision) {
  setBusy(true, decision === "approved" ? "Claude building → Gemini checking..." : "Rejecting...");
  try {
    const r = await api(`/api/projects/${currentProjectId}/approve/${approvalId}?decision=${decision}`, { method: "POST" });
    currentState = r.state;
    renderState();
    await loadProjects();
  } catch (e) {
    alert(e.message);
  } finally {
    setBusy(false);
  }
}

async function triggerPlan() {
  if (!currentProjectId || busy) return;
  setBusy(true, "Claude planning → Gemini reviewing...");
  try {
    const r = await api(`/api/projects/${currentProjectId}/plan`, { method: "POST" });
    currentState = r.state;
    renderState();
    await loadProjects();
  } catch (e) {
    alert(e.message);
  } finally {
    setBusy(false);
  }
}

async function triggerFix() {
  if (!currentProjectId || busy) return;
  setBusy(true, "Fix Loop (F): Claude fixing → Gemini re-checking...");
  try {
    const r = await api(`/api/projects/${currentProjectId}/fix`, { method: "POST" });
    currentState = r.state;
    renderState();
    await loadProjects();
  } catch (e) {
    alert(e.message);
  } finally {
    setBusy(false);
  }
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Events
el("btnNew").onclick = () => el("newModal").showModal();
el("cancelNew").onclick = () => el("newModal").close();
el("btnMap").onclick = () => el("layout").classList.toggle("map-hidden");
el("btnPlan").onclick = triggerPlan;
el("btnFix").onclick = triggerFix;

el("newForm").onsubmit = async (ev) => {
  ev.preventDefault();
  const extras = el("newExtras")
    .value.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const proj = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({
      name: el("newName").value.trim(),
      folder: el("newFolder").value.trim(),
      extra_folders: extras,
      brief: el("newBrief").value.trim(),
    }),
  });
  el("newModal").close();
  el("newForm").reset();
  await selectProject(proj.id);
};

el("chatForm").onsubmit = async (ev) => {
  ev.preventDefault();
  const txt = el("chatInput").value.trim();
  if (!txt) return;
  el("chatInput").value = "";
  if (txt === "/new") return el("newModal").showModal();
  if (txt === "/map") return el("layout").classList.toggle("map-hidden");
  if (!currentProjectId) return alert("Create or select a project first (/new).");

  const target = el("chatTarget").value;
  setBusy(true, target === "both" ? "Claude + Gemini working in parallel..." : `${target} thinking...`);
  try {
    const r = await api(`/api/projects/${currentProjectId}/chat`, {
      method: "POST",
      body: JSON.stringify({ text: txt, target }),
    });
    currentState = r.state;
    renderState();
  } catch (e) {
    alert(e.message);
  } finally {
    setBusy(false);
  }
};

// 1-key F shortcut for Fix Loop when not typing in an input
document.addEventListener("keydown", (ev) => {
  const tag = (ev.target && ev.target.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (ev.key.toLowerCase() === "f" && !el("btnFix").disabled) {
    ev.preventDefault();
    triggerFix();
  }
});

loadProjects();
