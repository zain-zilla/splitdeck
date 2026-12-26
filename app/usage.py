from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from datetime import datetime, timezone
from typing import Any, Protocol

from app.adapters import sanitized_subprocess_env

CLAUDE_NO_EXTRA_CREDITS_NOTE = "No extra credits. Claude stops when the limit runs out."
MIN_AGY_VERSION = (1, 5, 22)


def parse_semver_tuple(raw: str) -> tuple[int, int, int] | None:
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", raw or "")
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)))


def parse_timestamp_to_epoch(val: Any) -> float | None:
    if val is None or val == "":
        return None
    if isinstance(val, (int, float)):
        num = float(val)
        # Handle millisecond epochs defensively
        if num > 1e12:
            num = num / 1000.0
        return num if num > 0 else None
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        try:
            if s.endswith("Z"):
                s = s[:-1] + "+00:00"
            dt = datetime.fromisoformat(s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            return None
    return None


def format_local_time(epoch_or_iso: Any) -> str | None:
    epoch = parse_timestamp_to_epoch(epoch_or_iso)
    if epoch is None:
        return None
    try:
        local_dt = datetime.fromtimestamp(epoch, tz=timezone.utc).astimezone()
        return local_dt.strftime("%d %b %I:%M %p").lstrip("0")
    except (OSError, OverflowError, ValueError):
        return None


def window_label_from_minutes(mins: Any) -> str:
    if not isinstance(mins, (int, float)) or mins <= 0:
        return "window"
    m = int(round(mins))
    if m == 300:
        return "5-hour"
    if m == 10080:
        return "weekly"
    if m % 1440 == 0:
        days = m // 1440
        return "weekly" if days == 7 else f"{days}-day"
    if m % 60 == 0:
        return f"{m // 60}-hour"
    return f"{m}-min"


def format_quota_window(
    label: str,
    percent_left: int | float | None,
    reset_epoch: float | None,
    *,
    now_epoch: float | None = None,
) -> dict[str, Any]:
    """
    Universal honest display rule for all three AIs:
    - If remaining amount is missing -> 'not available'.
    - If a reset time is present and has already passed -> 'not available'.
    - If remaining is 100% and there is no reset time -> '100% left' with no reset time.
    - Otherwise -> '<X>% left' + local reset time (if present).
    """
    now = time.time() if now_epoch is None else float(now_epoch)

    if percent_left is None or isinstance(percent_left, bool):
        return {
            "label": label,
            "status": "not available",
            "percent_left": None,
            "reset_at_local": None,
            "display": "not available",
        }

    pct = max(0, min(100, int(round(float(percent_left)))))
    if reset_epoch is not None and reset_epoch <= now:
        return {
            "label": label,
            "status": "not available",
            "percent_left": None,
            "reset_at_local": None,
            "display": "not available",
        }

    if pct == 100 and reset_epoch is None:
        return {
            "label": label,
            "status": "ok",
            "percent_left": 100,
            "reset_at_local": None,
            "display": "100% left",
        }

    reset_local = format_local_time(reset_epoch) if reset_epoch is not None else None
    return {
        "label": label,
        "status": "ok",
        "percent_left": pct,
        "reset_at_local": reset_local,
        "reset_epoch": reset_epoch,
        "display": f"{pct}% left",
    }


def parse_codex_rate_limits(result_obj: dict[str, Any], *, now_epoch: float | None = None) -> dict[str, Any]:
    if not isinstance(result_obj, dict):
        return {"available": False, "windows": [], "source": "codex app-server", "note": ""}

    bucket_root = result_obj.get("rateLimits")
    if not isinstance(bucket_root, dict):
        by_id = result_obj.get("rateLimitsByLimitId")
        if isinstance(by_id, dict) and by_id:
            bucket_root = by_id.get("codex") or next(
                (v for v in by_id.values() if isinstance(v, dict)), None
            )

    if not isinstance(bucket_root, dict):
        return {"available": False, "windows": [], "source": "codex app-server", "note": ""}

    windows: list[dict[str, Any]] = []
    for key in ("primary", "secondary"):
        entry = bucket_root.get(key)
        if not isinstance(entry, dict):
            continue
        used = entry.get("usedPercent")
        pct_left = (100.0 - float(used)) if isinstance(used, (int, float)) and not isinstance(used, bool) else None
        label = window_label_from_minutes(entry.get("windowDurationMins"))
        reset_epoch = parse_timestamp_to_epoch(entry.get("resetsAt"))
        windows.append(format_quota_window(label, pct_left, reset_epoch, now_epoch=now_epoch))

    available = any(w["status"] == "ok" for w in windows)
    return {
        "available": available,
        "windows": windows,
        "source": "codex app-server",
        "note": "",
    }


def read_codex_rate_limits_stdio(
    *,
    timeout_sec: float = 8.0,
    now_epoch: float | None = None,
) -> dict[str, Any]:
    """
    Starts `codex app-server` over stdio, performs initialize -> initialized -> account/rateLimits/read,
    keeps stdin open until the reply arrives, enforces a short timeout, and always closes the process.
    Never passes API keys or reads login token files.
    """
    exe = shutil.which("codex")
    if not exe:
        return {"available": False, "windows": [], "source": "codex app-server", "note": ""}

    try:
        proc = subprocess.Popen(
            [exe, "app-server"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=sanitized_subprocess_env(),
        )
    except OSError:
        return {"available": False, "windows": [], "source": "codex app-server", "note": ""}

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
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(msg, dict):
                    continue
                if msg.get("id") == 1 and not init_done:
                    init_done = True
                    send_json({"jsonrpc": "2.0", "method": "initialized"})
                    send_json({"jsonrpc": "2.0", "id": 2, "method": "account/rateLimits/read", "params": {}})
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
                "params": {"clientInfo": {"name": "splitdeck", "version": "0.2.0"}, "capabilities": {}},
            }
        )
        t.join(timeout=timeout_sec)
        resp = result_box.get("resp")
        if isinstance(resp, dict) and isinstance(resp.get("result"), dict):
            return parse_codex_rate_limits(resp["result"], now_epoch=now_epoch)
        return {"available": False, "windows": [], "source": "codex app-server", "note": ""}
    except Exception:
        return {"available": False, "windows": [], "source": "codex app-server", "note": ""}
    finally:
        # A .cmd shim owns node and the actual app-server. Stop that tree
        # while the wrapper is still waiting on stdin, before it can exit.
        if os.name == "nt" and getattr(proc, "pid", None) and proc.poll() is None:
            try:
                subprocess.run(
                    ["taskkill.exe", "/PID", str(proc.pid), "/T", "/F"],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW,
                )
            except (OSError, subprocess.TimeoutExpired):
                pass  # Still close the pipes and reap the direct child below.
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
                proc.wait(timeout=2)
            except Exception:
                pass


def check_agy_min_version(exe: str, min_ver: tuple[int, int, int] = MIN_AGY_VERSION) -> bool:
    try:
        p = subprocess.run(
            [exe, "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=sanitized_subprocess_env(),
            timeout=5,
        )
        ver = parse_semver_tuple((p.stdout or "") + " " + (p.stderr or ""))
        return ver is not None and ver >= min_ver
    except Exception:
        return False


def parse_agy_usage(payload: dict[str, Any], *, now_epoch: float | None = None) -> dict[str, Any]:
    if not isinstance(payload, dict):
        return {"available": False, "windows": [], "source": "agy usage --json", "note": ""}

    groups = (((payload.get("command") or {}).get("data") or {}).get("groups")) or []
    if not isinstance(groups, list) or not groups:
        return {"available": False, "windows": [], "source": "agy usage --json", "note": ""}

    target_group = next(
        (g for g in groups if isinstance(g, dict) and "gemini" in str(g.get("name") or "").lower()),
        groups[0] if isinstance(groups[0], dict) else None,
    )
    if not isinstance(target_group, dict):
        return {"available": False, "windows": [], "source": "agy usage --json", "note": ""}

    buckets = target_group.get("buckets") or []
    windows: list[dict[str, Any]] = []
    for b in buckets:
        if not isinstance(b, dict):
            continue
        raw_win = str(b.get("window") or "").strip().lower()
        if raw_win in ("5h", "5_hour", "five_hour"):
            label = "5-hour"
        elif raw_win in ("weekly", "7d", "seven_day"):
            label = "weekly"
        else:
            label = str(b.get("window") or b.get("name") or "window").strip()

        frac = b.get("remaining_fraction")
        pct_left = (float(frac) * 100.0) if isinstance(frac, (int, float)) and not isinstance(frac, bool) else None
        reset_epoch = parse_timestamp_to_epoch(b.get("reset_time"))
        windows.append(format_quota_window(label, pct_left, reset_epoch, now_epoch=now_epoch))

    # Order 5-hour first, then weekly
    order = {"5-hour": 0, "weekly": 1}
    windows.sort(key=lambda w: order.get(w["label"], 99))
    available = any(w["status"] == "ok" for w in windows)
    return {
        "available": available,
        "windows": windows,
        "source": "agy usage --json",
        "note": "",
    }


def read_agy_usage(*, timeout_sec: float = 12.0, now_epoch: float | None = None) -> dict[str, Any]:
    exe = shutil.which("agy")
    if not exe or not check_agy_min_version(exe):
        return {"available": False, "windows": [], "source": "agy usage --json", "note": ""}
    try:
        p = subprocess.run(
            [exe, "usage", "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=sanitized_subprocess_env(),
            timeout=timeout_sec,
        )
        if p.returncode != 0 or not p.stdout.strip():
            return {"available": False, "windows": [], "source": "agy usage --json", "note": ""}
        data = json.loads(p.stdout)
        return parse_agy_usage(data, now_epoch=now_epoch)
    except Exception:
        return {"available": False, "windows": [], "source": "agy usage --json", "note": ""}


def parse_claude_rate_limit_event(
    event_payload: dict[str, Any] | None,
    *,
    now_epoch: float | None = None,
) -> dict[str, Any]:
    """
    Parses passive `rate_limit_event` captured from real SplitDeck Claude replies.
    Never makes extra Claude calls.
    """
    if not isinstance(event_payload, dict):
        return {
            "available": False,
            "windows": [],
            "as_of_local": None,
            "source": "last Claude reply",
            "note": "",
        }

    info = event_payload.get("rate_limit_info") if isinstance(event_payload.get("rate_limit_info"), dict) else event_payload
    written_at = event_payload.get("written_at") or info.get("written_at")
    as_of_local = format_local_time(written_at)

    note = ""
    if str(info.get("overageDisabledReason") or "").strip().lower() == "out_of_credits":
        note = CLAUDE_NO_EXTRA_CREDITS_NOTE

    unified = info.get("unifiedWindows")
    windows: list[dict[str, Any]] = []
    if isinstance(unified, dict):
        for key, label in (("five_hour", "5-hour"), ("seven_day", "weekly")):
            win = unified.get(key)
            if not isinstance(win, dict):
                continue
            util = win.get("utilization")
            pct_left = (1.0 - float(util)) * 100.0 if isinstance(util, (int, float)) and not isinstance(util, bool) else None
            reset_epoch = parse_timestamp_to_epoch(win.get("resetsAt"))
            windows.append(format_quota_window(label, pct_left, reset_epoch, now_epoch=now_epoch))

    available = any(w["status"] == "ok" for w in windows)
    return {
        "available": available,
        "windows": windows,
        "as_of_local": as_of_local,
        "source": "last Claude reply",
        "note": note,
    }


RATE_LIMIT_ERROR_RE = re.compile(
    r"(rate[\s_-]*limit|usage[\s_-]*limit|limit[\s_-]*reached|out[\s_-]*of[\s_-]*credits|quota|too many requests|\b429\b)",
    re.I,
)


def is_claude_limit_exhausted(
    event_payload: dict[str, Any] | None,
    *,
    now_epoch: float | None = None,
) -> bool:
    """Returns True if Claude's last passive rate_limit_event shows an active (non-expired) window at 0% left."""
    parsed = parse_claude_rate_limit_event(event_payload, now_epoch=now_epoch)
    for win in parsed.get("windows") or []:
        if win.get("status") == "ok" and win.get("percent_left") == 0:
            return True
    return False


def is_rate_limit_error(error_text: str) -> bool:
    return bool(RATE_LIMIT_ERROR_RE.search(error_text or ""))


def exhausted_until(limits: dict[str, Any]) -> float:
    return max((w.get("reset_epoch") or 0 for w in limits.get("windows", [])
                if w.get("percent_left") == 0 and w.get("status") == "ok"), default=0)


def chat_failure(agent: str, error: str, reset: float = 0) -> str:
    name = "GPT" if agent == "gpt" else agent.title()
    if reset or is_rate_limit_error(error):
        clock = datetime.fromtimestamp(reset).strftime("%H:%M") if reset else ""
        if not clock:
            match = re.search(r"(?:reset|try again|back)[^:\n]{0,40}?\b(\d{1,2}:\d{2}(?:\s?[ap]m)?)", error, re.I)
            if match:
                clock = match[1]
        return f"{name} is out of usage." + (f" Back at {clock}." if clock else "")
    if re.search(r"login|sign in|logged in|authentication|401|not connected", error, re.I):
        return f"Please sign in to {name}."
    if re.search(r"network|connect|timeout|timed out|dns", error, re.I):
        return f"Could not reach {name}. Check your connection."
    model = re.search(r"model ['\"]([\w.-]+)['\"] is not available", error, re.I)
    if model:
        return f"{name} cannot use {model[1]} on this plan."
    return f"{agent.upper()} did not answer."


class UsageProvider(Protocol):
    def get_gemini_limits(self) -> dict[str, Any]: ...
    def get_gpt_limits(self) -> dict[str, Any]: ...


class CliUsageProvider:
    """Fetches real quota limits from `agy usage --json` and `codex app-server` (never calls Claude or reads tokens)."""

    def get_gemini_limits(self) -> dict[str, Any]:
        return read_agy_usage()

    def get_gpt_limits(self) -> dict[str, Any]:
        return read_codex_rate_limits_stdio()
