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

  function readCodeToken() {
    if (typeof document === "undefined") return "";
    const meta = document.querySelector('meta[name="splitdeck-code-token"]');
    return meta ? String(meta.getAttribute("content") || "").trim() : "";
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
      nodes: {},
    };

    const $ = (id) => document.getElementById(id);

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

      // 1. Today's step card
      const stepCard = makeNode("section", { id: "codeStepCard", className: "cr-card", "aria-label": "Today's step" });
      const stepHead = makeNode("div", { className: "cr-card-head" });
      const stepLabel = makeNode("span", { className: "cr-label" }, "Today's step");
      const btnChangeNote = makeNode("button", { id: "btnCodeChangeNote", type: "button", className: "cr-btn" }, "Pick note");
      stepHead.append(stepLabel, btnChangeNote);
      const stepText = makeNode("p", { id: "codeStepText", className: "cr-step-text" }, "Ready to load today's step.");
      const stepNoteName = makeNode("div", { id: "codeStepNoteName", className: "cr-muted" }, "");
      const notePickerRow = makeNode("div", { id: "codeNotePickerRow", className: "cr-row", hidden: true });
      const noteSelect = makeNode("select", { id: "codeNoteSelect", className: "cr-select cr-row-grow", "aria-label": "Choose project note" });
      const btnLoadNote = makeNode("button", { id: "btnCodeLoadNote", type: "button", className: "cr-btn primary" }, "Use note");
      notePickerRow.append(noteSelect, btnLoadNote);
      stepCard.append(stepHead, stepText, stepNoteName, notePickerRow);

      // 2. Files card
      const filesCard = makeNode("section", { id: "codeFilesCard", className: "cr-card", "aria-label": "Practice files" });
      const filesHead = makeNode("div", { className: "cr-card-head" });
      const filesLabel = makeNode("span", { className: "cr-label" }, "Files");
      const filesHeadBtns = makeNode("div", { className: "cr-row" });
      const btnNewFile = makeNode("button", { id: "btnCodeNewFile", type: "button", className: "cr-btn" }, "New file");
      const btnSaveFile = makeNode("button", { id: "btnCodeSaveFile", type: "button", className: "cr-btn primary" }, "Save");
      const btnChangeFolder = makeNode("button", { id: "btnCodeChangeFolder", type: "button", className: "cr-btn" }, "Folder");
      filesHeadBtns.append(btnNewFile, btnSaveFile, btnChangeFolder);
      filesHead.append(filesLabel, filesHeadBtns);

      const folderRow = makeNode("div", { id: "codeFolderRow", className: "cr-row", hidden: true });
      const folderInput = makeNode("input", { id: "codeFolderInput", type: "text", className: "cr-input cr-row-grow", "aria-label": "Practice folder path" });
      const btnApplyFolder = makeNode("button", { id: "btnCodeApplyFolder", type: "button", className: "cr-btn primary" }, "Open folder");
      folderRow.append(folderInput, btnApplyFolder);

      const newFileRow = makeNode("div", { id: "codeNewFileRow", className: "cr-row", hidden: true });
      const newFileInput = makeNode("input", {
        id: "codeNewFileInput",
        type: "text",
        className: "cr-input cr-row-grow",
        placeholder: "example.py",
        "aria-label": "New file name",
      });
      const btnCreateFile = makeNode("button", { id: "btnCodeCreateFile", type: "button", className: "cr-btn primary" }, "Create");
      newFileRow.append(newFileInput, btnCreateFile);

      const fileList = makeNode("div", { id: "codeFileList", className: "cr-files-list", role: "tablist", "aria-label": "Files in folder" });
      const fileStatus = makeNode("div", { id: "codeFileStatus", className: "cr-status-line", role: "status" }, "");
      const conflictBox = makeNode("div", { id: "codeConflictBox", className: "cr-alert", role: "alert", hidden: true });
      filesCard.append(filesHead, folderRow, newFileRow, fileList, fileStatus, conflictBox);

      // 3. Done-for-today inline box (wired in Step 5)
      const doneBox = makeNode("section", { id: "codeDoneBox", className: "cr-card", "aria-label": "Save session summary", hidden: true });

      // 4. Main workspace: Code left (wide) / stacked (phone), Result + Hint right (wide)
      const workspace = makeNode("div", { id: "codeWorkspace", className: "cr-workspace" });

      // Left column: Code box + Buttons + Text for input()
      const leftCol = makeNode("div", { className: "cr-col" });
      const codeCard = makeNode("section", { id: "codeEditorCard", className: "cr-card", "aria-label": "Code editor" });
      const codeHead = makeNode("div", { className: "cr-card-head" });
      const openFileLabel = makeNode("span", { id: "codeOpenFileLabel", className: "cr-label" }, "No file open");
      codeHead.append(openFileLabel);

      const editorWrap = makeNode("div", { className: "cr-editor-wrap" });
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

      const stdinRow = makeNode("div", { className: "cr-row" });
      const stdinLabel = makeNode("label", { for: "codeStdinInput", className: "cr-muted" }, "Text for input()");
      const stdinInput = makeNode("input", {
        id: "codeStdinInput",
        type: "text",
        className: "cr-input cr-row-grow",
        placeholder: "Optional text for input()",
      });
      stdinRow.append(stdinLabel, stdinInput);

      const runGuardNote = makeNode("div", { id: "codeRunGuardNote", className: "cr-muted", hidden: true }, "");
      codeCard.append(codeHead, editorWrap, runBar, stdinRow, runGuardNote);
      leftCol.append(codeCard);

      // Right column: Result + Hint
      const rightCol = makeNode("div", { className: "cr-col" });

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
        gutter,
        editor,
        btnRun,
        btnTest,
        btnStop,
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
    }

    async function refreshStatus() {
      try {
        const res = await fetch("/api/code/status", { cache: "no-store" });
        const data = await res.json();
        if (!res.ok || !data.ok) return;
        state.canRun = Boolean(data.can_run);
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

    function enter() {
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
      refreshStatus();
      if (state.nodes.btnBack) {
        try { state.nodes.btnBack.focus(); } catch { /* ignore */ }
      }
    }

    function leave() {
      if (!state.active) return;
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
