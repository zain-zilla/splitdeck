const teamBadge = (() => {
"use strict";
/* ---- teamLogo: copy this part ---- */
/* Points are in the pixels of the full logo (662 x 858). Eyes: 0 Gemini (top, blue), 1 Claude (left, orange), 2 GPT (right, green). */
const COL=["#86b0ff","#ff9a4a","#5fe0a6"];
const EYES=[
 {t:[[256,412],[285,389],[310,377],[335,372],[360,378],[380,391],[398,411]],b:[[256,412],[270,424],[288,438],[310,451],[332,458],[352,451],[370,440],[385,427],[398,411]],c:[328,416],r:[13,34],m:[34,7]},
 {t:[[128,592],[150,571],[185,550],[230,534],[270,524],[318,520]],b:[[128,592],[150,597],[180,599],[210,604],[235,603],[252,594],[272,582],[292,562],[307,542],[318,520]],c:[232,565],r:[14,33],m:[34,8]},
 {t:[[349,513],[372,510],[405,505],[440,504],[470,515],[492,538],[506,565],[533,598]],b:[[349,513],[365,539],[380,562],[397,586],[420,601],[447,606],[480,602],[500,597],[533,598]],c:[434,556],r:[15,40],m:[36,8]}];
function at(p,x){if(x<=p[0][0])return p[0][1];for(let i=1;i<p.length;i++)if(x<=p[i][0]){const a=p[i-1],b=p[i],f=(x-a[0])/(b[0]-a[0]);return a[1]+(b[1]-a[1])*f}return p[p.length-1][1]}
function teamLogo(cv,imgs){
 const X=cv.getContext("2d"),A=document.createElement("canvas"),Q=A.getContext("2d");let sil=null,silOf=null;
 const e=[0,1,2].map(()=>({x:0,y:0,rot:0,w:1,lid:0,low:0,g:.4})),s={glow:.35,sp:.25,ang:0};
 let nextBlink=1.5,blinkAt=-9,last=0;
 return function draw(now,o){ /* o: look, mode, style, calm, busy[3], since */
  if (!cv.clientWidth || !cv.clientHeight) return;
  const dt=Math.min(.05,now-last);last=now;const im=imgs[o.look];if(!im.complete||!im.naturalWidth)return;
  const d=Math.min(2,devicePixelRatio||1),W=cv.clientWidth,H=cv.clientHeight;if(cv.width!==Math.round(W*d)){cv.width=Math.round(W*d);cv.height=Math.round(H*d);sil=null}
  const lw=W*.62,k=lw/662,lh=858*k,small=W<170?1.25:1;
  if(!sil||silOf!==o.look){silOf=o.look;sil=[.035,.10].map(b=>{const c=document.createElement("canvas");c.width=cv.width;c.height=cv.height;const q=c.getContext("2d");q.scale(d,d);q.filter=`blur(${W*b*d}px)`;for(let i=0;i<2;i++)q.drawImage(im,(W-lw)/2,(H-lh)/2,lw,lh);return c});A.width=cv.width;A.height=cv.height}
  const work=o.mode==="work",T=o.calm?{glow:work?.8:o.mode==="pick"?.65:.4,sp:0}:{idle:{glow:.38,sp:.35},pick:{glow:.75,sp:.7},work:{glow:.95,sp:2.4},done:{glow:1.15,sp:.6}}[o.mode];
  const q=o.calm?1:1-Math.exp(-dt*4);s.glow+=(T.glow-s.glow)*q;s.sp+=(T.sp-s.sp)*q;s.ang+=s.sp*dt;
  const hov=o.calm?0:Math.sin(now*1.1)*H*.008,sc=1+(o.calm?0:(work?.012*Math.sin(now*3.2):.007*Math.sin(now*1.3)));
  X.setTransform(d,0,0,d,0,0);X.clearRect(0,0,W,H);
  /* 1. the highlight: light runs around the edge, behind the logo */
  sil.forEach((S,i)=>{Q.setTransform(1,0,0,1,0,0);Q.globalCompositeOperation="source-over";Q.clearRect(0,0,A.width,A.height);
   const g=Q.createConicGradient(s.ang,A.width/2,A.height*.55),B="#3f7bff";[[0,B],[.14,"#8fd0ff"],[.3,B],[.42,COL[1]],[.55,B],[.72,COL[2]],[.86,B],[1,B]].forEach(z=>g.addColorStop(z[0],z[1]));
   Q.fillStyle=g;Q.fillRect(0,0,A.width,A.height);Q.globalCompositeOperation="destination-in";Q.drawImage(S,0,0);
   X.globalAlpha=Math.min(1,s.glow*(i?.75:1));X.drawImage(A,0,hov,W,H)});X.globalAlpha=1;
  /* 2. the logo without pupils */
  X.translate(W/2,H/2+hov);X.scale(sc*k,sc*k);X.translate(-331,-429);X.drawImage(im,0,0,662,858);
  /* 3. eyes */
  if(now>nextBlink){blinkAt=now;nextBlink=now+2.6+Math.random()*3}
  const bl=o.calm?0:Math.max(0,1-Math.abs(now-blinkAt-.11)/.11);
  EYES.forEach((E,i)=>{const p=e[i],busy=work&&o.busy[i];let tx=0,ty=0,tr=0,tw=1,lid=.04,low=0,gl=.25,f=7;
   if(o.calm){gl=busy?.6:.35}
   else if(busy){gl=.95;
    if(o.style==="load"){tr=null;tw=1.05;lid=0;gl=.6+.4*Math.sin(now*4-i*2.1)}
    else{const n=now*1.9+i*.9,st=Math.floor(n),L=[[-1,.2],[-.35,.1],[.3,0],[1,-.1],[.1,.9],[-.7,-.7]][(st*(i+1)+i*2)%6];tx=L[0];ty=L[1];f=16;lid=.1;tw=.9}}
   else if(work){tw=1.5;gl=.5;lid=.02}
   else if(o.mode==="pick"){tw=1.7;gl=.6;lid=0}
   else if(o.mode==="done"){tw=1.3;gl=.9;if(o.since<2){low=.46;lid=.1;ty=-.8}}
   else{const n=now*.42,L=[[-.9,0],[0,0],[.85,.2],[0,0],[-.3,.8],[.4,-.7]][Math.floor(n)%6];tx=L[0];ty=L[1];f=5;gl=.25+.35*Math.pow(Math.max(0,Math.cos(now*1.1-i*2.094)),3);lid=.12}
   const z=o.calm?1:1-Math.exp(-dt*f);p.x+=(tx-p.x)*z;p.y+=(ty-p.y)*z;p.w+=(tw-p.w)*z;p.lid+=(lid-p.lid)*z;p.low+=(low-p.low)*z;p.g+=(gl-p.g)*z;
   if(tr===null)p.rot=(p.rot+dt*4.2)%Math.PI;else p.rot+=((p.rot>Math.PI/2?Math.PI:0)-p.rot)*z;
   X.save();X.beginPath();E.t.forEach((v,j)=>j?X.lineTo(v[0],v[1]):X.moveTo(v[0],v[1]));[...E.b].reverse().forEach(v=>X.lineTo(v[0],v[1]));X.closePath();X.clip();
   const cx=E.c[0]+p.x*E.m[0],cy=E.c[1]+p.y*E.m[1];
   X.globalCompositeOperation="screen";let g=X.createRadialGradient(cx,cy,4,cx,cy,95);g.addColorStop(0,COL[i]);g.addColorStop(1,"transparent");X.globalAlpha=p.g*.45;X.fillStyle=g;X.fillRect(cx-100,cy-100,200,200);X.globalCompositeOperation="source-over";X.globalAlpha=1;
   X.save();X.translate(cx,cy);X.rotate(p.rot);X.shadowColor="#000a";X.shadowBlur=5;X.fillStyle="#050308";X.beginPath();X.ellipse(0,0,E.r[0]*p.w*small,E.r[1]*(small>1?1.05:1),0,0,7);X.fill();X.restore();
   X.fillStyle="#fffc";X.beginPath();X.ellipse(cx-E.r[0]*.9-5,cy-15,4.5*small,6*small,.4,0,7);X.fill();
   /* lid */
   const L=Math.max(p.lid,bl);if(L>.01){const x0=E.t[0][0]-2,x1=E.t[E.t.length-1][0]+2,Y=x=>{const a=at(E.t,x),b=at(E.b,x);return a-3+(b-a+5)*L};X.beginPath();X.moveTo(x0,300);for(let x=x0;x<=x1;x+=4)X.lineTo(x,Y(x));X.lineTo(x1,300);X.closePath();const y0=Math.min(...E.t.map(v=>v[1])),h=X.createLinearGradient(0,y0,0,y0+95);h.addColorStop(0,"#241826");h.addColorStop(.55,"#493448");h.addColorStop(1,"#2d1f30");X.fillStyle=h;X.fill();X.beginPath();for(let x=x0;x<=x1;x+=4)X.lineTo(x,Y(x));X.lineWidth=6;X.strokeStyle="#0b0610";X.stroke();X.lineWidth=2;X.strokeStyle="#c9a9b8aa";X.translate(0,-4);X.stroke();X.translate(0,4)}
   if(p.low>.01){const x0=E.t[0][0]-2,x1=E.t[E.t.length-1][0]+2,Y=x=>{const a=at(E.t,x),b=at(E.b,x),u=(x-x0)/(x1-x0);return b+3-(b-a)*p.low*(.55+.75*Math.sin(u*Math.PI))};X.beginPath();X.moveTo(x0,640);for(let x=x0;x<=x1;x+=4)X.lineTo(x,Y(x));X.lineTo(x1,640);X.closePath();const y1=Math.max(...E.b.map(v=>v[1])),h=X.createLinearGradient(0,y1-60,0,y1);h.addColorStop(0,"#523a4e");h.addColorStop(1,"#241826");X.fillStyle=h;X.fill();X.beginPath();for(let x=x0;x<=x1;x+=4)X.lineTo(x,Y(x));X.lineWidth=5;X.strokeStyle="#0b0610";X.stroke()}
   X.restore();
   /* eye light on the face, only around the eye */
   X.globalCompositeOperation="screen";g=X.createRadialGradient(E.c[0],E.c[1],20,E.c[0],E.c[1],130);g.addColorStop(0,COL[i]);g.addColorStop(1,"transparent");X.globalAlpha=p.g*.34*(1-L*.6);X.fillStyle=g;X.fillRect(E.c[0]-130,E.c[1]-130,260,260);X.globalCompositeOperation="source-over";X.globalAlpha=1});
 }}

  const images = {alien:new Image(), punk:new Image()};
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden","true");
  canvas.id = "teamLogo";
  const draw = teamLogo(canvas,images);
  const slots = Array.from(document.querySelectorAll('[data-orb-wrap="all"]'));
  const state = {look:"alien",style:"look",mode:"idle",busy:[false,false,false],since:0,calm:false};
  let active, visible = false, picked = false, changed = 0, timer, last = 0;

  function paint() {
    clearTimeout(timer);
    if (!visible || !active || document.hidden || state.calm || !images[state.look].naturalWidth) return;
    const now = performance.now()/1000;
    if (now-last >= 1/30) {
      last = now;
      state.since = now-changed;
      if (state.mode === "done" && state.since >= 2) setMode(picked ? "pick" : "idle");
      try {
        draw(now,state);
        active.classList.add("eyes-ready");
      } catch (error) {
        console.warn("Logo frame skipped", error);
      }
    }
    timer = setTimeout(paint,42);
  }

  function setMode(mode) {
    if (mode !== state.mode) changed = performance.now()/1000;
    canvas.dataset.mode = state.mode = mode;
  }

  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.target === active) {
      visible = entry.isIntersecting;
      paint();
    }
  });

  function sync() {
    const body = document.body;
    state.look = body.classList.contains("comic-theme-punk") ? "punk" : "alien";
    state.calm = shouldUseStill();
    picked = currentChatTarget()==="all";
    state.busy = ["gemini","claude","gpt"].map(agent => answeringAgents.has(agent));
    canvas.dataset.busy = state.busy.map(Number).join("");
    if (state.busy.some(Boolean)) setMode("work");
    else if (state.mode==="work") setMode("done");
    else if (state.mode!=="done") setMode(picked ? "pick" : "idle");
    const slot = body.classList.contains("view-list") && !state.calm &&
      slots.find(node => node.offsetWidth && node.offsetHeight);
    for (const node of slots) {
      const still = node.querySelector("img");
      const src = "/static/look/orb_team_"+state.look+".webp";
      if (still.getAttribute("src")!==src) still.src = src;
      if (!slot || !images[state.look].naturalWidth) node.classList.remove("eyes-ready");
    }
    if (active !== slot) {
      active?.classList?.remove("eyes-ready");
      observer.disconnect();
      visible = false;
      canvas.remove();
      active = slot || null;
      if (active) {
        active.append(canvas);
        observer.observe(active);
      }
    }
    if (active && !images[state.look].src) {
      images[state.look].onload = paint;
      images[state.look].src = "/static/look/logo_eyes_"+state.look+".webp";
    }
    paint();
  }
  new MutationObserver(sync).observe(document.body,{attributes:true,attributeFilter:["class"]});
  window.addEventListener("resize",sync);
  document.addEventListener("visibilitychange",sync);
  return {sync};
})();
