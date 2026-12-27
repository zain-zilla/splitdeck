// Geometry in the 944 by 1120 coordinate space of the supplied portraits.
const hostFace = (() => {
  "use strict";
const COL={punk:{claude:"#ff9142",gemini:"#8fb6ff",gpt:"#5fdca2",host:"#d9a6ff"},alien:{claude:"#ff9a68",gemini:"#8fb6ff",gpt:"#6fe3ae",host:"#cfe8ff"}};
// one eye: w half width, u upper lid, l lower lid, r tilt (+ = strict, - = worried), p pupil
const F={
 rest:{n:"Resting",t:"Nothing is happening. It breathes, blinks and follows your finger.",e:{w:34,u:5,l:18,r:9,p:3.4},k:{w:28,u:9,l:12},m:{a:.35,c:0,s:1},cup:.12},
 listen:{n:"Listening",t:"You are speaking. Eyes open, head to the side, headphones glow.",e:{w:35,u:17,l:21,r:3,p:7},k:{w:30,u:17,l:17},m:{a:.1,c:3,s:.7},tilt:4,cup:.75},
 think:{n:"Thinking",t:"The AIs are working. The eyes look around slowly.",e:{w:33,u:7,l:13,r:4,p:3},k:{w:30,u:14,l:15},m:{a:.15,c:0,s:.6,dots:1},tilt:-3,cup:.2,look:1},
 speak:{n:"Speaking",t:"The mouth moves with the voice. The AI that is talking has its eye open, the others close theirs.",e:{w:34,u:9,l:19,r:6,p:4.4},k:{w:29,u:12,l:14},m:{a:1,c:2,s:1.12},cup:.3,talk:1},
 happy:{n:"Good news",t:"Tests passed, a job is done.",e:{w:35,u:27,l:-13,r:-3,p:0},k:{w:29,u:21,l:-10},m:{a:.5,c:22,s:1.25},cup:.5,hop:1},
 worry:{n:"Worried",t:"Something needs you: NOT SAFE, an error or your OK. The words always say it too.",e:{w:32,u:14,l:17,r:-17,p:2.6},k:{w:27,u:16,l:12},m:{a:.3,c:-15,s:.9,shake:1},tilt:-2,cup:.1},
 wow:{n:"Surprised",t:"A new idea, or something it did not expect.",e:{w:33,u:27,l:28,r:0,p:4},k:{w:28,u:25,l:25},m:{a:1.1,c:0,s:.32},cup:.45,up:14},
 music:{n:"Music",t:"Your music plays. It nods with the beat.",e:{w:35,u:3,l:13,r:7,p:3.4},k:{w:29,u:4,l:9},m:{a:.55,c:9,s:1.1},cup:.9,beat:1},
 laugh:{x:1,n:"Laughing",t:"You made a joke, or something went funny.",e:{w:36,u:30,l:-15,r:-4,p:0},k:{w:30,u:23,l:-11},m:{a:1.5,c:26,s:1.3,ha:1},tilt:3,cup:.5},
 wink:{x:1,n:"Wink",t:"A small joke, or a tip only for you.",e:{w:35,u:9,l:19,r:5,p:4.4},e2:{w:36,u:20,l:-10,r:-2,p:0},k:{w:29,u:11,l:14},m:{a:.45,c:17,s:1.05},tilt:5,cup:.35},
 love:{x:1,n:"Love it",t:"You finished a song or shipped something.",e:{w:35,u:16,l:18,r:0,p:0},k:{w:29,u:21,l:-10},m:{a:.5,c:20,s:1.1},cup:.7,heart:1,hop:1},
 roll:{x:1,n:"Eye roll",t:"The same error again. This is the facepalm without hands.",e:{w:34,u:8,l:20,r:3,p:4.6},k:{w:29,u:9,l:16},m:{a:.12,c:-5,s:.8},tilt:-4,cup:.1,roll:1},
 conf:{x:1,n:"Confused",t:"It did not understand you, or a fact is missing.",e:{w:35,u:19,l:21,r:-6,p:4},e2:{w:31,u:2,l:12,r:10,p:3.2},k:{w:28,u:15,l:11},m:{a:.3,c:0,s:.9,shake:2.4},tilt:8,cup:.15},
 sad:{x:1,n:"Sad",t:"A test failed, or a job was lost.",e:{w:33,u:5,l:16,r:-21,p:3},k:{w:27,u:3,l:12},m:{a:.2,c:-18,s:.8},tilt:-3,cup:.05,up:-10,tear:1},
 sleep:{x:1,n:"Sleepy",t:"You were away for a long time. It wakes up when you come back.",e:{w:34,u:-5,l:11,r:0,p:0},k:{w:28,u:-4,l:9},m:{a:.12,c:0,s:.5},tilt:7,cup:.03,up:-8,slow:1}};

  const byId = id => document.getElementById(id);
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  canvas.className = "living-face";
  const ctx = canvas.getContext("2d");
  const eyes = [[420,631,1,"claude"], [523,631,-1,"gpt"], [471.6,566,0,"gemini"]];
  // Painted irises, the same ones as in the logo. Until they are loaded the eye is one flat colour.
  const iris = {};
  for (const name of ["claude","gemini","gpt"]) {
    iris[name] = new Image();
    iris[name].onload = () => { last = 0; if (visible) frame(); };
    iris[name].src = "/static/look/iris_"+name+".webp";
  }
  function paintEye(name,w,u,l,p,px,py) {
    const top = -u, low = l;
    ctx.shadowBlur = 0;
    // The iris is a little bigger than the eye and moves with the look.
    const r = w*1.12;
    ctx.drawImage(iris[name],px*.55-r,py*.7+(low+top)*.12-r,r*2,r*2);
    // The lid throws a shadow on the glass.
    const shade = ctx.createLinearGradient(0,top,0,low);
    shade.addColorStop(0,"rgba(4,1,8,.72)");
    shade.addColorStop(.38,"rgba(4,1,8,.10)");
    shade.addColorStop(1,"rgba(4,1,8,.18)");
    ctx.fillStyle = shade;
    ctx.fillRect(-w,top-4,w*2,low-top+8);
    if (p) {
      const h = Math.max(14,(low-top)*.62), slit = new Path2D(`M${px} ${py-h}Q${px+p*2} ${py} ${px} ${py+h}Q${px-p*2} ${py} ${px} ${py-h}Z`);
      ctx.strokeStyle = "rgba(255,246,214,.55)";
      ctx.lineWidth = 2;
      ctx.stroke(slit);
      ctx.fillStyle = "#040107";
      ctx.fill(slit);
    }
    ctx.fillStyle = "rgba(255,255,255,.92)";
    ctx.beginPath();
    ctx.ellipse(px*.3-w*.27,top*.35+low*.02,w*.075,w*.10,-.5,0,7);
    ctx.fill();
  }
  const heart = new Path2D("M0 25C-13 13 -31 3 -30 -10C-29 -25 -8 -27 0 -11C8 -27 29 -25 30 -10C31 3 13 13 0 25Z");
  const jokes = ["laugh","wink","love","sad","music"];
  const health = /\b(health|medical|medicine|doctor|symptoms?|diagnosis|pain|hospital|illness|injury|medications?|pills?|dose|dosage|suicid\w*|emergency|blood|cancer|diabetes|pregnan\w*|therapy|mental|depression|anxiety|sick|heart attack)\b/i;
  let portrait, visible = false, timer, reset, idle, last = 0;
  let reaction = "", working = false, speaking = "", sleepy = false, blocked = false, serious = false, listening = false;
  let previous = "", pending = false, blinkAt = 2, pointer, gx = 0, gy = 0;
  let analyser, audio, context, meterSource, boundary = 0, timings = [];
  const samples = new Uint8Array(512);
  const calm = () => document.body.classList.contains("calm") || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const look = () => document.body.classList.contains("comic-theme-punk") ? "punk" : "alien";
  const face = () => speaking ? "speak" : listening ? "listen" : reaction || (working ? "think" : sleepy ? "sleep" : "rest");

  function pulse(key) {
    if (blocked && (jokes.includes(key) || key === "happy")) return;
    clearTimeout(reset);
    reaction = key;
    reset = setTimeout(() => { reaction = ""; refresh(); },4000);
    refresh();
  }

  function update(state) {
    const {messages,project,approvals,missing_cards} = state;
    const tail = messages.slice(Math.max(0,messages.findLastIndex(m => m.sender === "zilla")));
    const errors = tail.filter(m => m.kind === "error");
    const text = tail.map(m => m.content).join("\n");
    const needsOK = approvals.some(a => a.status === "pending");
    const gate = project.last_gate;
    const unsafe = gate?.passed === false || /NOT SAFE/i.test(gate?.verdict || "") || /\bNOT SAFE\b/i.test(text);
    serious = Boolean(unsafe || errors.length || health.test(text));
    blocked = serious || needsOK;
    if (blocked && jokes.includes(reaction)) reaction = "";
    const key = JSON.stringify([project.id,tail.at(-1)?.id,gate?.verdict,needsOK,missing_cards.length]);
    if (key === previous) return;
    previous = key;
    const completed = pending && !needsOK && approvals.every(a => a.status === "approved");
    pending = needsOK;
    const repeated = errors.length && messages.filter(m => m.kind === "error" && m.content === errors.at(-1).content).length;
    if (unsafe || needsOK || errors.length) pulse(repeated >= 3 && !unsafe && !health.test(text) ? "roll" : "worry");
    else if (missing_cards.some(m => !m.resolved) || /\bMISSING\b/.test(text)) pulse("conf");
    else if (/strongly disagree|sharp disagreement|disagree strongly/i.test(text) ||
             (/\bYES\b/i.test(text) && /\bNO\b/i.test(text))) pulse("wow");
    else if (completed || gate?.passed || /^SAFE/.test(gate?.verdict || "")) pulse("happy");
    else if (reaction !== "happy") { reaction = ""; refresh(); }
  }

  function wake() {
    clearTimeout(idle);
    if (sleepy) { sleepy = false; refresh(); }
    idle = setTimeout(() => { sleepy = true; refresh(); },600000);
  }
  for (const event of ["keydown","pointermove","pointerdown","wheel"]) document.addEventListener(event,wake,{passive:true});
  wake();
  byId("chatInput").addEventListener("input", () => pulse("listen"));
  for (const key of jokes) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = F[key].n;
    button.onclick = () => {
      if (blocked || health.test(byId("chatInput").value)) return;
      byId("btnCloseComicMore").click();
      pulse(key);
    };
    byId("faceButtons").append(button);
  }

  function meter(element, source) {
    audio = element;
    timings = [];
    analyser = null;
    try {
      if (!source) {
        context ??= new AudioContext();
        if (context.state !== "running") {
          context.resume().catch(() => {});
          return;
        }
        source = context.createMediaElementSource(element);
        source.connect(context.destination);
      }
      analyser = source.context.createAnalyser();
      analyser.fftSize = samples.length;
      source.connect(analyser);
      meterSource = source;
    } catch { analyser = null; }
  }

  function loudness() {
    if (analyser) {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += (v-128)**2;
      return Math.min(1,Math.sqrt(sum/samples.length)/24);
    }
    const time = audio?.currentTime || 0;
    const letter = timings.find(([start,end]) => start <= time && time < end);
    if (letter) return Math.sin(Math.PI*(time-letter[0])/(letter[1]-letter[0]));
    return Math.max(0,1-(performance.now()-boundary)/180);
  }

  // Left and right, for both hosts: small while resting, clear while thinking and talking.
  function sway(key,t) {
    const [turn,side,speed] = {rest:[2,11,.6],sleep:[1,4,.35],think:[3,17,.95],speak:[3.4,14,1.45],listen:[1.2,5,.8]}[key] || [2.4,10,1.3];
    const wave = Math.sin(t*speed)+(key==="speak" ? .35*Math.sin(t*2.9) : 0);
    return {turn:turn*wave,side:side*wave};
  }

  // Hands while talking: a new one about every 3 seconds, with a pause in between.
  const TALK = ["","wave","","shrug","","thumb"];
  let talkStart = 0;
  function talkHand(now) {
    const step = Math.floor((now-talkStart+900)/1600);
    const hand = TALK[step%TALK.length];
    return blocked && hand === "thumb" ? "" : hand; // no thumbs up while something waits for me
  }

  function drawHood(f,t,still,L) {
    const colors = COL[look()];
    const sin = Math.sin, cos = Math.cos, move = sway(face(),t);
    const beat = .5+.5*cos(t*Math.PI*4);
    const nod = f.beat && !still ? beat**3*11 : 0;
    const hop = f.hop && !still ? Math.abs(sin(t*3.2))*7*Math.max(.25,sin(t*.9)) : 0;
    const breath = still ? 0 : f.m.ha ? sin(t*16)*2.4 : sin(t*(f.slow?.8:1.25))*(f.slow?5:2.6);
    const tilt = (f.tilt||0)+(still?0:move.turn+(f.beat?sin(t*Math.PI)*2.4:0));
    ctx.translate(472+gx*.25+(still?0:move.side),1090+breath+nod-hop-(f.up||0));
    ctx.rotate(tilt*Math.PI/180);
    ctx.translate(-472,-1090);
    ctx.drawImage(portrait,0,0,944,1120);
    const color = colors[speaking] || colors.host;
    for (const x of [234,714]) {
      const glow = ctx.createRadialGradient(x,616,0,x,616,78);
      glow.addColorStop(0,"white");
      glow.addColorStop(.35,color);
      glow.addColorStop(1,"transparent");
      ctx.fillStyle = glow;
      ctx.globalAlpha = f.cup*(still ? 1 : f.beat ? .45+.55*beat**2 : f.talk ? .5+L*.5 : .85+.15*sin(t*2));
      ctx.fillRect(x-78,538,156,156);
    }
    ctx.globalAlpha = 1;
    const blink = !still && t>blinkAt ? Math.max(.06,Math.abs((t-blinkAt)/.085-1)) : 1;
    for (const [x,y,side,name] of eyes) {
      const shut = f.talk && speaking !== "host" && speaking !== name;
      const eye = !side ? {...f.k,r:0,p:f.e.p*.85} : side<0 && f.e2 ? f.e2 : f.e;
      const lid = eye.l<0 || eye.u<0 ? 1 : blink;
      const w = eye.w*(shut?.96:1), u = shut ? -5 : eye.u*lid, l = shut ? 11 : eye.l*lid;
      ctx.save();
      ctx.translate(x+gx*.45,y+gy*.45);
      ctx.rotate((shut?-2:eye.r)*side*Math.PI/180);
      // Bigger than before, so one can see the iris.
      const scale = 1.2*(f.heart && side && !still ? 1+.07*sin(t*4) : speaking===name ? 1.08+L*.05 : 1);
      ctx.scale(scale,scale);
      const path = f.heart && side ? heart : new Path2D('M'+(-w)+' 0Q0 '+(-2*u)+' '+w+' 0Q0 '+(2*l)+' '+(-w)+' 0Z');
      ctx.fillStyle = ctx.shadowColor = colors[name];
      ctx.shadowBlur = 5;
      ctx.fill(path);
      if (!shut && eye.p) {
        const px = gx*(!side && f.look?-.8:.85), py = gy*.5+(l-u)*.3;
        ctx.save();
        ctx.clip(path);
        if (iris[name].naturalWidth) paintEye(name,w,u,l,eye.p,px,py);
        else {
          ctx.shadowBlur = 0;
          ctx.fillStyle = "#050208";
          ctx.beginPath();
          ctx.ellipse(px,py,eye.p,30,0,0,7);
          ctx.fill();
        }
        ctx.restore();
        // A fine metal lid, heavier on top.
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "rgba(206,198,220,.55)";
        ctx.lineWidth = 1.1;
        ctx.stroke(path);
        ctx.strokeStyle = "rgba(214,206,228,.9)";
        ctx.lineWidth = 2;
        ctx.stroke(new Path2D('M'+(-w)+' 0Q0 '+(-2*u)+' '+w+' 0'));
      }
      ctx.restore();
    }
    ctx.fillStyle = ctx.shadowColor = color;
    ctx.shadowBlur = 2;
    for (let i=0;i<17;i++) {
      const z=(i-8)/8, env=Math.exp(-z*z*2.2);
      let h=5+f.m.a*34*env*(still?.8:.8+.2*sin(t*1.6+i));
      if (f.talk) h=6+L*46*env*(still?.8:.55+.45*Math.abs(sin(t*(6+i%5)+i*1.7)));
      if (f.m.dots) h=5+(still?4:Math.max(0,sin(t*3-i*.55))*15);
      if (f.beat) h=6+34*env*(still?.6:(.35+.65*beat**2)*(.6+.4*Math.abs(sin(i*2.1+t*2))));
      if (f.m.ha && !still) h*=.55+.45*Math.abs(sin(t*8));
      const x=471.6+gx*.4+z*50*f.m.s;
      const y=699+gy*.3+f.m.c*(.5-z*z)+(f.m.shake&&!still?sin(t*5+i*.9)*1.6*f.m.shake:0);
      ctx.beginPath();
      ctx.roundRect(x-2.3,y-h/2,4.6,h,2.3);
      ctx.fill();
    }
    if (f.tear) {
      ctx.fillStyle="#bfe0ff";
      ctx.beginPath();
      ctx.ellipse(408+gx*.45,656+(still?14:(t*.42%1)*52),4.5,7.5,0,0,7);
      ctx.fill();
    }
  }

  const poses = new Map();
  let currentPose = "rest", oldPose = "rest", changed = 0;
  const opening = performance.now();
  function loadPoses() {
    if (poses.size) return;
    const rest = new Image();
    poses.set("rest",rest);
    rest.onload = () => {
      for (const key of ["wave","thumb","palm","shrug","rock","shut","only_c","only_g","only_p"]) {
        const image = new Image();
        poses.set(key,image);
        image.onload = () => { if (hostChoice === "mask" && visible) frame(); };
        image.src = "/static/look/robot/"+key+".webp";
      }
      frame();
    };
    rest.src = "/static/look/robot/rest.webp";
  }

  // The chin plate and the dark space behind it, in the 944 by 1120 space of the robot pictures.
  const chin = new Path2D("M412 629L420 624L463 643L503 626L509 622L515 632L513 645L505 693L502 697L471 716L463 716L432 699L428 692L413 645Z");
  const throat = new Path2D("M418 628L463 640L508 626L509 668L471 702L440 692L424 662Z");
  let jaw = 0;
  function drawJaw(image,t,still,color) {
    const drop = jaw*44;
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.fill(chin);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#0b080d";
    ctx.fill(throat);
    ctx.fillStyle = ctx.shadowColor = color;
    ctx.shadowBlur = 6;
    for (let i=0;i<9;i++) {
      const z = (i-4)/4, h = 6+jaw*(58-30*Math.abs(z))*(still ? .8 : .6+.4*Math.abs(Math.sin(t*(7+i%4)+i*1.9)));
      ctx.beginPath();
      ctx.roundRect(463+z*36-3,630+drop*.55-11*Math.abs(z)-h/2,6,h,3);
      ctx.fill();
    }
    ctx.shadowBlur = 0;
    ctx.translate(0,drop);
    ctx.clip(chin);
    ctx.drawImage(image,0,0);
    ctx.restore();
  }

  function drawRobot(key,t,still,L,now) {
    const voice = {claude:"only_c",gemini:"only_g",gpt:"only_p"}[speaking];
    const gesture = {happy:"thumb",roll:"palm",conf:"shrug",music:"rock",love:"rock"}[key];
    const greeting = !still && now-opening < 4000 && !blocked && key==="rest";
    const blink = !still && t>blinkAt && t<blinkAt+.17;
    const hand = speaking && !still && !serious ? talkHand(now) : "";
    const pose = hand || voice || gesture || (greeting ? "wave" : blink ? "shut" : "rest");
    if (pose !== currentPose && poses.get(pose)?.naturalWidth) {
      oldPose = currentPose;
      currentPose = pose;
      changed = now;
    }
    canvas.dataset.pose = currentPose;
    const mix = still ? 1 : Math.min(1,(now-changed)/150);
    const breath = still ? 1 : 1+.009*Math.sin(t*1.25);
    const f = F[key], move = sway(key,t);
    const hop = !still && key==="happy" ? Math.abs(Math.sin(t*3.6))*16 : 0;
    ctx.translate(472+(still?0:move.side),1110+(still?0:5*Math.sin(t*1.25))-hop);
    ctx.rotate(((f.tilt||0)*.7+(still?0:move.turn))*Math.PI/180);
    ctx.scale(1,breath);
    ctx.translate(-472,-1120);
    if (mix<1) {
      ctx.globalAlpha = 1-mix;
      ctx.drawImage(poses.get(oldPose),0,0);
      ctx.globalCompositeOperation = "lighter";
    }
    ctx.globalAlpha = mix;
    ctx.drawImage(poses.get(currentPose)?.naturalWidth ? poses.get(currentPose) : portrait,0,0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    // The hands come from the gesture picture, the eyes still show which AI is talking.
    if (hand && voice && currentPose === hand && poses.get(voice)?.naturalWidth) {
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(463,425,150,128,0,0,7);
      ctx.clip();
      ctx.drawImage(poses.get(voice),0,0);
      ctx.restore();
    }
    // The chin follows the voice down fast and up a little slower.
    jaw += ((speaking ? L : 0)-jaw)*(still ? 1 : L>jaw ? .75 : .4);
    if (jaw > .02) drawJaw(poses.get(currentPose)?.naturalWidth ? poses.get(currentPose) : portrait,t,still,COL[look()][speaking] || COL[look()].host);
    if (speaking) {
      ctx.globalAlpha = .25+L*.7;
      for (const x of [213,750]) {
        const glow = ctx.createRadialGradient(x,442,0,x,442,125);
        glow.addColorStop(0,COL[look()][speaking] || COL[look()].host);
        glow.addColorStop(1,"transparent");
        ctx.fillStyle = glow;
        ctx.fillRect(x-125,317,250,250);
      }
    }
    return mix<1 || jaw>.02;
  }

  function frame() {
    clearTimeout(timer);
    if (canvas.hidden || !visible || document.hidden || !portrait?.isConnected || !portrait.naturalWidth) return;
    const now = performance.now(), still = calm(), key = face(), f = F[key];
    if (!still && now-last < 34) { timer = setTimeout(frame,35-(now-last)); return; }
    last = now;
    const t = still ? 0 : now/1000;
    if (t > blinkAt+.17) blinkAt = t+2.4+Math.random()*3.6;
    const x = f.roll ? Math.cos(t*1.5+Math.PI)*17 : f.look ? Math.sin(t*.8)*15 : pointer ? pointer[0]*13 : Math.sin(t*.35)*4;
    const y = f.roll ? -6-Math.abs(Math.sin(t*1.5))*15 : f.look ? -7+Math.sin(t*.47)*5 : pointer ? pointer[1]*8 : 0;
    gx = still ? 0 : gx+(x-gx)*.2;
    gy = still ? 0 : gy+(y-gy)*.2;
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.save();
    const scale = Math.min(canvas.width/944,canvas.height/1120);
    ctx.translate((canvas.width-944*scale)/2,canvas.height-1120*scale);
    ctx.scale(scale,scale);
    const volume = still ? .6 : speaking ? loudness() : 0;
    const robot = hostChoice === "mask";
    const blending = robot && drawRobot(key,t,still,volume,now);
    if (!robot) drawHood(f,t,still,volume);
    ctx.restore();
    if (!still) {
      const interval = blending || speaking || t>blinkAt-.2 ? 42 : key==="rest" || key==="sleep" ? 80 : 50;
      timer = setTimeout(frame,interval);
    }
  }

  // One small button next to the host, wherever he is: Comic, List, Focus, big reader and live mode.
  const swap = document.createElement("button");
  swap.type = "button";
  swap.id = "hostSwap";
  swap.textContent = "\u21c4";
  swap.title = "Change host";
  swap.setAttribute("aria-label",swap.title);
  for (const name of ["pointerdown","keydown"]) swap.addEventListener(name,e => e.stopPropagation());
  swap.addEventListener("click",e => {
    e.stopPropagation();
    e.preventDefault();
    window.swapHost();
    swap.focus({preventScroll:true});
  });
  function placeSwap() {
    // Never inside another button: in List the whole host picture is one.
    const home = portrait.closest("button")?.parentElement || portrait.parentElement;
    const small = portrait.offsetWidth < 110;
    swap.classList.toggle("beside",small);
    if (small) {
      if (canvas.nextElementSibling !== swap) canvas.after(swap);
      swap.style.cssText = "";
      return;
    }
    if (swap.parentElement !== home) home.append(swap);
    const face = portrait.getBoundingClientRect(), base = (swap.offsetParent || document.body).getBoundingClientRect();
    const w = Math.min(face.width,face.height*944/1120), middle = face.left+face.width/2;
    const box = home.getBoundingClientRect();
    // In the narrow List the chat covers his lower half. Stay in the part one can see.
    const sheet = home.closest(".stage") && document.querySelector(".panel-wrap")?.getBoundingClientRect();
    const floor = sheet && sheet.left < face.right && sheet.top < face.bottom ? sheet.top : box.bottom+60;
    let x = middle+w*.34;
    // No room on his right: left of him in List. In Comic his bubble is there, so over his shoulder.
    if (x > box.right-50) x = sheet ? middle-w*.34-44 : box.right-50;
    const y = Math.min(face.bottom-Math.max(50,face.height*.26),floor-56);
    swap.style.left = Math.round(x-base.left+(swap.offsetParent?.scrollLeft || 0))+"px";
    swap.style.top = Math.round(y-base.top+(swap.offsetParent?.scrollTop || 0))+"px";
  }

  function resize() {
    if (!portrait || !portrait.offsetWidth) return;
    const w = portrait.offsetWidth, h = portrait.offsetHeight;
    const width = Math.min(w > 300 ? 780 : 420,Math.round(w*Math.max(1.5,Math.min(2,window.devicePixelRatio || 1)))), height = Math.round(width*h/w);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      last = 0;
    }
    placeSwap();
    Object.assign(canvas.style,{left:portrait.offsetLeft+"px",top:portrait.offsetTop+"px",width:w+"px",height:h+"px"});
    frame();
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.target === portrait) {
      visible = entry.isIntersecting;
      if (visible) resize(); else clearTimeout(timer);
    }
  });
  const size = new ResizeObserver(resize);

  function refresh() {
    const reader = byId("comicReader");
    const next = document.body.classList.contains("live-mode") ? byId("liveHost") : document.body.classList.contains("code-room-mode") ? null : reader.offsetWidth ? reader.querySelector(".comic-reader-host-img") :
      document.body.classList.contains("focus-mode") ? byId("focusHost") :
      document.body.classList.contains("view-list") ? byId(hostChoice === "mask" ? "hostMask" : "hostHood") :
      document.querySelector("#comicGrid .comic-host-img");
    const key = face();
    canvas.dataset.face = key;
    canvas.setAttribute("aria-label",F[key].n);
    canvas.title = F[key].n;
    byId("faceStatus").textContent = F[key].n;
    if (portrait !== next) {
      clearTimeout(timer);
      portrait?.classList.remove("face-base");
      observer.disconnect();
      size.disconnect();
      visible = false;
      canvas.remove();
      swap.remove();
      portrait = next;
      if (!portrait) return;
      portrait.after(canvas);
      portrait.classList.add("face-base");
      portrait.onload = resize;
      observer.observe(portrait);
      size.observe(portrait);
    }
    if (!portrait) return;
    if (hostChoice === "mask") loadPoses();
    const src = hostChoice === "mask" ? "/static/look/robot/rest.webp" : "/static/look/"+look()+"_blank.webp";
    if (portrait.getAttribute("src") !== src) portrait.src = src;
    resize();
  }
  const watch = new MutationObserver(refresh);
  watch.observe(document.body,{attributes:true,attributeFilter:["class"]});
  watch.observe(byId("comicReader"),{attributes:true,attributeFilter:["class","hidden","style"]});
  watch.observe(byId("comicGrid"),{childList:true});
  document.addEventListener("visibilitychange",refresh);
  window.addEventListener("resize",refresh);
  document.addEventListener("pointermove",e => {
    if (!visible || calm()) return;
    const box = canvas.getBoundingClientRect();
    pointer = [Math.max(-1,Math.min(1,(e.clientX-box.x)/box.width*2-1)),Math.max(-1,Math.min(1,(e.clientY-box.y)/box.height*2-1.1))];
  });
  return {update,refresh,meter,loudness,pulse,
    listen(value) { if (listening !== value) { listening = value; refresh(); } },
    busy(value) { working = value; if (working) reaction = ""; refresh(); },
    speak(seat) {
      if (seat && seat !== speaking) talkStart = performance.now();
      speaking = seat;
      if (!seat && (!audio || audio.ended || !voiceSpeaking)) {
        try { if (analyser) meterSource?.disconnect(analyser); } catch { /* already detached */ }
        audio = meterSource = analyser = null;
      }
      refresh();
    },
    boundary() { boundary = performance.now(); },
    alignment(a) {
      a.character_start_times_seconds?.forEach((start,i) => {
        if (a.characters?.[i]?.trim()) timings.push([start,a.character_end_times_seconds[i]]);
      });
    }
  };
})();
