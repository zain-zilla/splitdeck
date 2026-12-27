// The dots behind the host in live mode, like the dots of a printed comic. They show who is talking:
// my voice flows in, thinking goes round, the answer goes out in the colour of the AI.
const livePixels = (() => {
  "use strict";
  const CELL = 11, FRAME = 40, BANDS = 6;
  const canvas = document.createElement("canvas");
  canvas.id = "livePixels";
  canvas.setAttribute("aria-hidden", "true");
  const ctx = canvas.getContext("2d");
  const on = () => readStorage("splitdeck.live.pixels", "on") !== "off";
  const quiet = () => calmPref || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const far = () => document.body.classList.contains("comic-theme-punk") ? [146, 62, 255] : [58, 110, 235];
  let read = null, timer = 0, cells = [], middle = null, size = "", drawn = "";
  let color = [160, 160, 160], loud = 0, mix = { idle: 1, in: 0, round: 0, out: 0 }, clock = 0, last = 0;

  // Where is every dot, seen from the middle of the host?
  function measure() {
    const all = canvas.parentElement.getBoundingClientRect(), host = document.getElementById("liveHost").getBoundingClientRect();
    const key = [all.width, all.height, host.top, host.height].map(Math.round).join();
    if (key === size || !all.width || !host.height) return;
    size = key;
    const sharp = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(all.width * sharp);
    canvas.height = Math.round(all.height * sharp);
    ctx.setTransform(sharp, 0, 0, sharp, 0, 0);
    const mx = all.width / 2, my = host.top - all.top + host.height * .5, reach = host.height;
    middle = { x: mx, y: my, reach, width: all.width, height: all.height };
    cells = [];
    // Every second row is moved by half a step, as in print.
    for (let row = 0, y = CELL / 2, end = host.bottom - all.top - 6; y < end; row++, y += CELL * .866) for (let x = row % 2 ? CELL : CELL / 2; x < all.width; x += CELL) {
      const dx = x - mx, dy = y - my, r = Math.hypot(dx, dy) / reach;
      const fade = Math.max(0, 1 - Math.max(0, r - .22) / (dy > 0 ? .5 : .78));
      if (fade <= .02) continue;
      const dice = Math.abs(Math.sin(x * 12.71 + y * 31.17) * 43758.5453) % 1;
      cells.push([x, y, r, Math.atan2(dy, dx), fade, dice, Math.min(BANDS - 1, Math.floor(r / .95 * BANDS))]);
    }
  }

  function draw() {
    const now = performance.now(), step = Math.min(.12, (now - last) / 1000), still = quiet();
    last = now;
    const { phase, level, ink } = read();
    const want = { recording: "in", hearing: "round", asking: "round", speaking: "out" }[phase] || "idle";
    if (still && drawn === phase + ink + size) return;
    measure();
    if (!middle) return;
    drawn = phase + ink + size;
    const soft = still ? 1 : 1 - Math.exp(-step * 6);
    for (const key in mix) mix[key] += ((key === want ? 1 : 0) - mix[key]) * soft;
    const target = rgb(ink);
    color = color.map((c, i) => c + (target[i] - c) * soft);
    loud += (level - loud) * (still ? 1 : level > loud ? .55 : .14);
    clock += still ? 0 : step;
    const power = still ? .5 : loud, t = still ? 1 : clock, end = far();
    ctx.clearRect(0, 0, middle.width, middle.height);

    const { x: mx, y: my, reach } = middle, busy = mix.in + mix.out + mix.round * .6;
    const glow = ctx.createRadialGradient(mx, my, reach * .08, mx, my, reach * (.62 + power * .14));
    glow.addColorStop(0, "rgba(" + color.map(Math.round) + "," + (.16 + busy * (.1 + power * .3)).toFixed(3) + ")");
    glow.addColorStop(.55, "rgba(" + color.map((c, i) => Math.round((c + end[i]) / 2)) + "," + (.05 + busy * (.04 + power * .12)).toFixed(3) + ")");
    glow.addColorStop(1, "rgba(" + end + ",0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, middle.width, middle.height);

    const paths = Array.from({ length: BANDS }, () => new Path2D());
    for (const [x, y, r, angle, fade, dice, band] of cells) {
      const breath = (.5 + .5 * Math.sin(r * 9 - t * .9 + Math.sin(angle * 2 + t * .3) * 1.4)) ** 2 * .34;
      const wave = (.5 + .5 * Math.sin(r * 25 + (mix.in > mix.out ? 1 : -1) * t * 6.5 + Math.sin(angle * 3) * .35)) ** 3;
      const spin = (.5 + .5 * Math.sin(angle * 2 + r * 8 - t * 3)) ** 4 * .6;
      const v = fade * (mix.idle * breath + (mix.in + mix.out) * wave * (.2 + power * 1.1) + mix.round * spin) * (.86 + dice * .14);
      const radius = Math.min(CELL * .47, Math.sqrt(v) * CELL * .5);
      if (radius < .7) continue;
      paths[band].moveTo(x + radius, y);
      paths[band].arc(x, y, radius, 0, 6.3);
    }
    paths.forEach((path, i) => {
      const k = i / (BANDS - 1);
      ctx.fillStyle = "rgba(" + color.map((c, n) => Math.round(c + (end[n] - c) * k ** .8)) + "," + (.82 - k * .3) + ")";
      ctx.fill(path);
    });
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
  return { start, stop, on, running: () => Boolean(timer), mix: () => ({ ...mix }), loud: () => loud };
})();
