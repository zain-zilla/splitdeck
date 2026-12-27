(() => {
  const {actions, button, panel, show:showBox} = SplitDeckYes;
  const launch = button("Ready to merge",open);
  launch.id = "openMerge";
  actions.prepend(launch);
  async function request(url,options) {
    const response = await fetch(url,options);
    const data = await response.json();
    // Long steps: the server says "still running", the page asks again.
    if (response.ok && data.running && !("repo" in data)) return request(url.replace(/[^/]+$/,"result"));
    if (!response.ok) throw Error(typeof data.detail==="string" ? data.detail :
      data.detail?.[0]?.msg || "Check the folder, branch and test names.");
    return data;
  }
  async function open() {
    const project = currentState?.project;
    if (!project) return showRoundNotice("Select a project first.");
    const url = "/api/projects/"+project.id+"/ready";
    const box = panel("Ready to merge");
    box.id = "mergePanel";
    const content = document.createElement("div");
    box.append(content);
    content.textContent = "Checking "+project.name+"…";
    let initial;
    try { initial=await request(url) }
    catch(e) {content.textContent=e.message; return}
    if (!initial.repo) {
      content.textContent = "Select a project whose folder is a Git clone.";
      return;
    }
    content.innerHTML = `
      <p id="mergeTitle"></p>
      <section id="merged" hidden><p></p><div class="yesRow">
        <button data-op="push">Push to GitHub</button><button data-op="undo">Undo last merge</button>
        <button data-op="restart">Restart SplitDeck</button>
      </div></section>
      <label>Work folder<input name="work" placeholder="C:\\workspace\\my-work" autocomplete="off"></label>
      <label>Branch<input name="branch" placeholder="feat/my-work" autocomplete="off"></label>
      <div class="choices">
        <label>Built by<select name="builder"></select></label>
        <label>Check by<select name="reviewer"></select></label>
        <label>Test command<select name="suite"><option>pytest</option><option>unittest</option><option>npm test</option></select></label>
      </div>
      <details><summary>Known failures</summary>
        <label>One per line, test name | reason<textarea rows="3" name="known" placeholder="test_file.py::test_name | Needs hardware"></textarea></label>
      </details>
      <div class="yesRow" id="lamps"><span>Tests</span><span>Check by another AI</span><span>Folder clean</span></div>
      <div class="yesRow">
        <button data-op="preview">Refresh</button><button data-op="tests">Run tests</button>
        <button data-op="check">Check</button><button data-op="merge" class="primary">Merge</button>
      </div>
      <p role="status"></p>
      <div id="report"></div>`;
    const $ = selector=>content.querySelector(selector);
    const field = name=>$('[name="'+name+'"]');
    const op = name=>$('[data-op="'+name+'"]');
    $("#mergeTitle").textContent = project.name+" · "+project.folder;
    for (const name of ["builder","reviewer"]) {
      for (const [key,label] of [["claude","Claude"],["gemini","Gemini"],["gpt","Codex"]])
        field(name).add(new Option(label,key));
    }
    const prior = initial.choice || {builder:initial.builder,reviewer:initial.builder==="claude"?"gemini":"claude"};
    for (const [key,value] of Object.entries(prior))
      field(key).value = key==="known" ? Object.entries(value).map(([k,v])=>k+" | "+v).join("\n") : value;
    let busy=false, latest=null, timer;
    const status = $('[role="status"]');
    function clear() {
      latest=null;
      $("#report").replaceChildren();
      for(const lamp of $("#lamps").children) lamp.classList.remove("green");
      op("merge").disabled=true;
      status.textContent="Refresh to inspect this branch.";
      clearTimeout(timer);
    }
    function receipt(record) {
      $("#merged").hidden=!record;
      if (!record) return;
      $("#merged p").textContent = (record.undone?"Undone: ":"Merged ")+record.branch+" · "+record.commit.slice(0,10)+
        (record.pushed?" · Pushed":"")+(initial.own?" · Restart SplitDeck to see it":"");
      op("push").hidden=record.pushed;
      op("undo").hidden=!!record.undone;
      op("restart").hidden=!initial.own;
    }
    function show(s) {
      clear();
      latest=s;
      if (!s) return;
      const lamps = [s.tests?.ok, s.check?.ok, s.clean];
      Array.from($("#lamps").children).forEach((lamp,i)=>{
        lamp.classList.toggle("green",!!lamps[i]);
        lamp.setAttribute("aria-label",lamp.textContent+(lamps[i]?" passed":" pending"));
      });
      const report = $("#report");
      const line = text=>report.append(Object.assign(document.createElement("p"),{textContent:text}));
      const count=(n,word)=>n+" "+word+(n===1?"":"s");
      line(count(s.commits,"commit")+" · "+count(s.files.length,"file")+" · Conflicts "+(s.conflict?"yes":"no")+" · "+s.head.slice(0,10));
      if(!s.clean) line(s.stuck || "The project folder is not clean. Switch to main and commit your open changes first.");
      if(s.blocked.length) line("Blocked files · "+s.blocked.join(", "));
      if(s.tests) {
        line(s.tests.passed+" passed · "+s.tests.failures+" failed · Exit "+s.tests.exit);
        for(const failed of s.tests.failed) line(failed);
        if (s.tests.detail) line(s.tests.detail);
      }
      if(s.check) {
        const who={claude:"Claude",gemini:"Gemini",gpt:"Codex"}[s.check.reviewer];
        line(who+(s.check.ok?" checked it: PASS":" did not give a PASS. Merge stays closed."));
        if(s.check.hidden) line(s.check.hidden+" lines look like a key or a password. They were not sent. Please look at them yourself.");
        const said=document.createElement("div");
        said.className="checkSaid";
        SplitDeckFormat.renderFormattedText(said,s.check.detail);
        report.append(said);
      }
      const files=document.createElement("details");
      files.append(Object.assign(document.createElement("summary"),{textContent:"Changed files"}),s.files.join("\n"));
      report.append(files);
      timer=setTimeout(()=>{if(box.open&&!busy) perform("preview",true)},60000);
    }
    function choice() {
      const known=Object.create(null);
      for(const line of field("known").value.split("\n").filter(v=>v.trim())) {
        const split=line.indexOf("|");
        if(split<1 || !line.slice(split+1).trim()) throw Error("Add a reason after | for each test.");
        known[line.slice(0,split).trim()]=line.slice(split+1).trim();
      }
      return Object.fromEntries(["branch","work","builder","reviewer","suite"].map(k=>[k,field(k).value.trim()]).concat([["known",known]]));
    }
    async function perform(action, quiet=false, running=false) {
      if (busy) return;
      busy=true;
      clearTimeout(timer);
      const controls=content.querySelectorAll("input,textarea,select,button");
      controls.forEach(e=>e.disabled=true);
      if(!quiet) status.textContent=action==="preview"?"Inspecting branch…":"Waiting for your press in the OK box, then for the result…";
      // The mark on top is hidden behind this window, so the way to the box is right here.
      const find=quiet || action==="preview" ? null : button("Show the OK box",showBox);
      if(find) status.append(document.createElement("br"),find);
      try {
        const after=["push","undo","restart"].includes(action);
        const result=running ? await request(url+"/result") : await request(url+"/"+action,{method:"POST",headers:{"Content-Type":"application/json"},
          body:after?null:JSON.stringify(choice())});
        receipt(result.receipt);
        show(result.state);
        status.textContent=result.message || (result.state.ready?"Ready for your OK.":"");
      } catch(e) {clear();status.textContent=e.message}
      finally {
        controls.forEach(e=>e.disabled=false);
        op("merge").disabled=!latest?.ready;
        busy=false;
      }
    }
    content.oninput=clear;
    for(const b of content.querySelectorAll("[data-op]")) b.onclick=()=>perform(b.dataset.op);
    box.addEventListener("close",()=>clearTimeout(timer));
    clear();
    receipt(initial.receipt);
    if(initial.running) perform(initial.running,false,true);
    else if(prior.work) perform("preview");
  }
})();
