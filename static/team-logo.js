const teamBadge = (() => {
"use strict";
/* ---- teamLogo: copy this part ---- */
/* Places are in the pixels of the full logo (662 x 858). Eyes: 0 Gemini (top, blue), 1 Claude (left, orange), 2 GPT (right, green).
   x, y, half width, height, upper lid, turn: the same numbers as in the 3D drawing. */
const COL=["#6f9cff","#ff8a35","#35d98f"];
const EYES=[[324.4,496.4,66.2,42.2,1,0],[239.9,619,69,53.5,.4,20],[408.9,619,69,53.5,.4,-20]];
const IRIS=["gemini","claude","gpt"].map(name=>{const i=new Image();i.src="/static/look/iris_"+name+".webp";return i});
const lidLine=(X,w,f,start)=>{for(let j=0;j<=28;j++){const u=j/14-1;j||!start?X.lineTo(u*w,f(u)):X.moveTo(u*w,f(u))}};
function teamLogo(cv,imgs){
 const X=cv.getContext("2d"),A=document.createElement("canvas"),Q=A.getContext("2d");let sil=null,silOf=null;
 const e=[0,1,2].map(()=>({x:0,y:0,rot:0,w:1,lid:0,g:.3})),s={glow:.35,sp:.25,ang:0};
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
  /* 3. eyes: a painted iris, a pointed pupil, the shadow of the lid, a wet highlight and a metal lid */
  if(now>nextBlink){blinkAt=now;nextBlink=now+2.6+Math.random()*3}
  const bl=o.calm?0:Math.max(0,1-Math.abs(now-blinkAt-.11)/.11);
  EYES.forEach(([ex,ey,w,h,up,turn],i)=>{const p=e[i],busy=work&&o.busy[i];let tx=0,ty=0,tr=0,tw=1,lid=0,gl=.3,f=7;
   if(o.calm)gl=busy?.6:.3;
   else if(busy){gl=.95;
    if(o.style==="load"){tr=null;tw=1.1;gl=.6+.4*Math.sin(now*4-i*2.1)}
    else{const n=now*1.9+i*.9,st=Math.floor(n),L=[[-1,.2],[-.35,.1],[.3,0],[1,-.1],[.1,.9],[-.7,-.7]][(st*(i+1)+i*2)%6];tx=L[0];ty=L[1];f=16;tw=1.15}}
   const z=o.calm||!busy?1:1-Math.exp(-dt*f);p.x+=(tx-p.x)*z;p.y+=(ty-p.y)*z;p.w+=(tw-p.w)*z;p.lid+=(lid-p.lid)*z;p.g+=(gl-p.g)*z;
   if(tr===null)p.rot=(p.rot+dt*4.2)%Math.PI;else p.rot+=((p.rot>Math.PI/2?Math.PI:0)-p.rot)*z;
   const top=u=>-h*up*(1-Math.abs(u)**1.7),low=u=>h*(1-Math.abs(u)**2.1),shut=Math.max(p.lid,busy?bl:0),line=u=>top(u)+(low(u)-top(u))*shut;
   X.save();X.translate(ex,ey);X.rotate(turn*Math.PI/180);
   /* light of the eye on the dark around it */
   X.globalCompositeOperation="screen";let g=X.createRadialGradient(0,0,w*.4,0,0,w*1.9);g.addColorStop(0,COL[i]);g.addColorStop(1,"transparent");X.globalAlpha=p.g*.30*(1-shut*.6);X.fillStyle=g;X.fillRect(-w*2,-w*2,w*4,w*4);X.globalCompositeOperation="source-over";X.globalAlpha=1;
   X.save();X.beginPath();lidLine(X,w,line,true);for(let j=28;j>=0;j--){const u=j/14-1;X.lineTo(u*w,low(u))}X.closePath();X.clip();
   const gx=p.x*w*.34,gy=p.y*h*.26,R=w*1.18;X.fillStyle=COL[i];X.fillRect(-w,-h*1.2,w*2,h*2.4);
   if(IRIS[i].naturalWidth)X.drawImage(IRIS[i],gx-R,gy-R,R*2,R*2);
   if(p.g>.35){X.globalCompositeOperation="screen";X.globalAlpha=(p.g-.35)*.5;g=X.createRadialGradient(gx,gy,2,gx,gy,w*.7);g.addColorStop(0,"#fff");g.addColorStop(.3,COL[i]);g.addColorStop(1,"transparent");X.fillStyle=g;X.fillRect(-w,-h*1.2,w*2,h*2.4);X.globalCompositeOperation="source-over";X.globalAlpha=1}
   const sh=X.createLinearGradient(0,-h*up,0,h);sh.addColorStop(0,"#040108b8");sh.addColorStop(.35,"#0401081a");sh.addColorStop(1,"#04010833");X.fillStyle=sh;X.fillRect(-w,-h*1.2,w*2,h*2.4);
   X.save();X.translate(gx,gy);X.rotate(p.rot);const s1=w*.115*p.w*small,s2=h*.80;X.beginPath();X.moveTo(0,-s2);X.quadraticCurveTo(s1*2,0,0,s2);X.quadraticCurveTo(-s1*2,0,0,-s2);X.closePath();X.lineWidth=5;X.strokeStyle="#fff3cf88";X.stroke();X.fillStyle="#040107";X.fill();X.restore();
   X.fillStyle="#ffffffee";X.beginPath();X.ellipse(-w*.27+gx*.3,-h*(up>.8?.36:.08),w*.075*small,w*.10*small,-.4,0,7);X.fill();X.restore();
   X.lineJoin="round";X.lineCap="round";X.beginPath();lidLine(X,w,low,true);X.lineWidth=3.2;X.strokeStyle="#8f88a0";X.stroke();
   X.beginPath();lidLine(X,w*1.02,line,true);X.lineWidth=8;X.strokeStyle="#0a0610";X.stroke();X.lineWidth=5;X.strokeStyle="#c9c3d6";X.stroke();
   X.restore()});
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
