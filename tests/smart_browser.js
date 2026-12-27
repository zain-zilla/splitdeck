const assert = require("node:assert/strict");

module.exports = async function ({ evalFn, waitFor, setViewport, realClick }) {
  await waitFor(() => currentState?.messages.length && lastUsageData, "project and usage");
  await evalFn(() => {
    const request = window.fetch;
    window.fetch = (path, options) => path === "/api/voice/speak" ?
      Promise.resolve(Response.json({ mode: "browser", reason: "Monthly ElevenLabs limit reached", spoken_text: "Hello" })) :
      String(path).endsWith("/coach/explain") ? Promise.resolve(Response.json({ ok: true, text: "Coach example" })) :
      request(path, options);
    window.speechSynthesis.speak = utterance => utterance.onend?.();
  });
  for (const theme of ["punk", "alien"]) {
    for (const width of [390, 829, 1366]) {
      await setViewport(width, 860);
      await evalFn(theme => {
        el("deckLook").value = theme;
        el("deckLook").onchange();
        setViewMode("list");
        syncLaneSelection();
        const lanes = [...document.querySelectorAll(".lane:not([hidden])")];
        const small = innerWidth < 1000;
        if (lanes.length !== (small ? 1 : 3)) throw Error("Lane count " + innerWidth);
        if (lanes.some(l => l.querySelector(".lane-body").clientHeight < 50)) throw Error("No space for replies " + innerWidth + " " +
          [".stage",".phone-orbs",".deck-header","#feed","#chatForm","#messagesList",".lane:not([hidden])",".lane:not([hidden]) .lane-body"].map(x => x + " " + document.querySelector(x).clientHeight));
        for (const button of document.querySelectorAll(".lanes header button,#toAgent,.lane-meta")) {
          if (!button.checkVisibility()) continue;
          const r = button.getBoundingClientRect();
          if (parseFloat(getComputedStyle(button).fontSize) < 16 || r.left < 0 || r.right > innerWidth + 1 ||
              (button.matches("button") && r.height < 44)) {
            throw Error([button.outerHTML, r.left, r.right, r.height, innerWidth].join(" "));
          }
        }
        if (document.documentElement.scrollWidth > innerWidth + 1) throw Error("Overflow " + innerWidth);
        for (const e of document.querySelectorAll("#layout :is(button, select, label, small, span, p, b, a)")) {
          const own = [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length > 1), s = getComputedStyle(e);
          if (own && e.checkVisibility() && (parseFloat(s.fontSize) < 14 || /mono/.test(s.fontFamily.split(",")[0]) && !e.closest("pre,code") || s.fontStyle === "italic"))
            throw Error("Hard to read " + innerWidth + " " + s.fontSize + " " + s.fontFamily.split(",")[0] + " " + e.outerHTML.slice(0, 120));
        }
        if (small) { // the host and the avatars must stay visible, nothing on top of them
          const stage = document.querySelector(".stage").clientHeight;
          if (stage < 190) throw Error("Host is a thin strip " + innerWidth + " " + stage);
          for (const orb of document.querySelectorAll(".phone-orb-btn .org")) {
            const r = orb.getBoundingClientRect();
            const top = document.elementFromPoint(r.left + r.width / 2, r.top + 4);
            if (!orb.closest(".phone-orb-btn").contains(top)) throw Error("Avatar covered " + innerWidth + " " + top?.className);
          }
        }
        setViewMode("comic");
        const row = [...document.querySelectorAll(".comic-seat")];
        if (row.length !== 4) throw Error("Comic avatars " + row.length);
        for (const button of row) {
          const r = button.getBoundingClientRect();
          if (r.height < 44 || r.left < 0 || r.right > innerWidth + 1 || button.scrollWidth > button.clientWidth + 1 ||
              parseFloat(getComputedStyle(button).fontSize) < 16) throw Error("Comic avatar " + button.textContent + " " + innerWidth);
        }
      }, theme);
      const result = await evalFn(theme => {
        el("deckLook").value = theme;
        el("deckLook").onchange();
        setViewMode("comic");

        el("chatInput").value = "@gemini Hello";
        updateUsageHint();
        const sizes = selector => {
          const element = document.querySelector(selector);
          const box = element.getBoundingClientRect();
          return [parseFloat(getComputedStyle(element).fontSize), box.height, box.left, box.right];
        };
        el("searchCheck").showModal();
        if (theme === "alien" && getComputedStyle(el("doSearch")).backgroundColor ===
            getComputedStyle(el("editSearch")).backgroundColor) throw Error("Search needs the main colour");
        el("searchCheck").close();
        const boxes = ["#usageHint button", "#comicGrid .stronger", "#comicGrid .comic-tag-meta"].map(sizes);
        playbackNotice(document.querySelector("[data-comic-play]"), "Monthly ElevenLabs limit reached");
        boxes.push(sizes("#playNotice button"));
        el("playNotice").remove();
        SplitDeckSettings.init().open({ section: "ais" });
        if (innerWidth < 700) {
          if (document.querySelector(".in-section")) throw Error("Settings skipped the list");
          document.querySelector('[data-settings-section="ais"]').click();
        }
        boxes.push(sizes("#strengthMode"));
        SplitDeckSettings.init().close();
        return boxes;
      }, theme);

      result.forEach(([font, height, left, right], i) => {
        assert.ok(font >= 16 && height >= (i === 2 ? 16 : 44) && left >= 0 && right <= width + 1,
          [theme, width, i, font, height, left, right].join(" "));
      });
    }
  }
  await new Promise(resolve => setTimeout(resolve, 600));
  await realClick("#usageHint button", "switch AI");
  await waitFor(() => currentChatTarget() === "gpt" && el("chatInput").value === "Hello", "switch without send");
  await evalFn(() => {
    el("chatInput").value = "@gemini Hello";
    updateUsageHint();
    if (!el("usageHint").hidden) throw Error("repeated hint");
    localStorage.setItem("splitdeck.hint.geminiweekly", String(Date.now() - 3600001));
    updateUsageHint();
    if (el("usageHint").hidden) throw Error("hint still hidden after one hour");
    const quota = left => ({ gpt: { windows: [{ label: "5-hour", percent_left: left, status: "ok" }] } });
    if (usageHintFor("Hi", "gpt", quota(25), Date.now())) throw Error("25% is not low");
    if (!usageHintFor("Hi", "gpt", quota(24), Date.now())) throw Error("missing 5-hour hint");
    el("chatInput").value = "@all Hello";
    updateUsageHint();
    if (!el("usageHint").textContent.includes("One AI")) throw Error("small hint");
    el("chatInput").value = "@all " + "x".repeat(170);
    updateUsageHint();
    if (!el("usageHint").textContent.includes("3x")) throw Error("all hint");
    if (usageHintFor("Hi", "all", {}, Date.now())) throw Error("unknown usage");
    SplitDeckSettings.init().open({ section: "ais" });
    el("usageHintsEnabled").click();
    if (!el("usageHint").hidden) throw Error("hints disabled");
    el("strengthMode").value = "save";
    el("strengthMode").dispatchEvent(new Event("change"));
  });
  await waitFor(() => currentState.project.strength_mode === "save", "save mode");
  await evalFn(() => {
    SplitDeckSettings.init().close();
    setViewMode("list");
  });
  await waitFor(() => nearBottom(el("feed")), "newest message");
  await new Promise(resolve => setTimeout(resolve, 500));
  await realClick("#messagesList article:last-child [data-play-msg]", "List Play");
  await waitFor(() => el("playNotice")?.textContent.includes("monthly limit"), "voice limit", 1000);
  await realClick("#playNotice button", "change limit");
  await waitFor(() => SplitDeckSettings.init().getSection() === "voice", "voice settings");
  await evalFn(() => {
    SplitDeckSettings.init().close();
    stopSpeaking();
    setViewMode("comic");
    document.querySelector("[data-comic-play]").click();
  });
  await waitFor(() => el("playNotice")?.textContent.includes("monthly limit"), "Comic fallback");
  await evalFn(() => {
    stopSpeaking();
    el("playNotice").remove();
    el("btnFocus").click();
    el("btnFocusPlay").click();
  });
  await waitFor(() => el("playNotice")?.textContent.includes("monthly limit"), "Focus fallback");
  await evalFn(() => {
    stopSpeaking();
    el("btnLeaveFocus").click();
    setViewMode("list");
    document.querySelector("#messagesList article:last-child [data-explain-msg]").click();
  });
  await waitFor(() => el("btnCoachPlay") || el("btnCoachStopVoice"), "coach");
  await evalFn(() => {
    stopSpeaking();
    el("playNotice")?.remove();
    el("btnCoachPlay").click();
  });
  await waitFor(() => el("playNotice")?.textContent.includes("monthly limit"), "Coach fallback");
  await evalFn(() => {
    stopSpeaking();
    el("btnReaderClose").click();
    el("playNotice")?.remove();
    playbackNotice(el("btnSend"), "", 89, 100);
    if (el("playNotice")) throw Error("early warning");
    playbackNotice(el("btnSend"), "", 90, 100);
    if (!el("playNotice")?.textContent.includes("90%")) throw Error("missing warning");
    el("playNotice").remove();
    playbackNotice(el("btnSend"), "", 95, 100);
    if (el("playNotice")) throw Error("repeated warning");
    el("chatInput").value = "keep draft";
    document.querySelector("#messagesList article:last-child .stronger").click();
  });
  await waitFor(() => !hasRequests() && currentState.messages.at(-1)?.auto_info?.level === "medium", "medium retry");
  await evalFn(() => document.querySelector("#messagesList article:last-child .stronger").scrollIntoView({behavior:"instant",block:"center"}));
  await new Promise(resolve => setTimeout(resolve, 600));
  await realClick("#messagesList article:last-child .stronger", "high retry");
  await waitFor(() => !hasRequests() && currentState.messages.at(-1)?.auto_info?.level === "high", "high retry");
  assert.ok(await evalFn(() => !document.querySelector("#messagesList article:last-child .stronger") &&
    currentState.messages.at(-2).content === "Hello" && el("chatInput").value === "keep draft"));
  // Exercise the robot with synthetic audio samples and local speech boundaries.
  await evalFn(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    // A solo answer deliberately has no host panel in Comic.
    currentState.messages.push({ id: 5000, sender: "claude", kind: "chat", content: "Second answer" });
    renderState();
    if (hostChoice !== "mask") swapHost();
    const canvas = document.querySelector(".living-face");
    const ctx = canvas.getContext("2d");
    let bars = 0, drop = 0;
    const rect = ctx.roundRect.bind(ctx), translate = ctx.translate.bind(ctx);
    ctx.roundRect = (...args) => {
      if (args[2] === 6 && args[3] > 6) bars++;
      return rect(...args);
    };
    ctx.translate = (x, y) => {
      if (x === 0 && y > 0 && y <= 44) drop = y;
      return translate(x, y);
    };
    for (const theme of ["punk", "alien"]) {
      el("deckLook").value = theme;
      el("deckLook").onchange();
      for (const view of ["comic", "list", "focus", "reader"]) {
        setViewMode(view === "list" ? "list" : "comic");
        if (view === "focus") el("btnFocus").click();
        if (view === "reader") document.querySelector('#comicGrid [data-seat="host"]').click();
        calmPref = false;
        syncMediaMotion();
        await wait(300);
        const selector = {comic:".comic-host-img",list:"#hostMask",focus:"#focusHost",reader:".comic-reader-host-img"}[view];
        const check = (ok, why) => { if (!ok) throw Error(theme + " " + view + " " + why); };
        check(canvas.previousElementSibling?.matches(selector) && canvas.offsetWidth, "missing robot");
        bars = drop = 0;
        hostFace.meter({ currentTime: 0 }, {
          connect() {}, disconnect() {},
          context: { createAnalyser: () => ({ getByteTimeDomainData: samples => samples.fill(152) }) }
        });
        hostFace.speak("gpt");
        await wait(300);
        check(bars >= 9 && drop > 20, "audio meter");
        hostFace.speak("");
        await wait(550);
        bars = 0;
        await wait(150);
        check(!bars, "mouth stayed open");
        hostFace.speak("gemini");
        for (let i = 0; i < 5; i++) { hostFace.boundary(); await wait(55); }
        check(bars >= 9, "speech boundaries");
        calmPref = true;
        syncMediaMotion();
        await wait(140);
        const still = canvas.toDataURL();
        hostFace.boundary();
        await wait(110);
        check(still === canvas.toDataURL(), "Calm movement");
        hostFace.speak("");
        if (view === "focus") el("btnLeaveFocus").click();
        if (view === "reader") el("btnReaderClose").click();
      }
    }
  });
};
