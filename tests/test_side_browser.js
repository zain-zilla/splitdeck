const { spawn } = require("node:child_process");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const [, , browser, profile, url] = process.argv;
const chrome = spawn(browser, [
  "--headless=new", "--mute-audio", "--no-first-run", "--disable-extensions",
  "--no-default-browser-check", "--disable-background-networking", "--remote-debugging-pipe",
  "--host-resolver-rules=MAP *.invalid ~NOTFOUND", "--user-data-dir=" + profile, "about:blank",
], {stdio:["ignore","ignore","ignore","pipe","pipe"]});

const pending = new Map();
let sessionId, id = 0, buffer = "";
function send(method, params = {}) {
  return new Promise((resolve,reject) => {
    pending.set(++id, {resolve,reject});
    chrome.stdio[3].write(JSON.stringify({method, params, sessionId, id}) + "\0");
  });
}
chrome.stdio[4].setEncoding("utf8").on("data", chunk => {
  const parts = (buffer + chunk).split("\0");
  buffer = parts.pop();
  for (const part of parts) {
    const {id,result,error} = JSON.parse(part);
    const entry = pending.get(id);
    if (entry) {
      pending.delete(id);
      if (error) entry.reject(Error(error.message));
      else entry.resolve(result);
    }
  }
});
async function run(expression) {
  const result = await send("Runtime.evaluate", {expression, returnByValue:true, awaitPromise:true, userGesture:true});
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || expression);
  return result.result.value;
}
const sleep = ms => new Promise(r => setTimeout(r,ms));
async function wait(condition) {
  for (let i=0; i<100; i++) {
    if (await run(condition)) return;
    await sleep(60);
  }
  throw Error("Timed out: " + condition + " " + await run("el('sideView')?.innerText"));
}
const size = (width,height) => send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
async function shot(name) {
  if (!process.env.SIDE_SHOTS) return;
  await sleep(300);
  const {data} = await send("Page.captureScreenshot",{format:"png"});
  fs.writeFileSync(process.env.SIDE_SHOTS + "/" + name + ".png", Buffer.from(data,"base64"));
}

async function main() {
  const {targetId} = await send("Target.createTarget",{url:"about:blank"});
  sessionId = (await send("Target.attachToTarget",{targetId,flatten:true})).sessionId;
  await size(1366,768);
  await send("Page.enable");
  await send("Page.navigate",{url});
  await wait("window.SplitDeckSide && typeof currentState !== 'undefined' && currentState?.project?.id");
  await run("selectProject(1)");
  await run("if(!calmPref) el('btnCalm').click(); setViewMode('comic'); el('chatInput').value='Keep this draft'");
  await wait("document.querySelector('#comicGrid [data-seat=gpt] .sideShow')");
  await run("document.querySelector('#comicGrid [data-seat=gpt] .sideShow').click()");
  await wait("el('sideContent').innerText.includes('Pumpkin')");
  for (const look of ["alien","punk"]) {
    await run("el('deckLook').value='"+look+"'; el('deckLook').onchange()");
    for (const [w,h] of [[390,844],[829,1036],[1200,800],[1366,768]]) {
      await size(w,h);
      await sleep(220);
      await shot(look+w);
      assert.equal(await run("el('sideView').scrollWidth <= el('sideView').clientWidth && document.body.scrollWidth <= innerWidth"),true,look+w);
      if (w<1200) {
        await run("el('sideBack').click()");
        assert.equal(await run("el('chatInput').value"),"Keep this draft");
        await shot(look+w+"-chat");
        await run("el('sideLaunch').click()");
      }
    }
  }
  await run("setViewMode('list')");
  await shot("list");
  await run("el('btnFocus').click()");
  await shot("focus");
  await run("el('btnLeaveFocus').click()");
  const show = name => run("SplitDeckSide.open({name:"+JSON.stringify(name)+",agent:'gpt',question:3,message:4})");
  const address = raw => run("SplitDeckSide.open({name:'Site',url:"+JSON.stringify(raw)+",agent:'claude',question:3,message:6})");
  const stop = () => run("el('sideNote').querySelector('button').click()");
  await sleep(250);
  const grip = await run("el('sideGrip').getBoundingClientRect().x + 5");
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",x:grip,y:300});
  await send("Input.dispatchMouseEvent",{type:"mousePressed",buttons:1,button:"left",clickCount:1,x:grip,y:300});
  for(const dx of [3,10,20,28]) {
    await send("Input.dispatchMouseEvent",{type:"mouseMoved",button:"left",buttons:1,x:grip-dx,y:300});
    await sleep(25);
  }
  await send("Input.dispatchMouseEvent",{type:"mouseReleased",button:"left",x:grip-28,y:300});
  await sleep(150);
  assert.ok(await run("el('sideView').offsetWidth > 510"),"pointer drag");
  await run("el('sideGrip').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}))");
  const width = await run("el('sideView').offsetWidth");
  assert.ok(width>500);
  await run("el('sideBig').click()");
  assert.equal(await run("el('sideView').offsetWidth"),1366);
  await run("el('sideBig').click(); el('sideTalk').click()");
  assert.equal(await run("el('chatInput').value"),"Keep this draft menu.md");
  await run("el('sideClose').click(); el('chatInput').focus()");
  await run("SplitDeckSide.sync({...currentState,side_changes:[{id:1,agent:'claude',message:6,question:3,name:'extra.py'}]})");
  assert.ok(await run("el('sideView').hidden && document.activeElement===el('chatInput') && el('sideLaunch').innerText.includes('new: extra.py')"));
  await run("setViewMode('comic'); document.querySelector('#comicGrid [data-seat=gemini] .sideShow').click()");
  await wait("el('sideContent').innerText.includes('1  def soup')");
  await run("el('chatInput').focus(); SplitDeckSide.sync({...currentState,side_changes:[{id:2,agent:'gpt',message:4,question:3,name:'logo.png'}]})");
  assert.ok(await run("document.activeElement===el('chatInput') && el('sideContent').innerText.includes('Pumpkin')"));
  await run("pickTarget('gpt')");
  assert.ok(await run("document.querySelector('#sideTabs .matching[data-agent=gpt]') && el('sideContent').innerText.includes('Pumpkin')"));
  await run("pickTarget('all')");
  await run("document.querySelector('#comicGrid [data-seat=claude] .sideShow').click()");
  await wait("document.querySelector('#sideContent iframe[sandbox]')");
  assert.ok(await run("document.querySelector('#sideContent iframe').src.includes('/side/page/')"));
  await stop();
  assert.ok(await run("!document.querySelector('#sideContent iframe')"));
  await show("poster.gif");
  await wait("document.querySelector('#sideContent img')?.naturalWidth");
  await run("document.querySelector('#sideContent img').click()");
  assert.ok(await run("document.querySelector('#sideContent .actual')"));
  await show("guide.pdf");
  await wait("document.querySelector('#sideContent iframe[title=\"guide.pdf\"]')");
  await show("sample.svg");
  await wait("document.querySelector('#sideContent iframe[sandbox]')");
  await address("https://unloaded.invalid/article");
  assert.ok(await run("!document.querySelector('#sideContent iframe') && el('sideContent').innerText.includes('unloaded.invalid')"));
  await address(url);
  assert.ok(await run("el('sideContent').innerText.includes('different port') && el('sideOpen').hidden"));
  await run("window.addEventListener('message',e=>{if(e.data==='local demo')window.demoReady=true})");
  await address("http://127.0.0.1:" + process.argv[5] + "/");
  await wait("window.demoReady");
  const box = await run("document.querySelector('#sideContent iframe').getAttribute('sandbox')");
  assert.ok(box.includes("allow-same-origin") && !box.includes("top-navigation"), "a local program cannot move SplitDeck away");
  await run("document.addEventListener('securitypolicyviolation',e=>{if(e.effectiveDirective==='frame-src')window.stayed=true})");
  await show("leaving.html");
  await wait("window.stayed");
  assert.equal(await run(`(() => { const box = document.createElement("div");
    SplitDeckSide.attach(box, {id:9, sender:"gpt", content:"Node.js and Three.js are tools. p5.js too."});
    const none = box.children.length;
    SplitDeckSide.attach(box, {id:9, sender:"gpt", content:"Use Node.js, then open app.js."});
    return none + "," + box.children.length; })()`), "0,1", "tools are not files");
  await run("window.addEventListener('message',e=>{if(e.origin==='null')window.received=e.data})");
  await show("unsafe.html");
  await wait("window.received?.blocked");
  // The iframe sandbox blocks form submission before CSP reports it. The server checks for any POST.
  for (const rule of ["img-src","connect-src"])
    assert.ok(await run("received.rules.includes('" + rule + "')"),rule);
  assert.equal(await run("document.querySelector('#sideContent iframe').getAttribute('sandbox')"),"allow-scripts");
  assert.ok(await run("el('sideNote').innerText.includes('internet')"));
  await stop();
  await show("menu.md");
  await run("liveMode.setOpen(true)");
  await wait("el('sideView').hidden && el('sideLaunch').offsetHeight===0 && el('layout').inert");
  await run("liveMode.setOpen(false); el('sideLaunch').click(); el('btnCode').click()");
  await wait("document.body.classList.contains('code-room-mode') && el('sideView').hidden");
  await run("el('btnCodeBack').click()");
  await wait("!document.body.classList.contains('code-room-mode')");
  await run("el('sideLaunch').click(); selectProject(2)");
  assert.ok(await run("el('sideView').hidden && el('sideLaunch').hidden"));
  await run("selectProject(1)");
  await send("Page.reload");
  await sleep(800);
  await wait("window.SplitDeckSide && typeof currentState !== 'undefined' && currentState?.project?.id");
  await run("selectProject(1)");
  assert.ok(await run("el('sideView').hidden && el('sideTabs').children.length===10"));
  await run("el('sideLaunch').focus(); el('sideLaunch').click()");
  assert.equal(await run("el('sideView').offsetWidth"),width);
  await run("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))");
  assert.ok(await run("el('sideView').hidden && document.activeElement===el('sideLaunch')"));
  await run("window.addEventListener('message', e=>{window.loopStarted=e.data==='starting loop'})");
  await show("loop.html");
  await wait("window.loopStarted");
  await sleep(500);
  await stop();
  assert.ok(await run("!document.querySelector('#sideContent iframe')"));
}
const limit = setTimeout(() => { chrome.kill(); process.exit(1); }, 98000);
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ clearTimeout(limit); chrome.kill(); });
