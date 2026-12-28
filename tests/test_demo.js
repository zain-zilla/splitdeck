const { spawn } = require("node:child_process");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const [, , browser, profile, url] = process.argv;
const chrome = spawn(browser, [
  "--headless=new", "--mute-audio", "--no-first-run", "--disable-extensions",
  "--no-default-browser-check", "--disable-background-networking", "--remote-debugging-pipe",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--user-data-dir=" + profile, "about:blank",
], {stdio:["ignore","ignore","ignore","pipe","pipe"]});

const issues = [];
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
    const {id,result,error,method,params} = JSON.parse(part);
    if (method === "Runtime.exceptionThrown") issues.push(params.exceptionDetails.exception?.description);
    if (method === "Network.requestWillBeSent" && !params.request.url.startsWith(url+"/"))
      issues.push(params.request.url);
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
  if (!process.env.DEMO_SHOTS) return;
  await sleep(300);
  const {data} = await send("Page.captureScreenshot",{format:"png"});
  fs.writeFileSync(process.env.DEMO_SHOTS + "/" + name + ".png", Buffer.from(data,"base64"));
}

async function main() {
  const {targetId} = await send("Target.createTarget",{url:"about:blank"});
  sessionId = (await send("Target.attachToTarget",{targetId,flatten:true})).sessionId;
  await size(1366,768);
  await send("Page.enable");

  await send("Runtime.enable");
  await send("Network.enable");
  await send("Page.navigate",{url});
  await wait("typeof state !== 'undefined' && state?.stage==='start' && !busy");
  await wait("document.querySelector('.living-face')?.dataset.pose");
  const click = selector => run("document.querySelector("+JSON.stringify(selector)+").click()");
  const submit = words => run("byId('chatInput').value="+JSON.stringify(words)+"; byId('send').click()");
  const stage = key => wait("state.stage==='"+key+"' && !busy");
  assert.ok(await run("hostChoice==='roadie' && document.body.classList.contains('comic-theme-punk')"));
  await shot("welcome");
  await submit("Paint a cat");
  await wait("byId('hint').textContent.includes('countdown')");
  await click("#hostSwap");
  assert.equal(await run("hostChoice"),"tape");
  await click("#hostSwap");
  await click("#hostSwap");
  let index=0;
  for (const look of ["punk","alien"]) for (const mode of ["comic","list","focus"]) {
    await size(mode==="focus" ? 390 : 1366, mode==="focus" ? 844 : 768);
    await click("[data-look="+look+"]");
    await click("[data-mode="+mode+"]");
    if (index) await send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    if (index<3) await click(".choices button:nth-child("+(index+1)+")");
    else await submit("Build a countdown timer");
    if (!index) await wait("busy && byId('answers').textContent.includes('Claude')");
    await stage("plan");
    assert.ok(await run("byId('card').innerText.includes('Job card')"));
    if (index>=3) assert.ok(await run("byId('question').textContent.includes('Build a countdown timer')"));
    if (!index) await shot("plan");
    await click("[data-action=build]");
    await stage("built");
    await click("[data-action=test]");
    await stage("bug");
    assert.ok(await run("byId('card').innerText.includes('test_stops_at_zero')"));
    if (index===1) await shot("list");
    if (!index) {
      await click(".player button");
      await wait("document.querySelector('.ticks .now')?.textContent==='-1'");
    }
    await click("[data-action=fix]");
    await stage("ready");
    assert.ok(await run("byId('card').innerText.includes('Ready to merge') && byId('card').innerText.includes('PASS')"));
    if (!index) {
      await click(".player button");
      await wait("document.querySelector('.ticks .now')?.textContent==='0'");
      assert.equal(await run("document.querySelector('.ticks .now').nextElementSibling"),null);
    }
    if (mode!=="list") {
      await click("#prev");
      assert.ok(await run("byId('answers').innerText.includes('Gemini')"));
      await click("#next");
    }
    await shot(look+"-"+mode);
    assert.ok(await run("document.documentElement.scrollWidth <= innerWidth+1"));
    assert.ok(await run("document.querySelector('.comic-host-img').getBoundingClientRect().top >= document.querySelector('nav').getBoundingClientRect().bottom"));
    assert.ok(await run("document.querySelector('.sign').getBoundingClientRect().top>=0"));
    await click("#reset");
    await stage("start");
    assert.equal(await run("document.querySelector('.living-face').dataset.face"),"rest"); // no sad host on the first page
    if (!index) {
      await size(1280,720);
      await click(".choices button"); await stage("plan");
      await click("[data-action=build]"); await stage("built");
      await click("[data-action=test]"); await stage("bug");
      assert.ok(await run("document.documentElement.scrollHeight <= innerHeight+1"),"fits in a 720p video");
      await click("#reset"); await stage("start");
    }
    index++;
  }
  assert.deepEqual(issues,[]);
}
const limit = setTimeout(() => { chrome.kill(); process.exit(1); }, 110000);
main().catch(e=>{console.error(e); process.exitCode=1;}).finally(()=>{ clearTimeout(limit); chrome.kill(); });
