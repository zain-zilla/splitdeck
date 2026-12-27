// Share files: the + button, drag and paste. Files wait as cards above the message box until I press Send.
const shareFiles = (() => {
  "use strict";
  const MAX = 5, BIG = 20 * 1024 * 1024, SIDE = 2000;
  const CAN_READ = { claude: ["picture", "pdf", "text"], gpt: ["picture", "text"], gemini: ["text"] };   // same list as the server
  const WORDS = { picture: "pictures", pdf: "PDFs", text: "text files" };
  const waiting = new Map();                                                    // project -> files not sent yet
  const list = () => waiting.get(currentProjectId) || waiting.set(currentProjectId, []).get(currentProjectId);
  const url = (project, id) => "/api/projects/" + project + "/shared/" + id;
  const key = () => ({ "X-SplitDeck-Code-Token": document.querySelector('meta[name="splitdeck-code-token"]')?.content || "" });
  const size = n => n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  const make = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };

  const row = el("shareRow"), pick = el("sharePick");
  const usable = () => currentProjectId && el("chatForm").checkVisibility() && !document.querySelector("dialog[open]");

  // Smaller picture: less usage, and a photo loses the place where it was taken.
  async function smaller(file) {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return file;
    try {
      const pic = await createImageBitmap(file, { imageOrientation: "from-image" });
      const scale = Math.min(1, SIDE / Math.max(pic.width, pic.height));
      if (scale === 1 && file.type !== "image/jpeg" && file.size < 4e6) return file;
      const canvas = make("canvas", { width: Math.max(1, Math.round(pic.width * scale)), height: Math.max(1, Math.round(pic.height * scale)) });
      canvas.getContext("2d").drawImage(pic, 0, 0, canvas.width, canvas.height);
      const blob = (type, quality) => new Promise(done => canvas.toBlob(done, type, quality));
      let out = file.type === "image/jpeg" ? null : await blob("image/png");
      if (!out || out.size > 4e6) out = await blob("image/jpeg", .88);
      return out || file;
    } catch { return file; }
  }

  async function add(files) {
    if (!files.length) return;
    if (!currentProjectId) return showRoundNotice("Create or select a project first (/new).");
    const project = currentProjectId, mine = list();
    showRoundNotice("");
    setWeb(false);                                                              // never my files and the web together
    el("chkUseTools").checked = el("comicMoreUseTools").checked = el("toolsMaster").checked = false;
    for (const file of files) {
      if (mine.length >= MAX) { showRoundNotice("5 files at most in one message."); break; }
      if (file.size > BIG) { showRoundNotice(file.name + " is too big (20 MB at most)."); continue; }
      const now = new Date(), pasted = /^image\.\w+$/.test(file.name);
      const item = { name: pasted ? "Screenshot " + now.getHours() + "-" + String(now.getMinutes()).padStart(2, "0") + ".png" : file.name,
        size: file.size, kind: "", id: "", stop: new AbortController() };
      mine.push(item);
      paint();
      item.done = (async () => {
        try {
          const res = await fetch("/api/projects/" + project + "/shared", { method: "POST", body: await smaller(file), signal: item.stop.signal,
            headers: { ...key(), "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(item.name) } });
          const answer = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(typeof answer.detail === "string" ? answer.detail : "This file could not be added.");
          Object.assign(item, answer);
          if (item.gone) drop(project, item);
        } catch (err) {
          const at = mine.indexOf(item);
          if (at >= 0) mine.splice(at, 1);
          if (!item.gone && project === currentProjectId) showRoundNotice(item.name + ": " + (err instanceof TypeError ? "SplitDeck does not answer." : err.message));
        }
        paint();
      })();
    }
  }

  const drop = (project, item) => { fetch(url(project, item.id), { method: "DELETE", headers: key() }).catch(() => {}); };

  function remove(item) {
    const mine = list(), at = mine.indexOf(item);
    if (at < 0) return;
    mine.splice(at, 1);
    item.gone = true;
    if (item.id) drop(currentProjectId, item); else item.stop.abort();
    paint();
    el("chatInput").focus();
  }

  // "" when everything is fine, otherwise one plain line
  function problem(target = currentChatTarget()) {
    const mine = list();
    if (!mine.length) return "";
    if (mine.some(f => !f.id)) return "One moment, the file is still being copied.";
    if (webOn() || el("chkUseTools").checked) return "A message with a file has no web search and no project files. Turn them off, or remove the file.";
    const ais = target === "all" ? seats : seats.includes(target) ? [target] : [];
    for (const kind of new Set(mine.map(f => f.kind))) {
      const cannot = ais.filter(a => !CAN_READ[a].includes(kind)).map(a => AGENT_META[a].name);
      if (cannot.length) return cannot.join(" and ") + " cannot read " + WORDS[kind] + " here. Ask " +
        seats.filter(a => CAN_READ[a].includes(kind)).map(a => AGENT_META[a].name).join(" or ") + ".";
    }
    return "";
  }

  let painted = "";
  function paint() {
    const mine = currentProjectId ? list() : [];
    const says = mine.some(f => !f.id) ? "" : problem();
    const state = JSON.stringify([currentProjectId, says, currentChatTarget(), mine.map(f => [f.id, f.name, f.size])]);
    if (state === painted) return;
    painted = state;
    row.hidden = !mine.length;
    row.replaceChildren(make("div", { className: "share-cards" }, ...mine.map(item => {
      const card = make("div", { className: "share-card" });
      if (item.kind === "picture") card.append(make("img", { src: url(currentProjectId, item.id), alt: "" }));
      else card.append(make("span", { className: "share-kind", ariaHidden: "true" }, item.id ? item.kind === "pdf" ? "PDF" : "TXT" : "..."));
      card.append(make("span", { className: "share-name" }, make("b", { title: item.name }, item.name), make("small", {}, item.id ? size(item.size) : "Copying...")),
        make("button", { type: "button", ariaLabel: "Remove " + item.name, onclick: () => remove(item) }, "×"));
      return card;
    })));
    if (mine.length) {
      const target = currentChatTarget(), who = target === "all" ? "All three" : seats.includes(target) && AGENT_META[target].name;
      row.append(make("p", { className: says ? "share-says bad" : "share-says", role: "status" },
        says || (who ? (target === "all" ? "" : "Only ") + who + " will see " + (mine.length > 1 ? "them" : "it") + ". No web search in this question." : "Saved with your note.")));
    }
  }

  // sendLiveChat takes the files. If the question never starts, they come back.
  function take(project) {
    const mine = waiting.get(project) || [];
    const ready = mine.filter(f => f.id);
    waiting.set(project, mine.filter(f => !f.id));
    paint();
    return ready;
  }
  function giveBack(project, files) {
    if (files.length) waiting.set(project, [...files, ...(waiting.get(project) || [])].slice(0, MAX));
    paint();
  }

  const big = make("dialog", { id: "shareBig", ariaLabel: "Picture" });
  big.append(make("img", { alt: "" }), make("button", { type: "button", onclick: () => big.close() }, "Close"));
  big.addEventListener("click", e => { if (e.target === big) big.close(); });
  document.body.append(big);

  function open(project, file) {
    if (file.kind !== "picture") return window.open(url(project, file.id), "_blank", "noopener");
    Object.assign(big.querySelector("img"), { src: url(project, file.id), alt: file.name });
    big.showModal();
  }

  // Under my message in the chat
  function shown(message) {
    const box = make("div", { className: "shared-files" });
    for (const file of message.files || []) {
      const button = make("button", { type: "button", title: file.name, ariaLabel: "Open " + file.name, onclick: () => open(message.project_id, file) });
      if (file.kind === "picture") button.append(make("img", { src: url(message.project_id, file.id), alt: file.name, loading: "lazy" }));
      else button.append(make("span", { className: "share-kind" }, file.kind === "pdf" ? "PDF" : "TXT"), make("span", {}, file.name));
      box.append(button);
    }
    return box;
  }

  el("btnAttach").onclick = () => currentProjectId ? pick.click() : showRoundNotice("Create or select a project first (/new).");
  pick.onchange = () => { add([...pick.files]); pick.value = ""; };

  document.addEventListener("paste", e => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length || e.clipboardData.getData("text/plain") || !usable()) return;      // text stays text
    if (e.target.closest?.("input, textarea") && e.target !== el("chatInput")) return;
    e.preventDefault();
    add(files);
  });

  const zone = make("div", { id: "shareDrop", hidden: true }, make("b", {}, "Drop it here"));
  document.body.append(zone);
  const dragged = e => [...(e.dataTransfer?.types || [])].includes("Files");
  let hide = 0;
  window.addEventListener("dragover", e => {
    if (!dragged(e)) return;
    e.preventDefault();                                                        // without this the page would open the file
    e.dataTransfer.dropEffect = usable() ? "copy" : "none";
    zone.hidden = !usable();
    clearTimeout(hide);
    hide = setTimeout(() => { zone.hidden = true; }, 250);
  });
  window.addEventListener("drop", e => {
    if (!dragged(e)) return;
    e.preventDefault();
    zone.hidden = true;
    if (usable()) add([...e.dataTransfer.files]);
  });

  setInterval(paint, 400);                                                     // other project or AI: the cards follow
  return { add, take, giveBack, problem, shown, list, smaller };
})();
