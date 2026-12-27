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
  throw Error("Timed out: " + condition + " " + await run("document.querySelector('main')?.innerText.slice(-900)"));
}
async function shot(name) {
  if (!process.env.SOURCES_SHOTS) return;
  await sleep(300);
  const {data} = await send("Page.captureScreenshot",{format:"png"});
  fs.writeFileSync(process.env.SOURCES_SHOTS + "/" + name + ".png", Buffer.from(data,"base64"));
}

const size = (width,height) => send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
const key = async (key, code = key, text) => {
  await send("Input.dispatchKeyEvent",{type:"keyDown",key,code,text,windowsVirtualKeyCode:key==="Escape"?27:key===" "?32:0});
  await send("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode:key==="Escape"?27:key===" "?32:0});
};
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const give = (where, type, kind) => `(() => {
  const data = new DataTransfer();
  ${kind === "picture" ? `data.items.add(new File([Uint8Array.from(atob("${PNG}"),c=>c.charCodeAt(0))],"image.png",{type:"image/png"}))` : `data.setData("text/plain",${JSON.stringify(kind)})`};
  const event = "${type}" === "paste" ? new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true})
    : new DragEvent("${type}",{dataTransfer:data,bubbles:true,cancelable:true});
  return document.querySelector(${JSON.stringify(where)}).dispatchEvent(event);
})()`;
const first = "document.querySelector('.src-tile .src-face').getAttribute('aria-label')";
const TOWN = '[data-id="inspiration-picks#tiny-town"]';

async function main() {
  const {targetId} = await send("Target.createTarget",{url:"about:blank"});
  sessionId = (await send("Target.attachToTarget",{targetId,flatten:true})).sessionId;
  await size(1366,768);
  await send("Page.enable");
  await send("Page.navigate",{url});
  await wait("typeof sourcesView !== 'undefined' && typeof currentState !== 'undefined' && currentState?.project?.id");

  // The symbols move, but not in Calm mode
  await run("el('btnSources').focus()");
  const moving = "getComputedStyle(document.querySelector('#btnSources .m1')).animationName";
  await send("Input.dispatchMouseEvent",{type:"mouseMoved",...await run("(()=>{const r=el('btnSources').getBoundingClientRect();return {x:r.x+20,y:r.y+20}})()")});
  assert.equal(await run(moving),"icon-book");
  await run("if(!calmPref) el('btnCalm').click()");
  assert.equal(await run(moving),"none");

  await run("el('btnSources').click()");
  await wait("document.querySelectorAll('.src-tile').length === 2");
  assert.equal(await run(first),"Tiny Town");
  // A word brings the right picture to the front, the others stay in the back
  await run("el('sourcesFind').value='gold'; el('sourcesFind').oninput()");
  await wait(first + " === 'STAR, one day' && document.querySelectorAll('.src-tile.far').length === 1");
  await run("el('sourcesFind').value=''; el('sourcesFind').oninput()");
  await wait(first + " === 'Tiny Town'");
  await run("document.querySelector('.src-chips button').click()");
  await wait("el('sourcesFind').value === 'my pick'");
  await run("document.querySelector('.src-chips button').click()");

  // Text is saved at once, and comes back with Undo
  await run(give("#sourcesBox","paste","A thought about loops"));
  await wait("el('sourcesSays').innerText.includes('Saved in 04 Sources') && !el('sourcesOne').hidden");
  await run("[...el('sourcesSays').querySelectorAll('button')].find(b=>b.innerText==='Undo').click()");
  await wait("el('sourcesSays').innerText.includes('_to_delete')");
  assert.equal(await run("document.querySelectorAll('.src-tile').length"),2);
  assert.equal(await run("shareFiles.list().length"),0);

  // A picture dropped on a tile belongs to it. The chat behind gets nothing.
  assert.equal(await run(give(TOWN,"dragover","picture")),false);
  await run(give(TOWN,"drop","picture"));
  await wait("document.querySelector('" + TOWN + " img')?.naturalWidth === 1");
  assert.equal(await run("shareFiles.list().length"),0);
  await run("document.querySelector('" + TOWN + " .src-face').click()");
  await wait("el('sourcesOne').innerText.includes('Why is this good?')");
  assert.ok(await run("document.querySelector('.src-who [data-seat=gemini]').disabled"));
  assert.ok(!/null|undefined/.test(await run("el('sourcesOne').innerText")));
  await run("(()=>{const i=document.querySelector('#sourcesOne label input'); i.value='The glow'; i.onchange()})()");
  await wait("document.querySelector('" + TOWN + "').innerText.includes('The glow')");

  // Every size: nothing cut off, nothing tiny, buttons big enough
  for (const look of ["alien","punk"]) {
    await run("el('deckLook').value='"+look+"'; el('deckLook').onchange()");
    for (const [w,h] of [[390,844],[829,1036],[1366,768]]) for (const place of ["one","inspiration","learn"]) {
      await size(w,h);
      if (place === "one") await run("document.querySelector('[data-shelf=inspiration]').click(); document.querySelector('" + TOWN + " .src-face').click()");
      else await run("document.querySelector('[data-shelf=" + place + "]').click()");
      await sleep(200);
      await shot([look,w,place].join("-"));
      const issues = await run(`[...document.querySelectorAll("#sourcesView :is(button,input:not([type=file]),textarea,a,small,span,b,p)")].filter(e=>{
        const r=e.getBoundingClientRect(), s=getComputedStyle(e);
        return e.checkVisibility() && !e.closest(".src-chips") && (r.x < -1 || r.right>innerWidth+1 || parseFloat(s.fontSize)<16 || s.fontStyle==="italic" ||
          (e.matches("button,input,textarea") && r.height<44));
      }).map(e=>e.outerHTML.slice(0,200))`);
      assert.deepEqual(issues,[],look+w+place);
      assert.ok(await run("[document.documentElement, ...document.querySelectorAll('.src-scroll,#sourcesOne')].every(e => e.scrollWidth <= e.clientWidth+1)"),look+w+place);
    }
  }
  await run("document.querySelector('[data-id=\"video-loops\"]').click()");
  await wait("document.querySelector('.src-note')?.innerText.includes('Start with the kick')");
  assert.ok(await run("!window.bad && !document.querySelector('.src-note img')"));

  // Keys stay in here. Escape closes the source first, then the tab.
  await run("setViewMode('comic'); el('sourcesBox').focus()");
  await key(" ","Space"," ");
  assert.equal(await run("el('sourcesBox').value + liveMode.state().open"), " false");
  await key("Escape");
  await wait("el('sourcesOne').hidden");
  assert.ok(await run("el('sourcesView').open"));
  await run("el('sourcesFind').focus()");
  await key("Escape");
  await wait("!el('sourcesView').open");

  // The question goes to one AI, and the answer comes into the chat
  await run("setWeb(true); el('comicMoreSources').click()");
  await run("document.querySelector('[data-shelf=inspiration]').click()");
  await wait("document.querySelector('" + TOWN + "')");
  await run("document.querySelector('" + TOWN + " .src-face').click()");
  await run("[...el('sourcesOne').querySelectorAll('button')].find(b=>b.innerText==='Why is this good?').click()");
  await wait("!el('sourcesView').open && currentState.messages.some(m=>m.sender==='claude' && m.content==='I see it.')");
  assert.equal(await run("currentState.messages.find(m=>m.sender==='zilla' && m.kind==='chat').files.length"),2);
}
const limit = setTimeout(() => { console.error("too slow"); chrome.kill(); process.exit(1); }, 90000);
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ clearTimeout(limit); chrome.kill(); });
