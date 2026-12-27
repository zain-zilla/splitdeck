// One entry point for other views: SplitDeckSide.open({name, agent, question, message, url?}).
window.SplitDeckSide = (() => {
  const $ = id => document.getElementById(id);
  const node = (tag, text) => Object.assign(document.createElement(tag), {textContent: text});
  const panel = document.createElement("section");
  panel.id = "sideView";
  panel.hidden = true;
  panel.setAttribute("aria-label", "Side view");
  panel.innerHTML = `
    <div id="sideGrip" role="separator" aria-label="Side view width" aria-orientation="vertical" tabindex="0"></div>
    <header><button id="sideBack">← Back to chat</button><strong id="sideName"></strong>
      <button id="sideBig">Bigger</button><button id="sideClose">Close</button></header>
    <nav id="sideTabs" aria-label="Recent previews"></nav>
    <div id="sideNote" role="status"></div>
    <div id="sideContent" tabindex="0"></div>
    <footer><button id="sideTalk">Talk about this</button>
      <a id="sideOpen" rel="noopener noreferrer" target="_blank">Open in browser</a>
      <a id="sideSave">Save</a></footer>`;
  document.body.append(panel);
  const launcher = node("button", "Side view");
  launcher.id = "sideLaunch";
  launcher.hidden = true;
  $("chatForm").before(launcher);
  const wide = matchMedia("(min-width:1200px)");
  const grip = $("sideGrip"), tabs = $("sideTabs"), content = $("sideContent");
  const note = $("sideNote"), link = $("sideOpen"), save = $("sideSave");
  const blocked = () => document.body.matches(".live-mode,.code-room-mode");
  let project, entries = [], active, origin, latest = 0, seen = 0, request;
  const key = item => JSON.stringify([item.message, item.name, item.url, item.change, item.page]);
  const storage = () => "splitdeck.side." + project;
  function read(id) {
    try { return JSON.parse(localStorage.getItem(id)); } catch { return null; }
  }
  function write(id, data) {
    try { localStorage.setItem(id, JSON.stringify(data)); } catch {}
  }

  function mark(agent) {
    for (const tab of tabs.children) tab.classList.toggle("matching", tab.dataset.agent === agent);
  }
  function draw() {
    launcher.hidden = !entries.length || !panel.hidden;
    launcher.textContent = latest ? "Side view · new: " + latest : "Side view · " + entries.length;
    tabs.replaceChildren(...entries.map(item => {
      const tab = node("button", item.name);
      tab.dataset.agent = item.agent;
      tab.title = item.agent + " · Question " + item.question + " · " + item.name;
      tab.style.setProperty("--agent", AGENT_META[item.agent]?.color || "#eee");
      tab.setAttribute("aria-pressed", key(item) === key(active || {}));
      tab.onclick = () => open(item);
      return tab;
    }));
    mark($("chatTarget").value);
  }
  function add(item) {
    entries = entries.filter(e => key(e) !== key(item)).concat(item).slice(-10);
    write(storage(), {entries, seen});
  }
  function select(id) {
    if (project === id) return;
    close(false);
    project = id;
    const saved = read(storage());
    entries = saved?.entries || [];
    seen = saved?.seen || 0;
    latest = null;
    draw();
  }
  function sync(state) {
    select(state.project.id);
    for (const {id, ...item} of state.side_changes || []) {
      if (id <= seen) continue;
      seen = id;
      latest = item.name;
      add({...item, change:id});
      draw();
      if (!panel.hidden) $("sideName").textContent = "new: " + latest;
    }
  }

  function attach(parent, message) {
    if (!message?.id || !["gpt","claude","gemini"].includes(message.sender)) return;
    const text = message.content || "";
    const items = [];
    let refs = text.replace(/\x60{3}(html|svg)\s*\n[\s\S]*?\x60{3}/gi, (_, ext) => {
      items.push({name:"Page " + (items.length + 1) + "." + ext.toLowerCase(), page:items.length});
      return " ";
    });
    if (!items.length && /^\s*<(?:!doctype html|html|svg)\b/i.test(text))
      items.push({name:"Page.html", page:0});
    refs = refs.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gi, (_, name, url) => {
      items.push({url, name});
      return " ";
    });
    const files = refs.replace(/https?:\/\/[^\s<>"'\x60)]+/gi, raw => {
      const url = raw.replace(/[.,;!?]+$/, "");
      try { items.push({url, name:new URL(url).host}); } catch {}
      return " ";
    });
    const names = /(?:^|[\s("'=\x60])([^\s:"'<>()[\]\x60]+?\.(?:png|jpe?g|webp|gif|pdf|svg|html?|txt|md|markdown|csv|tsv|json|xml|ya?ml|css|[jt]sx?|py|cs|sql|rs|go|c|cpp|h|java|rb|sh|ps1|toml|log|ini|vue|kt))\b/gi;
    const unquoted = files.replace(/(["'\x60])([^\n"'\x60]+\.\w+)\1/g, (match, _, name) => {
      if (!new RegExp(names.source,"i").test(" " + name)) return match;
      items.push({name});
      return " ";
    });
    for (const match of unquoted.matchAll(names)) items.push({name:match[1]});
    // Node.js and friends are names of tools, not files of this project.
    const tools = /^(?:node|next|nuxt|vue|react|three|express|socket|chart|d3|p5|tone|howler|ml5|hydra|electron|discord|moment|alpine|ember|backbone|angular|ext|web|asp)\.(?:js|ts|cs|java)$/i;
    for (let i = items.length; i--;) if (tools.test(items[i].name || "")) items.splice(i, 1);
    if (!items.length) return;
    const button = node("button", "Show at the side");
    button.type = "button";
    button.className = "sideShow";
    button.onclick = event => {
      event.stopPropagation();
      if (blocked()) return;
      const question = message.question_id || currentState.messages.find(m => m.id === message.id)?.question_id || currentState.messages.findLast(m =>
        m.id < message.id && m.sender === "zilla")?.id;
      const targets = items.slice(0, 10).map(item => ({...item, message:message.id, agent:message.sender, question}));
      targets.slice(1).reverse().forEach(add);
      open(targets[0]);
    };
    parent.append(button);
  }

  function layout() {
    const split = !panel.hidden && wide.matches && !panel.classList.contains("bigger");
    document.body.classList.toggle("sideSplit", split);
    $("layout").inert = document.body.classList.contains("live-mode") || (!panel.hidden && !split);
    syncLaneSelection();
    const width = Math.max(350, Math.min(innerWidth - 760, read("splitdeck.sideWidth") || innerWidth * .36));
    document.body.style.setProperty("--sideWidth", width + "px");
    grip.setAttribute("aria-valuenow", Math.round(width));
    grip.setAttribute("aria-valuemin", 350);
    grip.setAttribute("aria-valuemax", innerWidth - 760);
  }
  function resize(width) {
    write("splitdeck.sideWidth", Math.max(350, Math.min(innerWidth - 760, width)));
    layout();
  }
  grip.onpointerdown = e => grip.setPointerCapture(e.pointerId);
  grip.onpointermove = e => { if (grip.hasPointerCapture(e.pointerId)) resize(innerWidth - e.clientX); };
  grip.onkeydown = e => {
    if (!["ArrowLeft","ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    resize(panel.offsetWidth + (e.key === "ArrowLeft" ? 24 : -24));
  };
  window.addEventListener("resize", () => { if (!panel.hidden) layout(); });
  function close(restore = true) {
    if (panel.hidden) return;
    request?.abort();
    content.replaceChildren();
    panel.hidden = true;
    panel.classList.remove("bigger");
    $("sideBig").textContent = "Bigger";
    layout();
    draw();
    if (restore) (origin?.isConnected && origin.getClientRects().length ? origin : launcher).focus();
  }
  new MutationObserver(() => { if (blocked()) close(false); })
    .observe(document.body, {attributes:true, attributeFilter:["class"]});
  window.addEventListener("keydown", e => {
    if (!panel.hidden && e.key === "Escape" && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    }
  }, true);
  $("sideClose").onclick = $("sideBack").onclick = () => close();
  $("sideBig").onclick = () => {
    $("sideBig").textContent = panel.classList.toggle("bigger") ? "Smaller" : "Bigger";
    layout();
  };
  $("sideTalk").onclick = () => {
    const input = $("chatInput");
    input.value += (input.value ? " " : "") + active.name;
    if (!document.body.classList.contains("sideSplit")) close(false);
    input.dispatchEvent(new Event("input", {bubbles:true}));
    input.focus();
  };
  launcher.onclick = () => open(entries.at(-1));

  function open(item) {
    if (!project || blocked() || !item?.name) return;
    if (panel.hidden) origin = document.activeElement;
    active = item;
    latest = null;
    if (!entries.includes(item)) add(item);
    panel.hidden = false;
    draw();
    layout();
    $("sideName").textContent = item.name;
    const tab = tabs.querySelector('[aria-pressed="true"]');
    tab?.focus();
    request?.abort();
    request = new AbortController();
    content.textContent = "Loading…";
    note.replaceChildren();
    link.hidden = save.hidden = true;
    render(item, request.signal).catch(error => {
      if (error.name !== "AbortError" && item === active) content.textContent = error.message;
    });
  }

  function frame(src, locked) {
    const box = node("iframe", "");
    box.title = active.name;
    box.referrerPolicy = "no-referrer";
    // A local program keeps its own storage, but it can never move SplitDeck itself to another page.
    box.setAttribute("sandbox", locked ? "allow-scripts" : "allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals");
    const stop = node("button", "Stop page");
    stop.onclick = () => {
      box.remove();
      stop.remove();
      content.textContent = "Page stopped.";
    };
    note.prepend(stop);
    box.src = src;
    content.append(box);
  }

  function address(raw, name) {
    const site = new URL(raw);
    if (!["http:", "https:"].includes(site.protocol) || site.username || site.password)
      throw Error("Unsupported address.");
    const local = ["127.0.0.1", "localhost"].includes(site.hostname);
    if (local) {
      if (!/^http:\/\/(127\.0\.0\.1|localhost):[0-9]{1,5}(?:[/?#]|$)/i.test(raw) ||
          !Number(site.port || 80) || (site.port || "80") === (location.port || "80"))
        throw Error("Use another local program on a different port.");
      frame(site.href, false);
    } else {
      content.append(node("h2", name), node("p", site.href));
    }
    link.href = site.href;
    link.hidden = false;
  }

  async function render(item, signal) {
    const base = "/api/projects/" + project + "/side/";
    const {name, change, url} = item;
    content.replaceChildren();
    if (url) return address(url, name);
    const src = item.page == null ? base + "file?name=" + encodeURIComponent(name)
      : base + "page/" + Number(item.message) + "/" + Number(item.page);
    if (change) {
      const response = await fetch(base + "change/" + Number(change), {signal});
      if (!response.ok) throw Error("Change expired.");
      const data = await response.json();
      if (signal.aborted) return;
      note.textContent = data.note;
      if (data.patch !== null) {
        const pre = node("pre", "");
        link.href = save.href = base + "change/" + Number(change) + "?plain=true";
        save.download = name.split(/[\\/]/).pop() + ".diff";
        link.hidden = save.hidden = false;
        // One node per run of additions or removals, even for generated files.
        for (const line of data.patch.match(/(?:^\+[^\n]*\n)+|(?:^-[^\n]*\n)+|^[^\n]*\n/gm) || []) {
          const row = node("span", line);
          row.className = line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "";
          pre.append(row);
        }
        content.append(pre);
        if (!data.note.startsWith("Deleted")) {
          const show = node("button", "View file");
          show.onclick = () => open({...item, change:undefined});
          note.append(show);
        }
        return;
      }
    }
    const res = await fetch(src, {signal});
    if (!res.ok) throw Error("Missing, private, unsupported or over 20 MB.");
    const type = res.headers.get("content-type").split(";")[0];
    if (res.headers.get("X-Preview-Cut") === "1") note.textContent = "Showing the first 1 MB.";
    link.href = save.href = src;
    save.download = name.split(/[\\/]/).pop();
    link.hidden = save.hidden = false;
    if (type === "text/html" || type === "image/svg+xml") {
      const source = await res.text();
      if (signal.aborted) return;
      if (/(?:\b(?:src|href|poster)\s*=|@import|url\(|\bfetch\()\s*["']?(?!["'\s]|data:|blob:|#)|\bXMLHttpRequest\b/i.test(source))
        note.append("This page wants files from the internet. Open it in the browser to see all.");
      frame(src, true);
    } else if (type === "application/pdf") {
      content.append(Object.assign(node("iframe", ""), {src, title:name}));
    } else if (type.startsWith("image/") && type !== "image/svg+xml") {
      const img = Object.assign(node("img", ""), {src, alt:name});
      img.onclick = () => img.classList.toggle("actual");
      content.append(img);
    } else {
      const text = await res.text();
      if (signal.aborted) return;
      if (!text) content.textContent = "Empty file.";
      else if (/\.(md|markdown|txt)$/i.test(name)) {
        const body = node("div", "");
        body.className = "msg-body";
        SplitDeckFormat.renderFormattedText(body, text);
        content.append(body);
      } else {
        const lines = text.split("\n");
        const digits = String(lines.length).length;
        content.append(node("pre", lines.map((line, i) => String(i+1).padStart(digits) + "  " + line).join("\n")));
      }
    }
  }
  return {open, attach, mark, sync, select};
})();
