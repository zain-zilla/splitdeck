from __future__ import annotations

import codecs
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

# How the robots talk. Their radio sound is made in the browser, see ROBOT_VOICES in static/voice-fx.js.
ROBOT_STYLE_TAG = "[gravelly, playful, deadpan]"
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
_MD_MISSING_LINE_RE = re.compile(r"^\s*(?:\*\*|__|`)?MISSING(?:\*\*|__|`)?\s*:\s*(?:\*\*|__|`)?\s*")
_MD_MISSING_INLINE_RE = re.compile(r"(?<!\w)(?:\*\*|__)?MISSING(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*")


@dataclass
class VoiceConfig:
    api_key: str = ""
    voice_id: str = ""
    model_id: str = DEFAULT_ELEVENLABS_MODEL_ID
    coach_voice_id: str = DEFAULT_COACH_VOICE_ID
    robot_voice_id: str = ""      # empty: the robots use the coach voice, with their own way of talking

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
                "ELEVENLABS_ROBOT_VOICE_ID",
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
        robot_voice_id=values.get("ELEVENLABS_ROBOT_VOICE_ID", ""),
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
        line = _MD_MISSING_LINE_RE.sub("", line)
        line = _MD_MISSING_INLINE_RE.sub("", line)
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
    # Put late warnings ahead of ordinary prose before applying the voice cap.
    from app.speaker import warnings_in

    late = [line for line in warnings_in(s) if line not in s[:budget]]
    if late:
        for line in late:
            s = s.replace(line, "")
        s = " ".join(late) + " " + s.strip()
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


def robot_speech(cleaned: str) -> str:
    """The same words with the robot's own style in front. A serious text (a warning, NOT SAFE) stays serious."""
    if not cleaned or "[serious]" in cleaned:
        return cleaned
    return f"{ROBOT_STYLE_TAG} {cleaned[extract_leading_tag_length(cleaned):]}"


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
        self._items: OrderedDict[tuple[str, ...], tuple[bytes, dict[str, Any] | None]] = OrderedDict()

    def get(self, key: tuple[str, ...]) -> bytes | None:
        entry = self.get_entry(key)
        return entry[0] if entry is not None else None

    def get_entry(self, key: tuple[str, ...]) -> tuple[bytes, dict[str, Any] | None] | None:
        with self._lock:
            val = self._items.get(key)
            if val is not None:
                self._items.move_to_end(key)
            return val

    def put(self, key: tuple[str, ...], data: bytes, alignment: dict[str, Any] | None = None) -> None:
        if not data:
            return
        with self._lock:
            self._items[key] = (data, alignment)
            self._items.move_to_end(key)
            while len(self._items) > self.max_items:
                self._items.popitem(last=False)


class AlignmentPrefixStripper:
    """
    Incrementally strips any leading hidden style-tag prefix
    (e.g. `[calm] ` or `[calm, dry, amused] `) from ElevenLabs character alignment chunks.
    If ElevenLabs already omitted the tag from `alignment.characters`, strips nothing.
    """

    def __init__(self, prefix_len: int = 0, expected_prefix: str = "") -> None:
        self.expected_prefix = expected_prefix or ""
        self.remaining = max(0, int(prefix_len)) if not self.expected_prefix else len(self.expected_prefix)
        self._checked = False

    def process(self, alignment: dict[str, Any] | None) -> dict[str, list[Any]] | None:
        if not isinstance(alignment, dict):
            return None
        chars = alignment.get("characters")
        starts = alignment.get("character_start_times_seconds")
        ends = alignment.get("character_end_times_seconds")
        if not isinstance(chars, list) or not isinstance(starts, list) or not isinstance(ends, list):
            return None
        n = min(len(chars), len(starts), len(ends))
        if n == 0:
            return None
        if not self._checked and self.remaining > 0:
            self._checked = True
            first_ch = str(chars[0])
            if self.expected_prefix and first_ch != self.expected_prefix[0]:
                # ElevenLabs already omitted the hidden style tag from alignment.
                self.remaining = 0
            elif not self.expected_prefix and first_ch != "[":
                self.remaining = 0
        skip = min(self.remaining, n)
        self.remaining -= skip
        if skip >= n:
            return None
        return {
            "characters": [str(c) for c in chars[skip:n]],
            "character_start_times_seconds": [float(t) for t in starts[skip:n]],
            "character_end_times_seconds": [float(t) for t in ends[skip:n]],
        }


def merge_alignments(chunks: list[dict[str, list[Any]]]) -> dict[str, list[Any]] | None:
    chars: list[str] = []
    starts: list[float] = []
    ends: list[float] = []
    for c in chunks:
        if not c:
            continue
        chars.extend(c.get("characters") or [])
        starts.extend(c.get("character_start_times_seconds") or [])
        ends.extend(c.get("character_end_times_seconds") or [])
    if not chars:
        return None
    return {
        "characters": chars,
        "character_start_times_seconds": starts,
        "character_end_times_seconds": ends,
    }


def extract_leading_tag_length(tts_text: str) -> int:
    """Returns the length of any leading `[tag] ` prefix sent to ElevenLabs."""
    m = re.match(r"^(?:\[\s*[A-Za-z][^\[\]\r\n]*\]\s*)+", tts_text or "")
    return m.end() if m else 0


@dataclass
class ElevenLabsResult:
    ok: bool
    audio_chunks: Iterator[bytes] | None = None
    timed_chunks: Iterator[tuple[bytes, dict[str, Any] | None]] | None = None
    audio_bytes: bytes | None = None
    error: str = ""
    status_code: int = 0
    timestamps_unsupported: bool = False


def build_elevenlabs_request(
    *,
    api_key: str,
    voice_id: str,
    model_id: str,
    text: str,
    stability: float = ELEVENLABS_STABILITY_ROBUST,
    with_timestamps: bool = False,
) -> urllib.request.Request:
    safe_voice = urllib.parse.quote(voice_id.strip(), safe="")
    suffix = "stream/with-timestamps" if with_timestamps else "stream"
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{safe_voice}/{suffix}?output_format={ELEVENLABS_OUTPUT_FORMAT}"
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
            "Accept": "application/json" if with_timestamps else "audio/mpeg",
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


def fetch_elevenlabs_stream_with_timestamps(
    *,
    config: VoiceConfig,
    text: str,
    voice_id: str | None = None,
    stability: float = ELEVENLABS_STABILITY_ROBUST,
    timeout_sec: float = 25.0,
    opener: Callable[..., Any] | None = None,
) -> ElevenLabsResult:
    """
    Calls ElevenLabs `/stream/with-timestamps` (NDJSON chunks with `audio_base64` + `alignment`).
    - If rejected with 400/404/422/501 before generating audio, flags `timestamps_unsupported=True`
      so the caller can fall back to `/stream` once and remember for this session.
    - If HTTP 200 returns raw non-JSON audio bytes (e.g. a server/mock without JSON timestamps),
      streams those exact bytes as `audio_chunks` with `timestamps_unsupported=True` and ZERO double-call.
    """
    import base64

    req = build_elevenlabs_request(
        api_key=config.api_key,
        voice_id=voice_id or config.voice_id,
        model_id=config.model_id,
        text=text,
        stability=stability,
        with_timestamps=True,
    )
    open_fn = opener or urllib.request.urlopen
    try:
        resp = open_fn(req, timeout=timeout_sec)
    except urllib.error.HTTPError as exc:
        code = int(getattr(exc, "code", 0) or 0)
        if code in (400, 404, 422, 501):
            return ElevenLabsResult(
                ok=False,
                status_code=code,
                timestamps_unsupported=True,
                error=f"Timestamps endpoint unsupported (HTTP {code}).",
            )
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

    read_fn = getattr(resp, "read1", resp.read)
    try:
        first_raw = read_fn(16384)
    except Exception as exc:
        try:
            resp.close()
        except Exception:
            pass
        return ElevenLabsResult(
            ok=False,
            status_code=0,
            error=sanitize_voice_error(f"ElevenLabs failed: {exc}", config.api_key),
        )

    if not first_raw:
        try:
            resp.close()
        except Exception:
            pass
        return ElevenLabsResult(ok=False, status_code=0, timestamps_unsupported=True, error="Empty timestamps response.")

    # Detect raw MP3 / non-JSON response on 200: stream those exact bytes without calling ElevenLabs twice!
    trimmed_head = first_raw.lstrip()
    if not trimmed_head.startswith(b"{"):
        def _iter_raw_fallback() -> Iterator[bytes]:
            try:
                yield first_raw
                while True:
                    chunk = read_fn(16384)
                    if not chunk:
                        break
                    yield chunk
            finally:
                try:
                    resp.close()
                except Exception:
                    pass

        return ElevenLabsResult(
            ok=True,
            audio_chunks=_iter_raw_fallback(),
            status_code=200,
            timestamps_unsupported=True,
        )

    def _parse_json_obj(obj: Any) -> tuple[bytes, dict[str, Any] | None] | None:
        if not isinstance(obj, dict):
            return None
        b64 = obj.get("audio_base64")
        raw_audio = b""
        if isinstance(b64, str) and b64:
            try:
                raw_audio = base64.b64decode(b64)
            except Exception:
                raw_audio = b""
        align = obj.get("alignment") or obj.get("normalized_alignment")
        if not isinstance(align, dict):
            align = None
        if not raw_audio and align is None:
            return None
        return raw_audio, align

    def _iter_timed() -> Iterator[tuple[bytes, dict[str, Any] | None]]:
        buf = ""
        decoder = json.JSONDecoder()
        utf8_decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        try:
            pending: bytes | None = first_raw
            while True:
                if pending is not None:
                    chunk_bytes = pending
                    pending = None
                else:
                    chunk_bytes = read_fn(16384)
                if not chunk_bytes:
                    break
                buf += utf8_decoder.decode(chunk_bytes, final=False)
                while buf:
                    stripped = buf.lstrip()
                    if not stripped:
                        buf = ""
                        break
                    try:
                        obj, idx = decoder.raw_decode(stripped)
                    except json.JSONDecodeError:
                        # Incomplete JSON object — wait for next chunk
                        buf = stripped
                        break
                    buf = stripped[idx:]
                    parsed = _parse_json_obj(obj)
                    if parsed is not None:
                        yield parsed
            # Flush any buffered UTF-8 bytes and remaining complete object at EOF
            buf += utf8_decoder.decode(b"", final=True)
            rem = buf.strip()
            while rem:
                try:
                    obj, idx = decoder.raw_decode(rem)
                except json.JSONDecodeError:
                    break
                rem = rem[idx:].lstrip()
                parsed = _parse_json_obj(obj)
                if parsed is not None:
                    yield parsed
        finally:
            try:
                resp.close()
            except Exception:
                pass

    return ElevenLabsResult(ok=True, timed_chunks=_iter_timed(), status_code=200)
