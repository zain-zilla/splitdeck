from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime
import json
from pathlib import Path
import re
import threading
from typing import Any, Callable, Iterator
import urllib.error
import urllib.parse
import urllib.request

from app.protocol import contains_secret_material

DEFAULT_ELEVENLABS_MODEL_ID = "eleven_v4"
DEFAULT_COACH_VOICE_ID = "wXuDdbP8n96cPgMrD7No"
DEFAULT_MONTHLY_CHAR_LIMIT = 20_000
MAX_SPEECH_CHARS = 900
CUTOFF_SUFFIX = " The rest is on screen."
ELEVENLABS_OUTPUT_FORMAT = "mp3_44100_128"
ELEVENLABS_STABILITY_ROBUST = 1.0
ELEVENLABS_STABILITY_COACH = 0.5
ELEVENLABS_SIMILARITY_BOOST = 0.75

ALLOWED_SPEECH_TAGS = {"calm", "serious", "upbeat"}
COACH_DEFAULT_STYLE = "dry_calm"
COACH_STYLE_TAGS: dict[str, str] = {
    "big_brother": "[relaxed, teasing, quick]",
    "dry_calm": "[calm, dry, amused]",
}

_FENCED_CODE_RE = re.compile(r"(```|~~~).*?(?:\1|\Z)", re.DOTALL)
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\((https?://[^)\s]+|www\.[^)\s]+)\)")
_BARE_URL_RE = re.compile(r"(?:https?://|www\.)\S+", re.IGNORECASE)
_BRACKET_TAG_RE = re.compile(r"\[\s*([A-Za-z][^\[\]\r\n]*)\]")
_TABLE_SEP_RE = re.compile(r"^\s*\|?[\s:-]+\|[\s|:-]*$")
_MD_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+")
_MD_QUOTE_RE = re.compile(r"^\s*>\s?")
_MD_BULLET_RE = re.compile(r"^\s*(?:[-*+]|\d+[.)])\s+")


@dataclass
class VoiceConfig:
    api_key: str = ""
    voice_id: str = ""
    model_id: str = DEFAULT_ELEVENLABS_MODEL_ID
    coach_voice_id: str = DEFAULT_COACH_VOICE_ID

    @property
    def configured(self) -> bool:
        """Coach 12 is the default voice and only requires ELEVENLABS_API_KEY."""
        return bool(self.api_key and self.coach_voice_id)

    @property
    def coach_configured(self) -> bool:
        return bool(self.api_key and self.coach_voice_id)

    @property
    def my_voice_configured(self) -> bool:
        return bool(self.api_key and self.voice_id)


def read_dotenv_voice_config(env_path: Path) -> VoiceConfig:
    """
    Reads ElevenLabs settings fresh from `.env` on every request so users never need a restart.
    Never reads or returns anything outside the allowed ELEVENLABS_* keys.
    """
    values: dict[str, str] = {}
    if env_path.is_file():
        try:
            raw = env_path.read_text(encoding="utf-8-sig", errors="replace")
        except OSError:
            raw = ""
        for line in raw.splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            key, val = s.split("=", 1)
            key = key.strip()
            if key not in (
                "ELEVENLABS_API_KEY",
                "ELEVENLABS_VOICE_ID",
                "ELEVENLABS_COACH_VOICE_ID",
                "ELEVENLABS_MODEL_ID",
            ):
                continue
            val = val.strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1].strip()
            values[key] = val

    return VoiceConfig(
        api_key=values.get("ELEVENLABS_API_KEY", ""),
        voice_id=values.get("ELEVENLABS_VOICE_ID", ""),
        model_id=values.get("ELEVENLABS_MODEL_ID", "") or DEFAULT_ELEVENLABS_MODEL_ID,
        coach_voice_id=values.get("ELEVENLABS_COACH_VOICE_ID", "") or DEFAULT_COACH_VOICE_ID,
    )


def current_month_key() -> str:
    return datetime.now().strftime("%Y-%m")


# Keycaps, pictographs, flags, skin tones, joined emoji and presentation selectors.
_SPEECH_EMOJI = re.compile(
    r"[#*0-9]\ufe0f?\u20e3|[^\s]\ufe0f|"
    r"[\U0001f000-\U0001faff\u2600-\u27bf\u231a\u231b\u23e9-\u23f3\u23f8-\u23fa"
    r"\u200d\ufe0e\ufe0f\U000e0020-\U000e007f]"
)


def _clean_markdown_body(raw: str, *, allow_speech_tags: bool) -> str:
    # 1. Remove fenced code blocks completely
    s = _FENCED_CODE_RE.sub(" ", raw)

    # 2. Remove Markdown tables (rows with pipes and separator rows) and strip line-level Markdown marks
    kept_lines: list[str] = []
    for line in s.splitlines():
        stripped = line.strip()
        if not stripped:
            kept_lines.append("")
            continue
        if _TABLE_SEP_RE.match(stripped):
            continue
        if stripped.startswith("|") and stripped.count("|") >= 2:
            continue
        if stripped.count("|") >= 2 and re.search(r"\S\s*\|\s*\S", stripped):
            continue
        line = _MD_HEADING_RE.sub("", line)
        line = _MD_QUOTE_RE.sub("", line)
        line = _MD_BULLET_RE.sub("", line)
        kept_lines.append(line)
    s = "\n".join(kept_lines)

    # 3. Strip inline code spans, links (keep label, drop URL), and bare URLs
    s = _INLINE_CODE_RE.sub(" ", s)
    s = _MD_LINK_RE.sub(r"\1", s)
    s = _BARE_URL_RE.sub(" ", s)

    # 4. Filter or remove [tags]
    if allow_speech_tags:
        def _filter_tag(m: re.Match[str]) -> str:
            inner = m.group(1).strip().lower()
            return f"[{inner}]" if inner in ALLOWED_SPEECH_TAGS else " "
        s = _BRACKET_TAG_RE.sub(_filter_tag, s)
    else:
        s = _BRACKET_TAG_RE.sub(" ", s)

    # 5. Strip remaining Markdown punctuation marks (bold/italic/strikethrough/backticks/hr)
    s = re.sub(r"^\s*[-*_]{3,}\s*$", " ", s, flags=re.MULTILINE)
    s = s.replace("**", "").replace("__", "").replace("~~", "").replace("`", "")
    s = re.sub(r"(?<!\w)[*_](?!\s)|(?<!\s)[*_](?!\w)", "", s)
    return s


def _cap_speech_text(s: str, max_chars: int) -> str:
    if len(s) <= max_chars:
        return s
    budget = max(40, max_chars - len(CUTOFF_SUFFIX))
    window = s[:budget]
    # Find the last clean sentence boundary (., !, ?) followed by end or whitespace
    last_end = -1
    for m in re.finditer(r"[.!?](?=\s|$)", window):
        last_end = m.end()
    if last_end >= 20:
        cut = window[:last_end].rstrip()
    else:
        sp = window.rfind(" ")
        cut = (window[:sp] if sp >= 20 else window).rstrip(" ,;:-")
        if cut and cut[-1] not in ".!?":
            cut += "."
    return f"{cut}{CUTOFF_SUFFIX}"


def clean_text_for_speech(text: str, *, max_chars: int = MAX_SPEECH_CHARS,
                          tone: str = "friendly") -> tuple[str, bool, str]:
    """
    Cleans AI text before sending to ElevenLabs or local speech.
    Returns `(cleaned_text, blocked_secret, block_reason)`.
    - Refuses any text containing secret material.
    - Strips fenced code blocks, inline code, tables, URLs/links, Markdown marks,
      and any `[tag]` except `[calm]`, `[serious]`, `[upbeat]`.
    - Caps at 900 chars, cutting cleanly at the end of a sentence and adding
      'The rest is on screen.'
    """
    raw = str(text or "")
    if contains_secret_material(raw):
        return "", True, "Voice blocked: text appears to contain a secret, token, or API key."

    s = _clean_markdown_body(raw, allow_speech_tags=True)

    # Apply the tone only to speech, before the safety recheck and length cap.
    if tone == "professional":
        s = _SPEECH_EMOJI.sub(" ", s.replace("[upbeat]", " "))
        s = re.sub(r"[!?]+", lambda m: m[0] if "!" not in m[0] else ("?" if "?" in m[0] else "."), s)
        s = re.sub(r"\s+", " ", s)
        s = re.sub(r" ([.,?])", r"\1", s)
        if s.strip() and "[calm]" not in s and "[serious]" not in s:
            s = "[calm] " + s

    # 6. Collapse whitespace cleanly into readable sentences
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        return "", False, ""

    # Double-check cleaned output too
    if contains_secret_material(s):
        return "", True, "Voice blocked: text appears to contain a secret, token, or API key."

    return _cap_speech_text(s, max_chars), False, ""


def clean_text_for_coach(
    text: str,
    *,
    style: str = COACH_DEFAULT_STYLE,
    max_chars: int = MAX_SPEECH_CHARS,
) -> tuple[str, str, bool, str]:
    """
    Cleans text for the Coach voice.
    Returns `(display_text, tts_text, blocked_secret, block_reason)`.
    - Refuses any text containing secret material.
    - Removes ALL `[tag]` tokens written by an AI or found in the text.
    - Prepends the server-owned style tag ONLY to `tts_text` (never to `display_text`).
    """
    raw = str(text or "")
    if contains_secret_material(raw):
        return "", "", True, "Voice blocked: text appears to contain a secret, token, or API key."

    s = _clean_markdown_body(raw, allow_speech_tags=False)
    s = re.sub(r"\s+", " ", s).strip()
    s = re.sub(r" ([.,!?])", r"\1", s)
    if not s:
        return "", "", False, ""

    if contains_secret_material(s):
        return "", "", True, "Voice blocked: text appears to contain a secret, token, or API key."

    tag = COACH_STYLE_TAGS.get(style, COACH_STYLE_TAGS[COACH_DEFAULT_STYLE])
    display_budget = max(40, max_chars - len(tag) - 1)
    display_text = _cap_speech_text(s, display_budget)
    tts_text = f"{tag} {display_text}"
    return display_text, tts_text, False, ""


class VoiceAudioCache:
    """Small in-memory LRU cache so replaying an answer does not charge ElevenLabs twice."""

    def __init__(self, max_items: int = 24) -> None:
        self.max_items = max(1, int(max_items))
        self._lock = threading.Lock()
        self._items: OrderedDict[tuple[str, ...], bytes] = OrderedDict()

    def get(self, key: tuple[str, ...]) -> bytes | None:
        with self._lock:
            val = self._items.get(key)
            if val is not None:
                self._items.move_to_end(key)
            return val

    def put(self, key: tuple[str, ...], data: bytes) -> None:
        if not data:
            return
        with self._lock:
            self._items[key] = data
            self._items.move_to_end(key)
            while len(self._items) > self.max_items:
                self._items.popitem(last=False)


@dataclass
class ElevenLabsResult:
    ok: bool
    audio_chunks: Iterator[bytes] | None = None
    audio_bytes: bytes | None = None
    error: str = ""
    status_code: int = 0


def build_elevenlabs_request(
    *,
    api_key: str,
    voice_id: str,
    model_id: str,
    text: str,
    stability: float = ELEVENLABS_STABILITY_ROBUST,
) -> urllib.request.Request:
    safe_voice = urllib.parse.quote(voice_id.strip(), safe="")
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{safe_voice}/stream?output_format={ELEVENLABS_OUTPUT_FORMAT}"
    payload = {
        "text": text,
        "model_id": model_id or DEFAULT_ELEVENLABS_MODEL_ID,
        "voice_settings": {
            "stability": float(stability),
            "similarity_boost": ELEVENLABS_SIMILARITY_BOOST,
        },
    }
    body = json.dumps(payload).encode("utf-8")
    return urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "xi-api-key": api_key,
            "Accept": "audio/mpeg",
            "Content-Type": "application/json",
        },
    )


def sanitize_voice_error(message: str, api_key: str = "") -> str:
    """Guarantees an API key can NEVER leak into any user-facing error message or log."""
    msg = str(message or "Voice service unavailable.")
    if api_key:
        msg = msg.replace(api_key, "[redacted]")
    msg = re.sub(r"sk_[A-Za-z0-9_-]{8,}", "[redacted]", msg)
    msg = re.sub(r"xi-api-key[:=]\s*\S+", "xi-api-key=[redacted]", msg, flags=re.IGNORECASE)
    return msg[:260]


def fetch_elevenlabs_stream(
    *,
    config: VoiceConfig,
    text: str,
    voice_id: str | None = None,
    stability: float = ELEVENLABS_STABILITY_ROBUST,
    timeout_sec: float = 25.0,
    opener: Callable[..., Any] | None = None,
) -> ElevenLabsResult:
    """
    Calls ElevenLabs streaming TTS over stdlib urllib.request.
    Never exposes or echoes `config.api_key` in any error message.
    """
    req = build_elevenlabs_request(
        api_key=config.api_key,
        voice_id=voice_id or config.voice_id,
        model_id=config.model_id,
        text=text,
        stability=stability,
    )
    open_fn = opener or urllib.request.urlopen
    try:
        resp = open_fn(req, timeout=timeout_sec)
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0) or 0)
        if code in (401, 403):
            return ElevenLabsResult(
                ok=False,
                status_code=code,
                error="ElevenLabs rejected the API key or voice access. Check .env and try again.",
            )
        if code == 429:
            return ElevenLabsResult(
                ok=False,
                status_code=code,
                error="ElevenLabs rate limit or credits reached. Using free test voice.",
            )
        if code == 404:
            return ElevenLabsResult(
                ok=False,
                status_code=code,
                error="ElevenLabs voice ID was not found. Check ELEVENLABS_VOICE_ID in .env.",
            )
        return ElevenLabsResult(
            ok=False,
            status_code=code,
            error=sanitize_voice_error(f"ElevenLabs error (HTTP {code}). Using free test voice.", config.api_key),
        )
    except urllib.error.URLError:
        return ElevenLabsResult(
            ok=False,
            status_code=0,
            error="Could not reach ElevenLabs (network error). Using free test voice.",
        )
    except TimeoutError:
        return ElevenLabsResult(
            ok=False,
            status_code=0,
            error="ElevenLabs timed out. Using free test voice.",
        )
    except Exception as exc:
        return ElevenLabsResult(
            ok=False,
            status_code=0,
            error=sanitize_voice_error(f"ElevenLabs failed: {exc}", config.api_key),
        )

    def _iter_chunks() -> Iterator[bytes]:
        try:
            # HTTPResponse.read1 returns available bytes without waiting for a full buffer.
            read = getattr(resp, "read1", resp.read)
            while True:
                chunk = read(16384)
                if not chunk:
                    if getattr(resp, "length", None):
                        raise OSError("Incomplete voice response")
                    break
                yield chunk
        finally:
            try:
                resp.close()
            except Exception:
                pass

    return ElevenLabsResult(ok=True, audio_chunks=_iter_chunks(), status_code=200)
