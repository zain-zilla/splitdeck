// Reuse the existing hint line, hourly limit and Settings preference.
window.SplitDeckRelay = (() => {
  let project, offers = {}, sequence = 0;
  async function refresh() {
    const id = currentProjectId, token = ++sequence;
    if (id !== project) offers = {};
    project = id;
    const providers = lastUsageData?.providers;
    if (!id || !providers || !seats.some(a => (tightestLimit(providers[a])?.percent_left ?? 100) < 15)) {
      offers = {};
      return;
    }
    try {
      const response = await api("/api/projects/" + id + "/handover");
      if (id !== currentProjectId || token !== sequence) return;
      offers = response;
      updateUsageHint();
    } catch { /* Usage advice must never hold up sending. */ }
  }

  function hint(target, providers, now) {
    const item = offers[target];
    if (!item || project !== currentProjectId || !providers) return;
    const low = tightestLimit(providers[target]);
    if (!low || low.percent_left >= 15 || low.reset_epoch * 1000 <= now) return;
    const key = "relay." + project + "." + item.message;
    const text = AGENT_META[target].name + " is at " + item.left + "%.";
    if (item.reset) {
      const time = new Date(item.reset * 1000).toLocaleTimeString("en-US", {hour:"numeric", minute:"2-digit"});
      return {key, text:text + " Wait until " + time.toLowerCase() + "."};
    }
    return {key, text, relay:item};
  }

  function button(line, item) {
    const pick = document.createElement("button");
    pick.type = "button";
    pick.textContent = "Hand over to " + AGENT_META[item.to].name + "?";
    pick.onclick = () => window.SplitDeckPass.prepare(item.message, "handover/" + item.message, pick);
    line.append(pick);
  }
  return {refresh, hint, button};
})();
