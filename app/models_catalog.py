from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
from typing import Any, Callable

from app.adapters import extract_claude_reported_model, sanitized_subprocess_env
from app.protocol import VALID_AGENTS, choose_model

STRENGTH_ORDER = ("low", "medium", "high", "xhigh", "max", "ultra")
STRENGTH_SUFFIX_RE = re.compile(r"^(.*)-(low|medium|high|xhigh|max)$", re.I)
NAME_STRENGTH_RE = re.compile(r"\s*\((low|medium|high|xhigh|max)\)\s*$", re.I)

DEFAULT_MODEL_PREFS: dict[str, dict[str, str]] = {
    "claude": {"model": "auto", "strength": "auto"},
    "gemini": {"model": "auto", "strength": "auto"},
    "gpt": {"model": "auto", "strength": "auto"},
}


def normalize_model_prefs(raw: Any) -> dict[str, dict[str, str]]:
    out = {ag: {"model": "auto", "strength": "auto"} for ag in VALID_AGENTS}
    if not isinstance(raw, dict):
        return out
    for ag in VALID_AGENTS:
        entry = raw.get(ag)
        if not isinstance(entry, dict):
            continue
        m = str(entry.get("model") or "auto").strip()
        s = str(entry.get("strength") or "auto").strip().lower()
        out[ag] = {
            "model": m if m else "auto",
            "strength": s if (s == "auto" or s in STRENGTH_ORDER) else "auto",
        }
        if ag == "gemini" and entry.get("slug"):
            out[ag]["slug"] = str(entry["slug"])
    return out


def claude_models_catalog() -> list[dict[str, Any]]:
    """Claude Code 2.1.341 initialize metadata lists all five levels for each alias."""
    efforts = ["low", "medium", "high", "xhigh", "max"]
    return [
        {"id": "haiku", "label": "Haiku", "strengths": list(efforts), "default_strength": ""},
        {"id": "sonnet", "label": "Sonnet", "strengths": list(efforts), "default_strength": ""},
        {"id": "opus", "label": "Opus", "strengths": list(efforts), "default_strength": ""},
        {"id": "fable", "label": "Fable", "strengths": list(efforts), "default_strength": ""},
    ]


def parse_agy_models_output(raw: str) -> list[dict[str, Any]]:
    """
    Parses `agy models` output (`slug\\tDisplay Name`).
    Slugs carrying a strength suffix (e.g. `gemini-4-neon-high`, `gemini-4-neon-xhigh`) are grouped
    into a single model with a strength selector so SplitDeck never sends two conflicting strengths.
    """
    grouped: dict[str, dict[str, Any]] = {}
    order: list[str] = []

    for line in (raw or "").splitlines():
        line = line.strip()
        if not line or "\t" not in line:
            continue
        slug, display = line.split("\t", 1)
        slug = slug.strip()
        display = display.strip()
        if not slug or " " in slug:
            continue

        m = STRENGTH_SUFFIX_RE.match(slug)
        if m:
            base_id = m.group(1)
            strength = m.group(2).lower()
            clean_label = NAME_STRENGTH_RE.sub("", display).strip() or base_id
            if base_id not in grouped:
                grouped[base_id] = {
                    "id": base_id,
                    "label": clean_label,
                    "strengths": [],
                    "slug_by_strength": {},
                    "default_strength": "",
                }
                order.append(base_id)
            item = grouped[base_id]
            if strength not in item["strengths"]:
                item["strengths"].append(strength)
            item["slug_by_strength"][strength] = slug
        else:
            if slug not in grouped:
                grouped[slug] = {
                    "id": slug,
                    "label": display or slug,
                    "strengths": [],
                    "slug_by_strength": {},
                    "default_strength": "",
                }
                order.append(slug)

    result: list[dict[str, Any]] = []
    for key in order:
        item = grouped[key]
        if item["strengths"]:
            item["strengths"].sort(key=lambda s: STRENGTH_ORDER.index(s) if s in STRENGTH_ORDER else 99)
            item["default_strength"] = "medium" if "medium" in item["strengths"] else item["strengths"][0]
        result.append(item)

    # Show Gemini models first while keeping any other real agy slugs available
    result.sort(key=lambda x: (0 if x["id"].startswith("gemini-") else 1))
    return result


def parse_codex_model_list(payload: dict[str, Any]) -> list[dict[str, Any]]:
    """Parses `codex app-server` `model/list` JSON-RPC result."""
    if not isinstance(payload, dict):
        return []
    res = payload.get("result") if isinstance(payload.get("result"), dict) else payload
    data = res.get("data") if isinstance(res, dict) else None
    if not isinstance(data, list):
        return []

    models: list[dict[str, Any]] = []
    for entry in data:
        if not isinstance(entry, dict) or entry.get("hidden"):
            continue
        mid = str(entry.get("model") or entry.get("id") or "").strip()
        if not mid:
            continue
        label = str(entry.get("displayName") or mid).strip()
        effs: list[str] = []
        for eff in entry.get("supportedReasoningEfforts") or []:
            if isinstance(eff, dict) and eff.get("reasoningEffort"):
                val = str(eff["reasoningEffort"]).strip().lower()
                if val in STRENGTH_ORDER and val not in effs:
                    effs.append(val)
        default_eff = str(entry.get("defaultReasoningEffort") or "").strip().lower()
        models.append(
            {
                "id": mid,
                "label": label,
                "strengths": effs,
                "default_strength": default_eff,
                "is_default": bool(entry.get("isDefault")),
            }
        )
    return models


def fetch_agy_models(timeout_sec: float = 12.0) -> list[dict[str, Any]]:
    exe = shutil.which("agy")
    if not exe:
        return []
    try:
        p = subprocess.run(
            [exe, "models"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=sanitized_subprocess_env(),
            timeout=timeout_sec,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        if p.returncode != 0:
            return []
        return parse_agy_models_output(p.stdout)
    except Exception:
        return []


def fetch_codex_models(timeout_sec: float = 10.0) -> list[dict[str, Any]]:
    exe = shutil.which("codex")
    if not exe:
        return []
    try:
        proc = subprocess.Popen(
            [exe, "app-server", "--forced-login-method", "chatgpt", "--stdio"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=sanitized_subprocess_env(),
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except OSError:
        return []

    result_box: dict[str, Any] = {"resp": None}

    def send_json(obj: dict[str, Any]) -> None:
        if proc.stdin:
            proc.stdin.write(json.dumps(obj) + "\n")
            proc.stdin.flush()

    def reader() -> None:
        try:
            init_done = False
            if not proc.stdout:
                return
            for line in proc.stdout:
                s = line.strip()
                if not s:
                    continue
                try:
                    msg = json.loads(s)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if msg.get("id") == 1 and not init_done:
                    init_done = True
                    send_json({"jsonrpc": "2.0", "method": "initialized"})
                    send_json({"jsonrpc": "2.0", "id": 2, "method": "model/list", "params": {}})
                elif msg.get("id") == 2:
                    result_box["resp"] = msg
                    return
        except Exception:
            return

    try:
        t = threading.Thread(target=reader, daemon=True)
        t.start()
        send_json(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {"clientInfo": {"name": "splitdeck", "version": "0.4.0"}, "capabilities": {}},
            }
        )
        t.join(timeout=timeout_sec)
        resp = result_box.get("resp")
        return parse_codex_model_list(resp) if isinstance(resp, dict) else []
    except Exception:
        return []
    finally:
        if os.name == "nt" and getattr(proc, "pid", None) and proc.poll() is None:
            try:
                subprocess.run(
                    ["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                )
            except Exception:
                pass
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


class ModelCatalogCache:
    """
    Loads real model lists in the background once per session so app startup is never slowed down.
    """

    def __init__(
        self,
        *,
        gpt_mode: str = "fake",
        gemini_fetcher: Callable[[], list[dict[str, Any]]] | None = None,
        gpt_fetcher: Callable[[], list[dict[str, Any]]] | None = None,
        auto_fetch: bool = False,
    ) -> None:
        self.gpt_mode = gpt_mode
        self._gemini_fetcher = gemini_fetcher or fetch_agy_models
        self._gpt_fetcher = gpt_fetcher or (fetch_codex_models if gpt_mode == "codex" else (lambda: []))
        self._lock = threading.Lock()
        self._claude: list[dict[str, Any]] = claude_models_catalog()
        self._gemini: list[dict[str, Any]] = []
        self._gpt: list[dict[str, Any]] = []
        self._loaded = False
        self._loading = False
        if auto_fetch:
            self.start_background_load()

    def start_background_load(self, *, retry: bool = False) -> None:
        with self._lock:
            if self._loading or (self._loaded and not retry):
                return
            self._loading = True

        def _run() -> None:
            gem = []
            gpt = []
            try:
                gem = self._gemini or self._gemini_fetcher() or []
            except Exception:
                gem = []
            try:
                gpt = self._gpt or self._gpt_fetcher() or []
            except Exception:
                gpt = []
            with self._lock:
                self._gemini = gem
                self._gpt = gpt
                self._loaded = True
                self._loading = False

        threading.Thread(target=_run, daemon=True).start()

    def get_catalog(self) -> dict[str, Any]:
        with self._lock:
            return {
                "claude": list(self._claude),
                "gemini": list(self._gemini),
                "gpt": list(self._gpt),
                "loading": self._loading,
                "loaded": self._loaded,
            }


def extract_strength_from_slug(slug: str) -> str:
    m = STRENGTH_SUFFIX_RE.match((slug or "").strip())
    return m.group(2).lower() if m else ""


RISK = re.compile(
    r"\b(?:passwords?|credentials?|security|refunds?|hard[-\s]+bugs?|is it safe to|"
    r"payment (?:details|information|info|methods?)|"
    r"(?:send(?:ing)?|mov(?:e|ing)|transfer(?:ring)?)\s+(?:(?:my|the|some|all|our|your|me)\s+)*"
    r"(?:money|funds|cash|[$€£]\s*\d+|[\d.,]+\s*(?:euros?|dollars?|pounds?|eur|usd|gbp))|"
    r"force[-\s]+push(?:ing)?\s+(?:to\s+)?(?:origin[ /])?main|"
    r"(?:delet(?:e|ing)|remov(?:e|ing)|wip(?:e|ing))\s+(?:(?:all|the|a|an|my|our|your|these|those|this|old|local|remote|of|\d+)\s+)*"
    r"(?:files?|data|databases?|accounts?|branch(?:es)?|projects?|laptops?))\b", re.I)
LOW_JOBS = {"summary": "summary", "speaker_summary": "summary", "coach_explain": "coach",
            "coach_where": "where was I", "web": "web search", "web_context": "reading files",
            "quick": "short question", "check_small": "small check"}


def smart_strength(phase, text, mode="balanced", windows=(), stronger_from=None):
    """Return the requested Auto level and a short explanation, without I/O."""
    if phase == "review_build":
        return "high", "merge check"
    if phase in ("plan", "build", "fix", "chat") and RISK.search(text or ""):
        return "high", "sensitive task"
    if stronger_from in ("low", "medium", "high"):
        return ("medium" if stronger_from == "low" else "high"), "Stronger"
    if phase in LOW_JOBS:
        index, reason = 0, LOW_JOBS[phase]
    elif phase == "chat":
        index = int(len(text or "") > 160)
        reason = "long question" if index else "short question"
    else:
        index, reason = 1, phase.replace("_", " ")
    if mode == "best":
        index, reason = index + 1, "Best"
    elif mode == "save" and index:
        index, reason = index - 1, "Save"
    if index == 1 and any(w.get("label") in ("5-hour", "weekly") and w.get("status") == "ok"
                     and type(w.get("percent_left")) in (float, int) and 0 <= w["percent_left"] < 25
                     for w in windows):
        index, reason = index - 1, "low usage left"
    return STRENGTH_ORDER[index], reason


def auto_command(agent, level, catalog):
    entries = catalog.get(agent) or []
    if agent == "claude":
        model = "haiku" if level == "low" else "sonnet"
        match = next((m for m in entries if m["id"] == model), None)
        return model, "high" if level == "high" and match and "high" in match.get("strengths", []) else ""
    if agent == "gpt":
        default = next((m for m in entries if m.get("is_default")), None)
        if not default and len(entries) == 1:
            default = entries[0]
        return "gpt-default", level if default and level in default.get("strengths", []) else ""
    for entry in entries:
        if entry["id"] == "gemini-4-neon":
            slug = entry.get("slug_by_strength", {}).get(level)
            if slug:
                return slug, ""
        if entry["id"] == f"gemini-4-neon-{level}":
            return entry["id"], ""
    return "gemini-default", ""


def resolve_model_and_effort(
    agent: str,
    phase: str,
    text: str,
    model_prefs: dict[str, dict[str, str]] | None,
    catalog: dict[str, Any] | None = None,
    *,
    is_persistent_chat: bool = False,
    decision: tuple[str, str] | None = None,
) -> tuple[str, str]:
    """Keep the original manual mappings, including exact saved Gemini slugs."""
    prefs = normalize_model_prefs(model_prefs).get(agent, DEFAULT_MODEL_PREFS["claude"])
    chosen_model = prefs["model"]
    chosen_strength = prefs["strength"]
    if chosen_model == chosen_strength == "auto" and not (agent == "claude" and "@opus" in text.lower()):
        level, _ = decision or smart_strength(phase, text)
        return auto_command(agent, level, catalog or {})

    # These isolated helpers historically ignore the main chat picker.
    if phase == "speaker_summary":
        return choose_model(agent, phase, text), ("low" if (agent == "gpt" and is_persistent_chat) else "")
    if phase in ("coach_explain", "coach_where"):
        return choose_model(agent, phase, ""), "low"

    if agent == "claude":
        if "@opus" in (text or "").lower():
            cli_model = "opus"
        elif chosen_model != "auto":
            cli_model = chosen_model
        else:
            cli_model = choose_model("claude", phase, text)
        cli_effort = "" if chosen_strength == "auto" else chosen_strength
        return cli_model, cli_effort

    if agent == "gpt":
        cli_model = "gpt-default" if chosen_model == "auto" else chosen_model
        if chosen_strength == "auto":
            cli_effort = "low" if is_persistent_chat else ""
            match = next((m for m in (catalog or {}).get("gpt", []) if m["id"] == chosen_model), None)
            if match and cli_effort not in match.get("strengths", []):
                cli_effort = ""
        else:
            cli_effort = chosen_strength
        return cli_model, cli_effort

    if agent == "gemini":
        if chosen_model == "auto":
            if phase == "web" and chosen_strength == "auto":
                return "gemini-4-neon-low", ""
            cli_effort = "" if chosen_strength == "auto" else chosen_strength
            return "gemini-default", cli_effort

        # If caller already passed a full slug ending with a strength, never also pass --effort!
        if extract_strength_from_slug(chosen_model):
            return chosen_model, ""

        if prefs.get("slug"):
            return prefs["slug"], ""

        # Check grouped catalog entry for slug_by_strength
        gem_list = (catalog or {}).get("gemini") or []
        match = next((m for m in gem_list if m.get("id") == chosen_model), None)
        if match and match.get("slug_by_strength"):
            slug_map = match["slug_by_strength"]
            if chosen_strength != "auto" and chosen_strength in slug_map:
                return str(slug_map[chosen_strength]), ""
            def_s = match.get("default_strength") or next(iter(slug_map.keys()))
            return str(slug_map[def_s]), ""

        # Older projects saved only the group, before the exact slug was persisted.
        if not match and chosen_model in ("gemini-4-neon", "gemini-4-carbon") and chosen_strength != "auto":
            return f"{chosen_model}-{chosen_strength}", ""

        # Non-suffixed Gemini model (e.g. Orchestrator) or unknown custom slug
        cli_effort = "" if chosen_strength == "auto" else chosen_strength
        return chosen_model, cli_effort

    return choose_model(agent, phase, text), ""
