from __future__ import annotations

import json
import queue
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.adapters import check_adapter_guards, get_gpt_mode
from app.db import Database
from app.protocol import (
    VALID_AGENTS,
    VALID_CHECKER_VALUES,
    build_delta_prompt,
    choose_model,
    enabled_checkers,
    evaluate_merge_gate,
    extract_missing_questions,
    extract_score,
    is_demo_project,
    is_secret_path,
    is_within_allowed_folders,
    parse_chat_target,
)
from app.runners import (
    AgentRunner,
    CliAgentRunner,
    RunResult,
    build_review_snapshot,
    capture_folder_manifest,
    diff_folder_manifests_detailed,
)
from app.speaker import run_speaker_summary
from app.usage import CliUsageProvider, UsageProvider, parse_claude_rate_limit_event

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"


class ProjectCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=100)
    folder: str = Field(..., min_length=1)
    extra_folders: list[str] = Field(default_factory=list)
    brief: str = Field(..., min_length=1)
    roles: dict[str, str] | None = None
    speaker: str | None = None


class ProjectSettingsUpdate(BaseModel):
    planner: str | None = None
    builder: str | None = None
    checker_1: str | None = None
    checker_2: str | None = None
    speaker: str | None = None


class ChatInput(BaseModel):
    text: str = Field(..., min_length=1)
    target: str = Field(default="all", pattern="^(claude|gemini|gpt|all|both|note)$")


class MissingAnswer(BaseModel):
    answer: str = Field(..., min_length=1)


class BoundaryCheckInput(BaseModel):
    path: str = Field(..., min_length=1)
    reason: str = Field(default="Agent requested access outside project folder")


def create_app(
    db: Database | None = None,
    runner: AgentRunner | None = None,
    *,
    gpt_mode: str | None = None,
    allow_fake_gpt_gate: bool = False,
    max_changed_file_chars: int | None = None,
    usage_provider: UsageProvider | None = None,
) -> FastAPI:
    app = FastAPI(title="SplitDeck (Claude + Gemini + GPT)", version="0.2.0")
    store = db or Database()
    effective_gpt_mode = get_gpt_mode(gpt_mode)
    agent_runner: AgentRunner = runner or CliAgentRunner(gpt_mode=effective_gpt_mode)
    quota_provider: UsageProvider = usage_provider or CliUsageProvider()

    # In-memory per-project lock (never persisted to SQLite, so restart always starts unlocked).
    round_lock = threading.Lock()
    active_rounds: dict[int, dict[str, Any]] = {}

    def acquire_project_round(project_id: int, action: str, waiting_on: list[str] | None = None) -> None:
        with round_lock:
            existing = active_rounds.get(project_id)
            if existing is not None:
                who = ", ".join(existing.get("waiting_on") or []) or existing.get("action", "AI")
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"A {existing['action']} round is already running for this project "
                        f"(waiting on: {who}). Please wait for it to finish before sending again."
                    ),
                )
            active_rounds[project_id] = {
                "action": action,
                "waiting_on": list(waiting_on or []),
                "started_at": time.time(),
            }

    def update_project_round(project_id: int, waiting_on: list[str]) -> None:
        with round_lock:
            if project_id in active_rounds:
                active_rounds[project_id]["waiting_on"] = list(waiting_on)

    def release_project_round(project_id: int) -> None:
        with round_lock:
            active_rounds.pop(project_id, None)

    def get_active_round(project_id: int) -> dict[str, Any] | None:
        with round_lock:
            cur = active_rounds.get(project_id)
            return dict(cur) if cur else None

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

    def require_project(project_id: int) -> dict[str, Any]:
        proj = store.get_project(project_id)
        if not proj:
            raise HTTPException(status_code=404, detail="Project not found")
        return proj

    def _invoke_runner(
        agent: str,
        prompt: str,
        model: str,
        proj: dict[str, Any],
        allow_edits: bool,
        session_id: str,
        phase: str,
    ) -> RunResult:
        guard_err = check_adapter_guards(
            prompt=prompt,
            work_dir=proj["folder"],
            extra_dirs=proj["extra_folders"],
            project_folder=proj["folder"],
        )
        if guard_err:
            return RunResult(ok=False, text="", model=model, error=guard_err)

        try:
            if isinstance(agent_runner, CliAgentRunner):
                return agent_runner.run(
                    agent=agent,
                    prompt=prompt,
                    model=model,
                    work_dir=proj["folder"],
                    allow_edits=allow_edits,
                    session_id=session_id,
                    extra_dirs=proj["extra_folders"],
                    role=phase,
                    project_folder=proj["folder"],
                )
            return agent_runner.run(
                agent=agent,
                prompt=prompt,
                model=model,
                work_dir=proj["folder"],
                allow_edits=allow_edits,
                session_id=session_id,
                extra_dirs=proj["extra_folders"],
            )
        except Exception as exc:
            return RunResult(ok=False, text="", model=model, error=str(exc))

    def _format_reply_text(text: str, is_fake: bool) -> str:
        clean = (text or "").strip()
        if is_fake and "FAKE GPT" not in clean.upper():
            return f"[FAKE GPT] {clean}"
        return clean

    def execute_custom_turn(
        proj: dict[str, Any],
        agent: str,
        phase: str,
        prompt: str,
        allow_edits: bool,
        hint_text: str = "",
        advance_cursor: bool = False,
        seen_up_to: int | None = None,
        delta_chars: int | None = None,
        full_chars: int | None = None,
    ) -> dict[str, Any]:
        pid = proj["id"]
        state = store.get_agent_state(pid, agent)
        model = choose_model(agent, phase, hint_text or proj["brief"])
        d_chars = len(prompt) if delta_chars is None else delta_chars
        f_chars = len(prompt) if full_chars is None else full_chars

        store.update_project(pid, active_agent=agent, active_model=model)
        try:
            res = _invoke_runner(
                agent=agent,
                prompt=prompt,
                model=model,
                proj=proj,
                allow_edits=allow_edits,
                session_id=state["cli_session_id"] if advance_cursor else "",
                phase=phase,
            )
        finally:
            store.update_project(pid, active_agent="", active_model="")

        is_fake = bool(getattr(res, "is_fake", False))
        effective_model = "FAKE GPT" if is_fake else (res.model or model)

        # Passively persist Claude's rate_limit_event whenever a real reply includes it (never extra calls!).
        rl_info = getattr(res, "rate_limit_info", None)
        if agent == "claude" and isinstance(rl_info, dict) and not is_fake:
            store.save_provider_limit("claude", rl_info)

        store.log_turn(
            project_id=pid,
            agent=agent,
            model=effective_model,
            phase=phase,
            delta_chars=d_chars,
            full_chars=f_chars,
            input_tokens=res.input_tokens,
            cache_read_tokens=res.cache_read_tokens,
            output_tokens=res.output_tokens,
            duration_ms=res.duration_ms,
            ok=res.ok,
            error=res.error,
        )

        if not res.ok:
            if phase != "speaker_summary":
                msg = store.add_message(
                    pid,
                    "system",
                    f"{agent.upper()} did not answer ({phase}): {res.error or 'unknown error'}",
                    kind="error",
                    model=effective_model,
                )
            else:
                msg = None
            return {
                "ok": False,
                "agent": agent,
                "message": msg,
                "text": "",
                "missing": [],
                "score": None,
                "is_fake": is_fake,
                "error": res.error or "unknown error",
            }

        formatted = _format_reply_text(res.text, is_fake)
        msg = store.add_message(pid, agent, formatted, kind=phase, model=effective_model)
        if advance_cursor:
            # Advance cursor ONLY to the newest message that was actually in this AI's prompt,
            # never to its own newly-saved msg["id"] (which would skip parallel replies saved while it worked).
            new_seen = max(state["last_seen_msg_id"], seen_up_to) if seen_up_to is not None else state["last_seen_msg_id"]
            store.set_agent_state(pid, agent, last_seen_msg_id=new_seen, cli_session_id=res.session_id)

        new_missing = []
        if phase != "speaker_summary":
            for q in extract_missing_questions(formatted):
                card = store.add_missing_card(pid, agent, q)
                if card:
                    new_missing.append(card)

        score = extract_score(formatted) if phase in ("review_plan", "review_build") else None
        return {
            "ok": True,
            "agent": agent,
            "message": msg,
            "text": formatted,
            "missing": new_missing,
            "score": score,
            "is_fake": is_fake,
            "error": "",
        }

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
        seen_up_to = max((m["id"] for m in all_msgs), default=state["last_seen_msg_id"])
        prompt, delta_chars, full_chars = build_delta_prompt(
            agent=agent,
            phase=phase,
            project=proj,
            all_messages=all_msgs,
            last_seen_msg_id=state["last_seen_msg_id"],
            extra_instruction=extra_instruction,
        )
        return execute_custom_turn(
            proj=proj,
            agent=agent,
            phase=phase,
            prompt=prompt,
            allow_edits=allow_edits,
            hint_text=hint_text,
            advance_cursor=True,
            seen_up_to=seen_up_to,
            delta_chars=delta_chars,
            full_chars=full_chars,
        )

    def run_build_checkers(
        proj: dict[str, Any],
        snapshot_label: str,
        changed_files: list[str] | None = None,
        deleted_files: list[str] | None = None,
        secret_files_changed: list[str] | None = None,
    ) -> dict[str, Any]:
        pid = proj["id"]
        checkers = enabled_checkers(proj["roles"])
        snap = build_review_snapshot(
            proj["folder"],
            changed_files=changed_files,
            deleted_files=deleted_files,
            secret_files_changed=secret_files_changed,
            max_changed_file_chars=max_changed_file_chars,
        )
        extra = f"{snapshot_label} (data only, do not edit):\n{snap.text}"

        results: list[dict[str, Any]] = []
        if len(checkers) <= 1:
            for ch in checkers:
                results.append(execute_agent_turn(proj, ch, "review_build", allow_edits=False, extra_instruction=extra))
        else:
            with ThreadPoolExecutor(max_workers=len(checkers)) as pool:
                futs = [
                    pool.submit(execute_agent_turn, proj, ch, "review_build", False, extra)
                    for ch in checkers
                ]
                results = [f.result() for f in futs]

        allow_fake = allow_fake_gpt_gate or is_demo_project(proj)
        gate = evaluate_merge_gate(
            results,
            allow_fake_gpt=allow_fake,
            review_incomplete=snap.incomplete,
            incomplete_reason=snap.incomplete_reason,
            secret_files_changed=snap.secret_files_changed,
        )

        scores = [r["score"] for r in results if r.get("score") is not None]
        update_kwargs: dict[str, Any] = {"last_gate": gate}
        if scores:
            update_kwargs["last_review_score"] = min(scores)
        store.update_project(pid, **update_kwargs)

        verdict_lines = [f"MERGE GATE: {gate['verdict']} — {gate['summary']}"]
        for rev in gate["reviews"]:
            tag = f"{rev['agent'].upper()} [FAKE GPT]" if rev.get("is_fake") else rev["agent"].upper()
            sc = f" ({rev['score']}/10)" if rev.get("score") is not None else ""
            verdict_lines.append(f"- {tag}{sc}: {rev['verdict']}")
        store.add_message(pid, "system", "\n".join(verdict_lines), kind="gate_verdict")
        return gate

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(STATIC_DIR / "index.html")

    @app.get("/manifest.webmanifest")
    def manifest() -> FileResponse:
        path = STATIC_DIR / "manifest.webmanifest"
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Manifest not found")
        return FileResponse(path, media_type="application/manifest+json")

    @app.get("/sw.js")
    def service_worker() -> FileResponse:
        path = STATIC_DIR / "sw.js"
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Service worker not found")
        return FileResponse(path, media_type="application/javascript")

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "app": "splitdeck",
            "version": "0.2.0",
            "gpt_mode": effective_gpt_mode,
        }

    @app.get("/api/usage")
    def get_usage() -> dict[str, Any]:
        today = store.get_today_usage()
        claude_saved = store.get_provider_limit("claude")
        claude_limits = parse_claude_rate_limit_event(claude_saved)
        gemini_limits = quota_provider.get_gemini_limits()
        gpt_limits = quota_provider.get_gpt_limits()

        return {
            "gpt_mode": effective_gpt_mode,
            "providers": {
                "claude": {**claude_limits, "today": today["claude"]},
                "gemini": {**gemini_limits, "today": today["gemini"]},
                "gpt": {**gpt_limits, "today": today["gpt"]},
            },
        }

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
            roles=body.roles,
            speaker=body.speaker,
        )
        return proj

    @app.patch("/api/projects/{project_id}/settings")
    def update_project_settings(project_id: int, body: ProjectSettingsUpdate) -> dict[str, Any]:
        require_project(project_id)
        updates: dict[str, Any] = {}
        for field_name, col_name, allowed in (
            ("planner", "role_planner", VALID_AGENTS),
            ("builder", "role_builder", VALID_AGENTS),
            ("checker_1", "role_checker_1", VALID_CHECKER_VALUES),
            ("checker_2", "role_checker_2", VALID_CHECKER_VALUES),
            ("speaker", "speaker", VALID_AGENTS),
        ):
            val = getattr(body, field_name)
            if val is not None:
                clean = val.strip().lower()
                if clean not in allowed:
                    raise HTTPException(status_code=400, detail=f"Invalid {field_name}: {val}")
                updates[col_name] = clean
        if updates:
            store.update_project(project_id, **updates)
        return {"state": project_state(project_id), "ok": True}

    @app.get("/api/projects/{project_id}")
    def project_state(project_id: int) -> dict[str, Any]:
        proj = require_project(project_id)
        return {
            "project": proj,
            "messages": store.get_messages(project_id),
            "missing_cards": store.list_missing_cards(project_id),
            "approvals": store.list_approvals(project_id),
            "stats": store.get_stats(project_id),
            "gpt_mode": effective_gpt_mode,
            "active_round": get_active_round(project_id),
        }

    # --- Phase 1 + 2: Planner plans (read-only), independent checker(s) review plan, pauses for Approve ---
    @app.post("/api/projects/{project_id}/plan")
    def run_plan(project_id: int) -> dict[str, Any]:
        proj = require_project(project_id)
        roles = proj["roles"]
        planner = roles["planner"]
        builder = roles["builder"]
        checkers = enabled_checkers(roles)
        plan_checkers = [c for c in checkers if c != planner] or checkers

        acquire_project_round(project_id, "plan", [planner, *plan_checkers])
        try:
            store.update_project(project_id, stage="planning")
            plan_res = execute_agent_turn(proj, planner, "plan", allow_edits=False)
            if not plan_res["ok"]:
                store.update_project(project_id, stage="error")
                return {"state": project_state(project_id), "ok": False}

            update_project_round(project_id, list(plan_checkers))
            review_ok = True
            for ch in plan_checkers:
                rev = execute_agent_turn(proj, ch, "review_plan", allow_edits=False)
                review_ok = review_ok and rev["ok"]

            checker_names = " + ".join(c.capitalize() for c in plan_checkers) or "Reviewer"
            store.create_approval(
                project_id=project_id,
                kind="plan",
                summary=f"{planner.capitalize()} planned and {checker_names} checked it. Click Approve to let {builder.capitalize()} edit files inside the project folder.",
                target_path=proj["folder"],
            )
            store.update_project(project_id, stage="awaiting_approval")
            return {"state": project_state(project_id), "ok": plan_res["ok"] and review_ok}
        finally:
            release_project_round(project_id)

    # --- Phase 3 + 4: After Approve, Builder builds inside folder, then all enabled checkers review ---
    @app.post("/api/projects/{project_id}/approve/{approval_id}")
    def approve_action(project_id: int, approval_id: int, decision: str = "approved") -> dict[str, Any]:
        proj = require_project(project_id)
        if decision not in ("approved", "rejected"):
            raise HTTPException(status_code=400, detail="decision must be approved or rejected")

        builder = proj["roles"]["builder"]
        checkers = enabled_checkers(proj["roles"])
        acquire_project_round(project_id, "approve", [builder, *checkers] if decision == "approved" else ["approval"])
        try:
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

            store.add_message(project_id, "zilla", "APPROVED plan. Proceed with building inside the project folder.", kind="decision")
            store.update_project(project_id, stage="building")
            before_manifest = capture_folder_manifest(proj["folder"])
            store.update_project(project_id, baseline_manifest=before_manifest)
            build_res = execute_agent_turn(proj, builder, "build", allow_edits=True)
            if not build_res["ok"]:
                store.update_project(project_id, stage="error")
                return {"state": project_state(project_id), "ok": False}

            changed_files, deleted_files, secret_files_changed = diff_folder_manifests_detailed(
                before_manifest, capture_folder_manifest(proj["folder"])
            )
            update_project_round(project_id, list(checkers))
            store.update_project(project_id, stage="reviewing")
            gate = run_build_checkers(
                proj,
                "PROJECT FILES SNAPSHOT",
                changed_files=changed_files,
                deleted_files=deleted_files,
                secret_files_changed=secret_files_changed,
            )
            store.update_project(project_id, stage="reviewed")
            return {"state": project_state(project_id), "ok": True, "gate": gate}
        finally:
            release_project_round(project_id)

    # --- 1-key Fix Loop (F): send ALL checker reviews to builder, then re-run all enabled checkers ---
    @app.post("/api/projects/{project_id}/fix")
    def run_fix_loop(project_id: int) -> dict[str, Any]:
        proj = require_project(project_id)
        builder = proj["roles"]["builder"]
        checkers = enabled_checkers(proj["roles"])
        checker_label = " + ".join(c.capitalize() for c in checkers) or "checker"

        acquire_project_round(project_id, "fix", [builder, *checkers])
        try:
            review_summary_parts: list[str] = []
            last_gate = proj.get("last_gate")
            if isinstance(last_gate, dict) and last_gate.get("reviews"):
                for rev in last_gate["reviews"]:
                    review_summary_parts.append(
                        f"[{rev['agent'].upper()} verdict={rev['verdict']}]\n{rev.get('reason') or rev.get('text') or ''}"
                    )
            extra_fix = (
                "LATEST CHECKER REVIEWS TO ADDRESS:\n" + "\n\n".join(review_summary_parts)
                if review_summary_parts
                else ""
            )

            store.add_message(
                project_id,
                "zilla",
                f"Fix the issues flagged in {checker_label}'s latest review(s) (triggered via F).",
                kind="fix_request",
            )
            store.update_project(project_id, stage="fixing")
            baseline = proj.get("baseline_manifest")
            if not isinstance(baseline, dict):
                baseline = capture_folder_manifest(proj["folder"])
                store.update_project(project_id, baseline_manifest=baseline)
            fix_res = execute_agent_turn(proj, builder, "fix", allow_edits=True, extra_instruction=extra_fix)
            if not fix_res["ok"]:
                store.update_project(project_id, stage="error")
                return {"state": project_state(project_id), "ok": False}

            changed_files, deleted_files, secret_files_changed = diff_folder_manifests_detailed(
                baseline, capture_folder_manifest(proj["folder"])
            )
            update_project_round(project_id, list(checkers))
            store.update_project(project_id, stage="reviewing")
            gate = run_build_checkers(
                proj,
                "UPDATED PROJECT FILES SNAPSHOT (ALL CHANGES SINCE APPROVE)",
                changed_files=changed_files,
                deleted_files=deleted_files,
                secret_files_changed=secret_files_changed,
            )
            store.update_project(project_id, stage="reviewed")
            return {"state": project_state(project_id), "ok": True, "gate": gate}
        finally:
            release_project_round(project_id)

    # --- Live Streaming Chat (NDJSON) — detached worker thread finishes and saves even if window closes ---
    @app.post("/api/projects/{project_id}/chat/stream")
    def post_chat_stream(project_id: int, body: ChatInput) -> StreamingResponse:
        proj = require_project(project_id)
        target, clean_text = parse_chat_target(body.text, explicit_target=body.target)

        if target == "note":
            targets: list[str] = []
        elif target == "all":
            targets = list(VALID_AGENTS)
        elif target == "both":
            targets = ["claude", "gemini"]
        else:
            targets = [target]

        acquire_project_round(project_id, "chat", targets or ["note"])
        user_msg = store.add_message(project_id, "zilla", body.text.strip(), kind="chat")
        ev_queue: queue.Queue[dict[str, Any] | None] = queue.Queue()

        def emit(payload: dict[str, Any]) -> None:
            ev_queue.put(payload)

        def worker() -> None:
            try:
                emit({"type": "user_message", "message": user_msg, "target": target})
                if target == "note":
                    emit({"type": "done", "state": project_state(project_id), "ok": True, "target": "note"})
                    return

                emit({"type": "thinking", "agents": list(targets)})
                remaining = list(targets)
                replies: list[dict[str, Any]] = []

                if len(targets) == 1:
                    ag = targets[0]
                    try:
                        res = execute_agent_turn(proj, ag, "chat", allow_edits=False, hint_text=clean_text)
                    except Exception as exc:
                        msg = store.add_message(project_id, "system", f"{ag.upper()} did not answer (chat): {exc}", kind="error")
                        res = {"ok": False, "agent": ag, "message": msg, "text": "", "error": str(exc), "is_fake": False}
                    replies.append(res)
                    emit(
                        {
                            "type": "agent_reply",
                            "agent": ag,
                            "ok": res["ok"],
                            "message": res["message"],
                            "error": res.get("error", ""),
                        }
                    )
                else:
                    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
                        fut_map = {
                            pool.submit(execute_agent_turn, proj, ag, "chat", False, "", clean_text): ag
                            for ag in targets
                        }
                        for fut in as_completed(fut_map):
                            ag = fut_map[fut]
                            try:
                                res = fut.result()
                            except Exception as exc:
                                msg = store.add_message(
                                    project_id,
                                    "system",
                                    f"{ag.upper()} did not answer (chat): {exc}",
                                    kind="error",
                                )
                                res = {"ok": False, "agent": ag, "message": msg, "text": "", "error": str(exc), "is_fake": False}
                            replies.append(res)
                            if ag in remaining:
                                remaining.remove(ag)
                                update_project_round(project_id, list(remaining))
                            emit(
                                {
                                    "type": "agent_reply",
                                    "agent": ag,
                                    "ok": res["ok"],
                                    "message": res["message"],
                                    "error": res.get("error", ""),
                                }
                            )

                speaker_ok = True
                failed_agents = [r["agent"] for r in replies if not r["ok"]]
                if target == "all":
                    if failed_agents:
                        missing_list = ", ".join(a.upper() for a in failed_agents)
                        notice_msg = store.add_message(
                            project_id,
                            "system",
                            f"Did not answer on @all: {missing_list}. Other answers are shown above.",
                            kind="notice",
                        )
                        emit({"type": "notice", "message": notice_msg})

                    speaker = (proj.get("speaker") or "gemini").strip().lower()
                    update_project_round(project_id, [f"{speaker} (speaker)"])
                    emit({"type": "thinking_speaker", "speaker": speaker})
                    speaker_res = run_speaker_summary(
                        store=store,
                        execute_custom_turn=execute_custom_turn,
                        project=proj,
                        user_question=clean_text,
                        replies=replies,
                    )
                    speaker_ok = bool(speaker_res.get("ok"))
                    emit(
                        {
                            "type": "speaker_summary",
                            "ok": speaker_ok,
                            "speaker": speaker_res.get("speaker", speaker),
                            "message": speaker_res.get("message"),
                            "error": speaker_res.get("error", ""),
                        }
                    )

                any_ok = any(r["ok"] for r in replies) if target == "all" else all(r["ok"] for r in replies)
                emit(
                    {
                        "type": "done",
                        "ok": any_ok,
                        "target": target,
                        "failed_agents": failed_agents,
                        "speaker_ok": speaker_ok,
                        "state": project_state(project_id),
                    }
                )
            finally:
                release_project_round(project_id)
                ev_queue.put(None)

        threading.Thread(target=worker, daemon=True).start()

        def event_stream():
            while True:
                item = ev_queue.get()
                if item is None:
                    break
                yield json.dumps(item) + "\n"

        return StreamingResponse(event_stream(), media_type="application/x-ndjson")

    # --- Direct Chat / Parallel (@claude, @gemini, @gpt, @all, @both, @note; no @name -> @all) ---
    @app.post("/api/projects/{project_id}/chat")
    def post_chat(project_id: int, body: ChatInput) -> dict[str, Any]:
        proj = require_project(project_id)
        target, clean_text = parse_chat_target(body.text, explicit_target=body.target)
        wait_list = list(VALID_AGENTS) if target == "all" else (["claude", "gemini"] if target == "both" else [target])
        acquire_project_round(project_id, "chat", wait_list)
        try:
            store.add_message(project_id, "zilla", body.text.strip(), kind="chat")

            if target == "note":
                return {"state": project_state(project_id), "ok": True, "target": "note"}

            if target == "both":
                # Backwards-compatible v0.1 parallel turn for Claude + Gemini
                with ThreadPoolExecutor(max_workers=2) as pool:
                    f_c = pool.submit(execute_agent_turn, proj, "claude", "chat", False, "", clean_text)
                    f_g = pool.submit(execute_agent_turn, proj, "gemini", "chat", False, "", clean_text)
                    r_c, r_g = f_c.result(), f_g.result()
                return {"state": project_state(project_id), "ok": r_c["ok"] and r_g["ok"], "target": "both"}

            if target == "all":
                # All 3 seats in parallel (read-only), resilient to any single AI failing/timing out
                replies: list[dict[str, Any]] = []
                with ThreadPoolExecutor(max_workers=3) as pool:
                    futs = [
                        (ag, pool.submit(execute_agent_turn, proj, ag, "chat", False, "", clean_text))
                        for ag in VALID_AGENTS
                    ]
                    for ag, fut in futs:
                        try:
                            replies.append(fut.result())
                        except Exception as exc:
                            msg = store.add_message(
                                project_id,
                                "system",
                                f"{ag.upper()} did not answer (chat): {exc}",
                                kind="error",
                            )
                            replies.append({"ok": False, "agent": ag, "message": msg, "text": "", "error": str(exc), "is_fake": False})

                failed_agents = [r["agent"] for r in replies if not r["ok"]]
                if failed_agents:
                    missing_list = ", ".join(a.upper() for a in failed_agents)
                    store.add_message(
                        project_id,
                        "system",
                        f"Did not answer on @all: {missing_list}. Other answers are shown above.",
                        kind="notice",
                    )

                # Separate speaker summary step (non-fatal if speaker fails)
                speaker_res = run_speaker_summary(
                    store=store,
                    execute_custom_turn=execute_custom_turn,
                    project=proj,
                    user_question=clean_text,
                    replies=replies,
                )
                any_ok = any(r["ok"] for r in replies)
                return {
                    "state": project_state(project_id),
                    "ok": any_ok,
                    "target": "all",
                    "failed_agents": failed_agents,
                    "speaker_ok": bool(speaker_res.get("ok")),
                }

            res = execute_agent_turn(proj, target, "chat", allow_edits=False, hint_text=clean_text)
            return {"state": project_state(project_id), "ok": res["ok"], "target": target}
        finally:
            release_project_round(project_id)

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
