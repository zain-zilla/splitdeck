(() => {
  const button = (label, click) => Object.assign(document.createElement("button"), {
    type:"button", textContent:label, onclick:click, className:"yesButton"
  });
  const show = async () => {
    const result = await fetch("/api/ok-box/focus", {method:"POST"}).then(r=>r.json()).catch(()=>null);
    if (result?.starting) { side.textContent = "Opening…"; return; }
    if (!result?.open) connect(result?.other ? "Another program or the old test box is using the place of the OK box. Close it, then press \"Open the OK box\" again." : "");
  };
  const badge = button("OK box", show), side = button("OK box", show);
  badge.id = "okBadge";
  badge.setAttribute("aria-live","polite");
  function place() {
    const host = document.querySelector(".live-mode .live-buttons") || document.querySelector(".code-room-mode #btnCodeBack")?.parentElement ||
      document.querySelector(".focus-mode #focusActions") ||
      (el("sideBack")?.offsetWidth && el("sideBack").parentElement) || document.querySelector(".header-left");
    if (host && badge.parentElement !== host) host.append(badge);
  }
  place();
  new MutationObserver(place).observe(document.body,{attributes:true,attributeFilter:["class"]});
  let last;
  function chime() {
    if (document.body.classList.contains("calm") || !window.AudioContext) return;
    const audio = new AudioContext();
    const tone = audio.createOscillator(), gain = audio.createGain();
    tone.frequency.value = 640;
    gain.gain.setValueAtTime(.035,audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001,audio.currentTime+.24);
    tone.connect(gain).connect(audio.destination);
    tone.start(); tone.stop(audio.currentTime+.25);
    setTimeout(()=>audio.close(),500);
  }
  async function refresh() {
    place();
    const s = await fetch("/api/ok-box").then(r=>r.json()).catch(()=>({}));
    const words = s.waiting ? s.waiting+(s.waiting === 1 ? " waits" : " wait") : "";
    if (badge.dataset.words !== words) {
      badge.dataset.words = words;
      badge.title = words && words+" for you. Opens the OK box.";
      badge.replaceChildren(words, words && Object.assign(document.createElement("span"),{textContent:" for you"}));
    }
    badge.classList.toggle("waiting", !!s.waiting);
    side.textContent = s.open === false ? "Open the OK box" : "OK box";
    if (s.open) {
      const added = Math.min(s.waiting, last == null || s.serial < last ? s.waiting : s.serial-last);
      for(let i=0;i<Math.min(added,50);i++) setTimeout(chime, i*290);
      last = s.serial;
    } else last = undefined;
    setTimeout(refresh,1500);
  }
  refresh();
  const actions = document.createElement("div");
  actions.className = "yesRow";
  el("projectList").before(actions);
  function panel(title) {
    const dialog = document.createElement("dialog");
    dialog.className = "yesPanel";
    const row = document.createElement("div");
    row.className = "yesRow";
    row.append(Object.assign(document.createElement("h2"),{textContent:title}),button("Close",()=>dialog.close()));
    dialog.append(row);
    document.body.append(dialog);
    dialog.onclose = ()=>dialog.remove();
    dialog.showModal();
    return dialog;
  }
  async function connect(problem) {
    const dialog = panel("Connect the apps");
    if (typeof problem === "string" && problem) dialog.append(Object.assign(document.createElement("p"),{textContent:problem,className:"yesProblem"}));
    dialog.append(Object.assign(document.createElement("p"),{textContent:
      "With this, questions from the Claude, Codex and Antigravity apps show up in the OK box too. Copy each text into the file named above it, inside the project folder. Keep what is already in there. SplitDeck never changes these files itself."}));
    for(const item of await fetch("/api/ok-box/connect").then(r=>r.json())) {
      const section = document.createElement("section");
      const view = Object.assign(document.createElement("textarea"),{readOnly:true,rows:5,value:JSON.stringify(item.settings,null,2)});
      view.setAttribute("aria-label",item.name+" settings");
      section.append(Object.assign(document.createElement("h3"),{textContent:item.name+" · "+item.file}),item.note,view,
        button("Copy",async e=>{
          const b=e.currentTarget;
          try {await navigator.clipboard.writeText(view.value); b.textContent="Copied"}
          catch {view.select(); b.textContent="Press Ctrl+C"}
        }));
      dialog.append(section);
    }
  }
  side.id = "openOkBox";
  actions.append(side, button("Connect the apps",connect));
  window.SplitDeckYes = {actions,panel,button,show};
})();
