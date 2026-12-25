let currentProjectId = null;
let currentState = null;
let busy = false;
let activeRoundPollTimer = null;

const el = (id) => document.getElementById(id);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

function isNarrowLayout() {
  return window.innerWidth <= 1079;
}

function closeDrawers() {
  el("layout").classList.remove("map-drawer-open", "projects-drawer-open");
  el("drawerBackdrop").classList.remove("open");
}

function toggleMapPanel() {
  if (isNarrowLayout()) {
    const layout = el("layout");
    const open = !layout.classList.contains("map-drawer-open");
    closeDrawers();
    if (open) {
      layout.classList.add("map-drawer-open");
      el("drawerBackdrop").classList.add("open");
    }
  } else {
    el("layout").classList.toggle("map-hidden");
  }
}

function toggleProjectsDrawer() {
  const layout = el("layout");
  const open = !layout.classList.contains("projects-drawer-open");
  closeDrawers();
  if (open) {
    layout.classList.add("projects-drawer-open");
    el("drawerBackdrop").classList.add("open");
  }
}

function showRoundNotice(message) {
  const box = el("roundNotice");
  if (!message) {
    box.style.display = "none";
    box.textContent = "";
    return;
  }
  box.style.display = "block";
  box.textContent = message;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data && data.detail) msg = data.detail;
    } catch {
      const txt = await res.text();
      if (txt) msg = txt;
    }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function setBusy(flag, label = "") {
  busy = flag;
  el("btnPlan").disabled = flag || !currentProjectId;
  el("btnFix").disabled = flag || !currentProjectId;
  el("btnSend").disabled = flag;
  el("activeWorkerText").textContent = flag ? label || "Working..." : "Idle";
}

function stopActiveRoundPoll() {
  if (activeRoundPollTimer) {
    clearInterval(activeRoundPollTimer);
    activeRoundPollTimer = null;
  }
}

function syncActiveRoundBanner(activeRound) {
  stopActiveRoundPoll();
  if (!activeRound) {
    if (!busy) showRoundNotice("");
    return;
  }
  const who = (activeRound.waiting_on || []).join(", ") || activeRound.action || "AI";
  showRoundNotice(`A ${activeRound.action} round is still running for this project (waiting on: ${who}). Answers will appear automatically when it finishes.`);
  el("btnSend").disabled = true;
  el("btnPlan").disabled = true;
  el("btnFix").disabled = true;
  activeRoundPollTimer = setInterval(async () => {
    if (!currentProjectId || busy) return;
    try {
      const st = await api(`/api/projects/${currentProjectId}`);
      currentState = st;
      renderState();
      if (!st.active_round) {
        stopActiveRoundPoll();
        showRoundNotice("");
        loadUsage();
      }
    } catch {
      stopActiveRoundPoll();
    }
  }, 1500);
}

async function loadHealth() {
  try {
    const h = await api("/api/health");
    const badge = el("gptModeBadge");
    if (h.gpt_mode === "codex") {
      badge.textContent = "GPT: CODEX";
      badge.className = "badge live";
    } else {
      badge.textContent = "GPT: FAKE";
      badge.className = "badge fake";
    }
  } catch {
    // ignore
  }
}

function fmtTok(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function renderUsagePanel(data) {
  const panel = el("usagePanel");
  const providers = (data && data.providers) || {};
  const order = [
    ["claude", "Claude"],
    ["gemini", "Gemini"],
    ["gpt", "GPT"],
  ];

  const html = order
    .map(([key, title]) => {
      const p = providers[key] || {};
      const wins = Array.isArray(p.windows) ? p.windows : [];
      const asOf = p.as_of_local ? `<span class="hint">as of ${escapeHtml(p.as_of_local)}</span>` : "";

      let limitsHtml = "";
      if (!wins.length) {
        limitsHtml = `<div class="stat-row"><span>Limit left</span><span>not available</span></div>`;
      } else {
        limitsHtml = wins
          .map((w) => {
            const reset = w.reset_at_local ? ` · resets ${escapeHtml(w.reset_at_local)}` : "";
            return `<div class="stat-row"><span>${escapeHtml(w.label)}</span><span>${escapeHtml(w.display)}${reset}</span></div>`;
          })
          .join("");
      }

      const today = p.today || {};
      const turns = today.turns || 0;
      const fakeTurns = today.fake_turns || 0;
      let tokStr = "tokens not reported";
      if (today.tokens_reported) {
        tokStr = `${fmtTok(today.input_tokens || 0)} in · ${fmtTok(today.cache_read_tokens || 0)} cache · ${fmtTok(today.output_tokens || 0)} out`;
      }
      const fakeExtra = fakeTurns > 0 ? ` (+${fakeTurns} fake)` : "";
      const todayHtml = `<div class="stat-row"><span>Today</span><span>${turns}t${escapeHtml(fakeExtra)} · ${escapeHtml(tokStr)}</span></div>`;
      const noteHtml = p.note ? `<div class="usage-note">${escapeHtml(p.note)}</div>` : "";

      return `<div class="usage-card">
        <div class="usage-name"><span>${escapeHtml(title)}</span>${asOf}</div>
        ${limitsHtml}
        ${todayHtml}
        ${noteHtml}
      </div>`;
    })
    .join("");

  panel.innerHTML = html || "not available";
}

async function loadUsage() {
  const btn = el("btnRefreshUsage");
  if (btn) btn.disabled = true;
  try {
    const data = await api("/api/usage");
    renderUsagePanel(data);
  } catch {
    el("usagePanel").textContent = "Usage: not available";
  } finally {
    if (btn) btn.disabled = false;
  }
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
    const gateTag = p.last_gate ? ` · ${p.last_gate.verdict}` : "";
    div.innerHTML = `<div class="proj-name">${escapeHtml(p.name)}</div>
      <div class="proj-meta">${escapeHtml(p.stage)}${p.last_review_score != null ? ` · ${p.last_review_score}/10` : ""}${escapeHtml(gateTag)}</div>`;
    div.onclick = () => {
      selectProject(p.id);
      closeDrawers();
    };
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

function createMessageElement(m) {
  const div = document.createElement("div");
  const kindClass = ["error", "speaker_summary", "speaker_error", "gate_verdict"].includes(m.kind) ? m.kind : "";
  div.className = `msg ${m.sender} ${kindClass}`.trim();
  const isFake = (m.model || "").toUpperCase() === "FAKE GPT" || (m.content || "").includes("[FAKE GPT]");
  const meta = `${m.sender.toUpperCase()}${m.kind !== "chat" ? " · " + m.kind : ""}${m.model && !isFake ? " · " + m.model : ""}`;
  const fakeBadge = isFake ? `<span class="badge fake">FAKE GPT</span>` : "";
  const speakerBadge = m.kind === "speaker_summary" ? `<span class="badge live">SPEAKER SUMMARY</span>` : "";
  div.innerHTML = `<div class="msg-head"><span class="msg-badges"><span>${escapeHtml(meta)}</span>${fakeBadge}${speakerBadge}</span><span>#${m.id}</span></div><div>${escapeHtml(m.content)}</div>`;
  return div;
}

function createThinkingElement(id, agent, labelText) {
  const div = document.createElement("div");
  div.id = id;
  div.className = `msg ${agent} thinking`;
  div.innerHTML = `<div class="msg-head"><span>${escapeHtml(agent.toUpperCase())}</span><span>working…</span></div><div>${escapeHtml(labelText)}</div>`;
  return div;
}

function renderGateBanner(gate) {
  const box = el("gateBanner");
  if (!gate || !gate.reviews || !gate.reviews.length) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "block";
  box.className = "gate-banner " + (gate.passed ? "passed" : "failed");
  const badgeClass = gate.passed ? "badge live" : "badge danger";

  const cols = gate.reviews
    .map((r) => {
      const fakePill = r.is_fake ? ` <span class="badge fake">FAKE GPT</span>` : "";
      const scoreText = r.score != null ? ` · ${r.score}/10` : "";
      const vClass = r.counts_for_gate ? "live" : "danger";
      return `<div class="gate-col">
        <div class="gate-col-head">
          <span>${escapeHtml(r.agent.toUpperCase())}${fakePill}${escapeHtml(scoreText)}</span>
          <span class="badge ${vClass}">${escapeHtml(r.verdict)}</span>
        </div>
        <div>${escapeHtml(r.reason || r.text || "")}</div>
      </div>`;
    })
    .join("");

  box.innerHTML = `
    <div class="gate-head">
      <div>
        <strong>2-of-2 Merge Gate:</strong>
        <span class="${badgeClass}">${escapeHtml(gate.verdict)}</span>
      </div>
      <span class="hint">${escapeHtml(gate.summary)}</span>
    </div>
    <div class="gate-grid">${cols}</div>
  `;
}

function renderState() {
  if (!currentState) return;
  const { project, messages, missing_cards, approvals, stats, active_round } = currentState;

  el("projTitle").textContent = project.name;
  el("projFolder").textContent = project.folder;
  const badge = el("stageBadge");
  badge.textContent = project.stage;
  badge.className = "badge " + (project.stage === "awaiting_approval" ? "warn" : "live");

  const locked = busy || Boolean(active_round);
  el("btnPlan").disabled = locked;
  el("btnFix").disabled = locked || !["reviewed", "building", "fixing"].includes(project.stage);
  el("btnSend").disabled = locked;

  syncActiveRoundBanner(active_round);

  // Roles + Speaker bar
  el("rolesBar").style.display = "flex";
  const roles = project.roles || {};
  el("rolePlanner").value = roles.planner || "claude";
  el("roleBuilder").value = roles.builder || "gemini";
  el("roleChecker1").value = roles.checker_1 || "claude";
  el("roleChecker2").value = roles.checker_2 || "gpt";
  el("roleSpeaker").value = project.speaker || "gemini";

  const warnBox = el("roleWarningBox");
  const warnings = project.role_warnings || [];
  if (warnings.length) {
    warnBox.style.display = "inline-block";
    warnBox.textContent = "⚠ " + warnings.join(" · ");
  } else {
    warnBox.style.display = "none";
    warnBox.textContent = "";
  }

  // Side-by-side 2-of-2 gate banner
  renderGateBanner(project.last_gate);

  // Feed
  const feed = el("feed");
  feed.innerHTML = "";
  for (const m of messages) {
    feed.appendChild(createMessageElement(m));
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

async function saveRoles() {
  if (!currentProjectId) return;
  try {
    const r = await api(`/api/projects/${currentProjectId}/settings`, {
      method: "PATCH",
      body: JSON.stringify({
        planner: el("rolePlanner").value,
        builder: el("roleBuilder").value,
        checker_1: el("roleChecker1").value,
        checker_2: el("roleChecker2").value,
        speaker: el("roleSpeaker").value,
      }),
    });
    currentState = r.state;
    renderState();
  } catch (e) {
    showRoundNotice(e.message);
  }
}

async function decideApproval(approvalId, decision) {
  setBusy(true, decision === "approved" ? "Building → 2-of-2 checking..." : "Rejecting...");
  showRoundNotice("");
  try {
    const r = await api(`/api/projects/${currentProjectId}/approve/${approvalId}?decision=${decision}`, { method: "POST" });
    currentState = r.state;
    renderState();
    await loadProjects();
    loadUsage();
  } catch (e) {
    showRoundNotice(e.message);
  } finally {
    setBusy(false);
  }
}

async function triggerPlan() {
  if (!currentProjectId || busy) return;
  setBusy(true, "Planning → checking...");
  showRoundNotice("");
  try {
    const r = await api(`/api/projects/${currentProjectId}/plan`, { method: "POST" });
    currentState = r.state;
    renderState();
    await loadProjects();
    loadUsage();
  } catch (e) {
    showRoundNotice(e.message);
  } finally {
    setBusy(false);
  }
}

async function triggerFix() {
  if (!currentProjectId || busy) return;
  setBusy(true, "Fix Loop (F): sending all reviews to builder → re-checking...");
  showRoundNotice("");
  try {
    const r = await api(`/api/projects/${currentProjectId}/fix`, { method: "POST" });
    currentState = r.state;
    renderState();
    await loadProjects();
    loadUsage();
  } catch (e) {
    showRoundNotice(e.message);
  } finally {
    setBusy(false);
  }
}

async function sendLiveChat(txt, target) {
  const feed = el("feed");
  setBusy(true, target === "all" ? "Asking Claude, Gemini & GPT + Speaker summary..." : `${target} thinking...`);
  showRoundNotice("");

  try {
    const res = await fetch(`/api/projects/${currentProjectId}/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: txt, target }),
    });

    if (res.status === 409) {
      let detail = "A round is already running for this project. Wait for it to finish before sending again.";
      try {
        const errBody = await res.json();
        if (errBody && errBody.detail) detail = errBody.detail;
      } catch {
        // keep default message
      }
      showRoundNotice(detail);
      return;
    }

    if (!res.ok || !res.body) {
      const errTxt = await res.text();
      showRoundNotice(errTxt || `HTTP ${res.status}`);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const handleEvent = (ev) => {
      if (ev.type === "user_message" && ev.message) {
        feed.appendChild(createMessageElement(ev.message));
        feed.scrollTop = feed.scrollHeight;
      } else if (ev.type === "thinking" && Array.isArray(ev.agents)) {
        for (const ag of ev.agents) {
          const pretty = ag === "gpt" ? "GPT" : ag.charAt(0).toUpperCase() + ag.slice(1);
          feed.appendChild(createThinkingElement(`think-${ag}`, ag, `${pretty} is thinking...`));
        }
        feed.scrollTop = feed.scrollHeight;
      } else if (ev.type === "agent_reply") {
        const placeholder = el(`think-${ev.agent}`);
        const msgEl = ev.message ? createMessageElement(ev.message) : null;
        if (placeholder && msgEl) {
          placeholder.replaceWith(msgEl);
        } else if (placeholder) {
          placeholder.remove();
        } else if (msgEl) {
          feed.appendChild(msgEl);
        }
        feed.scrollTop = feed.scrollHeight;
      } else if (ev.type === "notice" && ev.message) {
        feed.appendChild(createMessageElement(ev.message));
        feed.scrollTop = feed.scrollHeight;
      } else if (ev.type === "thinking_speaker") {
        const sp = ev.speaker || "gemini";
        const pretty = sp === "gpt" ? "GPT" : sp.charAt(0).toUpperCase() + sp.slice(1);
        feed.appendChild(createThinkingElement("think-speaker", sp, `${pretty} (Speaker) is writing the summary...`));
        feed.scrollTop = feed.scrollHeight;
      } else if (ev.type === "speaker_summary") {
        const placeholder = el("think-speaker");
        const msgEl = ev.message ? createMessageElement(ev.message) : null;
        if (placeholder && msgEl) {
          placeholder.replaceWith(msgEl);
        } else if (placeholder) {
          placeholder.remove();
        } else if (msgEl) {
          feed.appendChild(msgEl);
        }
        feed.scrollTop = feed.scrollHeight;
      } else if (ev.type === "done" && ev.state) {
        currentState = ev.state;
        renderState();
        loadUsage();
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        try {
          handleEvent(JSON.parse(line));
        } catch {
          // ignore malformed partial line
        }
      }
    }
    if (buffer.trim()) {
      try {
        handleEvent(JSON.parse(buffer.trim()));
      } catch {
        // ignore
      }
    }
  } catch (e) {
    showRoundNotice(e.message || "Chat stream interrupted. Any in-progress round will finish and save automatically.");
  } finally {
    setBusy(false);
    if (currentState) renderState();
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
el("btnMap").onclick = toggleMapPanel;
el("btnProjects").onclick = toggleProjectsDrawer;
el("btnCloseMap").onclick = closeDrawers;
el("btnCloseProjects").onclick = closeDrawers;
el("drawerBackdrop").onclick = closeDrawers;
el("btnRefreshUsage").onclick = loadUsage;
el("btnPlan").onclick = triggerPlan;
el("btnFix").onclick = triggerFix;

window.addEventListener("resize", () => {
  if (!isNarrowLayout()) closeDrawers();
});

for (const id of ["rolePlanner", "roleBuilder", "roleChecker1", "roleChecker2", "roleSpeaker"]) {
  el(id).onchange = saveRoles;
}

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
  if (txt === "/new") {
    el("chatInput").value = "";
    return el("newModal").showModal();
  }
  if (txt === "/map") {
    el("chatInput").value = "";
    return toggleMapPanel();
  }
  if (!currentProjectId) return showRoundNotice("Create or select a project first (/new).");
  if (busy || (currentState && currentState.active_round)) {
    return showRoundNotice("A round is already running for this project. Wait for it to finish before sending again.");
  }

  el("chatInput").value = "";
  const target = el("chatTarget").value;
  await sendLiveChat(txt, target);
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

loadHealth();
loadUsage();
loadProjects();
