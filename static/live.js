// Live mode: hold, speak, let go. My words show, one AI answers in short sentences, the host says it.
// Spoken words are only ever a chat message. Nothing in here can press Approve, Search, Run or Delete.
const liveMode = (() => {
  "use strict";
  const START_WORDS = ["SplitDeck", "Codex", "Gemini", "Claude", "Da Nang"];
  const SHORT_MS = 300, LONGEST_MS = 60000, MIC_IDLE_MS = 300000;
  const PROBLEMS = {
    nothing: "There was sound, but no words that I understood. Come closer and try again.",
    silent: "This microphone gives no sound. Pick another one in the list, or check if it is muted.",
    not_set_up: "The speech model is not set up on this computer. You can type instead.",
    full: "The graphics card is full. Close Blender, Unity or a local AI, or type instead.",
    failed: "That did not work. Try once more, or type instead.",
    busy: "One moment, I am still listening to the last one.",
  };

  const root = document.createElement("section");
  root.id = "livePanel";
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Live mode");
  root.innerHTML = `
    <header>
      <div class="live-seats" role="group" aria-label="Who answers"></div>
      <button type="button" id="liveClose">Close</button>
    </header>
    <div class="live-stage"><img id="liveHost" alt="" /></div>
    <div class="live-mic"><p id="liveMic" role="status"></p><i id="liveLevel" aria-hidden="true"><b></b></i>
      <select id="liveDevice" aria-label="Which microphone" hidden></select></div>
    <div class="live-talk">
      <p id="liveYou" hidden><b>You</b> <span id="liveWords"></span></p>
      <div id="liveAnswer" aria-live="polite"><div id="liveFirst"></div><div id="liveRest"></div></div>
    </div>
    <p id="liveLine" role="status"></p>
    <div class="live-buttons">
      <button type="button" id="liveAgain" hidden>Say it again</button>
      <button type="button" id="liveHold"><i class="pedal-ring" aria-hidden="true"></i><span></span><i class="pedal-light" aria-hidden="true"></i><i class="pedal-switch" aria-hidden="true"></i></button>
    </div>
    <form id="liveForm"><input id="liveType" type="text" autocomplete="off" maxlength="2000" aria-label="Type or dictate" placeholder="Or type here, also with Wispr Flow" /><button type="submit">Send</button></form>
    <p id="liveTimes"></p>`;
  document.body.append(root);
  const $ = id => root.querySelector("#" + id);

  let open = false, testing = false, view = 0;
  let phase = "idle";        // idle, recording, hearing, asking, speaking
  let pressed = false, turn = 0, job = null, waiting = "", cutOff = "";
  let stream = null, recorder = null, chunks = [], startedAt = 0;
  let sound = null, meter = null, loudest = 0, mic = 0;
  let stopTimer, micTimer, times = null, letters = 0;

  // Any key, also F13 to F24 from a key pad like the Ulanzi. Such a pad only taps, so there is a tap mode as well.
  const holdKey = () => ({ space: "Space", ctrl: "ControlRight" })[readStorage("splitdeck.live.key", "Space")] || readStorage("splitdeck.live.key", "Space");
  const tapMode = () => readStorage("splitdeck.live.tap", "off") === "on";
  const keyName = code => ({ Space: "space bar", ControlRight: "right Ctrl", ControlLeft: "left Ctrl" })[code] || code.replace(/^Key|^Digit/, "").replace(/([a-z])([A-Z])/g, "$1 $2");
  const words = () => readStorage("splitdeck.live.words", START_WORDS.join("\n")).split("\n").map(w => w.trim()).filter(Boolean).slice(0, 50);
  const seat = () => seats.includes(currentChatTarget()) ? currentChatTarget() : "claude";
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const line = text => { $("liveLine").textContent = text; };
  const hint = () => (tapMode() ? "Tap" : "Hold") + " the button or " + (holdKey() === "Space" ? "the space bar" : keyName(holdKey())) + " and speak." + (tapMode() ? " Tap again to send." : "");
  const post = (path, body, headers = {}) => fetch("/api/live/" + path, { method: "POST", body, headers: {
    "X-SplitDeck-Code-Token": document.querySelector('meta[name="splitdeck-code-token"]')?.content || "", ...headers } });

  for (const agent of seats) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.liveSeat = agent;
    button.style.setProperty("--ink", AGENT_META[agent].color);
    button.innerHTML = '<img src="/static/look/orb_' + agent + '_still.webp" alt="" /><span></span>';
    button.lastChild.textContent = AGENT_META[agent].name;
    button.onclick = () => {
      pickTarget(agent);
      sync();
      $("liveHold").focus({ preventScroll: true });
      if (waiting) ask(waiting, turn);
    };
    root.querySelector(".live-seats").append(button);
  }

  function sync() {
    for (const b of root.querySelectorAll("[data-live-seat]")) b.setAttribute("aria-pressed", String(b.dataset.liveSeat === seat()));
    root.dataset.phase = phase;
    $("liveMic").textContent = stream ? (phase === "recording" ? "Microphone is on. I am listening." : "Microphone is on. Not listening right now.") : "Microphone is off.";
    $("liveMic").classList.toggle("on", Boolean(stream));
    $("liveHold").children[1].textContent = phase === "recording" ? (tapMode() ? "Tap to send" : "Let go to send") : (tapMode() ? "Tap" : "Hold") + (["asking", "speaking"].includes(phase) ? " to cut in" : " to talk");
    $("liveAgain").hidden = testing || !["asking", "speaking"].includes(phase) && !waiting;
    $("liveTimes").textContent = !times ? "" : [["heard", times.heard], ["first word", times.word], ["first sound", times.sound]]
      .filter(t => t[1]).map(t => t[0] + " " + (t[1] / 1000).toFixed(1) + " s").join(" · ") + (letters ? " · voice: " + letters + " letters" : "");
    hostFace.listen(phase === "recording");
    window.SplitDeckSounds?.setDucked(phase === "recording" || voiceSpeaking);
  }
  // Which microphones are there, and which one is in use? Names are only known after I allowed one.
  async function devices() {
    const box = $("liveDevice");
    const list = (await navigator.mediaDevices.enumerateDevices?.() || []).filter(d => d.kind === "audioinput" && d.label && d.deviceId !== "communications");
    const track = stream?.getAudioTracks()[0], used = track?.getSettings?.().deviceId;
    box.replaceChildren(...list.map(d => new Option(d.label.replace(/^Default - /, "Windows default: "), d.deviceId)));
    if (list.some(d => d.deviceId === used)) box.value = used;
    box.hidden = !list.length;
  }

  // The bar moves when I speak. No sound at all for a second: say it while I still hold.
  function watch(mine) {
    if (mine !== turn || phase !== "recording") { mic = 0; root.style.setProperty("--voice", "0"); root.style.setProperty("--took", "0"); $("liveLevel").firstChild.style.width = "0"; return; }
    const data = new Uint8Array(meter.fftSize);
    meter.getByteTimeDomainData(data);
    const peak = Math.max(...data.map(v => Math.abs(v - 128))) / 128;
    loudest = Math.max(loudest, peak);
    mic = Math.min(1, Math.sqrt(peak) * 1.25);
    root.style.setProperty("--voice", mic.toFixed(2));
    root.style.setProperty("--took", ((performance.now() - startedAt) / LONGEST_MS).toFixed(4)); // the ring is full after the longest time
    $("liveLevel").firstChild.style.width = Math.min(100, Math.round(Math.sqrt(peak) * 130)) + "%";
    if (performance.now() - startedAt > 1500) line(loudest < .008 ? PROBLEMS.silent : "");
    setTimeout(watch, 60, mine);
  }

  function go(next) { phase = next; sync(); }

  // Stops the voice first, then an answer that is still being written.
  function hush() {
    turn++;
    stopSpeaking();
    waiting = "";
    if (job) {
      job.over = true;
      cutOff = job.agent;
      triggerStop(job.agent);
      job = null;
    }
  }

  function micOff() {
    drop();
    clearTimeout(micTimer);
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    if (open) sync();
  }

  function drop(text = "") {       // throw this recording away, nothing is sent
    pressed = false;
    clearTimeout(stopTimer);
    if (recorder && recorder.state !== "inactive") { recorder.onstop = null; recorder.stop(); }
    recorder = null;
    if (phase === "recording") go("idle");
    if (text) line(text);
  }

  async function press() {
    if (!open || pressed) return;
    pressed = true;
    hush();
    const mine = turn;
    phase = "idle";
    clearTimeout(micTimer);
    micTimer = setTimeout(micOff, MIC_IDLE_MS);
    if (!stream) {
      line("Starting the microphone. One moment.");
      navigator.permissions?.query({ name: "microphone" }).then(p => {
        if (p.state === "prompt" && pressed && !stream && mine === turn) line("Please allow the microphone.");
      }).catch(() => {});
      try {
        const got = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true,
          ...(readStorage("splitdeck.live.device", "") && { deviceId: { ideal: readStorage("splitdeck.live.device", "") } }) } });
        if (!open || stream) return got.getTracks().forEach(t => t.stop());
        stream = got;
        sound ??= new AudioContext();
        sound.resume().catch(() => {});
        meter = sound.createAnalyser();
        meter.fftSize = 512;
        sound.createMediaStreamSource(stream).connect(meter);
        devices().catch(() => {});
        stream.getTracks()[0].onended = () => { stream = null; drop("The microphone was unplugged or turned off."); sync(); };
      } catch {
        pressed = false;
        line("The browser does not give me the microphone. Click the icon left of the address, allow it, then try again. You can also type.");
        return sync();
      }
      if (mine !== turn) return;
      if (!pressed) { line("The microphone is ready. " + hint()); return sync(); }
    }
    chunks = [];
    const type = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find(t => MediaRecorder.isTypeSupported(t));
    recorder = new MediaRecorder(stream, type ? { mimeType: type } : {});
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.start();
    startedAt = performance.now();
    stopTimer = setTimeout(release, LONGEST_MS);
    times = null;
    letters = 0;
    $("liveYou").hidden = true;
    $("liveFirst").replaceChildren();
    $("liveRest").replaceChildren();
    line("");
    loudest = 0;
    go("recording");
    setTimeout(watch, 200, mine);      // the first moment still holds sound from before
  }

  async function release() {
    if (!pressed) return;
    pressed = false;
    clearTimeout(stopTimer);
    if (phase !== "recording") return;
    if (performance.now() - startedAt < SHORT_MS) return drop("That was very short. " + hint());
    const mine = turn, active = recorder, from = performance.now();
    recorder = null;
    line("Listening to it...");
    go("hearing");
    await wait(120);                // people let go a little early, keep the end of the last word
    const done = new Promise(r => { active.onstop = r; });
    if (active.state !== "inactive") { active.stop(); await done; }
    if (mine !== turn) return;
    let heard;
    const slow = setTimeout(() => { if (mine === turn) line("Waking up the ears. The first time takes a few seconds."); }, 1500);
    try {
      const res = await post("hear", new Blob(chunks), { "X-Live-Words": encodeURIComponent([...new Set(["Roadie", ...words()])].join(", ")).slice(0, 2000).replace(/%.?$/, "") });
      heard = res.ok ? await res.json() : { status: "failed" };
    } catch { heard = { status: "failed" }; }
    clearTimeout(slow);
    chunks = [];
    if (mine !== turn || !open) return;
    if (heard.status !== "ok") {
      line(PROBLEMS[heard.status] || PROBLEMS.failed);
      return go("idle");
    }
    times = { from, heard: performance.now() - from };
    $("liveWords").textContent = heard.text;
    $("liveYou").hidden = false;
    if (testing) {
      line("This is what I heard. Nothing was sent. " + hint());
      return go("idle");
    }
    ask(heard.text, mine);
  }

  // Only at the very start, and only when I really speak to it: "Claude, ..." or "Ask Gemini ..."
  function named(text) {
    const m = text.match(/^(?:(?:hey|okay|ok|so)[, ]+)?(?:(?:ask|tell)\s+(claude|gemini|chat ?gpt|g\.?p\.?t\.?|codex)\b|(claude|gemini|chat ?gpt|g\.?p\.?t\.?|codex)\s*[,:!?])/i);
    const name = (m?.[1] || m?.[2] || "").toLowerCase();
    return !name ? "" : seats.includes(name) ? name : "gpt";
  }

  async function ask(text, mine) {
    const agent = named(text) && !waiting ? named(text) : seat();
    if (agent !== currentChatTarget()) pickTarget(agent);
    waiting = "";
    go("asking");
    line(AGENT_META[agent].name + " is thinking...");
    // An answer that I just cut off needs a moment until it has really stopped. Another job of that AI goes on.
    for (let i = 0; i < 55 && agent === cutOff && conflictFor(agent) && mine === turn; i++) await wait(100);
    if (mine !== turn || !open) return;
    cutOff = "";
    if (conflictFor(agent)) {
      waiting = text;
      line(waitMessage(agent) + " Tap another one above.");
      return go("idle");
    }
    const me = job = { agent, over: false };
    const live = () => !me.over && mine === turn && open;
    let raw = "", first = "", answered = false, talk = null;
    $("liveAnswer").dataset.seat = agent;

    const speakFirst = () => {
      first = raw.match(/^\s*[\s\S]{15,}?[.!?](?=\s)/)?.[0] || "";
      if (!first) return;
      renderSafeBody($("liveFirst"), first);
      talk = say(first, $("liveFirst"), live);
    };
    const onEvent = ev => {
      if (!live()) return;
      if (ev.type === "agent_delta" && ev.agent === agent) {
        raw += ev.delta;
        times.word ||= performance.now() - times.from;
        if (!first) speakFirst();
        renderSafeBody($(first ? "liveRest" : "liveFirst"), raw.slice(first.length), true);
        sync();
      } else if (ev.type === "agent_reply" && ev.agent === agent) {
        answered = true;
        const text = ev.message?.content || "";
        if (!ev.ok) return line(text || "No answer came. Try again.");
        const rest = !first ? text : text.trim().startsWith(first.trim()) ? text.trim().slice(first.trim().length) : "";
        renderSafeBody($(first ? "liveRest" : "liveFirst"), rest);
        talk = Promise.resolve(talk).then(() => live() && rest.trim() ? say(rest, $(first ? "liveRest" : "liveFirst"), live) : null);
      }
    };
    await sendLiveChat(text, agent, text, false, false, null, { onEvent });
    if (!live()) return;
    if (!answered) line("No answer came. Try again.");
    await talk;
    if (!live()) return;
    job = null;
    if (answered && agent !== "claude" && times.word > 6000) line(AGENT_META[agent].name + " needed " + Math.round(times.word / 1000) + " seconds. Claude is usually quicker for talking.");
    else if (answered) line(hint());
    go("idle");
  }

  async function say(text, node, live) {
    letters += text.trim().length;
    line("");
    go("speaking");
    const talking = speakText(text, { manual: true, targetEl: node, fast: true });
    const mine = voicePlaySeq;
    for (let ended = false; live() && voicePlaySeq === mine && (voiceSpeaking || !ended);) {
      if (!times.sound && activeVoiceAudio?.currentTime > 0) { times.sound = performance.now() - times.from; sync(); }
      await Promise.race([wait(60), talking.then(() => { ended = true; })]);
      await wait(0);
    }
  }

  function setOpen(flag, { test = false } = {}) {
    if (flag === open) return;
    if (flag && !test && !currentProjectId) return showRoundNotice("Pick or create a project first.");
    open = flag;
    testing = flag && test;
    root.hidden = !flag;
    el("layout").inert = flag;
    document.body.classList.toggle("live-mode", flag);
    root.classList.toggle("testing", testing);
    if (flag) {
      stopSpeaking();
      view = selection;
      times = null;
      if (!testing && !seats.includes(currentChatTarget())) pickTarget("claude");
      for (const id of ["liveWords", "liveFirst", "liveRest"]) $(id).replaceChildren();
      $("liveYou").hidden = true;
      line(testing ? "Test: nothing goes to an AI. " + hint() : hint());
      go("idle");
      livePixels.start(root, () => ({ phase, level: phase === "recording" ? mic : phase === "speaking" && voiceSpeaking ? hostFace.loudness() : 0,
        ink: phase === "recording" ? getComputedStyle(root).getPropertyValue("--hot").trim() : AGENT_META[seat()].color }));
      $("liveHold").focus({ preventScroll: true });
      // Start the AI now, so it is awake when I have finished my first question. This sends nothing.
      if (!testing) fetch("/api/projects/" + currentProjectId + "/warm", { method: "POST" }).catch(() => {});
      post("open").then(r => r.json()).then(r => { if (open && PROBLEMS[r.status]) line(PROBLEMS[r.status]); }).catch(() => {});
    } else {
      livePixels.stop();
      micOff();
      hush();
      phase = "idle";
      hostFace.listen(false);
      window.SplitDeckSounds?.setDucked(false);
      post("close").catch(() => {});
      el("btnLive").focus({ preventScroll: true });
    }
    hostFace.refresh();
  }

  $("liveDevice").onchange = e => {
    writeStorage("splitdeck.live.device", e.target.value);
    hush();
    micOff();
    line("Now I use " + e.target.selectedOptions[0].text + ". " + hint());
    go("idle");
    $("liveHold").focus({ preventScroll: true });
  };
  navigator.mediaDevices?.addEventListener?.("devicechange", () => { if (open && stream) devices().catch(() => {}); });
  el("btnLive").onclick = () => setOpen(true);
  $("liveClose").onclick = () => setOpen(false);
  $("liveAgain").onclick = () => {
    hush();
    drop();
    $("liveFirst").replaceChildren();
    $("liveRest").replaceChildren();
    line("Stopped. " + hint());
    go("idle");
    $("liveHold").focus({ preventScroll: true });
  };
  const hold = $("liveHold");
  hold.onpointerdown = e => {
    if (e.button) return;
    e.preventDefault();
    hold.focus({ preventScroll: true });
    if (tapMode() && pressed) return release();
    try { hold.setPointerCapture(e.pointerId); } catch { /* a pointer from a test */ }
    press();
  };
  hold.onpointerup = () => { if (!tapMode()) release(); };
  $("liveForm").onsubmit = e => {
    e.preventDefault();
    const text = $("liveType").value.trim();
    if (!text) return;
    hush();
    drop();
    times = testing ? null : { from: performance.now() };
    letters = 0;
    $("liveType").value = "";
    $("liveFirst").replaceChildren();
    $("liveRest").replaceChildren();
    $("liveWords").textContent = text;
    $("liveYou").hidden = false;
    if (testing) return line("Test: nothing was sent.");
    ask(text, turn);
  };
  hold.onpointercancel = () => drop("Stopped. Nothing was sent.");
  hold.oncontextmenu = e => e.preventDefault();

  const isHold = e => e.code === holdKey();
  window.addEventListener("keydown", e => {
    if (!open) return;
    e.stopPropagation();            // the page below must not react to any key
    if (e.key === "Escape") {
      e.preventDefault();
      if (phase === "recording") drop("Stopped. Nothing was sent.");
      else setOpen(false);
    } else if (isHold(e) && (e.target === hold || !e.target.closest?.("button, input, textarea, select") || /^F\d+$/.test(e.code))) {
      e.preventDefault();
      if (e.repeat) return;
      if (tapMode() && pressed) release();
      else press();
    } else if (e.key === "Tab" && !root.contains(document.activeElement)) {
      e.preventDefault();
      hold.focus();
    }
  }, true);
  window.addEventListener("keyup", e => {
    if (!open || !isHold(e)) return;
    if (e.target === hold) e.preventDefault();
    if (!tapMode()) release();
  }, true);
  window.addEventListener("blur", () => { if (open && (pressed || phase === "recording")) drop("Stopped, because the window changed. Nothing was sent."); });
  document.addEventListener("visibilitychange", () => { if (open && document.hidden) micOff(); });
  setInterval(() => { if (open && !testing && view !== selection) setOpen(false); }, 500);

  // Settings > Voices
  function settings(main, makeRow, makeNode) {
    const box = makeNode("textarea", { id: "settingsLiveWords", rows: "7", "aria-label": "My words", maxlength: "1500", spellcheck: "false" });
    box.value = words().join("\n");
    box.addEventListener("change", () => {
      writeStorage("splitdeck.live.words", box.value);
      box.value = words().join("\n");
    });
    const key = makeNode("button", { id: "settingsLiveKey", type: "button" }, keyName(holdKey()));
    key.addEventListener("click", () => {
      key.textContent = "Press a key now";
      const done = e => {
        e.preventDefault();
        e.stopPropagation();
        window.removeEventListener("keydown", done, true);
        if (e.code && !["Escape", "Tab", "Enter"].includes(e.code)) writeStorage("splitdeck.live.key", e.code);
        key.textContent = keyName(holdKey());
      };
      window.addEventListener("keydown", done, true);
    });
    const tap = makeNode("select", { id: "settingsLiveTap", "aria-label": "Hold or tap" });
    tap.append(makeNode("option", { value: "off" }, "Hold while I speak"), makeNode("option", { value: "on" }, "Tap to start, tap to send"));
    tap.value = tapMode() ? "on" : "off";
    tap.addEventListener("change", () => writeStorage("splitdeck.live.tap", tap.value));
    const pixels = makeNode("select", { id: "settingsLivePixels", "aria-label": "Moving pixels" });
    pixels.append(makeNode("option", { value: "on" }, "On"), makeNode("option", { value: "off" }, "Off"));
    pixels.value = livePixels.on() ? "on" : "off";
    pixels.addEventListener("change", () => writeStorage("splitdeck.live.pixels", pixels.value));
    const test = makeNode("button", { id: "settingsLiveTest", type: "button" }, "Test");
    test.addEventListener("click", () => setOpen(true, { test: true }));
    main.append(
      makeRow("Test my microphone", "Shows what live mode hears. No AI is asked", test),
      makeRow("Talk key", "Any key, also one from a key pad like the Ulanzi", key),
      makeRow("Hold or tap", "Key pads need tap", tap),
      makeRow("Moving pixels", "Behind the host in live mode. They show who is talking", pixels),
      makeRow("My words", "Names live mode should know, one per line, up to 50", box));
  }

  return { setOpen, settings, press, release, named, words, state: () => ({ open, phase, mic: Boolean(stream), pressed, turn, times, letters, waiting }) };
})();
