// Live voice character for the SplitDeck host. Plain Web Audio, no library.
// Works with any source node: a loaded file here, the streamed MP3 player in SplitDeck.
// makeVoiceFx(ctx, settings) -> {input, output, set(settings)}
function makeVoiceFx(ctx, first) {
  const G = (v = 1) => { const g = ctx.createGain(); g.gain.value = v; return g; };
  const F = (type, freq, q = 0.7) => { const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; return f; };
  const D = (t) => { const d = ctx.createDelay(1); d.delayTime.value = t; return d; };
  const P = (v) => { const p = ctx.createStereoPanner(); p.pan.value = v; return p; };
  const chain = (...n) => { n.reduce((a, b) => (a.connect(b), b)); return n[n.length - 1]; };
  const ease = (param, v) => param.setTargetAtTime(v, ctx.currentTime, 0.03);

  // Pitch shifter: two moving delay lines that fade into each other.
  const T = 0.09, N = Math.round(T * ctx.sampleRate);
  const ramp = [0, 0.5].map((ph) => { const b = ctx.createBuffer(1, N, ctx.sampleRate), d = b.getChannelData(0); for (let i = 0; i < N; i++) d[i] = (i / N + ph) % 1; return b; });
  const fade = [0, 0.5].map((ph) => { const b = ctx.createBuffer(1, N, ctx.sampleRate), d = b.getChannelData(0); for (let i = 0; i < N; i++) d[i] = Math.sin(Math.PI * ((i / N + ph) % 1)) ** 2; return b; });
  const t0 = ctx.currentTime + 0.02;
  function shifter() {
    const input = G(), output = G(), parts = [];
    for (const i of [0, 1]) {
      const d = D(0.005), k = G(0), w = G(0), r = ctx.createBufferSource(), f = ctx.createBufferSource();
      r.buffer = ramp[i]; f.buffer = fade[i]; r.loop = f.loop = true;
      r.connect(k).connect(d.delayTime); f.connect(w.gain);
      input.connect(d).connect(w).connect(output);
      r.start(t0); f.start(t0); parts.push([d, k]);
    }
    return { input, output, set(semi) { const k = (1 - 2 ** (semi / 12)) * T; for (const [d, g] of parts) { ease(g.gain, k); ease(d.delayTime, 0.005 + Math.max(0, -k)); } } };
  }

  const input = F("highpass", 70), output = ctx.createDynamicsCompressor();
  output.threshold.value = -16; output.ratio.value = 4; output.attack.value = 0.004; output.release.value = 0.16;
  const dry = G(0), wet = G(0), bus = G();
  input.connect(dry).connect(output);

  const main = shifter(), low = shifter(), left = shifter(), right = shifter();
  for (const s of [main, low, left, right]) input.connect(s.input);
  main.output.connect(bus);
  const shadow = G(0); chain(low.output, F("lowpass", 1100), shadow, bus);
  const trioL = G(0), trioR = G(0);
  chain(left.output, D(0.018), trioL, P(-0.8), bus);
  chain(right.output, D(0.031), trioR, P(0.8), bus);

  // Metal: short tuned echoes, like speaking inside a pipe.
  const metal = G(0);
  for (const [t, fb] of [[0.0043, 0.78], [0.0061, 0.74], [0.0083, 0.7]]) {
    const d = D(t), g = G(fb); bus.connect(d); d.connect(g).connect(d); d.connect(metal);
  }
  const body = G(); bus.connect(body); metal.connect(body);

  // Mask: narrow band and a little grit.
  const clean = G(1), masked = G(0), grit = ctx.createWaveShaper(), c = new Float32Array(1025);
  for (let i = 0; i < 1025; i++) c[i] = Math.tanh((i / 512 - 1) * 3) / Math.tanh(3);
  grit.curve = c;
  body.connect(clean).connect(wet);
  chain(body, F("highpass", 420), F("lowpass", 3400), F("peaking", 1500, 1.4), grit, masked, wet);

  // Room.
  const room = ctx.createConvolver(), sec = 1.7, ir = ctx.createBuffer(2, sec * ctx.sampleRate, ctx.sampleRate);
  for (const ch of [0, 1]) { const d = ir.getChannelData(ch); let lp = 0; for (let i = 0; i < d.length; i++) { const x = i / d.length; lp += (Math.random() * 2 - 1 - lp) * (0.55 - 0.4 * x); d[i] = lp * Math.exp(-5 * x); } }
  room.buffer = ir;
  const space = G(0); chain(wet, D(0.02), room, space, output);
  wet.connect(output);

  function set(p) {
    const me = p.me / 100, q = (n) => p[n] / 100;
    ease(dry.gain, me); ease(wet.gain, 1 - me);
    main.set(p.pitch); low.set(p.pitch - 12); left.set(p.pitch - 5); right.set(p.pitch + 4);
    ease(shadow.gain, q("shadow") * 0.95);
    ease(trioL.gain, q("trio") * 0.8); ease(trioR.gain, q("trio") * 0.65);
    ease(metal.gain, q("metal") * 0.3);
    ease(clean.gain, 1 - q("mask")); ease(masked.gain, q("mask") * 0.8);
    ease(space.gain, q("space") * 0.9);
  }
  set(first);
  return { input, output, set };
}

// Zilla's own choice, 26 Dec 2026, from the Host voice lab.
const HOST_VOICE = { me: 40, pitch: -1, shadow: 16, trio: 1, metal: 5, mask: 25, space: 47 };
// The more effect, the quieter it gets. This lifts it back to the plain voice level
// (measured: 1.48 at me 65, 1.84 at me 40).
const hostVoiceGain = (p) => Math.min(2, 1 + (0.84 * (100 - p.me)) / 60);

// The robots have their own voices: speech through an old metal speaker. No echo.
const ROBOT_VOICES = {
  roadie: { me: 16, pitch: -4, shadow: 34, trio: 0, metal: 46, mask: 55, space: 0, gain: 1 },  // deep, inside a helmet
  tape: { me: 0, pitch: 1, shadow: 0, trio: 9, metal: 14, mask: 100, space: 0, gain: .6 },      // higher, an old radio
};
