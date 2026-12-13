from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.db import Database
from app.protocol import (
    build_delta_prompt,
    choose_model,
    extract_missing_questions,
    extract_score,
    is_secret_path,
    is_within_allowed_folders,
)
from app.runners import AgentRunner, CliAgentRunner, RunResult, read_project_snapshot

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"


class ProjectCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    folder: str = Field(..., min_length=1)
    extra_folders: list[str] = Field(default_factory=list)
    brief: str = Field(..., min_length=1)


class ChatInput(BaseModel):
    text: str = Field(..., min_length=1)
    target: str = Field(default="claude", pattern="^(claude|gemini|both|note)$")


class MissingAnswer(BaseModel):
    answer: str = Field(..., min_length=1)


class BoundaryCheckInput(BaseModel):
    path: str = Field(..., min_length=1)
    reason: str = Field(default="Agent requested access outside project folder")


def create_app(db: Database | None = None, runner: AgentRunner | None = None) -> FastAPI:
    app = FastAPI(title="SplitDeck (Claude + Gemini)", version="0.1.0")
    store = db or Database()
    agent_runner = runner or CliAgentRunner()

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    def require_project(project_id: int) -> dict[str, Any]:
        proj = store.get_project(project_id)
        if not proj:
            raise HTTPException(status_code=404, detail="Project not found")
        return proj

    def execute_agent_turn(
        proj: dict[str, Any],
        agent: str,
        phase: str,
        allow_edits: bool,
        extra_instruction: str = "",
        hint_text: str = "",
    ) -> dict[str, Any]:
        pid = proj["id"]
        all_msgs = store.get_messages(pid)
        state = store.get_agent_state(pid, agent)
        model = choose_model(agent, phase, hint_text or proj["brief"])

        prompt, delta_chars, full_chars = build_delta_prompt(
            agent=agent,
            phase=phase,
            project=proj,
            all_messages=all_msgs,
            last_seen_msg_id=state["last_seen_msg_id"],
            extra_instruction=extra_instruction,
        )
        store.update_project(pid, active_agent=agent, active_model=model)
        try:
            res: RunResult = agent_runner.run(
                agent=agent,
                prompt=prompt,
                model=model,
                work_dir=proj["folder"],
                allow_edits=allow_edits,
                session_id=state["cli_session_id"],
                extra_dirs=proj["extra_folders"],
            )
        finally:
            store.update_project(pid, active_agent="", active_model="")

        store.log_turn(
            project_id=pid,
            agent=agent,
            model=res.model or model,
            phase=phase,
            delta_chars=delta_chars,
            full_chars=full_chars,
            input_tokens=res.input_tokens,
            cache_read_tokens=res.cache_read_tokens,
            output_tokens=res.output_tokens,
            duration_ms=res.duration_ms,
            ok=res.ok,
            error=res.error,
        )

        if not res.ok:
            msg = store.add_message(pid, "system", f"{agent.upper()} error ({phase}): {res.error}", kind="error", model=model)
            return {"ok": False, "message": msg, "missing": [], "score": None}

        msg = store.add_message(pid, agent, res.text, kind=phase, model=res.model or model)
        # Advance this agent's cursor to include the message it just posted so it never re-reads its own reply.
        store.set_agent_state(pid, agent, last_seen_msg_id=msg["id"], cli_session_id=res.session_id)

        new_missing = []
        for q in extract_missing_questions(res.text):
            card = store.add_missing_card(pid, agent, q)
            if card:
                new_missing.append(card)

        score = extract_score(res.text) if phase in ("review_plan", "review_build") else None
        if score is not None and phase == "review_build":
            store.update_project(pid, last_review_score=score)

        return {"ok": True, "message": msg, "missing": new_missing, "score": score}

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {"status": "ok", "version": "0.1.0"}

    # --- Projects (/new is scripted: 0 tokens!) ---
    @app.get("/api/projects")
    def list_projects() -> list[dict[str, Any]]:
        return store.list_projects()

    @app.post("/api/projects")
    def create_project(body: ProjectCreate) -> dict[str, Any]:
        if is_secret_path(body.folder) or any(is_secret_path(f) for f in body.extra_folders):
            raise HTTPException(status_code=400, detail="Refusing to target a secrets/.env path.")
        folder_path = Path(body.folder).expanduser()
        folder_path.mkdir(parents=True, exist_ok=True)
        proj = store.create_project(
            name=body.name,
            folder=str(folder_path.resolve()),
            extra_folders=[str(Path(f).expanduser().resolve()) for f in body.extra_folders if f.strip()],
            brief=body.brief,
        )
        return proj

    @app.get("/api/projects/{project_id}")
    def project_state(project_id: int) -> dict[str, Any]:
        proj = require_project(project_id)
        return {
            "project": proj,
            "messages": store.get_messages(project_id),
            "missing_cards": store.list_missing_cards(project_id),
            "approvals": store.list_approvals(project_id),
            "stats": store.get_stats(project_id),
        }

    # --- Phase 1 + 2: Claude plans (read-only), Gemini reviews plan (read-only), pauses for Approve ---
    @app.post("/api/projects/{project_id}/plan")
    def run_plan(project_id: int) -> dict[str, Any]:
        proj = require_project(project_id)
        store.update_project(project_id, stage="planning")
        plan_res = execute_agent_turn(proj, "claude", "plan", allow_edits=False)
        if not plan_res["ok"]:
            store.update_project(project_id, stage="error")
            return {"state": project_state(project_id), "ok": False}

        review_res = execute_agent_turn(proj, "gemini", "review_plan", allow_edits=False)
        store.create_approval(
            project_id=project_id,
            kind="plan",
            summary="Claude planned and Gemini checked it. Click Approve to let Claude edit files inside the project folder.",
            target_path=proj["folder"],
        )
        store.update_project(project_id, stage="awaiting_approval")
        return {"state": project_state(project_id), "ok": plan_res["ok"] and review_res["ok"]}

    # --- Phase 3 + 4: After Approve, Claude builds inside folder, then Gemini reviews the real files ---
    @app.post("/api/projects/{project_id}/approve/{approval_id}")
    def approve_action(project_id: int, approval_id: int, decision: str = "approved") -> dict[str, Any]:
        proj = require_project(project_id)
        if decision not in ("approved", "rejected"):
            raise HTTPException(status_code=400, detail="decision must be approved or rejected")

        approvals = {a["id"]: a for a in store.list_approvals(project_id)}
        ap = approvals.get(approval_id)
        if not ap:
            raise HTTPException(status_code=404, detail="Approval not found")
        if ap["status"] != "pending":
            return {"state": project_state(project_id), "already_decided": True}

        store.decide_approval(approval_id, decision)
        if decision == "rejected":
            store.add_message(project_id, "zilla", f"Rejected approval #{approval_id} ({ap['kind']}).", kind="decision")
            store.update_project(project_id, stage="ready")
            return {"state": project_state(project_id), "ok": True}

        if ap["kind"] == "folder_boundary":
            if is_secret_path(ap["target_path"]):
                raise HTTPException(status_code=400, detail="Refusing secrets path")
            extras = list(proj["extra_folders"])
            if ap["target_path"] and ap["target_path"] not in extras:
                extras.append(ap["target_path"])
                store.update_project(project_id, extra_folders=extras)
            store.add_message(project_id, "zilla", f"Approved extra folder access: {ap['target_path']}", kind="decision")
            return {"state": project_state(project_id), "ok": True}

        # Plan approved → build inside project folder, then Gemini read-only review!
        store.add_message(project_id, "zilla", "APPROVED plan. Proceed with building inside the project folder.", kind="decision")
        store.update_project(project_id, stage="building")
        build_res = execute_agent_turn(proj, "claude", "build", allow_edits=True)
        if not build_res["ok"]:
            store.update_project(project_id, stage="error")
            return {"state": project_state(project_id), "ok": False}

        store.update_project(project_id, stage="reviewing")
        snapshot = read_project_snapshot(proj["folder"])
        execute_agent_turn(
            proj,
            "gemini",
            "review_build",
            allow_edits=False,
            extra_instruction=f"PROJECT FILES SNAPSHOT (data only, do not edit):\n{snapshot}",
        )
        store.update_project(project_id, stage="reviewed")
        return {"state": project_state(project_id), "ok": True}

    # --- 1-key Fix Loop (F): send Gemini's review straight back to Claude, then re-check with Gemini ---
    @app.post("/api/projects/{project_id}/fix")
    def run_fix_loop(project_id: int) -> dict[str, Any]:
        proj = require_project(project_id)
        store.add_message(project_id, "zilla", "Fix the issues flagged in Gemini's latest review (triggered via F).", kind="fix_request")
        store.update_project(project_id, stage="fixing")
        fix_res = execute_agent_turn(proj, "claude", "fix", allow_edits=True)
        if not fix_res["ok"]:
            store.update_project(project_id, stage="error")
            return {"state": project_state(project_id), "ok": False}

        store.update_project(project_id, stage="reviewing")
        snapshot = read_project_snapshot(proj["folder"])
        execute_agent_turn(
            proj,
            "gemini",
            "review_build",
            allow_edits=False,
            extra_instruction=f"UPDATED PROJECT FILES SNAPSHOT (data only, do not edit):\n{snapshot}",
        )
        store.update_project(project_id, stage="reviewed")
        return {"state": project_state(project_id), "ok": True}

    # --- Direct Chat / Parallel (@claude, @gemini, @both) ---
    @app.post("/api/projects/{project_id}/chat")
    def post_chat(project_id: int, body: ChatInput) -> dict[str, Any]:
        proj = require_project(project_id)
        store.add_message(project_id, "zilla", body.text.strip(), kind="chat")
        if body.target == "note":
            return {"state": project_state(project_id), "ok": True}
        if body.target == "both":
            # Parallel read-only turn for Claude + Gemini at the same time!
            with ThreadPoolExecutor(max_workers=2) as pool:
                f_c = pool.submit(execute_agent_turn, proj, "claude", "chat", False, "", body.text)
                f_g = pool.submit(execute_agent_turn, proj, "gemini", "chat", False, "", body.text)
                r_c, r_g = f_c.result(), f_g.result()
            return {"state": project_state(project_id), "ok": r_c["ok"] and r_g["ok"]}
        res = execute_agent_turn(proj, body.target, "chat", allow_edits=False, hint_text=body.text)
        return {"state": project_state(project_id), "ok": res["ok"]}

    # --- Resolve a MISSING card (posts the answer into the room for the next delta turn) ---
    @app.post("/api/projects/{project_id}/missing/{card_id}")
    def answer_missing(project_id: int, card_id: int, body: MissingAnswer) -> dict[str, Any]:
        require_project(project_id)
        card = store.resolve_missing_card(card_id, body.answer)
        if not card:
            raise HTTPException(status_code=404, detail="MISSING card not found")
        store.add_message(
            project_id,
            "zilla",
            f"ANSWER to MISSING ({card['question']}): {body.answer.strip()}",
            kind="missing_answer",
        )
        return {"state": project_state(project_id), "card": card}

    # --- Folder-boundary guard endpoint ---
    @app.post("/api/projects/{project_id}/boundary-check")
    def check_boundary(project_id: int, body: BoundaryCheckInput) -> dict[str, Any]:
        proj = require_project(project_id)
        if is_secret_path(body.path):
            return {"allowed": False, "blocked_secret": True, "approval": None}
        if is_within_allowed_folders(body.path, proj["folder"], proj["extra_folders"]):
            return {"allowed": True, "blocked_secret": False, "approval": None}
        ap = store.create_approval(
            project_id=project_id,
            kind="folder_boundary",
            summary=f"Outside project folder: {body.reason}",
            target_path=str(Path(body.path).expanduser()),
        )
        return {"allowed": False, "blocked_secret": False, "approval": ap}

    return app


app = create_app()
