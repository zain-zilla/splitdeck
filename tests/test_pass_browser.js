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
const size = (width,height) => send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
async function shot(name) {
  if (!process.env.PASS_SHOTS) return;
  await sleep(300);
  const {data} = await send("Page.captureScreenshot",{format:"png"});
  fs.writeFileSync(process.env.PASS_SHOTS + "/" + name + ".png", Buffer.from(data,"base64"));
}

async function main() {
  const {targetId} = await send("Target.createTarget",{url:"about:blank"});
  sessionId = (await send("Target.attachToTarget",{targetId,flatten:true})).sessionId;
  await size(1366,768);
  await send("Page.enable");
  await send("Page.navigate",{url});
  await wait("window.SplitDeckPass && typeof currentState !== 'undefined' && currentState?.project?.id");
  await run("selectProject(1)");
  await run("if(!calmPref) el('btnCalm').click(); setViewMode('comic'); el('chatInput').value='Keep this draft'");
  await wait("document.querySelector('#comicGrid .pass-card')");
  for (const look of ["alien","punk"]) {
    await run("el('deckLook').value='"+look+"'; el('deckLook').onchange()");
    for (const [w,h] of [[390,844],[829,1036],[1200,800],[1366,768]]) {
      await size(w,h);
      await sleep(300);
      await shot(look+w);
      const issues = await run(`[...document.querySelectorAll(".pass-slot :is(input,button,select,textarea)")].filter(e=>{
        const r=e.getBoundingClientRect(), s=getComputedStyle(e);
        return e.checkVisibility() && (r.x < 0 || r.right>innerWidth+1 || r.height<44 ||
          parseFloat(s.fontSize)<16 || s.fontStyle==="italic" || /mono/.test(s.fontFamily.split(",")[0]));
      }).map(e=>e.outerHTML)`);
      assert.deepEqual(issues,[],look+w);
      assert.ok(await run("document.documentElement.scrollWidth <= innerWidth+1"));
    }
  }
  await run("selectProject(3)");
  await wait("document.querySelector('#comicGrid .comic-host-img')");
  for (const [w,h] of [[390,844],[829,1036],[1200,800],[1366,768]]) {
    await size(w,h);
    await sleep(180);
    await run("document.querySelector('.comic-stage').scrollTop=9999");
    await shot("team"+w);
    assert.ok(await run("document.querySelector('#comicGrid .comic-host-img').getBoundingClientRect().height>=150"));
    await run("el('deckLook').value='alien'; el('deckLook').onchange()");
    await shot("team-alien"+w);
    await run("el('deckLook').value='punk'; el('deckLook').onchange()");
  }
  await run("selectProject(1)");
  await run("setViewMode('list')");
  await wait("document.querySelector('#messagesList .pass-card')");
  await shot("list");
  await size(390,844);
  await shot("list390");
  await size(1366,768);
  await run("el('btnFocus').click()");
  await wait("document.querySelector('#focusBody .pass-card')");
  await shot("focus");
  await run("el('btnLeaveFocus').click(); setViewMode('comic')");
  await run(`const edit = document.querySelector('#comicGrid .pass-card textarea');
    edit.value='Check only the soup.'; edit.dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('#comicGrid .pass-card button').click()`);
  await wait("currentState.job_cards[0].status === 'done'");
  assert.equal(await run("currentChatTarget()"),"claude");
  assert.equal(await run("el('chatInput').value"),"Keep this draft");
  assert.ok(await run("el('comicGrid').innerText.includes('Send result back to Claude')"));
  await run("pickTarget('gpt')");
  await wait("el('comicGrid').innerText.includes('pumpkin soup')");
  await wait("el('usageHint').innerText.includes('Hand over to Gemini')");
  await run("el('usageHint').querySelector('button').click()");
  await wait("document.querySelector('#comicGrid .pass-card')");
  await shot("relay");
  assert.ok(await run("document.querySelector('#comicGrid .pass-card textarea').value.includes('pumpkin soup')"));
  await run("document.querySelectorAll('#comicGrid .pass-card button')[1].click()");
  await wait("!document.querySelector('#comicGrid .pass-card')");
  await run("[...el('comicGrid').querySelectorAll('.pass-slot button')].find(b=>b.innerText.startsWith('Send result')).click()");
  await wait("document.querySelector('#comicGrid .pass-card select')?.value === 'claude'");
  await run("selectProject(2)");
  assert.ok(await run("!document.querySelector('#comicGrid .pass-card')"));
  await run("selectProject(1);");
  await wait("document.querySelector('#comicGrid .pass-card')");
  await run("document.querySelectorAll('#comicGrid .pass-card button')[1].click()");
  await wait("!document.querySelector('#comicGrid .pass-card')");
  await run("el('comicGrid').querySelector('.pass-arrow').click()");
  await wait("[...el('comicGrid').querySelectorAll('.pass-card button')].some(b=>b.innerText==='Split into three')");
  await shot("manual");
  await run("[...el('comicGrid').querySelectorAll('.pass-card button')].find(b=>b.innerText==='Split into three').click()");
  await wait("el('comicGrid').innerText.includes('Start all three')");
  await shot("three");
  assert.equal(await run("document.querySelectorAll('#comicGrid .pass-card').length"),3);
}
const limit = setTimeout(() => { chrome.kill(); process.exit(1); }, 133000);
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ clearTimeout(limit); chrome.kill(); });
