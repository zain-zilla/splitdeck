// Keys: one key, one action. For a key pad next to the keyboard, or any key I like.
// On purpose there is no key for Approve, Search, Run, Merge or Delete. Those stay buttons on the screen.
const keyPad = (() => {
  "use strict";
  const seat = target => () => {
    const live = document.querySelector('[data-live-seat="' + target + '"]');
    if (liveMode.state().open) live?.click();
    else pickTarget(target);
  };
  const ACTIONS = [
    ["live", "Open live mode", "Then talk with your talk key", () => liveMode.setOpen(true)],
    ["claude", "Claude", "Talk to Claude", seat("claude")],
    ["gemini", "Gemini", "Talk to Gemini", seat("gemini")],
    ["gpt", "GPT", "Talk to GPT", seat("gpt")],
    ["all", "All 3", "Same question to all three", seat("all")],
    ["stop", "Stop", "Stops the voice and the answers of this project", () => {
      const again = el("liveAgain");
      if (liveMode.state().open) return again.hidden ? stopSpeaking() : again.click();
      const voice = voiceSpeaking;
      stopSpeaking();
      if (!voice && el("btnStop").checkVisibility()) el("btnStop").click();
    }],
    ["list", "List", "", () => setViewMode("list")],
    ["comic", "Comic", "", () => setViewMode("comic")],
    ["host", "Change host", "", () => swapHost()],
  ];
  const STORE = "splitdeck.keys";
  // Keys that write, move or belong to the browser. A pad may send them, but not as a shortcut.
  const TAKEN = /^(Enter|NumpadEnter|Tab|Escape|Space|Backspace|Delete|Arrow.*|Home|End|Page.*|CapsLock|(Control|Shift|Alt|Meta)(Left|Right)|F5|F11|F12)$/;
  const BROWSER = /^Ctrl\+(Shift\+)?Key[ACFLNPRSTVWXZ]$/;

  const saved = () => { try { return JSON.parse(readStorage(STORE, "{}")) || {}; } catch { return {}; } };
  const combo = e => (e.ctrlKey ? "Ctrl+" : "") + (e.altKey ? "Alt+" : "") + (e.shiftKey ? "Shift+" : "") + e.code;
  const nice = text => text.replace(/Key(?=[A-Z]$)|Digit/, "").replace("Numpad", "Num ").replace(/\+/g, " + ");
  const plain = text => !/^(Ctrl|Alt)\+/.test(text) && !/F\d+$/.test(text);   // would write a letter
  let recording = null;

  // The talk key opens live mode too, unless it is the space bar.
  function keyFor(id) {
    const own = saved()[id];
    if (own !== undefined) return own;
    const talk = readStorage("splitdeck.live.key", "Space");
    return id === "live" && /^F\d+$/.test(talk) ? talk : "";
  }

  function set(id, value) {
    const all = saved();
    for (const [other] of ACTIONS) if (value && other !== id && keyFor(other) === value) all[other] = "";
    all[id] = value;
    writeStorage(STORE, JSON.stringify(all));
  }

  function why(text) {
    const code = text.split("+").pop();
    if (TAKEN.test(code)) return "This key is needed for other things. Please take another one.";
    if (BROWSER.test(text)) return "The browser uses this one itself. Please take another one.";
    return "";
  }

  window.addEventListener("keydown", e => {
    if (recording) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (/^(Control|Shift|Alt|Meta)/.test(e.code) || e.repeat) return;      // wait for the real key
      return recording(e);
    }
    if (e.repeat || !e.code || document.querySelector("dialog[open]") || document.body.classList.contains("settings-open")) return;
    const text = combo(e), action = ACTIONS.find(a => keyFor(a[0]) === text);
    if (!action) return;
    const typing = e.target.closest?.("input:not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select, [contenteditable]");
    if (typing && plain(text)) return;
    if (action[0] === "live" && liveMode.state().open) return;               // inside live mode this may be the talk key
    e.preventDefault();
    e.stopImmediatePropagation();
    action[3]();
  }, true);

  function settings(main, makeRow, makeNode) {
    const note = makeNode("p", { className: "st-status", id: "settingsKeysNote", role: "status" },
      "Press a button here, then the key you want. Single letters only work while you are not typing. F keys and Ctrl + Alt always work.");
    main.append(note);
    const buttons = [];
    const paint = () => buttons.forEach(([id, button, clear]) => {
      const key = keyFor(id);
      button.textContent = key ? nice(key) : "Choose key";
      button.setAttribute("aria-label", "Key for " + ACTIONS.find(a => a[0] === id)[1] + ": " + (key ? nice(key) : "none"));
      clear.hidden = !key;
    });
    for (const [id, title, desc] of ACTIONS) {
      const box = makeNode("div", { className: "st-inline-form st-key" });
      const button = makeNode("button", { type: "button", "data-key-for": id });
      const clear = makeNode("button", { type: "button", "aria-label": "Remove the key for " + title }, "×");
      button.addEventListener("click", () => {
        paint();
        button.textContent = "Press a key now";
        recording = e => {
          recording = null;
          const text = combo(e), problem = e.code === "Escape" ? "" : why(text);
          if (e.code !== "Escape" && !problem) {
            set(id, text);
            note.textContent = title + ": " + nice(text) + (plain(text) ? ". Works while you are not typing." : ". Works everywhere in SplitDeck.");
          } else if (problem) note.textContent = problem;
          paint();
        };
        button.addEventListener("blur", () => { recording = null; paint(); }, { once: true });
      });
      clear.addEventListener("click", () => { set(id, ""); paint(); });
      box.append(button, clear);
      buttons.push([id, button, clear]);
      main.append(makeRow(title, desc, box));
    }
    paint();
  }

  return { settings, keyFor, set, why };
})();
