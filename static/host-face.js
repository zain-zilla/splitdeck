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
  const page = canvas.getContext("2d");
  let ctx = page;
  const eyes = [[420,631,1,"claude"], [523,631,-1,"gpt"], [471.6,566,0,"gemini"]];
  // Painted irises, the same ones as in the logo. Until they are loaded the eye is one flat colour.
  const iris = {};
  for (const name of ["claude","gemini","gpt"]) {
    iris[name] = new Image();
    iris[name].onload = () => { last = 0; if (visible) frame(); };
    iris[name].src = "/static/look/iris_"+name+".webp";
  }
  // The robots have old, warm colours, like lit radio tubes. The hood keeps his own.
  const TUBES = {claude:"#dc6f22",gpt:"#83a648",gemini:"#5f8fae",host:"#c0708c",lid:["#5d3d26","#c79a62"]};
  const isRobot = () => hostChoice !== "hood";
  const palette = () => isRobot() ? TUBES : COL[look()];
  const irisReady = name => iris[name].complete && iris[name].naturalWidth;
  const warm = {};
  function warmIris(name) {
    if (warm[name]) return warm[name];
    const picture = iris[name], c = document.createElement("canvas");
    c.width = picture.naturalWidth;
    c.height = picture.naturalHeight;
    const x = c.getContext("2d");
    x.drawImage(picture,0,0);
    const data = x.getImageData(0,0,c.width,c.height), p = data.data, tone = [1.19,.97,.73];
    for (let i=0;i<p.length;i+=4) {
      const grey = (p[i]+p[i+1]+p[i+2])/3;
      for (let k=0;k<3;k++) p[i+k] = 255*Math.max(0,(grey+(p[i+k]-grey)*.66)/255)**1.4*tone[k];
    }
    x.putImageData(data,0,0);
    return warm[name] = c;
  }
  // A colour, half way to warm white.
  const hot = (hex,k) => "rgb("+[255,228,186].map((v,i) => Math.round(parseInt(hex.slice(i*2+1,i*2+3),16)*(1-k)+v*k)).join(",")+")";

  function paintEye(name,w,u,l,p,px,py,lamp) {
    const top = -u, low = l;
    ctx.shadowBlur = 0;
    // The iris is a little bigger than the eye and moves with the look.
    const r = w*1.12;
    ctx.drawImage(lamp ? warmIris(name) : iris[name],px*.55-r,py*.7+(low+top)*.12-r,r*2,r*2);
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
    ctx.fillStyle = lamp ? "rgba(255,226,180,.8)" : "rgba(255,255,255,.92)";
    ctx.beginPath();
    ctx.ellipse(px*.3+w*(lamp ? lamp[0]*.5 : -.27),top*.35+low*.02,w*.075,w*.10,-.5,0,7);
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
    heardText = "";
    heardTimes = [];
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

  // Hands while talking follow the words: a thumb at "it works", a shrug at a question, rock at "drums".
  // Only plain words, no AI. When nothing fits, he talks with open hands in every second sentence.
  const NO = /\b(?:not|never|no|nothing|cannot|without|fail(?:s|ed|ing)?|errors?|broken|wrong|problems?|unfortunately|but)\b|n['\u2019]t\b/i;
  const CUES = [
    ["wave",/^(?:hi|hello|hey|welcome|good (?:morning|afternoon|evening|night)|bye|goodbye|see you|talk (?:to you )?soon)\b/i],
    ["palm",/\b(?:my mistake|my bad|i was wrong|sorry|oops|the same (?:error|mistake|bug))\b/i],
    ["shrug",/\b(?:not sure|maybe|perhaps|it depends|(?:don['\u2019]t|do not) know|no idea|hard to say|unclear|either way|who knows)\b/i],
    ["rock",/\b(?:music|songs?|drums?|bass ?lines?|bass|beats?|guitars?|riffs?|live loop\w*|looping|loop pedal|synths?|punk|metal band|festivals?|gigs?|crowd|on stage|encore)\b/i],
    ["thumb",/\b(?:done|finished|works|passed|ready|fixed|good news|great|perfect|well done|congratulations|yes|success\w*|good (?:idea|job|choice)|nice (?:work|one)|all green|safe to merge)\b/i],
  ];
  // In letters: about one second before the word, until almost three seconds after it. A next word takes over earlier.
  const LEAD = 14, HOLD = 40, LEAST = 18;
  function gestures(text) {
    const hits = [];
    let quiet = 0;
    for (const {text:sentence,start,end} of SplitDeckReadAlong.splitSentences(text)) {
      const had = hits.length;
      for (const [pose,words] of CUES) {
        const hit = words.exec(sentence);
        if (hit && !(pose === "thumb" && NO.test(sentence))) hits.push({pose,at:start+hit.index,to:start+hit.index+HOLD});
      }
      if (sentence.endsWith("?")) hits.push({pose:"shrug",at:Math.max(start+LEAD,end-16),to:end+12});
      if (hits.length === had && sentence.length > 40 && quiet++%2 === 0) hits.push({pose:"talk",at:start+LEAD,to:Math.min(end,start+55)});
    }
    hits.sort((a,b) => a.at-b.at);
    const cues = [];
    for (const {pose,at,to} of hits) {
      const last = cues.at(-1);
      if (last?.pose === pose && at-LEAD <= last.to) { last.to = to; continue; }
      const from = Math.max(0,at-LEAD,last ? Math.min(last.from+LEAST,last.to) : 0);
      if (to-from < LEAST) continue;
      if (last) last.to = Math.min(last.to,from);
      cues.push({pose,from,to});
    }
    return cues;
  }

  // Where his voice is now. ElevenLabs sends the time of every letter, the Windows voice says each word, and otherwise it is a share of the time.
  let script = "", scriptCues = null, letterAt = 0, heardText = "", heardTimes = [];
  function talkHand(now) {
    if (!script && !heardText) return ["talk",""][Math.floor((now-talkStart)/2600)%2]; // no text known
    const time = audio?.currentTime || 0;
    let text = script, at = letterAt;
    if (heardText) {
      text = heardText;
      at = heardTimes.findLastIndex(start => start <= time);
    } else if (audio) at = script.length*(Number.isFinite(audio.duration) && audio.duration ? time/audio.duration : Math.min(1,time*15/script.length));
    if (scriptCues?.text !== text) scriptCues = {text,cues:gestures(text)};
    const hand = scriptCues.cues.find(c => c.from <= at && at < c.to)?.pose || "";
    return blocked && hand === "thumb" ? "" : hand; // no thumbs up while something waits for me
  }
  let talkStart = 0;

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
    drawFace(f,t,still,L,color);
  }

  // Eyes and mouth. With a lamp they belong to a robot: painted glass, bronze lids and a shine that follows the lamp.
  function drawFace(f,t,still,L,color,lamp) {
    const colors = palette(), sin = Math.sin, beat = .5+.5*Math.cos(t*Math.PI*4);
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
      const painted = lamp && irisReady(name);
      if (lamp) {
        // The eye lights the dark glass around it a little.
        const halo = ctx.createRadialGradient(0,0,4,0,0,w*1.9);
        halo.addColorStop(0,colors[name]+"26");
        halo.addColorStop(1,colors[name]+"00");
        ctx.fillStyle = halo;
        ctx.fillRect(-w*2,-w*2,w*4,w*4);
      }
      ctx.fillStyle = ctx.shadowColor = colors[name];
      ctx.shadowBlur = lamp ? 7 : 5;
      ctx.fill(path);
      if (painted && (shut || !eye.p)) {
        // Closed or smiling: the same painted glass, not one flat colour.
        ctx.save();
        ctx.clip(path);
        ctx.shadowBlur = 0;
        ctx.globalAlpha = .8;
        ctx.drawImage(warmIris(name),-w*1.5,-w*1.5-u*.55,w*3,w*3);
        const top = -Math.max(u,-l,6)*1.05, glass = ctx.createLinearGradient(0,top,0,top+30);
        glass.addColorStop(0,hot(colors[name],.5));
        glass.addColorStop(.3,colors[name]+"70");
        glass.addColorStop(1,"rgba(12,4,8,.72)");
        ctx.globalAlpha = .72;
        ctx.fillStyle = glass;
        ctx.fillRect(-w*1.2,-70,w*2.4,140);
        ctx.restore();
      }
      if (!shut && eye.p) {
        const px = gx*(!side && f.look?-.8:.85), py = gy*.5+(l-u)*.3;
        ctx.save();
        ctx.clip(path);
        if (irisReady(name)) paintEye(name,w,u,l,eye.p,px,py,lamp);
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
        ctx.strokeStyle = lamp ? TUBES.lid[0] : "rgba(206,198,220,.55)";
        ctx.lineWidth = 1.1;
        ctx.stroke(path);
        ctx.strokeStyle = "rgba(214,206,228,.9)";
        if (lamp) {
          const bronze = ctx.createLinearGradient(-w,0,w,0);
          bronze.addColorStop(0,TUBES.lid[0]);
          bronze.addColorStop(Math.max(.12,Math.min(.88,.5+lamp[0]*.55)),TUBES.lid[1]);
          bronze.addColorStop(1,TUBES.lid[0]);
          ctx.strokeStyle = bronze;
        }
        ctx.lineWidth = 2;
        ctx.stroke(new Path2D('M'+(-w)+' 0Q0 '+(-2*u)+' '+w+' 0'));
      }
      ctx.restore();
    }
    ctx.fillStyle = ctx.shadowColor = color;
    ctx.shadowBlur = lamp ? 7 : 2;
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
      if (lamp) {
        // A hot thread in the middle of each bar, like a lit tube.
        const thread = ctx.createLinearGradient(x-2.3,0,x+2.3,0);
        thread.addColorStop(0,"rgba(12,4,8,.45)");
        thread.addColorStop(.5,hot(color,.55));
        thread.addColorStop(1,"rgba(12,4,8,.45)");
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.globalAlpha = .75;
        ctx.fillStyle = thread;
        ctx.fill();
        ctx.restore();
      }
    }
    if (f.tear) {
      ctx.fillStyle="#bfe0ff";
      ctx.beginPath();
      ctx.ellipse(408+gx*.45,656+(still?14:(t*.42%1)*52),4.5,7.5,0,0,7);
      ctx.fill();
    }
  }

  // A robot's face is painted on its own sheet. Then a thin coat of his dark brown goes over the paint only.
  const paint = document.createElement("canvas").getContext("2d");
  function drawTubes(f,t,still,L,color,lamp,scale) {
    const w = 330, h = 290, wide = Math.ceil(w*scale), high = Math.ceil(h*scale);
    if (paint.canvas.width !== wide || paint.canvas.height !== high) { paint.canvas.width = wide; paint.canvas.height = high; }
    paint.setTransform(1,0,0,1,0,0);
    paint.clearRect(0,0,wide,high);
    paint.setTransform(scale,0,0,scale,-(471.6-w/2)*scale,-(634-h/2)*scale);
    ctx = paint;
    drawFace(f,t,still,L,color,lamp);
    ctx = page;
    paint.setTransform(1,0,0,1,0,0);
    paint.globalCompositeOperation = "source-atop";
    paint.globalAlpha = .16;
    paint.shadowBlur = 0;
    paint.fillStyle = "#1d0f0a";
    paint.fillRect(0,0,wide,high);
    paint.globalAlpha = 1;
    paint.globalCompositeOperation = "source-over";
    page.drawImage(paint.canvas,471.6-w/2,634-h/2,w,h);
  }

  const opening = performance.now();
  function drawRobot(key,f,t,still,L,now,scale) {
    if (!hostRobots.ready(hostChoice)) { // the plain picture, until his parts are loaded
      const w = 944/GROW, h = 1120/GROW;
      ctx.drawImage(portrait,472-w/2,1120-h,w,h);
      return false;
    }
    const gesture = {happy:"thumb",roll:"palm",conf:"shrug",music:"rock",love:"rock"}[key];
    const greeting = !still && now-opening < 4000 && !blocked && key==="rest";
    const pose = speaking ? still || serious ? "" : talkHand(now) : gesture || (greeting ? "wave" : "");
    const color = TUBES[speaking] || TUBES.host;
    const busy = hostRobots.draw(ctx,{who:hostChoice,f,t,still,L,speaking,color,pose,scale,gx,move:sway(key,t),
      face:lamp => drawTubes(f,t,still,L,color,lamp,Math.min(2,scale))});
    canvas.dataset.pose = hostRobots.pose() || "rest";
    return busy;
  }

  function frame() {
    clearTimeout(timer);
    if (canvas.hidden || !visible || document.hidden || !portrait?.isConnected || !portrait.naturalWidth) return;
    const now = performance.now(), still = calm(), key = face(), f = F[key];
    const least = isRobot() ? 22 : 34;
    if (!still && now-last < least) { timer = setTimeout(frame,least+1-(now-last)); return; }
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
    const blending = isRobot() && drawRobot(key,f,t,still,volume,now,scale);
    if (!isRobot()) drawHood(f,t,still,volume);
    ctx.restore();
    if (!still) {
      const busy = blending || speaking || t>blinkAt-.2, quiet = key==="rest" || key==="sleep";
      // A robot with moving light needs more pictures per second, or his shine jumps. The graphics card does that work.
      if (isRobot() && hostRobots.light() === "moving") timer = setTimeout(() => requestAnimationFrame(frame),busy ? 16 : 24);
      else timer = setTimeout(frame,busy ? 42 : quiet ? 80 : 50);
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
    let x = middle+w*(isRobot() ? .47 : .34); // the robots have wide shoulders
    // No room on his right: left of him in List. In Comic his bubble is there, so over his shoulder.
    if (x > box.right-50) x = sheet ? middle-w*.34-44 : box.right-50;
    const y = Math.min(face.bottom-Math.max(50,face.height*.26),floor-56);
    swap.style.left = Math.round(x-base.left+(swap.offsetParent?.scrollLeft || 0))+"px";
    swap.style.top = Math.round(y-base.top+(swap.offsetParent?.scrollTop || 0))+"px";
  }

  // A robot needs room for his arms, so his canvas is bigger than the picture. He stands on the same floor.
  const GROW = 1.28;
  function resize() {
    if (!portrait || !portrait.offsetWidth) return;
    const grow = isRobot() ? GROW : 1, w = portrait.offsetWidth*grow, h = portrait.offsetHeight*grow;
    const width = Math.min((portrait.offsetWidth > 300 ? 780 : 420)*grow,Math.round(w*Math.max(1.5,Math.min(2,window.devicePixelRatio || 1)))), height = Math.round(width*h/w);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      last = 0;
    }
    placeSwap();
    Object.assign(canvas.style,{left:portrait.offsetLeft-(w-portrait.offsetWidth)/2+"px",top:portrait.offsetTop-(h-portrait.offsetHeight)+"px",width:w+"px",height:h+"px"});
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
      document.body.classList.contains("view-list") ? byId(isRobot() ? "hostMask" : "hostHood") :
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
    if (isRobot()) hostRobots.load(hostChoice,() => { last = 0; if (visible) frame(); });
    const src = isRobot() ? hostRobots.still(hostChoice) : "/static/look/"+look()+"_blank.webp";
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
        script = heardText = "";
        heardTimes = [];
      }
      refresh();
    },
    boundary(e) { boundary = performance.now(); if (e?.charIndex >= 0) letterAt = e.charIndex; },
    say(text) { script = String(text || ""); letterAt = 0; },
    gestures,
    alignment(a) {
      // Words in [square brackets] tell the voice how to sound. He does not say them.
      a.characters?.forEach((letter,i) => { heardText += letter; heardTimes.push(a.character_start_times_seconds?.[i] ?? 0); });
      a.character_start_times_seconds?.forEach((start,i) => {
        if (a.characters?.[i]?.trim()) timings.push([start,a.character_end_times_seconds[i]]);
      });
    }
  };
})();
