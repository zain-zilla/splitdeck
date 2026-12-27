// Sources: a dark wall of pictures I like, a list of things to learn from, and one box that saves anything.
// Everything lives as notes in "04 Sources" in the vault. A question about a source has no web and no project files.
const sourcesView = (() => {
  "use strict";
  const SHELVES = { inspiration: "Inspiration", learn: "Learn" };
  const KINDS = { "": "All", video: "Videos", article: "Articles", repo: "Repos" };
  const WHY = "Why is this good? Tell me in plain words what makes it look finished: layout, colours, type and movement. " +
    "Then give me one thing I can try in my own project. I want to learn the technique, not copy the work. " +
    "Say what you cannot see: a still picture shows no movement, and without a picture you only have my note.";
  const MAIN = "Give me the main points in plain words, and one thing I can use in my own work.";
  const HUES = ["#ff759c", "#b58cff", "#8fb6ff", "#ff9142", "#5fdca2"];

  const make = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(c => c != null));
    return node;
  };
  const button = (label, click, className = "") => make("button", { type: "button", className, onclick: click }, label);
  const key = () => ({ "X-SplitDeck-Code-Token": document.querySelector('meta[name="splitdeck-code-token"]')?.content || "" });
  const still = () => calmPref || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const file = (which, item) => "/api/sources/" + which + "?id=" + encodeURIComponent(item.id) + (which === "picture" ? "&v=" + item.picture : "");
  const host = link => { try { return new URL(link).hostname.replace(/^www\./, ""); } catch { return ""; } };
  const day = iso => new Date(iso + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

  let shelf = readStorage("splitdeck.sources.shelf", "inspiration") === "learn" ? "learn" : "inspiration";
  let kind = "", all = [], hits = null, open = null, asked = 0, ai = "claude", timer = 0;
  const tiles = new Map();

  const view = make("dialog", { id: "sourcesView", ariaLabel: "Sources" });
  const tabs = make("div", { className: "src-tabs", role: "group", ariaLabel: "Shelf" });
  const find = make("input", { type: "search", id: "sourcesFind", ariaLabel: "Search the sources", autocomplete: "off", maxLength: 200 });
  const box = make("textarea", { id: "sourcesBox", rows: 2, ariaLabel: "Paste or drop a source", placeholder: "Paste or drop anything here: text, link, screenshot, PDF" });
  const save = button("Save", () => addText(box.value), "src-main");
  const pick = make("input", { type: "file", multiple: true, hidden: true, accept: "image/png,image/jpeg,image/gif,image/webp,.pdf,.txt,.md,.csv,.json,.html,.css,.js,.py" });
  const says = make("p", { id: "sourcesSays", role: "status" });
  const chips = make("div", { className: "src-chips", role: "group", ariaLabel: "Filter" });
  const wall = make("div", { id: "sourcesWall" });
  const list = make("div", { id: "sourcesList" });
  const side = make("section", { id: "sourcesOne", hidden: true });
  side.setAttribute("aria-label", "This source");
  const scroll = make("div", { className: "src-scroll" },
    make("div", { className: "src-box" }, box, make("div", { className: "src-box-buttons" }, save, button("Choose file", () => pick.click()), pick)), says, chips, wall, list);
  view.append(make("header", {}, make("h2", {}, "Sources"), tabs, find, button("Close", () => view.close(), "src-close")),
    make("div", { className: "src-body" }, scroll, side));
  document.body.append(view);

  for (const [name, label] of Object.entries(SHELVES)) {
    const tab = button(label, () => { shelf = name; kind = find.value = ""; hits = null; asked++; quiet(); tell(""); writeStorage("splitdeck.sources.shelf", name); closeOne(); draw(); });
    tab.dataset.shelf = name;
    tabs.append(tab);
  }

  async function call(path, options = {}) {
    let res;
    try { res = await fetch(path, { cache: "no-store", ...options, headers: { ...key(), ...options.headers } }); }
    catch { throw new Error("SplitDeck does not answer. Is it still running?"); }
    const answer = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof answer.detail === "string" ? answer.detail : "That did not work.");
    return answer;
  }
  const send = (method, path, body) => call(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const tell = (text, ...more) => says.replaceChildren(text, ...more);
  const wrong = err => { tell(err.message); says.classList.add("bad"); };
  const quiet = () => { says.classList.remove("bad"); };

  // Loading and searching

  async function load() {
    const answer = await call("/api/sources");
    all = answer.items;
    if (!answer.ready) wrong(new Error("I cannot find the folder " + answer.folder + "."));
    else if (answer.hidden) tell(answer.hidden + (answer.hidden === 1 ? " note is" : " notes are") + " not shown, because something in there looks like a key or password.");
    await search();
  }
  async function search() {
    const words = find.value.trim(), turn = ++asked;
    if (!words) hits = null;
    else {
      const answer = await call("/api/sources?q=" + encodeURIComponent(words));
      if (turn !== asked) return;                                             // I typed on in the meantime
      hits = answer.items.map(i => i.id);
    }
    draw();
  }
  find.oninput = () => { clearTimeout(timer); timer = setTimeout(() => search().catch(wrong), 140); };

  // The two shelves

  function draw() {
    for (const tab of tabs.children) tab.setAttribute("aria-pressed", String(tab.dataset.shelf === shelf));
    find.placeholder = shelf === "learn" ? "Search" : "Type a word, like dark";
    wall.hidden = shelf !== "inspiration";
    list.hidden = shelf !== "learn";
    drawChips();
    if (shelf === "learn") drawList(); else drawWall();
  }

  function drawChips() {
    const mine = all.filter(i => i.shelf === shelf);
    if (shelf === "learn") {
      chips.replaceChildren(...Object.entries(KINDS).map(([name, label]) => {
        const chip = button(label + " " + mine.filter(i => !name || i.kinds.includes(name)).length, () => { kind = name; draw(); });
        chip.setAttribute("aria-pressed", String(kind === name));
        return chip;
      }));
      return;
    }
    const count = new Map();
    for (const tag of mine.flatMap(i => i.tags)) count.set(tag, (count.get(tag) || 0) + 1);
    const now = find.value.trim().toLowerCase();
    chips.replaceChildren(...[...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 16).map(([tag]) => {
      const chip = button(tag, () => { find.value = find.value.trim().toLowerCase() === tag ? "" : tag; search().catch(wrong); });
      chip.setAttribute("aria-pressed", String(now === tag));
      return chip;
    }));
  }

  function empty(text) { return make("p", { className: "src-empty" }, text); }

  function drawWall() {
    const mine = all.filter(i => i.shelf === "inspiration");
    const place = i => hits.includes(i.id) ? hits.indexOf(i.id) : 1e6;
    const order = hits ? [...mine].sort((a, b) => place(a) - place(b)) : mine;
    const before = new Map([...tiles].map(([id, t]) => [id, t.node.getBoundingClientRect()]));
    for (const [id, t] of tiles) if (!mine.some(i => i.id === id)) { t.node.remove(); tiles.delete(id); }
    const nodes = order.map(item => {
      const state = JSON.stringify(item);
      let t = tiles.get(item.id);
      if (!t || t.state !== state) tiles.set(item.id, t = { state, node: tile(item) });
      t.node.classList.toggle("far", Boolean(hits) && !hits.includes(item.id));
      t.node.classList.toggle("open", open?.id === item.id);
      return t.node;
    });
    const none = hits && !mine.some(i => hits.includes(i.id));
    wall.replaceChildren(...(mine.length ? nodes : [empty("The wall is empty. Paste a screenshot of something you like.")]));
    if (none && mine.length) { quiet(); tell("No picture fits \"" + find.value.trim() + "\"."); }
    else if (says.textContent.startsWith("No picture fits")) tell("");
    pack();
    if (still()) return;
    for (const [id, t] of tiles) {                                            // every picture glides to its new place
      const a = before.get(id), b = t.node.getBoundingClientRect();
      if (!a?.width || (Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2)) continue;
      t.node.animate([{ translate: (a.x - b.x) + "px " + (a.y - b.y) + "px" }, { translate: "0 0" }], { duration: 420, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
  }
  // Pictures of any height without holes: each one takes as many thin rows as it needs.
  function pack() {
    if (wall.hidden || !view.open) return;
    const sizes = [...tiles.values()].map(t => [t.node, t.node.firstElementChild.offsetHeight + t.node.lastElementChild.offsetHeight]);
    for (const [node, height] of sizes) node.style.gridRowEnd = "span " + Math.ceil((height + 18) / 6);
  }
  new ResizeObserver(() => requestAnimationFrame(pack)).observe(wall);

  function tile(item) {
    const face = make("button", { type: "button", className: "src-face", onclick: () => showOne(item) });
    face.setAttribute("aria-label", item.title);
    if (item.picture) face.append(make("img", { src: file("picture", item), alt: "", loading: "lazy", onload: pack }));
    else {
      face.classList.add("words");
      face.style.setProperty("--hue", HUES[[...item.title].reduce((n, c) => n + c.charCodeAt(0), 0) % HUES.length]);
      face.append(make("b", {}, item.title));
    }
    const foot = make("div", { className: "src-foot" }, item.picture ? make("b", {}, item.title) : null,
      make("span", { className: item.like ? "" : "src-none" }, item.like || "What do you like about it?"),
      item.link ? make("a", { href: item.link, target: "_blank", rel: "noopener noreferrer" }, "Open " + host(item.link)) : null);
    const node = make("article", { className: "src-tile" }, face, foot);
    node.dataset.id = item.id;
    return node;
  }

  function drawList() {
    const by = new Map(all.map(i => [i.id, i]));
    const rows = (hits ? hits.map(id => by.get(id)).filter(Boolean) : all).filter(i => i.shelf === "learn" && (!kind || i.kinds.includes(kind)));
    list.replaceChildren(...rows.map(item => {
      const row = make("button", { type: "button", className: "src-row" + (open?.id === item.id ? " open" : ""), onclick: () => showOne(item) },
        make("b", {}, item.title), make("span", {}, item.line),
        make("small", {}, [day(item.added), item.link && host(item.link)].filter(Boolean).join(" · ")));
      row.dataset.id = item.id;
      return row;
    }));
    if (!rows.length) list.append(empty(hits ? "Nothing fits. Try one word less." : "Nothing here yet."));
  }

  // One source

  function closeOne() {
    if (side.hidden) return;
    const id = open?.id;
    open = null;
    side.hidden = true;
    side.replaceChildren();
    view.classList.remove("has-one");
    draw();
    view.querySelector('[data-id="' + CSS.escape(id || "") + '"]')?.closest("article, button")?.querySelector("button")?.focus();
  }

  async function change(item, what) {
    try {
      const now = await send("PATCH", "/api/sources", { id: item.id, ...what });
      quiet();
      tell("Saved.");
      put(now);
      return now;
    } catch (err) { wrong(err); }
  }
  function put(item) {
    const at = all.findIndex(i => i.id === item.id);
    if (at < 0) all.unshift(item); else all[at] = item;
    if (open?.id === item.id) open = item;
    draw();
  }

  function field(label, value, hint, done) {
    const input = make("input", { type: "text", value, placeholder: hint, maxLength: 300 });
    let last = value;
    input.onchange = () => { if (input.value !== last) { last = input.value; done(input.value); } };
    input.onkeydown = e => { if (e.key === "Enter") input.blur(); };
    return make("label", {}, label, input);
  }

  const reads = (seat, item) => seat === "claude" || (!item.pdf && (seat === "gpt" || !item.picture));

  async function showOne(item) {
    open = item;
    view.classList.add("has-one");
    side.hidden = false;
    side.scrollTop = 0;
    draw();
    const wanted = item.id, note = make("div", { className: "src-note msg-body" }, "Loading...");
    const art = item.shelf === "inspiration";
    const picture = item.picture ? make("img", { className: "src-big", src: file("picture", item), alt: item.title }) : null;
    const who = make("div", { className: "src-who", role: "group", ariaLabel: "Who do I ask" });
    if (!reads(ai, item)) ai = "claude";
    for (const seat of seats) {
      const one = button(AGENT_META[seat].name, () => { ai = seat; mark(); });
      one.dataset.seat = seat;
      one.disabled = !reads(seat, item);
      if (one.disabled) one.title = AGENT_META[seat].name + (item.pdf ? " cannot read PDFs here" : " cannot see pictures here");
      who.append(one);
    }
    const mark = () => { for (const one of who.children) one.setAttribute("aria-pressed", String(one.dataset.seat === ai)); };
    mark();
    const question = make("input", { type: "text", ariaLabel: "Your question about this source", placeholder: art ? "Or ask your own question" : "Your question, or just press Ask", maxLength: 1000 });
    const askOwn = () => ask(item, question.value.trim() || MAIN);
    question.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); askOwn(); } };
    const change1 = what => change(item, what);
    side.replaceChildren(...[
      make("div", { className: "src-one-top" }, make("h3", { tabIndex: -1 }, item.title), button("Back", closeOne)),
      picture,
      make("p", { className: "src-meta" }, [item.by && "By " + item.by, day(item.added)].filter(Boolean).join(" · ")),
      make("div", { className: "src-links" },
        item.link ? make("a", { href: item.link, target: "_blank", rel: "noopener noreferrer" }, "Open " + host(item.link)) : null,
        item.pdf ? make("a", { href: file("pdf", item), target: "_blank", rel: "noopener" }, "Open the PDF") : null,
        art ? button(item.picture ? "Other picture" : "Add a picture", () => pickPicture(item)) : null),
      make("div", { className: "src-ask" }, make("b", {}, "Ask one AI about this"), who,
        art ? button("Why is this good?", () => ask(item, WHY), "src-main") : null,
        make("div", { className: "src-own" }, question, button("Ask", askOwn, art ? "" : "src-main")),
        make("small", {}, "No web and no project files in this question.")),
      field("What I like", item.like, "One line", like => change1({ like })),
      field("Tags", item.tags.filter(t => t !== "my pick").join(", "), "dark, glass, music", tags => change1({ tags })),
      item.part ? null : field("Name", item.title, "", title => change1({ title })),
      make("h4", {}, "The note"), note].filter(Boolean));
    side.querySelector("h3").focus({ preventScroll: true });
    try {
      const answer = await call("/api/sources/note?id=" + encodeURIComponent(item.id));
      if (open?.id !== wanted) return;
      const words = answer.text.replace(/^\s*[-*] \*\*Picture:\*\*.*\n?/gm, "").replace(/!\[\[[^\]]+\]\]/g, "").replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, "$1: $2").replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1").replace(/^#{1,2} .*\n?/, "");
      SplitDeckFormat.renderFormattedText(note, words.trim() || "Nothing more in this note.");
    } catch (err) { note.textContent = err.message; }
  }

  async function ask(item, question) {
    quiet();
    if (!currentProjectId) return wrong(new Error("Open a project first. The answer comes into its chat."));
    const busy = conflictFor(ai);
    if (busy) return wrong(new Error(waitMessage(busy)));
    const project = currentProjectId, seat = ai;
    const buttons = [...side.querySelectorAll(".src-ask button")].filter(b => !b.disabled);
    buttons.forEach(b => { b.disabled = true; });
    try {
      const { files } = await send("POST", "/api/projects/" + project + "/source", { id: item.id });
      if (project !== currentProjectId) return;
      view.close();
      // An ordinary chat question that carries the source. The server refuses web and project files with it.
      await sendLiveChat("About \"" + item.title + "\": " + question, seat, "", false, false, { files });
    } catch (err) { if (view.open) wrong(err); else showRoundNotice(err.message); }
    finally { buttons.forEach(b => { b.disabled = false; }); }
  }

  // The box: everything is saved at once

  async function saved(item, already = false) {
    quiet();
    find.value = "";
    hits = null;
    const name = make("b", {}, item.title);
    if (already) tell("You already have this one: ", name);
    else tell("Saved in 04 Sources: ", name, " ", button("Undo", async e => {
      e.target.disabled = true;
      try {
        await send("POST", "/api/sources/undo", { id: item.id });
        all = all.filter(i => i.id !== item.id);
        closeOne();
        draw();
        tell("Taken back. It is in _to_delete in your vault.");
      } catch (err) { wrong(err); }
    }));
    if (item.shelf !== shelf) shelf = item.shelf;
    put(item);
  }

  let working = Promise.resolve();
  const next = job => (working = working.then(job).catch(wrong));             // one after the other

  function addText(text) {
    if (!text.trim()) { box.focus(); return; }
    return next(async () => {
      save.disabled = true;
      try {
        const item = await send("POST", "/api/sources/text", { text, shelf });
        if (box.value === text) box.value = "";
        await saved(item, item.already);
        await showOne(item);
      } finally { save.disabled = false; }
    });
  }

  const upload = async (path, f, name) => call(path, { method: "POST", body: await shareFiles.smaller(f),
    headers: { "Content-Type": "application/octet-stream", "X-File-Name": encodeURIComponent(name) } });

  function addFiles(files) {
    for (const f of files.slice(0, 20)) next(async () => {
      if (f.size > 20 * 1024 * 1024) throw new Error(f.name + " is too big (20 MB at most).");
      quiet();
      tell("Saving " + f.name + "...");
      const now = new Date(), two = n => String(n).padStart(2, "0");
      const name = /^image\.\w+$/.test(f.name) ? "Screenshot " + two(now.getHours()) + "-" + two(now.getMinutes()) + ".png" : f.name;
      await saved(await upload("/api/sources/file?shelf=" + shelf, f, name));
    });
    if (files.length > 20) next(() => { throw new Error("20 files at a time. The first 20 are saved."); });
  }
  pick.onchange = () => { addFiles([...pick.files]); pick.value = ""; };

  function setPicture(item, f) {
    return next(async () => {
      const now = await upload("/api/sources/picture?id=" + encodeURIComponent(item.id), f, f.name || "picture.png");
      quiet();
      tell("The picture is on the wall.");
      put(now);
      if (open?.id === now.id) await showOne(now);
    });
  }
  function pickPicture(item) {
    const one = make("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp" });
    one.onchange = () => { if (one.files[0]) setPicture(item, one.files[0]); };
    one.click();
  }

  view.addEventListener("paste", e => {
    const files = [...(e.clipboardData?.files || [])], text = e.clipboardData?.getData("text/plain") || "";
    const typing = e.target.closest?.("input, textarea");
    if (files.length && !text) {
      e.preventDefault();
      const only = files.length === 1 && files[0].type.startsWith("image/");
      // With a picture-less source open, a screenshot belongs to it.
      if (only && open?.shelf === "inspiration" && !open.picture) setPicture(open, files[0]); else addFiles(files);
    } else if (text.trim() && (!typing || (e.target === box && !box.value.trim()))) {
      e.preventDefault();
      addText(text);
    }
  });
  box.onkeydown = e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addText(box.value); } };

  const useful = e => [...(e.dataTransfer?.types || [])].some(t => ["Files", "text/uri-list", "text/plain"].includes(t));
  const unmark = () => view.querySelectorAll(".drop").forEach(n => n.classList.remove("drop"));
  const under = e => all.find(i => i.id === e.target.closest?.(".src-tile")?.dataset.id);
  view.addEventListener("dragover", e => {
    if (!useful(e)) return;
    e.preventDefault();
    e.stopPropagation();                                                      // the chat behind has its own drop place
    e.dataTransfer.dropEffect = "copy";
    unmark();
    const tileHere = [...e.dataTransfer.types].includes("Files") && e.target.closest?.(".src-tile");
    (tileHere || box).classList.add("drop");
  });
  view.addEventListener("dragleave", e => { if (!view.contains(e.relatedTarget)) unmark(); });
  view.addEventListener("dragstart", e => e.preventDefault());                // my own pictures are not new sources
  view.addEventListener("drop", e => {
    if (!useful(e)) return;
    e.preventDefault();
    e.stopPropagation();
    unmark();
    const files = [...e.dataTransfer.files], item = under(e);
    if (files.length === 1 && item && files[0].type.startsWith("image/")) setPicture(item, files[0]);
    else if (files.length) addFiles(files);
    else addText(e.dataTransfer.getData("text/uri-list").split("\n").find(x => x && !x.startsWith("#")) || e.dataTransfer.getData("text/plain"));
  });

  view.addEventListener("cancel", e => { if (open && e.target === view) { e.preventDefault(); closeOne(); } });   // Escape: first the source, then the tab
  view.addEventListener("keydown", e => e.stopPropagation());                 // no shortcuts of the chat in here
  view.addEventListener("close", () => { closeOne(); el("btnSources").setAttribute("aria-expanded", "false"); });

  function show() {
    if (view.open) return;
    quiet();
    tell("");
    view.showModal();
    el("btnSources").setAttribute("aria-expanded", "true");
    draw();
    find.focus();
    load().catch(wrong);
  }
  el("btnSources").onclick = show;
  el("comicMoreSources").onclick = () => { el("btnCloseComicMore").click(); show(); };
  return { open: show };
})();
