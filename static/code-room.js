(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.SplitDeckCodeRoom = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const STORAGE_NOTE = "splitdeck.codeRoom.note";
  const STORAGE_FOLDER = "splitdeck.codeRoom.folder";
  const STORAGE_FONT_SIZE = "splitdeck.codeRoom.fontSize";
  const MIN_CODE_FONT = 15;
  const MAX_CODE_FONT = 26;
  const DEFAULT_CODE_FONT = 17;

  function readCodeToken() {
    if (typeof document === "undefined") return "";
    const meta = document.querySelector('meta[name="splitdeck-code-token"]');
    return meta ? String(meta.getAttribute("content") || "").trim() : "";
  }

  function readStore(key, fallback) {
    try {
      const v = window.localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      window.localStorage.setItem(key, String(value));
    } catch {
      /* ignore */
    }
  }

  function makeNode(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null) continue;
        if (k === "className") node.className = String(v);
        else if (k === "hidden") node.hidden = Boolean(v);
        else node.setAttribute(k, String(v));
      }
    }
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  function createCodeRoomController(ctx) {
    const state = {
      active: false,
      built: false,
      canRun: true,
      enteredAt: 0,
      notePath: readStore(STORAGE_NOTE, ""),
      folderPath: readStore(STORAGE_FOLDER, ""),
      stepInfo: null,
      files: [],
      openFile: "",
      openSha: null,
      dirty: false,
      conflictPending: false,
      conflictDiskContent: "",
      conflictDiskSha: "",
      saveTimer: null,
      saving: false,
      running: false,
      hintLoading: false,
      bigCode: false,
      codeFontSize: Math.max(
        MIN_CODE_FONT,
        Math.min(MAX_CODE_FONT, parseInt(readStore(STORAGE_FONT_SIZE, String(DEFAULT_CODE_FONT)), 10) || DEFAULT_CODE_FONT)
      ),
      lastResult: null,
      lastHintText: "",
      aiManuallyChosen: false,
      nodes: {},
    };

    const $ = (id) => document.getElementById(id);

    function codeHeaders() {
      return {
        "Content-Type": "application/json",
        "X-SplitDeck-Code-Token": readCodeToken(),
      };
    }

    function setFileStatus(msg) {
      if (state.nodes.fileStatus) {
        state.nodes.fileStatus.textContent = String(msg || "");
      }
    }

    function clearConflict() {
      state.conflictPending = false;
      state.conflictDiskContent = "";
      state.conflictDiskSha = "";
      if (state.nodes.conflictBox) {
        state.nodes.conflictBox.hidden = true;
        state.nodes.conflictBox.replaceChildren();
      }
    }

    function showConflict(detail, diskContent, diskSha) {
      state.conflictPending = true;
      state.conflictDiskContent = String(diskContent || "");
      state.conflictDiskSha = String(diskSha || "");
      const box = state.nodes.conflictBox;
      if (!box) return;
      box.replaceChildren();
      box.append(makeNode("div", null, detail || "This file changed outside SplitDeck. Save over it?"));
      const row = makeNode("div", { className: "cr-row" });
      const btnOverwrite = makeNode("button", { id: "btnCodeForceSave", type: "button", className: "cr-btn primary" }, "Save over it");
      const btnReload = makeNode("button", { id: "btnCodeReloadDisk", type: "button", className: "cr-btn" }, "Reload from disk");
      btnOverwrite.addEventListener("click", () => saveCurrentFile({ force: true }));
      btnReload.addEventListener("click", () => {
        if (state.nodes.editor) {
          state.nodes.editor.value = state.conflictDiskContent;
          updateLineNumbers();
        }
        state.openSha = state.conflictDiskSha;
        state.dirty = false;
        clearConflict();
        setFileStatus(`Reloaded ${state.openFile} from disk.`);
      });
      row.append(btnOverwrite, btnReload);
      box.append(row);
      box.hidden = false;
    }

    function insertTextAtCursor(editor, text) {
      if (!editor) return;
      editor.focus();
      let inserted = false;
      try {
        inserted = Boolean(document.execCommand && document.execCommand("insertText", false, text));
      } catch {
        inserted = false;
      }
      if (!inserted) {
        const start = editor.selectionStart ?? 0;
        const end = editor.selectionEnd ?? start;
        editor.setRangeText(text, start, end, "end");
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }

    function jumpToLine(lineNumber, targetFile) {
      const go = async () => {
        if (targetFile && targetFile !== state.openFile && state.files.includes(targetFile)) {
          await openPracticeFile(targetFile);
        }
        const editor = state.nodes.editor;
        if (!editor) return;
        const lines = String(editor.value || "").split("\n");
        const clamped = Math.max(1, Math.min(lines.length, Number(lineNumber) || 1));
        let offset = 0;
        for (let i = 0; i < clamped - 1; i++) {
          offset += lines[i].length + 1;
        }
        const lineLen = lines[clamped - 1].length;
        editor.focus();
        editor.setSelectionRange(offset, offset + lineLen);
        const lh = parseFloat(getComputedStyle(editor).lineHeight) || 26;
        editor.scrollTop = Math.max(0, (clamped - 3) * lh);
        updateLineNumbers(clamped);
      };
      go();
    }

    function syncRunButtons() {
      const { btnRun, btnTest, btnStop } = state.nodes;
      if (btnRun) btnRun.disabled = !state.canRun || state.running;
      if (btnTest) btnTest.disabled = !state.canRun || state.running;
      if (btnStop) btnStop.disabled = !state.running;
    }

    function applyCodeFontSize(px, { persist = true } = {}) {
      const clamped = Math.max(MIN_CODE_FONT, Math.min(MAX_CODE_FONT, Math.round(Number(px) || DEFAULT_CODE_FONT)));
      state.codeFontSize = clamped;
      if (state.nodes.rootEl) {
        state.nodes.rootEl.style.setProperty("--cr-code-size", `${clamped}px`);
      }
      if (state.nodes.btnFontDown) state.nodes.btnFontDown.disabled = clamped <= MIN_CODE_FONT;
      if (state.nodes.btnFontUp) state.nodes.btnFontUp.disabled = clamped >= MAX_CODE_FONT;
      if (persist) writeStore(STORAGE_FONT_SIZE, String(clamped));
    }

    function setBigCode(nextFlag) {
      const next = Boolean(nextFlag);
      const editor = state.nodes.editor;
      const hadFocus = editor && document.activeElement === editor;
      const selStart = editor ? editor.selectionStart : null;
      const selEnd = editor ? editor.selectionEnd : null;
      const scrollTop = editor ? editor.scrollTop : 0;

      state.bigCode = next;
      document.body.classList.toggle("code-room-big", next);
      if (state.nodes.btnBigCode) {
        state.nodes.btnBigCode.setAttribute("aria-pressed", String(next));
        state.nodes.btnBigCode.classList.toggle("active", next);
        state.nodes.btnBigCode.textContent = next ? "Normal view" : "Big code";
      }
      if (state.nodes.bigResultBar) {
        state.nodes.bigResultBar.hidden = !next;
      }
      if (editor && selStart !== null && selEnd !== null) {
        try {
          if (hadFocus) editor.focus();
          editor.setSelectionRange(selStart, selEnd);
          editor.scrollTop = scrollTop;
        } catch {
          /* ignore */
        }
      }
    }

    function renderRunResult(data) {
      state.lastResult = data;
      const { resultSummary, resultDetails, resultPre, btnJumpLine, bigResultText, btnBigJumpLine } = state.nodes;
      const summary = data.summary_line || "Done.";
      if (resultSummary) {
        resultSummary.textContent = summary;
      }
      if (bigResultText) {
        bigResultText.textContent = summary;
      }
      const lineLabel = data.error_line
        ? (data.error_file && data.error_file !== state.openFile
          ? `${data.error_file}: line ${data.error_line}`
          : `Line ${data.error_line}`)
        : "";
      for (const jumpBtn of [btnJumpLine, btnBigJumpLine]) {
        if (!jumpBtn) continue;
        if (data.error_line) {
          jumpBtn.textContent = lineLabel;
          jumpBtn.hidden = false;
          jumpBtn.onclick = () => jumpToLine(data.error_line, data.error_file);
        } else {
          jumpBtn.hidden = true;
          jumpBtn.onclick = null;
        }
      }
      if (resultPre) {
        resultPre.textContent = data.output || "(no output)";
      }
      if (resultDetails) {
        resultDetails.hidden = !data.output;
        resultDetails.open = false;
      }
    }

    async function runOpenFile() {
      if (!state.canRun || state.running) return;
      if (!state.openFile) {
        renderRunResult({ summary_line: "Open or create a .py file first.", output: "" });
        return;
      }
      if (state.dirty) {
        const savedOk = await saveCurrentFile({ force: false, auto: false });
        if (!savedOk) return;
      }
      state.running = true;
      syncRunButtons();
      if (state.nodes.resultSummary) state.nodes.resultSummary.textContent = `Running ${state.openFile}…`;
      if (state.nodes.btnJumpLine) state.nodes.btnJumpLine.hidden = true;
      try {
        const res = await fetch("/api/code/run", {
          method: "POST",
          headers: codeHeaders(),
          body: JSON.stringify({
            folder: state.folderPath,
            name: state.openFile,
            stdin_text: state.nodes.stdinInput ? state.nodes.stdinInput.value : "",
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          renderRunResult({ summary_line: data.detail || "Run failed.", output: "" });
          return;
        }
        renderRunResult(data);
      } catch {
        renderRunResult({ summary_line: "Could not reach SplitDeck to run code.", output: "" });
      } finally {
        state.running = false;
        syncRunButtons();
      }
    }

    async function runTests() {
      if (!state.canRun || state.running) return;
      if (state.openFile && state.dirty) {
        const savedOk = await saveCurrentFile({ force: false, auto: false });
        if (!savedOk) return;
      }
      state.running = true;
      syncRunButtons();
      if (state.nodes.resultSummary) state.nodes.resultSummary.textContent = "Running pytest…";
      if (state.nodes.btnJumpLine) state.nodes.btnJumpLine.hidden = true;
      try {
        const res = await fetch("/api/code/test", {
          method: "POST",
          headers: codeHeaders(),
          body: JSON.stringify({ folder: state.folderPath }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          renderRunResult({ summary_line: data.detail || "Test run failed.", output: "" });
          return;
        }
        renderRunResult(data);
      } catch {
        renderRunResult({ summary_line: "Could not reach SplitDeck to run tests.", output: "" });
      } finally {
        state.running = false;
        syncRunButtons();
      }
    }

    function pickBestUsageAgent(usageData) {
      const providers = usageData && usageData.providers;
      if (!providers || typeof providers !== "object") return "claude";
      let bestAgent = "";
      let bestRemaining = -1;
      for (const ag of ["claude", "gemini", "gpt"]) {
        const p = providers[ag];
        if (!p || !Array.isArray(p.windows) || !p.windows.length) continue;
        const pcts = p.windows
          .map((w) => (w && typeof w.percent === "number" ? w.percent : null))
          .filter((v) => v !== null);
        if (!pcts.length) continue;
        const used = Math.max(0, Math.min(100, Math.max(...pcts)));
        const remaining = 100 - used;
        if (remaining > bestRemaining) {
          bestRemaining = remaining;
          bestAgent = ag;
        }
      }
      return bestAgent || "claude";
    }

    function applyDefaultBestAi() {
      if (state.aiManuallyChosen || !state.nodes.hintAiSelect) return;
      const usageData = ctx && typeof ctx.getUsage === "function" ? ctx.getUsage() : null;
      const best = pickBestUsageAgent(usageData);
      state.nodes.hintAiSelect.value = best;
    }

    function getSelectedLineInfo() {
      const editor = state.nodes.editor;
      if (!editor) return { lineNumber: 1, text: "" };
      const val = String(editor.value || "");
      const start = editor.selectionStart ?? 0;
      const end = editor.selectionEnd ?? start;
      const before = val.slice(0, start);
      const lineNumber = before.split("\n").length;
      if (end > start) {
        return { lineNumber, text: val.slice(start, end) };
      }
      const lineStart = before.lastIndexOf("\n") + 1;
      const nextNl = val.indexOf("\n", start);
      const lineEnd = nextNl === -1 ? val.length : nextNl;
      return { lineNumber, text: val.slice(lineStart, lineEnd) };
    }

    function syncHintButtons() {
      const { btnCheck, btnExplainLine, btnBiggerHint, btnPlayHint } = state.nodes;
      if (btnCheck) btnCheck.disabled = state.hintLoading;
      if (btnExplainLine) btnExplainLine.disabled = state.hintLoading;
      if (btnBiggerHint) btnBiggerHint.disabled = state.hintLoading;
      if (btnPlayHint) btnPlayHint.disabled = !state.lastHintText;
    }

    async function requestHint(mode) {
      if (state.hintLoading) return;
      const editor = state.nodes.editor;
      const code = editor ? editor.value : "";
      const sel = getSelectedLineInfo();
      const agent = (state.nodes.hintAiSelect && state.nodes.hintAiSelect.value) || "claude";
      const lastResultText = state.lastResult
        ? [state.lastResult.summary_line, state.lastResult.output].filter(Boolean).join("\n")
        : "";

      state.hintLoading = true;
      syncHintButtons();
      if (state.nodes.hintBody) {
        state.nodes.hintBody.textContent = `Asking ${agent.toUpperCase()}…`;
      }
      try {
        const res = await fetch("/api/code/hint", {
          method: "POST",
          headers: codeHeaders(),
          body: JSON.stringify({
            mode,
            agent,
            step_text: (state.stepInfo && state.stepInfo.step_text) || "",
            file_name: state.openFile || "",
            code,
            selected_line: sel.text,
            selected_line_number: sel.lineNumber,
            last_result: lastResultText,
            question: state.nodes.questionInput ? state.nodes.questionInput.value : "",
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          state.lastHintText = "";
          if (state.nodes.hintBody) {
            state.nodes.hintBody.textContent = data.detail || "Could not get a hint right now.";
          }
          return;
        }
        // Hints NEVER write into the user's code box, and NEVER auto-speak.
        state.lastHintText = String(data.text || "").trim();
        if (state.nodes.hintBody) {
          state.nodes.hintBody.textContent = state.lastHintText;
        }
      } catch {
        state.lastHintText = "";
        if (state.nodes.hintBody) {
          state.nodes.hintBody.textContent = "Could not reach SplitDeck for a hint.";
        }
      } finally {
        state.hintLoading = false;
        syncHintButtons();
      }
    }

    function buildDefaultDoneLine() {
      const project = (state.stepInfo && state.stepInfo.project_name) || "Code practice";
      const stepNum = state.stepInfo && state.stepInfo.step_number;
      const prefix = stepNum ? `${project} step ${stepNum}` : project;
      const mins = Math.max(1, Math.round((Date.now() - (state.enteredAt || Date.now())) / 60000));
      let outcome = state.openFile ? `worked on ${state.openFile}` : "practised Python";
      if (state.lastResult) {
        if (state.lastResult.pytest_summary) {
          const mFail = state.lastResult.pytest_summary.match(/(\d+)\s+failed/i);
          const mPass = state.lastResult.pytest_summary.match(/(\d+)\s+passed/i);
          if (mFail && mPass) outcome = `${mPass[1]} tests pass, ${mFail[1]} fail`;
          else if (mFail) outcome = `${mFail[1]} tests fail`;
          else if (mPass) outcome = `${mPass[1]} tests pass`;
        } else if (state.lastResult.summary_line) {
          outcome = String(state.lastResult.summary_line).replace(/[.]+$/, "");
        }
      }
      return `${prefix}: ${outcome}. ${mins} min.`;
    }

    function openDoneBox() {
      const box = state.nodes.doneBox;
      if (!box) return;
      box.replaceChildren();
      box.append(makeNode("span", { className: "cr-label" }, "Save to today's daily note (05 Daily)"));
      const row = makeNode("div", { className: "cr-row" });
      const input = makeNode("input", {
        id: "codeDoneInput",
        type: "text",
        className: "cr-input cr-row-grow",
        "aria-label": "Session summary line",
      });
      input.value = buildDefaultDoneLine();
      const btnOk = makeNode("button", { id: "btnCodeDoneOk", type: "button", className: "cr-btn primary" }, "OK, save line");
      const btnCancel = makeNode("button", { id: "btnCodeDoneCancel", type: "button", className: "cr-btn" }, "Cancel");
      row.append(input, btnOk, btnCancel);
      const status = makeNode("div", { id: "codeDoneStatus", className: "cr-status-line", role: "status" }, "");
      box.append(row, status);
      box.hidden = false;

      btnCancel.addEventListener("click", () => {
        box.hidden = true;
      });
      const submitDone = async () => {
        const line = input.value.trim();
        if (!line) {
          status.textContent = "Write a short line first.";
          return;
        }
        btnOk.disabled = true;
        status.textContent = "Saving…";
        try {
          const res = await fetch("/api/code/done", {
            method: "POST",
            headers: codeHeaders(),
            body: JSON.stringify({ line }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            status.textContent = data.detail || "Could not save daily note.";
            btnOk.disabled = false;
            return;
          }
          status.textContent = `Added to 05 Daily/${data.daily_name}.`;
          btnOk.disabled = false;
        } catch {
          status.textContent = "Could not reach SplitDeck to save daily note.";
          btnOk.disabled = false;
        }
      };
      btnOk.addEventListener("click", submitDone);
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          submitDone();
        }
      });
      try { input.focus(); } catch { /* ignore */ }
    }

    function playHintWithHostVoice() {
      if (!state.lastHintText) return;
      if (ctx && typeof ctx.isVoiceSpeaking === "function" && ctx.isVoiceSpeaking()) {
        if (typeof ctx.stopSpeaking === "function") ctx.stopSpeaking();
        return;
      }
      if (ctx && typeof ctx.speakText === "function") {
        ctx.speakText(state.lastHintText, {
          manual: true,
          speaker: "host",
          targetEl: state.nodes.hintBody || null,
        });
      }
    }

    async function stopRun() {
      if (!state.running) return;
      try {
        await fetch("/api/code/stop", {
          method: "POST",
          headers: codeHeaders(),
          body: "{}",
        });
      } catch {
        /* ignore */
      }
    }

    function updateLineNumbers(highlightLine) {
      const { editor, gutter } = state.nodes;
      if (!editor || !gutter) return;
      const count = Math.max(1, String(editor.value || "").split("\n").length);
      const frag = document.createDocumentFragment();
      for (let i = 1; i <= count; i++) {
        const cls = highlightLine === i ? "cr-gutter-line active-line" : "cr-gutter-line";
        frag.appendChild(makeNode("span", { className: cls }, String(i)));
      }
      gutter.replaceChildren(frag);
      gutter.scrollTop = editor.scrollTop;
    }

    function renderFileTabs() {
      const listEl = state.nodes.fileList;
      if (!listEl) return;
      listEl.replaceChildren();
      if (!state.files.length) {
        listEl.append(makeNode("span", { className: "cr-muted" }, "No files yet. Press New file to start."));
        return;
      }
      for (const fname of state.files) {
        const active = fname === state.openFile;
        const btn = makeNode("button", {
          type: "button",
          role: "tab",
          className: active ? "cr-file-tab active" : "cr-file-tab",
          "aria-selected": String(active),
          "data-code-file": fname,
        }, fname);
        btn.addEventListener("click", () => openPracticeFile(fname));
        listEl.append(btn);
      }
    }

    async function loadStep(noteOverride) {
      const targetNote = noteOverride !== undefined ? noteOverride : state.notePath;
      const qs = targetNote ? `?note=${encodeURIComponent(targetNote)}` : "";
      try {
        const res = await fetch(`/api/code/step${qs}`, { cache: "no-store" });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          if (state.nodes.stepText) state.nodes.stepText.textContent = data.detail || "Could not load today's step.";
          return;
        }
        state.stepInfo = data;
        state.notePath = data.note_path || targetNote;
        if (state.nodes.stepText) {
          if (!data.exists) {
            state.nodes.stepText.textContent = `Note not found: ${data.note_name || state.notePath}`;
          } else if (data.step_text) {
            state.nodes.stepText.textContent = data.step_text;
          } else if (data.all_steps_done) {
            state.nodes.stepText.textContent = "All steps in this note are checked off.";
          } else {
            state.nodes.stepText.textContent = "No open - [ ] step found under ## Steps in this note.";
          }
        }
        if (state.nodes.stepNoteName) {
          state.nodes.stepNoteName.textContent = data.note_name ? `From ${data.note_name} (read-only)` : "";
        }
        if (state.nodes.noteSelect && Array.isArray(data.available_notes)) {
          state.nodes.noteSelect.replaceChildren();
          for (const item of data.available_notes) {
            const opt = makeNode("option", { value: item.path }, item.label);
            if (item.path.toLowerCase() === String(data.note_path || "").toLowerCase()) {
              opt.selected = true;
            }
            state.nodes.noteSelect.append(opt);
          }
        }
      } catch {
        if (state.nodes.stepText) state.nodes.stepText.textContent = "Could not load today's step.";
      }
    }

    async function loadFiles({ openFirst = true } = {}) {
      const qs = state.folderPath ? `?folder=${encodeURIComponent(state.folderPath)}` : "";
      try {
        const res = await fetch(`/api/code/files${qs}`, { cache: "no-store" });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setFileStatus(data.detail || "Could not list files.");
          return;
        }
        state.folderPath = data.folder || state.folderPath;
        if (state.nodes.folderInput) state.nodes.folderInput.value = state.folderPath;
        state.files = Array.isArray(data.files) ? data.files : [];
        if (state.openFile && !state.files.includes(state.openFile)) {
          state.openFile = "";
          state.openSha = null;
        }
        renderFileTabs();
        if (!data.exists) {
          setFileStatus(`Folder not created yet (${state.folderPath}). Press New file to create it.`);
        } else if (!state.files.length) {
          setFileStatus(`Folder: ${state.folderPath}`);
        }
        if (openFirst && !state.openFile && state.files.length) {
          await openPracticeFile(state.files[0]);
        } else if (!state.openFile && state.nodes.openFileLabel) {
          state.nodes.openFileLabel.textContent = "No file open";
        }
      } catch {
        setFileStatus("Could not list practice folder.");
      }
    }

    async function openPracticeFile(name) {
      if (!name) return;
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      clearConflict();
      const qs = `?folder=${encodeURIComponent(state.folderPath)}&name=${encodeURIComponent(name)}`;
      try {
        const res = await fetch(`/api/code/file${qs}`, { cache: "no-store" });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setFileStatus(data.detail || `Could not open ${name}.`);
          return;
        }
        state.openFile = data.name;
        state.openSha = data.sha256;
        state.dirty = false;
        if (state.nodes.editor) {
          state.nodes.editor.value = data.content || "";
          updateLineNumbers();
        }
        if (state.nodes.openFileLabel) state.nodes.openFileLabel.textContent = data.name;
        renderFileTabs();
        setFileStatus(`Opened ${data.name}`);
      } catch {
        setFileStatus(`Could not open ${name}.`);
      }
    }

    async function saveCurrentFile({ force = false, auto = false } = {}) {
      if (!state.openFile || state.saving) return false;
      if (auto && state.conflictPending) return false;
      if (state.saveTimer) {
        clearTimeout(state.saveTimer);
        state.saveTimer = null;
      }
      state.saving = true;
      try {
        const res = await fetch("/api/code/file", {
          method: "POST",
          headers: codeHeaders(),
          body: JSON.stringify({
            folder: state.folderPath,
            name: state.openFile,
            content: state.nodes.editor ? state.nodes.editor.value : "",
            expected_sha256: state.openSha,
            force: Boolean(force),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.conflict) {
          showConflict(data.detail, data.disk_content, data.disk_sha256);
          setFileStatus("Changed outside SplitDeck. Choose Save over it or Reload.");
          return false;
        }
        if (!res.ok || !data.ok) {
          setFileStatus(data.detail || "Could not save file.");
          return false;
        }
        state.openSha = data.sha256;
        state.dirty = false;
        clearConflict();
        setFileStatus(auto ? `Auto-saved ${state.openFile}` : `Saved ${state.openFile}`);
        return true;
      } catch {
        setFileStatus("Could not save file.");
        return false;
      } finally {
        state.saving = false;
      }
    }

    function scheduleAutoSave() {
      if (!state.openFile || state.conflictPending) return;
      state.dirty = true;
      setFileStatus(`Editing ${state.openFile}…`);
      if (state.saveTimer) clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(() => {
        state.saveTimer = null;
        if (state.dirty && state.openFile && !state.conflictPending) {
          saveCurrentFile({ force: false, auto: true });
        }
      }, 1000);
    }

    async function createNewFile() {
      const input = state.nodes.newFileInput;
      const rawName = input ? input.value.trim() : "";
      if (!rawName) {
        setFileStatus("Type a file name such as delay.py.");
        return;
      }
      clearConflict();
      try {
        const res = await fetch("/api/code/file", {
          method: "POST",
          headers: codeHeaders(),
          body: JSON.stringify({
            folder: state.folderPath,
            name: rawName,
            content: "",
            create_only: true,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          setFileStatus(data.detail || "Could not create file.");
          return;
        }
        if (input) input.value = "";
        if (state.nodes.newFileRow) state.nodes.newFileRow.hidden = true;
        await loadFiles({ openFirst: false });
        await openPracticeFile(data.name);
        if (state.nodes.editor) {
          try { state.nodes.editor.focus(); } catch { /* ignore */ }
        }
      } catch {
        setFileStatus("Could not create file.");
      }
    }

    function buildShell() {
      const rootEl = $("codeRoomView");
      if (!rootEl || state.built) return;
      state.built = true;
      rootEl.replaceChildren();

      // Top bar: Back to talk, title, Done for today
      const topbar = makeNode("div", { className: "cr-topbar" });
      const topLeft = makeNode("div", { className: "cr-topbar-left" });
      const btnBack = makeNode("button", { id: "btnCodeBack", type: "button", className: "cr-btn" }, "Back to talk");
      const title = makeNode("h1", { className: "cr-title" }, "Code practice");
      topLeft.append(btnBack, title);

      const btnDone = makeNode("button", { id: "btnCodeDone", type: "button", className: "cr-btn primary" }, "Done for today");
      topbar.append(topLeft, btnDone);

      // 1. Slim Today's step bar (1 line on laptop; tap text to expand full step)
      const stepCard = makeNode("section", { id: "codeStepCard", className: "cr-card cr-slim-bar", "aria-label": "Today's step" });
      const stepRow = makeNode("div", { className: "cr-slim-row" });
      const stepToggle = makeNode("button", {
        id: "btnCodeStepExpand",
        type: "button",
        className: "cr-step-toggle",
        "aria-expanded": "false",
      });
      const stepLabel = makeNode("span", { className: "cr-label" }, "Step");
      const stepText = makeNode("span", { id: "codeStepText", className: "cr-step-text" }, "Loading today's step…");
      stepToggle.append(stepLabel, stepText);
      const btnChangeNote = makeNode("button", { id: "btnCodeChangeNote", type: "button", className: "cr-btn" }, "Pick note");
      stepRow.append(stepToggle, btnChangeNote);
      const stepNoteName = makeNode("div", { id: "codeStepNoteName", className: "cr-muted", hidden: true }, "");
      const notePickerRow = makeNode("div", { id: "codeNotePickerRow", className: "cr-row", hidden: true });
      const noteSelect = makeNode("select", { id: "codeNoteSelect", className: "cr-select cr-row-grow", "aria-label": "Choose project note" });
      const btnLoadNote = makeNode("button", { id: "btnCodeLoadNote", type: "button", className: "cr-btn primary" }, "Use note");
      notePickerRow.append(noteSelect, btnLoadNote);
      stepCard.append(stepRow, stepNoteName, notePickerRow);

      // 2. Slim Files bar (1 line on laptop)
      const filesCard = makeNode("section", { id: "codeFilesCard", className: "cr-card cr-slim-bar", "aria-label": "Practice files" });
      const filesRow = makeNode("div", { className: "cr-slim-row" });
      const filesLabel = makeNode("span", { className: "cr-label" }, "Files");
      const fileList = makeNode("div", { id: "codeFileList", className: "cr-files-list", role: "tablist", "aria-label": "Files in folder" });
      const fileStatus = makeNode("div", { id: "codeFileStatus", className: "cr-status-line", role: "status" }, "");
      const btnNewFile = makeNode("button", { id: "btnCodeNewFile", type: "button", className: "cr-btn" }, "New file");
      const btnSaveFile = makeNode("button", { id: "btnCodeSaveFile", type: "button", className: "cr-btn primary" }, "Save");
      const btnChangeFolder = makeNode("button", { id: "btnCodeChangeFolder", type: "button", className: "cr-btn" }, "Folder");
      filesRow.append(filesLabel, fileList, fileStatus, btnNewFile, btnSaveFile, btnChangeFolder);

      const folderRow = makeNode("div", { id: "codeFolderRow", className: "cr-row", hidden: true });
      const folderInput = makeNode("input", { id: "codeFolderInput", type: "text", className: "cr-input cr-row-grow", "aria-label": "Practice folder path" });
      const btnApplyFolder = makeNode("button", { id: "btnCodeApplyFolder", type: "button", className: "cr-btn primary" }, "Open folder");
      folderRow.append(folderInput, btnApplyFolder);

      const newFileRow = makeNode("div", { id: "codeNewFileRow", className: "cr-row", hidden: true });
      const newFileInput = makeNode("input", {
        id: "codeNewFileInput",
        type: "text",
        className: "cr-input cr-row-grow",
        placeholder: "delay.py",
        "aria-label": "New file name",
      });
      const btnCreateFile = makeNode("button", { id: "btnCodeCreateFile", type: "button", className: "cr-btn primary" }, "Create");
      newFileRow.append(newFileInput, btnCreateFile);

      const conflictBox = makeNode("div", { id: "codeConflictBox", className: "cr-alert", role: "alert", hidden: true });
      filesCard.append(filesRow, folderRow, newFileRow, conflictBox);

      // 3. Done-for-today inline box (hidden until opened)
      const doneBox = makeNode("section", { id: "codeDoneBox", className: "cr-card", "aria-label": "Save session summary", hidden: true });

      // 4. Main workspace: Code left 2/3 (wide) / stacked (phone), Result + Hint right 1/3 (wide)
      const workspace = makeNode("div", { id: "codeWorkspace", className: "cr-workspace" });

      // Left column: Code box + Buttons + Text for input()
      const leftCol = makeNode("div", { className: "cr-col cr-col-code" });
      const codeCard = makeNode("section", { id: "codeEditorCard", className: "cr-card", "aria-label": "Code editor" });
      const codeHead = makeNode("div", { className: "cr-card-head" });
      const openFileLabel = makeNode("span", { id: "codeOpenFileLabel", className: "cr-label" }, "No file open");
      const editorTools = makeNode("div", { className: "cr-editor-tools" });
      const btnFontDown = makeNode("button", { id: "btnCodeFontDown", type: "button", className: "cr-btn", "aria-label": "Smaller code text" }, "A-");
      const btnFontUp = makeNode("button", { id: "btnCodeFontUp", type: "button", className: "cr-btn", "aria-label": "Larger code text" }, "A+");
      const btnBigCode = makeNode("button", { id: "btnCodeBig", type: "button", className: "cr-btn", "aria-pressed": "false" }, "Big code");
      editorTools.append(btnFontDown, btnFontUp, btnBigCode);
      codeHead.append(openFileLabel, editorTools);

      const editorWrap = makeNode("div", { id: "codeEditorWrap", className: "cr-editor-wrap" });
      const gutter = makeNode("div", { id: "codeLineNumbers", className: "cr-gutter", "aria-hidden": "true" }, "1");
      const editor = makeNode("textarea", {
        id: "codeEditor",
        className: "cr-editor",
        spellcheck: "false",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        "aria-label": "Python code box",
        placeholder: "Type your own Python code here.",
      });
      editorWrap.append(gutter, editor);

      const runBar = makeNode("div", { id: "codeActionBar", className: "cr-row" });
      const btnRun = makeNode("button", { id: "btnCodeRun", type: "button", className: "cr-btn primary" }, "Run");
      const btnTest = makeNode("button", { id: "btnCodeTest", type: "button", className: "cr-btn" }, "Test");
      const btnStop = makeNode("button", { id: "btnCodeStop", type: "button", className: "cr-btn", disabled: "disabled" }, "Stop");
      runBar.append(btnRun, btnTest, btnStop);

      const bigResultBar = makeNode("div", { id: "codeBigResultBar", className: "cr-big-result-bar", hidden: true });
      const bigResultText = makeNode("span", { id: "codeBigResultText", className: "cr-big-result-text", role: "status" }, "Press Run or Test to see output here.");
      const btnBigJumpLine = makeNode("button", { id: "btnCodeBigJumpLine", type: "button", className: "cr-btn", hidden: true }, "");
      bigResultBar.append(bigResultText, btnBigJumpLine);

      const stdinRow = makeNode("div", { id: "codeStdinRow", className: "cr-row" });
      const stdinLabel = makeNode("label", { for: "codeStdinInput", className: "cr-muted" }, "Text for input()");
      const stdinInput = makeNode("input", {
        id: "codeStdinInput",
        type: "text",
        className: "cr-input cr-row-grow",
        placeholder: "Optional text for input()",
      });
      stdinRow.append(stdinLabel, stdinInput);

      const runGuardNote = makeNode("div", { id: "codeRunGuardNote", className: "cr-muted", hidden: true }, "");
      codeCard.append(codeHead, editorWrap, runBar, bigResultBar, stdinRow, runGuardNote);
      leftCol.append(codeCard);

      // Right column: Result + Hint
      const rightCol = makeNode("div", { className: "cr-col cr-col-side" });

      const resultCard = makeNode("section", { id: "codeResultCard", className: "cr-card", "aria-label": "Run result" });
      const resultHead = makeNode("div", { className: "cr-card-head" });
      const resultLabel = makeNode("span", { className: "cr-label" }, "Result");
      const btnJumpLine = makeNode("button", { id: "btnCodeJumpLine", type: "button", className: "cr-btn", hidden: true }, "");
      resultHead.append(resultLabel, btnJumpLine);
      const resultSummary = makeNode("p", { id: "codeResultSummary", className: "cr-result-summary", role: "status" }, "Press Run or Test to see output here.");
      const resultDetails = makeNode("details", { id: "codeResultDetails", className: "cr-details", hidden: true });
      const resultDetailsSummary = makeNode("summary", null, "Details");
      const resultPre = makeNode("pre", { id: "codeResultOutput", className: "cr-result-pre" }, "");
      resultDetails.append(resultDetailsSummary, resultPre);
      resultCard.append(resultHead, resultSummary, resultDetails);

      const hintCard = makeNode("section", { id: "codeHintCard", className: "cr-card", "aria-label": "AI hints" });
      const hintHead = makeNode("div", { className: "cr-card-head" });
      const hintLabel = makeNode("span", { className: "cr-label" }, "Hint");
      const hintAiSelect = makeNode("select", { id: "codeAiSelect", className: "cr-select", "aria-label": "Choose AI helper" });
      for (const [val, lbl] of [["claude", "Claude"], ["gemini", "Gemini"], ["gpt", "GPT"]]) {
        hintAiSelect.append(makeNode("option", { value: val }, lbl));
      }
      hintHead.append(hintLabel, hintAiSelect);

      const questionInput = makeNode("input", {
        id: "codeQuestionInput",
        type: "text",
        className: "cr-input",
        placeholder: "Optional question for the AI",
        "aria-label": "Question about your code",
      });
      const hintBtns = makeNode("div", { className: "cr-row" });
      const btnCheck = makeNode("button", { id: "btnCodeCheck", type: "button", className: "cr-btn primary" }, "Check");
      const btnExplainLine = makeNode("button", { id: "btnCodeExplainLine", type: "button", className: "cr-btn" }, "Explain this line");
      const btnBiggerHint = makeNode("button", { id: "btnCodeBiggerHint", type: "button", className: "cr-btn" }, "Bigger hint");
      const btnPlayHint = makeNode("button", { id: "btnCodePlayHint", type: "button", className: "cr-btn", disabled: "disabled" }, "Play");
      hintBtns.append(btnCheck, btnExplainLine, btnBiggerHint, btnPlayHint);

      const hintBody = makeNode("div", { id: "codeHintBody", className: "cr-hint-body", role: "status" }, "Type your code and press Check when you want a hint.");
      hintCard.append(hintHead, questionInput, hintBtns, hintBody);

      rightCol.append(resultCard, hintCard);
      workspace.append(leftCol, rightCol);

      rootEl.append(topbar, stepCard, filesCard, doneBox, workspace);

      state.nodes = {
        rootEl,
        btnBack,
        btnDone,
        stepToggle,
        stepText,
        stepNoteName,
        btnChangeNote,
        notePickerRow,
        noteSelect,
        btnLoadNote,
        btnNewFile,
        btnSaveFile,
        btnChangeFolder,
        folderRow,
        folderInput,
        btnApplyFolder,
        newFileRow,
        newFileInput,
        btnCreateFile,
        fileList,
        fileStatus,
        conflictBox,
        doneBox,
        openFileLabel,
        btnFontDown,
        btnFontUp,
        btnBigCode,
        editorWrap,
        gutter,
        editor,
        btnRun,
        btnTest,
        btnStop,
        bigResultBar,
        bigResultText,
        btnBigJumpLine,
        stdinInput,
        runGuardNote,
        btnJumpLine,
        resultSummary,
        resultDetails,
        resultPre,
        hintAiSelect,
        questionInput,
        btnCheck,
        btnExplainLine,
        btnBiggerHint,
        btnPlayHint,
        hintBody,
      };

      btnBack.addEventListener("click", () => leave());
      btnDone.addEventListener("click", () => openDoneBox());
      stepToggle.addEventListener("click", () => {
        const expanded = stepToggle.getAttribute("aria-expanded") === "true";
        stepToggle.setAttribute("aria-expanded", String(!expanded));
        stepNoteName.hidden = expanded;
      });
      btnFontDown.addEventListener("click", () => applyCodeFontSize(state.codeFontSize - 1));
      btnFontUp.addEventListener("click", () => applyCodeFontSize(state.codeFontSize + 1));
      btnBigCode.addEventListener("click", () => setBigCode(!state.bigCode));
      applyCodeFontSize(state.codeFontSize, { persist: false });
      btnChangeNote.addEventListener("click", () => {
        notePickerRow.hidden = !notePickerRow.hidden;
      });
      btnLoadNote.addEventListener("click", () => {
        const chosen = noteSelect.value;
        if (!chosen) return;
        state.notePath = chosen;
        writeStore(STORAGE_NOTE, chosen);
        notePickerRow.hidden = true;
        loadStep(chosen);
      });
      btnChangeFolder.addEventListener("click", () => {
        folderRow.hidden = !folderRow.hidden;
        if (!folderRow.hidden) {
          folderInput.value = state.folderPath;
          try { folderInput.focus(); } catch { /* ignore */ }
        }
      });
      btnApplyFolder.addEventListener("click", async () => {
        const nextFolder = folderInput.value.trim();
        state.folderPath = nextFolder;
        writeStore(STORAGE_FOLDER, nextFolder);
        state.openFile = "";
        state.openSha = null;
        folderRow.hidden = true;
        await loadFiles({ openFirst: true });
      });
      btnNewFile.addEventListener("click", () => {
        newFileRow.hidden = !newFileRow.hidden;
        if (!newFileRow.hidden) {
          try { newFileInput.focus(); } catch { /* ignore */ }
        }
      });
      btnCreateFile.addEventListener("click", () => createNewFile());
      newFileInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          createNewFile();
        }
      });
      btnSaveFile.addEventListener("click", () => saveCurrentFile({ force: false, auto: false }));
      btnRun.addEventListener("click", () => runOpenFile());
      btnTest.addEventListener("click", () => runTests());
      btnStop.addEventListener("click", () => stopRun());
      hintAiSelect.addEventListener("change", () => {
        state.aiManuallyChosen = true;
      });
      btnCheck.addEventListener("click", () => requestHint("check"));
      btnExplainLine.addEventListener("click", () => requestHint("explain_line"));
      btnBiggerHint.addEventListener("click", () => requestHint("bigger_hint"));
      btnPlayHint.addEventListener("click", () => playHintWithHostVoice());
      editor.addEventListener("keydown", (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
          ev.preventDefault();
          runOpenFile();
          return;
        }
        if (ev.key === "Tab" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
          ev.preventDefault();
          insertTextAtCursor(editor, "    ");
          return;
        }
        if (ev.key === "Enter" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
          const pos = editor.selectionStart ?? 0;
          const before = editor.value.slice(0, pos);
          const lineStart = before.lastIndexOf("\n") + 1;
          const currentLine = before.slice(lineStart);
          const indentMatch = currentLine.match(/^[ \t]*/);
          const indent = indentMatch ? indentMatch[0] : "";
          if (indent) {
            ev.preventDefault();
            insertTextAtCursor(editor, "\n" + indent);
          }
        }
      });
      editor.addEventListener("input", () => {
        updateLineNumbers();
        scheduleAutoSave();
      });
      editor.addEventListener("scroll", () => {
        if (state.nodes.gutter) state.nodes.gutter.scrollTop = editor.scrollTop;
      });
    }

    async function refreshStatus() {
      try {
        const res = await fetch("/api/code/status", { cache: "no-store" });
        const data = await res.json();
        if (!res.ok || !data.ok) return;
        state.canRun = Boolean(data.can_run);
        if (!state.folderPath && data.default_folder) {
          state.folderPath = data.default_folder;
        }
        if (!state.notePath && data.default_note) {
          state.notePath = data.default_note;
        }
        const { btnRun, btnTest, runGuardNote } = state.nodes;
        if (btnRun) btnRun.disabled = !state.canRun;
        if (btnTest) btnTest.disabled = !state.canRun;
        if (runGuardNote) {
          runGuardNote.hidden = state.canRun;
          runGuardNote.textContent = state.canRun ? "" : "Run and Test are only available on 127.0.0.1.";
        }
      } catch {
        // Ignore transient status fetch failure
      }
    }

    async function enter() {
      buildShell();
      if (ctx && typeof ctx.closeOverlays === "function") {
        ctx.closeOverlays();
      }
      state.active = true;
      if (!state.enteredAt) state.enteredAt = Date.now();
      document.body.classList.add("code-room-mode");
      const rootEl = $("codeRoomView");
      if (rootEl) rootEl.setAttribute("aria-hidden", "false");
      const btn = $("btnCode");
      if (btn) btn.setAttribute("aria-pressed", "true");
      await refreshStatus();
      applyDefaultBestAi();
      await Promise.all([loadStep(), loadFiles({ openFirst: true })]);
      if (ctx && typeof ctx.refreshUsage === "function") {
        Promise.resolve(ctx.refreshUsage()).then(() => applyDefaultBestAi()).catch(() => {});
      }
      if (state.nodes.btnBack) {
        try { state.nodes.btnBack.focus(); } catch { /* ignore */ }
      }
    }

    function leave() {
      if (!state.active) return;
      if (state.bigCode) setBigCode(false);
      state.active = false;
      document.body.classList.remove("code-room-mode");
      const rootEl = $("codeRoomView");
      if (rootEl) rootEl.setAttribute("aria-hidden", "true");
      const btn = $("btnCode");
      if (btn) {
        btn.setAttribute("aria-pressed", "false");
        try { btn.focus(); } catch { /* ignore */ }
      }
      if (ctx && typeof ctx.onLeave === "function") {
        ctx.onLeave();
      }
    }

    function bindControls() {
      const btnCode = $("btnCode");
      if (btnCode) {
        btnCode.addEventListener("click", () => {
          if (state.active) leave();
          else enter();
        });
      }
      const moreCode = $("comicMoreCode");
      if (moreCode) {
        moreCode.addEventListener("click", () => enter());
      }
      document.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape" && state.active && state.bigCode) {
          ev.preventDefault();
          setBigCode(false);
        }
      });
    }

    return {
      enter,
      leave,
      isActive: () => state.active,
      bindControls,
      readCodeToken,
    };
  }

  return {
    createCodeRoomController,
    readCodeToken,
  };
});
