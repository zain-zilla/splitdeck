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
  await wait("el('okBadge')?.textContent==='2 wait for you'");
  const errors=[];
  for(const look of ["alien","punk"]) {
    await run("el('deckLook').value='"+look+"'; el('deckLook').onchange()");
    for(const [w,h] of [[390,844],[829,1036],[1200,800],[1366,768]]) {
      await size(w,h);
      await sleep(200);
      await shot(look+w);
      for(const view of ["list","comic"]) {
        await run("setViewMode('"+view+"')");
        await sleep(220);
        if(view==="list") await shot(look+w+"-list");
        const issue=await run("("+function(){
          const badge=el("okBadge"), r=badge.getBoundingClientRect();
          if (document.documentElement.scrollWidth>innerWidth+1 || r.height<44 || r.right>innerWidth+1 || r.left<0 || r.right>document.querySelector(".header-actions").getBoundingClientRect().left+1 && r.bottom>document.querySelector(".header-actions").getBoundingClientRect().top+1 ||
              !badge.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))||
              (document.body.classList.contains("view-list") && innerWidth<900 && el("stage").clientHeight<190)) return [r.toJSON(),el("stage").clientHeight];
          return false;
        }+")()");
        if(issue) errors.push([look,w,view,issue]);
      }
      await run("el('btnProjects').click()");
      await sleep(280);
      await run("el('openMerge').click()");
      await wait("document.querySelector('#lamps')");
      await shot(look+w+"-merge");
      if(!await run("el('mergePanel').scrollWidth<=el('mergePanel').clientWidth+1 && [...el('mergePanel').querySelectorAll('button')].filter(b=>b.offsetWidth).every(b=>b.offsetHeight>=44 && parseFloat(getComputedStyle(b).fontSize)>=16)")) errors.push([look,w,"panel"]);
      await run("el('mergePanel').close()");
      await wait("!el('mergePanel')");
      await run("el('btnCloseProjects').click()");
      await sleep(200);
    }
  }
  await run("[...document.querySelectorAll('.yesButton')].find(b=>b.innerText==='Connect the apps' || b.textContent==='Connect the apps').click()");
  await wait("[...document.querySelectorAll('dialog.yesPanel[open]')].some(d => d.querySelector('h2')?.textContent === 'Connect the apps' && d.querySelectorAll('textarea').length === 3)");
  assert.deepEqual(errors,[]);
}
const limit = setTimeout(() => { chrome.kill(); process.exit(1); }, 98000);
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ clearTimeout(limit); chrome.kill(); });
