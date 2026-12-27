// Cards are server records. Saving a draft and starting it are separate actions.
window.SplitDeckPass = (() => {
  const name = a => AGENT_META[a]?.name || a;
  const node = (tag, text = "") => Object.assign(document.createElement(tag), {textContent:text});
  const edits = new Map(), busy = new Set();
  const root = pid => "/api/projects/" + pid + "/";
  let project, cards = [], extra;

  function sync(state) {
    if (!state || state.project.id !== currentProjectId) return;
    if (project !== currentProjectId) {
      project = currentProjectId;
      edits.clear();
      extra?.remove();
    }
    cards = state.job_cards || [];
    for (const agent of seats) {
      const lane = el("lane-" + agent);
      if (!lane) continue;
      const waiting = cards.find(c => c.status === "waiting" && c.receiver === agent);
      const queue = lane.querySelector(".pass-queue");
      if (queue && queue.dataset.id !== String(waiting?.id)) queue.remove();
      if (waiting && !queue?.isConnected) {
        const line = node("div");
        line.className = "pass-slot pass-queue";
        line.dataset.id = waiting.id;
        line.append(node("span", "Waiting · " + waiting.title),
          button("Take back", b => act("cards/" + waiting.id + "/dismiss", b)));
        lane.querySelector("header").after(line);
      }
    }
    document.querySelectorAll(".pass-slot[data-mid]").forEach(draw);
    if (extra && !extra.querySelector(".pass-card")) extra.remove();
  }

  async function save(pid, card) {
    const draft = edits.get(card.id);
    if (!draft) return;
    await api(root(pid) + "cards/" + card.id, {method:"PATCH", body:JSON.stringify(draft)});
    if (edits.get(card.id) === draft) edits.delete(card.id);
  }

  async function act(path, button, edited = []) {
    const pid = currentProjectId, view = selection;
    if (!pid || busy.has(path) || document.body.matches(".code-room-mode,.live-mode")) return;
    busy.add(path);
    button.disabled = true;
    try {
      for (const card of edited) await save(pid, card);
      if (view !== selection) return;
      await api(root(pid) + path, {method:"POST"});
      if (view !== selection) return;
      const state = await api(root(pid).slice(0,-1));
      if (view !== selection || !currentState) return;
      latestSnapshot++;
      if (state.messages.length !== currentState.messages.length) {
        currentState = state;
        renderState();
      } else {
        currentState.job_cards = state.job_cards;
        sync(state);
      }
      window.SplitDeckRelay.refresh();
      return true;
    } catch (e) {
      if (view === selection) {
        const msg = node("span", e.status === 422 ? "Check the job text and title." : e.message);
        msg.setAttribute("role", "alert");
        button.parentElement?.querySelector("[role=alert]")?.remove();
        button.after(msg);
      }
    } finally {
      busy.delete(path);
      button.disabled = false;
    }
  }

  async function prepare(mid, path, button) {
    if (!await act(path, button)) return;
    let slot = [...document.querySelectorAll('.pass-slot[data-mid="' + mid + '"]')].find(s => s.offsetWidth);
    if (!slot) {
      extra?.remove();
      extra = node("div");
      extra.className = "pass-extra";
      el("chatForm").before(extra);
      slot = attach(extra, {id:mid, sender:currentState.messages.find(m => m.id === mid)?.sender});
    }
    const text = slot?.querySelector(".pass-card:last-of-type textarea");
    if (text) {
      text.focus();
      text.setSelectionRange(0, 0);
      text.scrollTop = 0;
    }
  }

  function button(label, click) {
    const b = node("button", label);
    b.type = "button";
    b.onclick = () => click(b);
    return b;
  }

  function attach(parent, msg, head) {
    if (!msg?.id || !seats.includes(msg.sender) || msg.kind === "error") return;
    const slot = node("div");
    slot.className = "pass-slot";
    slot.dataset.mid = msg.id;
    if (head) {
      // Comic pages are full. The words would cost a row in every bubble, so here it is one arrow.
      slot.dataset.quiet = "1";
      const give = button("\u2794", b => prepare(msg.id, "cards/draft/" + msg.id, b));
      give.className = "comic-btn dark-pill pass-arrow";
      give.title = "Give to another AI";
      give.setAttribute("aria-label", give.title);
      give.addEventListener("click", e => e.stopPropagation());
      give.addEventListener("keydown", e => e.stopPropagation());
      head.append(give);
    }
    slot.onclick = e => e.stopPropagation();
    slot.onkeydown = e => e.stopPropagation();
    parent.append(slot);
    draw(slot);
    return slot;
  }

  function choice(label, values, value) {
    const select = node("select");
    select.setAttribute("aria-label",label);
    for (const v of values) select.add(new Option(seats.includes(v) ? "For " + name(v) : v[0].toUpperCase()+v.slice(1)+" strength",v));
    select.value = value;
    return select;
  }

  function editor(card) {
    const box = node("section");
    box.className = "pass-card";
    box.dataset.card = card.id;
    const saved = edits.get(card.id) || {...card, to:card.receiver};
    const to = choice("Give to", seats.filter(a => card.batch || a !== card.source), saved.to);
    const strength = choice("Strength", ["low","medium","high"], saved.strength);
    const title = node("input");
    title.setAttribute("aria-label","Job title");
    title.maxLength = 100;
    title.value = saved.title;
    const text = node("textarea");
    text.setAttribute("aria-label","Job text");
    text.maxLength = 8000;
    text.rows = 3;
    text.value = saved.text;
    const path = "cards/" + card.id;
    const send = button("", b => {
      comicView?.keepPage();
      act(path + "/start", b, [card]);
    });
    const update = () => {
      send.textContent = "Give to " + name(to.value);
      box.style.setProperty("--receiver", AGENT_META[to.value].color);
    };
    update();
    box.oninput = () => {
      delete box.dataset.unsaved;
      edits.set(card.id, {to:to.value, strength:strength.value, title:title.value, text:text.value});
      update();
    };
    box.onchange = () => save(currentProjectId, card).catch(() => {
      box.dataset.unsaved = "true";
    });
    box.append(to, strength, title, text, send, button("Not now", b => {
      edits.delete(card.id);
      act(path + "/dismiss", b);
    }));
    // Only a card I opened myself can still become three jobs.
    if (card.kind === "manual") box.append(button("Split into three", async b => {
      edits.delete(card.id);
      if (await act(path + "/dismiss", b)) prepare(card.message, "cards/draft/" + card.message + "?split=true", b);
    }));
    return box;
  }

  function draw(slot) {
    const mid = Number(slot.dataset.mid);
    const here = cards.filter(c => c.message === mid || c.result === mid && c.status === "done");
    const signature = JSON.stringify(here);
    if (slot.dataset.signature === signature) return;
    if (slot.contains(document.activeElement) && slot.querySelector(".pass-card") &&
        here.some(c => c.status === "open" && c.id === Number(document.activeElement.closest(".pass-card")?.dataset.card))) return;
    slot.dataset.signature = signature;
    slot.replaceChildren();
    for (const c of here) {
      const path = "cards/" + c.id;
      if (c.status === "open") {
        slot.append(editor(c));
        const group = c.batch && here.filter(d => d.batch === c.batch);
        if (group?.length > 1 && group.at(-1) === c && group.every(d => d.status === "open")) {
          const all = button(group.length === 3 ? "Start all three" : "Start both", b => {
            comicView?.keepPage();
            act(path + "/start?batch=true", b, group);
          });
          all.className = "pass-all";
          slot.append(all);
        }
      } else if (c.status === "waiting") {
        slot.append(node("span", "Waiting for " + name(c.receiver)), button("Take back", b => act(path + "/dismiss",b)));
      } else if (c.status === "running") {
        slot.append(node("span", name(c.receiver) + " is working"));
      } else if (c.status === "done" && c.source !== c.receiver) {
        slot.append(button("Send result back to " + name(c.source), b => prepare(c.result, path + "/return", b)));
      } else if (c.status === "failed" || c.status === "stopped") {
        slot.append(node("span", c.error || "Job stopped"));
      }
    }
    if (!slot.dataset.quiet && !here.some(c => c.status === "open")) {
      slot.append(button("Give to …", b => prepare(mid, "cards/draft/" + mid, b)));
    }
  }
  return {sync, attach, prepare};
})();
