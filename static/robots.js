// The two robot hosts: Roadie (with arms) and the Tape machine.
// host-face.js decides the mood and draws the eyes and the mouth. This file draws the body, the arms and the light.
// The lamp stands still in the room. When a robot turns, his metal turns under the lamp, so the shine moves like real shine.
const hostRobots = (() => {
  "use strict";
  const FOLDER = "/static/look/robots/";
  const unit = a => { const l = Math.hypot(...a); return a.map(x => x/l); };
  const LAMP = unit([-.55,.6,.62]);      // left, above, in front
  const FLAT = unit([0,.55,.83]);        // the even light in the body pictures
  const PAINTED = unit([-.55,.62,.62]);  // the light that is painted in the hand pictures
  const BODIES = {
    roadie:{face:[400,338,1.06], glowAt:[.5,.352], ears:[[172,322,66],[630,322,66]], arms:true,
      parts:["roadie","arm_upper","arm_fore","arm_elbow","hand_open","hand_fist","hand_cuff","hand_palm","hand_shrug","hand_rock"]},
    tape:{face:[397,336,.93], glowAt:[.497,.35], ears:[], reels:[["reel_l",121,1],["reel_r",678,1.06]],
      parts:["tape","reel_l","reel_r"]},
  };
  // The cuff was cut out of the open hand, so it uses the same surface map.
  const mapOf = part => (part === "hand_cuff" ? "hand_open" : part)+"_n";

  // ---- pictures
  const images = {}, started = new Set(), arrived = new Set();
  // Not naturalWidth: that is known as soon as the first bytes are here. Half a picture gives a black robot.
  const loaded = name => arrived.has(name);
  function load(who, done) {
    if (started.has(who)) return;
    started.add(who);
    for (const part of BODIES[who].parts) for (const name of part.startsWith("reel") ? [part] : [part,mapOf(part)]) {
      if (images[name]) continue;
      images[name] = new Image();
      images[name].onload = () => { arrived.add(name); done(); };
      images[name].src = FOLDER+name+".webp";
    }
  }
  const has = part => loaded(part) && (part.startsWith("reel") || loaded(mapOf(part)));
  const ready = who => has(who);

  // ---- light
  const VERTEX = "attribute vec2 p;varying vec2 u;void main(){u=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0,1);}";
  // colour = the picture, map = which way each spot of metal faces (red, green) and how high it is (blue)
  const FRAGMENT = `precision highp float;varying vec2 u;uniform sampler2D colour,map;uniform vec3 lamp,home,tint;uniform vec2 face;
uniform float yaw,glow,depth,tall;
void main(){
 vec2 q=u;for(int i=0;i<3;i++)q=u+vec2(yaw*depth*(texture2D(map,q).b-.45),0.);
 vec4 t=texture2D(colour,q);vec2 xy=texture2D(map,q).rg*2.-1.;
 vec3 N=normalize(vec3(xy,sqrt(max(.04,1.-dot(xy,xy))))),V=vec3(0.,0.,1.);
 float lum=dot(t.rgb,vec3(.3,.59,.11)),metal=smoothstep(.045,.16,lum);
 float now=max(dot(N,lamp),0.),was=max(dot(N,home),0.);
 float shine=pow(max(dot(N,normalize(lamp+V)),0.),18.),old=pow(max(dot(N,normalize(home+V)),0.),18.);
 vec3 c=t.rgb*clamp(1.+1.5*(now-was),.38,2.);
 c+=vec3(1.,.9,.76)*metal*(.12+lum*.75)*max(shine-old*.55,0.)*.62;
 vec2 away=(face-q)*vec2(1.,tall);
 c+=tint*glow*metal*(.10+lum)*max(dot(N,normalize(vec3(away.x,-away.y,.16))),0.)*1.5/(1.+dot(away,away)*26.);
 gl_FragColor=vec4(min(c,1.)*t.a,t.a);}`;
  const W = 800, H = 960, sheet = document.createElement("canvas"), textures = {}, uniforms = {}, baked = {};
  sheet.width = 1800; // the body on the left, all arm parts on the right
  sheet.height = 1300;
  let gl = null, program = null, quality = "";
  function startLight() {
    quality = "still";
    try { gl = sheet.getContext("webgl",{premultipliedAlpha:true,preserveDrawingBuffer:true}); } catch { gl = null; }
    if (!gl) return;
    const shader = (kind,text) => {
      const s = gl.createShader(kind);
      gl.shaderSource(s,text);
      gl.compileShader(s);
      return s;
    };
    program = gl.createProgram();
    gl.attachShader(program,shader(gl.VERTEX_SHADER,VERTEX));
    gl.attachShader(program,shader(gl.FRAGMENT_SHADER,FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program,gl.LINK_STATUS)) { gl = null; return; }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER,gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);
    const p = gl.getAttribLocation(program,"p");
    gl.enableVertexAttribArray(p);
    gl.vertexAttribPointer(p,2,gl.FLOAT,false,0,0);
    for (const name of ["colour","map","lamp","home","tint","face","yaw","glow","depth","tall"]) uniforms[name] = gl.getUniformLocation(program,name);
    gl.uniform1i(uniforms.colour,0);
    gl.uniform1i(uniforms.map,1);
    gl.clearColor(0,0,0,0);
    sheet.addEventListener("webglcontextlost",() => { gl = null; quality = "still"; });
    // Without a graphics card the browser works the light out on the processor. That is too slow to do all the time.
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const card = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    quality = /swiftshader|llvmpipe|software|basic render/i.test(card) ? "still" : "moving";
  }
  function texture(name) {
    if (textures[name]) return textures[name];
    const t = textures[name] = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D,t);
    for (const [key,value] of [[gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE],[gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE],[gl.TEXTURE_MIN_FILTER,gl.LINEAR],[gl.TEXTURE_MAG_FILTER,gl.LINEAR]])
      gl.texParameteri(gl.TEXTURE_2D,key,value);
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,images[name]);
    return t;
  }
  // The lamp as a turned robot sees it.
  function seen(lamp,yaw,roll) {
    let [x,y,z] = lamp;
    const c = Math.cos(yaw), s = -Math.sin(yaw), r = Math.cos(roll), q = Math.sin(roll);
    [x,z] = [x*c+z*s,z*c-x*s];
    return unit([x*r-y*q,x*q+y*r,z]);
  }
  let ctx, lamp = LAMP, detail = 1;
  const NEUTRAL = [1,1,1];
  function light(part,left,top,w,h,{yaw=0,roll=0,home=PAINTED,glow=0,tint=NEUTRAL,face=[.5,.35],depth=.05}) {
    const map = mapOf(part);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D,texture(part));
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D,texture(map));
    gl.viewport(left,sheet.height-top-h,w,h);
    gl.uniform3fv(uniforms.lamp,seen(lamp,yaw,roll));
    gl.uniform3fv(uniforms.home,home);
    gl.uniform3fv(uniforms.tint,tint);
    gl.uniform2fv(uniforms.face,face);
    gl.uniform1f(uniforms.yaw,yaw);
    gl.uniform1f(uniforms.glow,glow);
    gl.uniform1f(uniforms.depth,depth);
    gl.uniform1f(uniforms.tall,h/w);
    gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
  }
  // Draws one part at x, y with size w, h.
  function put(part,options,x,y,w,h) {
    const picture = images[part];
    if (!gl) { ctx.drawImage(picture,x,y,w,h); return; }
    if (quality === "still") { // lit once, then kept
      const key = part+(lamp[0] < 0 ? "" : "/mirror");
      if (!baked[key]) {
        const c = baked[key] = document.createElement("canvas");
        c.width = picture.naturalWidth;
        c.height = picture.naturalHeight;
        gl.clear(gl.COLOR_BUFFER_BIT);
        light(part,0,0,c.width,c.height,{home:options.home});
        c.getContext("2d").drawImage(sheet,0,0,c.width,c.height,0,0,c.width,c.height);
      }
      ctx.drawImage(baked[key],x,y,w,h);
      return;
    }
    if (lighting) { // first round: only the light, side by side on the sheet
      const pw = Math.ceil(picture.naturalWidth*detail), ph = Math.ceil(picture.naturalHeight*detail);
      if (shelf.x+pw > sheet.width) { shelf.x = shelf.left; shelf.y += shelf.high+2; shelf.high = 0; }
      const fits = shelf.y+ph <= sheet.height;
      places.push(fits ? [shelf.x,shelf.y,pw,ph] : null);
      if (!fits) return;
      light(part,shelf.x,shelf.y,pw,ph,options);
      shelf.x += pw+2;
      shelf.high = Math.max(shelf.high,ph);
      return;
    }
    const place = places.shift(); // second round: the same parts in the same order
    if (place) ctx.drawImage(sheet,...place,x,y,w,h);
    else ctx.drawImage(picture,x,y,w,h);
  }
  // The graphics card hands over one finished sheet per picture, not one piece after the other. That is what makes him smooth.
  const nowhere = document.createElement("canvas").getContext("2d"), shelf = {}, places = [];
  let lighting = false;
  function lightAll(draw) {
    const page = ctx;
    ctx = nowhere;
    lighting = true;
    places.length = 0;
    Object.assign(shelf,{left:0,x:0,y:0,high:0});
    gl.clear(gl.COLOR_BUFFER_BIT);
    draw();
    lighting = false;
    ctx = page;
  }

  // ---- arms. All numbers are for his right arm (our left), in the 944 by 1120 space. side 1 is the mirrored arm.
  // hand picture, side, wrist x and y, size, turn of the hand on the wrist, elbow x and y, flip the picture
  const POSES = {
    wave:[["open",1,182,748,356,5,172,1006]],
    thumb:[["fist",-1,270,846,410,-7,92,1026,true]],
    palm:[["palm",-1,410,704,404,-4,204,1000]],
    shrug:[["shrug",-1,216,886,332,26,190,1040],["shrug",1,216,886,332,26,190,1040]],
    rock:[["rock",-1,162,780,356,3,166,1016],["rock",1,162,780,356,3,166,1016]],
    talk:[["open",-1,168,884,338,3,170,1038],["open",1,168,884,338,3,170,1038]],
  };
  // Where the wrist is in each hand picture (0 to 1), and how far the painted wrist is turned.
  const WRIST = {open:[.466,.885,0],fist:[.572,.572,0],palm:[.503,.885,0],shrug:[.755,.735,-20],rock:[.485,.865,0]};
  const CUFF = [.467,.80], SHOULDER = [212,910], RAD = Math.PI/180;
  let shown = "", since = 0, wait = 0, leaving = [];
  function changePose(name,t) {
    if (name === shown) return;
    leaving = (POSES[shown] || []).map(arm => [arm,shown,t]);
    shown = name;
    since = t;
    wait = leaving.length ? .24 : 0; // the old arms go down first, so he never has four hands
  }
  // Draws a bone picture so that it runs from one joint to the other.
  function bone(part,x0,y0,x1,y1,w,h,from,to,options) {
    const angle = Math.atan2(y1-y0,x1-x0)-Math.PI/2, long = Math.hypot(x1-x0,y1-y0);
    ctx.save();
    ctx.translate(x0,y0);
    ctx.rotate(angle);
    ctx.scale(1,long/((to-from)*h));
    put(part,{...options,home:FLAT,yaw:.1,roll:angle,face:[.5,-.6],depth:0},-w*.47,-from*h,w*.94,h);
    ctx.restore();
  }
  function arm([hand,side,X,Y,size,turn,EX,EY,flip],pose,progress,i,s,behind) {
    const {t,L,still,tint,glow} = s, S = Math.sin;
    let dx = 0, dy = 0, a = turn;
    if (still) { /* no movement */ }
    else if (pose === "wave") { dx = 24*S(t*6.4); a += 9*S(t*6.4-.7); dy = 6*Math.abs(S(t*6.4)); }
    else if (pose === "rock") { dy = -26*Math.abs(S(t*5+i*.8)); a += 6*S(t*5); }
    else if (pose === "talk") { dy = -34*S(t*2.4+i*2.2)-L*18; dx = 16*S(t*1.7+i*1.4); a += 10*S(t*2.1+i*2); }
    else if (pose === "shrug") { dy = -22*Math.abs(S(t*1.8)); dx = -6*Math.abs(S(t*1.8)); }
    else if (pose === "thumb") { dy = -14*Math.max(0,S(t*4)); a += 2*S(t*2.1); }
    else dy = 4*S(t*2.1);
    const k = progress < 0 ? 0 : 1-(1-Math.min(1,progress))**3;
    if (!k) return;
    const down = (1-k)*430, ex = EX, ey = EY+down*.92, wx = X+dx, wy = Y+dy+down;
    const roomLamp = lamp, yaw = (side > 0 ? -1 : 1)*s.yaw;
    ctx.save();
    ctx.globalAlpha = Math.min(1,k*2.2);
    if (side > 0) { ctx.translate(944,0); ctx.scale(-1,1); lamp = [-lamp[0],lamp[1],lamp[2]]; }
    if (behind) bone("arm_upper",SHOULDER[0]+yaw*20,SHOULDER[1],ex,ey,140,280,.12,.98,{tint});
    else {
      const down2 = Math.atan2(ey-wy,ex-wx)-Math.PI/2, wrist = WRIST[hand], fist = hand === "fist";
      const roll = fist ? a*RAD : down2+(a+wrist[2]*(flip ? -1 : 1))*RAD;
      ctx.shadowColor = "#000b";
      ctx.shadowBlur = 16;
      ctx.shadowOffsetY = 8;
      bone("arm_fore",wx,wy,ex,ey,150,350,.03,.96,{tint,glow:glow*.5});
      ctx.shadowColor = "transparent"; // a blurred shadow is slow, so only the big parts have one
      put("arm_elbow",{home:FLAT,yaw,depth:0},ex-52,ey-52,104,104);
      if (fist) { // his thumbs up has the cuff on the arm, so the wrist stays straight
        const z = size*.96;
        ctx.save();
        ctx.translate(wx,wy);
        ctx.rotate(down2);
        put("hand_cuff",{yaw,roll:down2,glow:glow*.9,tint,depth:0},-CUFF[0]*z,-CUFF[1]*z+size*.17,z,z);
        ctx.restore();
      }
      ctx.shadowColor = "#000b";
      ctx.translate(wx,wy);
      ctx.rotate(roll);
      if (flip) { ctx.scale(-1,1); lamp = [-lamp[0],lamp[1],lamp[2]]; }
      put("hand_"+hand,{yaw:(flip ? -1 : 1)*(yaw+.25*S(roll)),roll:flip ? -roll : roll,glow:glow*.9,tint,face:[1.1,.1],depth:.03},
        -wrist[0]*size,-wrist[1]*size,size,size);
    }
    lamp = roomLamp;
    ctx.restore();
  }
  const armsLoaded = pose => ["arm_upper","arm_fore","arm_elbow","hand_cuff"].every(has) && (POSES[pose] || []).every(([hand]) => has("hand_"+hand));
  function arms(s,behind) {
    leaving.forEach(([a,pose,at],i) => arm(a,pose,1-(s.t-at)/.26,i,s,behind));
    (POSES[shown] || []).forEach((a,i) => arm(a,shown,s.still ? 1 : (s.t-since-wait)/.5-i*.1,i,s,behind));
  }

  // ---- reels: the wheel turns, its shine stays with the lamp
  let turned = 0, before = 0;
  function reel(name,x,angle,yaw,color,shine) {
    const r = 100, l = seen(lamp,yaw,0);
    ctx.save();
    ctx.translate(x,313);
    ctx.scale(1,1.41);
    ctx.save();
    ctx.rotate(angle);
    ctx.drawImage(images[name],-r,-r,r*2,r*2);
    ctx.restore();
    ctx.beginPath();
    ctx.arc(0,0,r-2,0,7);
    ctx.clip();
    const beams = ctx.createConicGradient(Math.atan2(-l[1],l[0]),0,0);
    for (const [at,o] of [[0,.42],[.09,.05],[.25,0],[.41,.04],[.5,.30],[.59,.04],[.75,0],[.91,.05],[1,.42]]) beams.addColorStop(at,`rgba(255,238,214,${o})`);
    ctx.fillStyle = beams;
    ctx.globalCompositeOperation = "overlay";
    ctx.fillRect(-r,-r,r*2,r*2);
    ctx.globalCompositeOperation = "soft-light";
    ctx.globalAlpha = .5;
    ctx.fillRect(-r,-r,r*2,r*2);
    const shade = ctx.createLinearGradient(l[0]*r,-l[1]*r,-l[0]*r,l[1]*r);
    shade.addColorStop(0,"rgba(0,0,0,0)");
    shade.addColorStop(1,"rgba(8,2,14,.55)");
    ctx.globalCompositeOperation = "multiply";
    ctx.globalAlpha = 1;
    ctx.fillStyle = shade;
    ctx.fillRect(-r,-r,r*2,r*2);
    const hub = ctx.createRadialGradient(0,0,0,0,0,52);
    hub.addColorStop(0,color);
    hub.addColorStop(1,"transparent");
    ctx.globalCompositeOperation = "screen";
    ctx.globalAlpha = shine;
    ctx.fillStyle = hub;
    ctx.fillRect(-60,-60,120,120);
    ctx.restore();
  }

  let slow = 0;
  /* s: who, f (the mood), t (seconds), still, L (loudness 0 to 1), speaking, move (turn, side), gx (where he looks),
     color (of the voice), pose (of the arms), scale (canvas pixels per unit), face (draws eyes and mouth) */
  function draw(target,s) {
    if (!quality) startLight();
    const began = performance.now(), {who,f,t,still,L,move,color} = s, body = BODIES[who], sin = Math.sin;
    ctx = target;
    lamp = LAMP;
    detail = Math.max(.25,Math.min(1,Math.ceil(s.scale*4)/4));
    const beat = .5+.5*Math.cos(t*Math.PI*4);
    const nod = f.beat && !still ? beat**3*11 : 0;
    const hop = f.hop && !still ? Math.abs(sin(t*3.2))*7*Math.max(.25,sin(t*.9)) : 0;
    const breath = still ? 0 : f.m.ha ? sin(t*16)*2.4 : sin(t*(f.slow ? .8 : 1.25))*(f.slow ? 5 : 2.6);
    const roll = ((f.tilt||0)+(still ? 0 : move.turn*.8+(f.beat ? sin(t*Math.PI)*2.4 : 0)))*RAD;
    s.yaw = still ? 0 : (move.side+s.gx*.5)*.026;
    s.tint = [1,3,5].map(i => parseInt(color.slice(i,i+2),16)/255);
    s.glow = s.speaking ? .35+L*.9 : f.cup*.7;
    leaving = leaving.filter(([,,at]) => !still && t-at < .26);
    const pose = body.arms && armsLoaded(s.pose) ? s.pose : "";
    changePose(pose,t);
    ctx.save();
    ctx.translate(0,28); // his chest ends below the edge, so he stands and does not float
    const whole = () => put(who,{home:FLAT,yaw:s.yaw,roll,glow:s.glow,tint:s.tint,face:body.glowAt},0,0,W,H);
    if (quality === "moving" && gl) lightAll(() => {
      whole();
      Object.assign(shelf,{left:shelf.x,y:0,high:0});
      const own = places.pop();
      if (body.arms) arms(s,true);
      places.push(own); // the body comes after the arms behind it
      if (body.arms) arms(s,false);
    });
    if (body.arms) arms(s,true);
    ctx.save();
    ctx.translate(472+(still ? 0 : move.side*.7),1090+breath+nod-hop-(f.up||0));
    ctx.rotate(roll);
    ctx.scale(.84,.84);
    ctx.translate(-400,-930);
    whole();
    if (body.reels) {
      const speed = still ? 0 : s.speaking ? 1.1+L : f.beat ? 1.9 : f.m.dots ? .7 : .22;
      turned += speed*Math.min(.12,Math.max(0,t-before));
      for (const [name,x,ratio] of body.reels) if (has(name)) reel(name,x,turned*ratio,s.yaw,color,.25+.6*f.cup+L*.4);
    }
    before = t;
    for (const [x,y,size] of body.ears) {
      const glow = ctx.createRadialGradient(x,y,0,x,y,size);
      glow.addColorStop(0,color);
      glow.addColorStop(1,"transparent");
      ctx.fillStyle = glow;
      ctx.globalCompositeOperation = "screen";
      ctx.globalAlpha = Math.min(1,.22+f.cup*(still ? 1 : f.beat ? .45+.55*beat**2 : .85+.15*sin(t*2))+L*.5);
      ctx.fillRect(x-size,y-size,size*2,size*2);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.translate(body.face[0]-s.yaw*26,body.face[1]);
    ctx.scale(body.face[2],body.face[2]);
    ctx.translate(-471.6,-634);
    s.face(lamp);
    ctx.restore();
    if (body.arms) arms(s,false);
    ctx.restore();
    // A slow computer keeps the robot, and lets go of the moving light.
    if (quality === "moving" && !still) {
      slow = performance.now()-began > 26 ? slow+1 : Math.max(0,slow-1);
      if (slow > 15) quality = "still";
    }
    return leaving.length > 0 || (pose && t-since < 1);
  }
  return {
    names:Object.keys(BODIES), load, ready, draw,
    still:who => FOLDER+who+"_still.webp",
    pose:() => shown,
    light(value) { if (!quality) startLight(); if (value && gl) { quality = value; slow = 0; } return quality; },
  };
})();
