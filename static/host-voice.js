// Host voice lab settings and playback routing. The lab owns the DSP in voice-fx.js.
function parseHostVoice(line) {
  // The lab can prefix the settings with a preset name, e.g. "Just me (changed)."
  const match = /^Host voice:\s*(?:[^.,\r\n]+\.\s+)?(.+)$/i.exec(line.trim());
  if (!match) return null;
  const settings = {};
  for (const field of match[1].split(",")) {
    const part = /^(me|pitch|shadow|trio|metal|mask|space)\s+([+-]?\d+(?:\.\d+)?)$/.exec(field.trim());
    if (!part || Object.hasOwn(settings, part[1])) return null;
    const [, key, raw] = part;
    const n = Number(raw);
    if (key === "pitch" ? n < -7 || n > 5 : n < 0 || n > 100) return null;
    settings[key] = n;
  }
  return Object.keys(settings).length === 7 ? settings : null;
}

function createHostVoice(volume) {
  const defaults = typeof HOST_VOICE === "undefined" ? null : HOST_VOICE;
  const box = document.getElementById("hostVoiceSettings");
  const toggle = document.getElementById("hostCharacter");
  const error = document.getElementById("hostVoiceError");
  const stored = readStorage("splitdeck.hostVoice.settings", "");
  let settings = parseHostVoice(stored) || defaults;
  box.value = settings ? "Host voice: " + Object.entries(settings).map(([k,v]) => k + " " + v).join(", ") : "";
  // Host character starts OFF and ignores any legacy splitdeck.hostVoice.enabled key so old echo never returns.
  toggle.checked = readStorage("splitdeck.hostVoice.myVoiceEnabled", "0") === "1";

  let ctx, fx, gain, source, audio, room, impulse;
  let character = null; // a robot is speaking: his own sound, always on, whatever the switch for my voice says
  const active = () => character || settings, wanted = () => Boolean(character || toggle.checked);
  let drainingUntil = 0;
  let effected = false;
  let rerouteTimer;

  function setVolume(value) {
    volume = value;
    if (source) gain.gain.value = volume * (effected ? character?.gain || hostVoiceGain(settings) : 1);
    else if (audio) audio.volume = volume;
  }

  function prepare() {
    if (!ctx) {
      ctx = new AudioContext();
      gain = ctx.createGain();
      gain.connect(ctx.destination);
    }
    if (!fx && active() && typeof makeVoiceFx === "function") {
      // Keep a handle to the lab's room so Stop can discard the impulse history.
      const context = new Proxy(ctx, {
        get(target, key) {
          if (key === "createConvolver") return () => (room = target.createConvolver());
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
      fx = makeVoiceFx(context, active());
      impulse = room?.buffer;
    }
  }

  function disconnectEffect(drained = false) {
    if (!effected) return;
    effected = false;
    if (drained) return;
    if (room) room.buffer = null;
    // The short pitch and metal delays drain while the next request is in flight.
    drainingUntil = ctx.currentTime + 0.3;
  }

  function route() {
    clearTimeout(rerouteTimer);
    source.disconnect();
    if (wanted() && fx && ctx.currentTime >= drainingUntil) {
      if (room && !room.buffer) room.buffer = impulse;
      source.connect(fx.input);
      fx.output.connect(gain);
      effected = true;
    } else {
      disconnectEffect();
      fx?.output.disconnect();
      source.connect(gain);
      if (wanted() && fx) {
        rerouteTimer = setTimeout(route, 15 + 1000 * (drainingUntil - ctx.currentTime));
      }
    }
    setVolume(volume);
  }

  async function start(element, signal, robot = null) {
    audio = element;
    character = robot;
    audio.volume = volume;
    try {
      prepare();
      if (active()) fx?.set(active());
      if (ctx.state !== "running") {
        await Promise.race([ctx.resume(), new Promise(resolve => setTimeout(resolve, 200))]);
        if (ctx.state !== "running") return;
      }
      if (wanted() && drainingUntil > ctx.currentTime) {
        await new Promise(resolve => setTimeout(resolve, 15 + 1000 * (drainingUntil - ctx.currentTime)));
      }
      if (signal.aborted || audio !== element) return;
      source = ctx.createMediaElementSource(element);
      element.volume = 1;
      route();
    } catch {
      // A captured element cannot play directly. Bypass the effect through the volume gain.
      if (audio !== element || signal.aborted) return;
      if (source) {
        source.disconnect();
        source.connect(gain);
        effected = false;
      }
      setVolume(volume);
    }
  }

  function stop(drained = false) {
    clearTimeout(rerouteTimer);
    if (gain) gain.gain.value = 0;
    source?.disconnect();
    source = audio = null;
    disconnectEffect(drained);
  }

  toggle.onchange = () => {
    writeStorage("splitdeck.hostVoice.myVoiceEnabled", toggle.checked ? "1" : "0");
    if (source && !character) route();
  };
  box.oninput = () => {
    const next = parseHostVoice(box.value);
    error.hidden = Boolean(next);
    error.textContent = next ? "" : "Check the seven voice settings and their ranges.";
    box.setAttribute("aria-invalid", String(!next));
    if (!next) return;
    settings = next;
    writeStorage("splitdeck.hostVoice.settings", box.value.trim());
    if (character) return;
    fx?.set(settings);
    setVolume(volume);
  };

  return { start, stop, setVolume, get output() { return source ? gain : null; }, get tailMs() { return !effected ? 0 : character ? 180 : 2050; } };
}
