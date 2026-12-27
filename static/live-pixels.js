// The pixels behind the host in live mode. They show who is talking:
// my voice flows in, thinking goes round, the answer goes out in the colour of the AI.
// One canvas dot is one big square on the screen, so this costs almost nothing.
const livePixels = (() => {
  "use strict";
  const CELL = 13, FRAME = 45;
  const canvas = document.createElement("canvas");
  canvas.id = "livePixels";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  const on = () => readStorage("splitdeck.live.pixels", "on") !== "off";
  const quiet = () => calmPref || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  let read = null, timer = 0, picture = null, cells = [], size = "", drawn = "";
  let color = [160, 160, 160], loud = 0, mix = { idle: 1, in: 0, round: 0, out: 0 }, clock = 0, last = 0;

  // Where is every square, seen from the middle of the host?
  function measure() {
    const all = canvas.parentElement.getBoundingClientRect(), host = document.getElementById("liveHost").getBoundingClientRect();
    const key = [all.width, all.height, host.top, host.height].map(Math.round).join();
    if (key === size || !all.width || !host.height) return;
    size = key;
    canvas.width = Math.ceil(all.width / CELL);
    canvas.height = Math.ceil(all.height / CELL);
    picture = ctx.createImageData(canvas.width, canvas.height);
    const mx = canvas.width / 2 - .5, my = (host.top - all.top + host.height * .56) / CELL - .5, reach = host.height / CELL;
    cells = [];
    for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
      const dx = x - mx, dy = y - my, r = Math.hypot(dx, dy);
      const fade = Math.max(0, 1 - Math.max(0, r - reach * .3) / (reach * (dy > 0 ? .62 : 1.05)));
      if (fade <= 0) continue;
      const dice = Math.abs(Math.sin(x * 127.1 + y * 311.7) * 43758.5453) % 1;
      cells.push([(y * canvas.width + x) * 4, r, Math.atan2(dy, dx), fade * fade, dice]);
    }
  }

  function draw() {
    const now = performance.now(), step = Math.min(.12, (now - last) / 1000), still = quiet();
    last = now;
    const { phase, level, ink } = read();
    const want = { recording: "in", hearing: "round", asking: "round", speaking: "out" }[phase] || "idle";
    if (still && drawn === phase + ink + size) return;
    measure();
    if (!picture) return;
    drawn = phase + ink + size;
    const soft = still ? 1 : 1 - Math.exp(-step * 7);
    for (const key in mix) mix[key] += ((key === want ? 1 : 0) - mix[key]) * soft;
    const target = rgb(ink);
    color = color.map((c, i) => c + (target[i] - c) * soft);
    loud += (level - loud) * (still ? 1 : level > loud ? .65 : .18);
    clock += still ? 0 : step;
    const power = still ? .5 : loud, t = still ? 1 : clock, data = picture.data;
    data.fill(0);
    for (const [at, r, angle, fade, dice] of cells) {
      const twinkle = dice > .8 ? .5 + .5 * Math.sin(t * (.7 + dice) + dice * 99) : 0;
      const wave = Math.max(0, Math.sin(r * .52 + (mix.in > mix.out ? 1 : -1) * t * 7.5 + dice * .9));
      const talk = wave * wave * (.14 + power * 1.35) * (.35 + dice * .65);
      const spin = Math.max(0, Math.sin(angle * 3 + r * .3 - t * 3.4)) ** 3 * (.3 + dice * .5);
      const v = fade * (mix.idle * twinkle * .5 + (mix.in + mix.out) * talk + mix.round * spin * .8);
      if (v < .03) continue;
      const white = v > .62 ? (v - .62) * 1.3 : 0;
      data[at] = color[0] + (255 - color[0]) * white;
      data[at + 1] = color[1] + (255 - color[1]) * white;
      data[at + 2] = color[2] + (255 - color[2]) * white;
      data[at + 3] = Math.min(1, Math.round(v * 6) / 6 * .92) * 255;      // steps, so it looks like pixels and not like fog
    }
    ctx.putImageData(picture, 0, 0);
  }

  function start(parent, reader) {
    stop();
    canvas.hidden = !on();
    if (!on()) return;
    parent.prepend(canvas);
    read = reader;
    size = drawn = "";
    loud = 0;
    last = performance.now();
    timer = setInterval(draw, FRAME);
  }
  function stop() {
    clearInterval(timer);
    timer = 0;
  }
  return { start, stop, on, running: () => Boolean(timer), mix: () => ({ ...mix }) };
})();
