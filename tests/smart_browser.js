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
  await waitFor(() => !busy && currentState.messages.at(-1)?.auto_info?.level === "medium", "medium retry");
  await evalFn(() => document.querySelector("#messagesList article:last-child .stronger").scrollIntoView({behavior:"instant",block:"center"}));
  await new Promise(resolve => setTimeout(resolve, 600));
  await realClick("#messagesList article:last-child .stronger", "high retry");
  await waitFor(() => !busy && currentState.messages.at(-1)?.auto_info?.level === "high", "high retry");
  assert.ok(await evalFn(() => !document.querySelector("#messagesList article:last-child .stronger") &&
    currentState.messages.at(-2).content === "Hello" && el("chatInput").value === "keep draft"));
};
