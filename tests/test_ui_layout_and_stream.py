from __future__ import annotations

from pathlib import Path


def test_ui_wires_live_chat_stream_thinking_cards_and_lock_notice():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")

    assert "/chat/stream" in js
    assert "thinking_speaker" in js
    assert "agent_reply" in js
    assert "is thinking..." in js
    assert "409" in js
    assert "roundNotice" in html and "roundNotice" in js


def test_ui_includes_three_ai_usage_panel_and_refresh():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")

    assert "usagePanel" in html
    assert "btnRefreshUsage" in html
    assert "/api/usage" in js
    assert "not available" in js
    assert "as of " in js


def test_ui_layout_responsive_for_narrow_window_and_phone_width():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")
    sw = (root / "static" / "sw.js").read_text(encoding="utf-8")

    # Chat column must have min-width: 0 so it never overflows or gets crushed
    assert "minmax(0, 1fr)" in html
    assert "min-width: 0" in html
    # Exact C2 wide vs phone breakpoint: >= 900px wide AND >= 1.2 aspect AND >= 620px high
    assert "@media (min-width: 900px) and (min-aspect-ratio: 6/5) and (min-height: 620px)" in html
    assert "@media (max-width: 768px)" in html
    # Real shell + panel_frame border-image
    assert "/static/look/shell.webp" in html
    assert "/static/look/panel_frame.webp" in html
    assert "border-image:" in html
    # Local fonts only (never Google Fonts CDN!) + system-ui fallback + licenses kept next to fonts
    assert "fonts.googleapis.com" not in html
    assert "/static/look/unbounded.woff2" in html
    assert "/static/look/atkinson-next.woff2" in html
    assert "system-ui" in html
    assert (root / "static" / "look" / "unbounded-LICENSE.txt").is_file()
    assert (root / "static" / "look" / "atkinson-next-LICENSE.txt").is_file()
    # Controls & drawers
    assert "btnProjects" in html and "btnProjects" in js
    assert "drawerBackdrop" in html and "drawerBackdrop" in js
    assert "btnCloseMap" in html and "btnCloseProjects" in html
    assert "btnCalm" in html and "btnEnergy" in html and "btnSwapHost" in html
    # Service worker cache version bumped, still never caching /api/
    assert 'const CACHE_NAME = "splitdeck-shell-quiet-questions-v2"' in sw
    assert "/static/look/logo_top.webp" in sw
    assert "/api/" in sw


def test_ui_wires_v03_speed_streaming_stop_summarise_use_tools_and_timings():
    root = Path(__file__).resolve().parent.parent
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    js = (root / "static" / "app.js").read_text(encoding="utf-8")

    # Controls in HTML
    assert 'id="btnStop"' in html
    assert 'id="btnSummarise"' in html
    assert 'id="chkAutoSummary"' in html
    assert 'id="chkUseTools"' in html
    assert '<option value="gpt" selected>' in html

    # Streaming, Stop, Summarise, Warm, Timings, and Scroll rule in JS
    assert "agent_delta" in js
    assert "agent_stopped" in js
    assert "/stop" in js
    assert 'runRound("summarise"' in js
    assert "/warm" in js
    assert "use_tools" in js
    assert "auto_summary" in js
    assert "first word" in js
    assert "Stopped" in js


def test_safe_markdown_formatter_bold_lists_code_streaming_and_xss():
    import shutil
    import subprocess
    import pytest

    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required to unit-test static/format.js")

    root = Path(__file__).resolve().parent.parent
    fmt_path = root / "static" / "format.js"
    assert fmt_path.is_file(), "static/format.js must exist"
    src = fmt_path.read_text(encoding="utf-8")
    assert "innerHTML" not in src
    assert "insertAdjacentHTML" not in src

    js_test = f"""
    const fmt = require({str(fmt_path)!r});
    class FakeNode {{
      constructor(tag, text = null) {{
        this.tagName = tag;
        this.textContent = text;
        this.className = "";
        this.children = [];
      }}
      appendChild(c) {{
        if (c.tagName === "#fragment") {{
          for (const ch of c.children) this.children.push(ch);
        }} else {{
          this.children.push(c);
        }}
        return c;
      }}
      replaceChildren(...nodes) {{
        this.children = [];
        for (const n of nodes) this.appendChild(n);
      }}
    }}
    const doc = {{
      createElement: (t) => new FakeNode(t.toUpperCase()),
      createTextNode: (s) => new FakeNode("#text", String(s)),
      createDocumentFragment: () => new FakeNode("#fragment"),
    }};
    function walk(node, out = []) {{
      out.push(node.tagName === "#text" ? ["TEXT", node.textContent] : [node.tagName, node.children.map(c => walk(c))]);
      return out.length === 1 ? out[0] : out;
    }}
    function allTags(node, set = new Set()) {{
      if (node.tagName !== "#text") set.add(node.tagName);
      for (const c of node.children) allTags(c, set);
      return set;
    }}
    function allText(node) {{
      if (node.tagName === "#text") return node.textContent;
      return node.children.map(allText).join("");
    }}

    // 1. Bold, inline code, bullet list, numbered list, fenced code block
    const box1 = doc.createElement("div");
    const sample = [
      "Here is **bold** and `inline()` text.",
      "",
      "- first item",
      "- **second** item",
      "",
      "1. step one",
      "2. step two",
      "",
      "```js",
      "const x = 1 < 2;",
      "```",
    ].join("\\n");
    fmt.renderFormattedText(box1, sample, {{ doc }});
    const tags1 = allTags(box1);
    if (!tags1.has("STRONG")) throw Error("missing STRONG");
    if (!tags1.has("CODE")) throw Error("missing CODE");
    if (!tags1.has("UL") || !tags1.has("OL") || !tags1.has("LI")) throw Error("missing lists");
    if (!tags1.has("PRE")) throw Error("missing PRE code block");
    if (allText(box1).includes("**bold**")) throw Error("raw stars remained");

    // 2. XSS payloads (<script> and <img onerror>) MUST remain literal text nodes, NEVER elements!
    const box2 = doc.createElement("div");
    const xss = "Hello <script>window.__xss=1</script> and <img src=x onerror=alert(1)> **<img src=y onerror=2>**";
    fmt.renderFormattedText(box2, xss, {{ doc }});
    const tags2 = allTags(box2);
    if (tags2.has("SCRIPT") || tags2.has("IMG")) throw Error("XSS element created!");
    if (!allText(box2).includes("<script>window.__xss=1</script>")) throw Error("script text lost");
    if (!allText(box2).includes("<img src=x onerror=alert(1)>")) throw Error("img text lost");

    // 3. Half-finished streaming markers must not throw or corrupt DOM
    const box3 = doc.createElement("div");
    fmt.renderFormattedText(box3, "Working on **unclosed bold and ```py\\nprint(1)", {{ doc, streaming: true }});
    if (!allText(box3).includes("Working on")) throw Error("streaming text lost");

    console.log("OK");
    """
    res = subprocess.run([node, "-e", js_test], capture_output=True, text=True, check=True)
    assert res.stdout.strip() == "OK"


def test_part_d_sound_module_sw_cache_bump_and_readme_docs() -> None:
    root = Path(__file__).resolve().parent.parent
    sw_text = (root / "static" / "sw.js").read_text(encoding="utf-8")
    assert "splitdeck-shell-quiet-questions-v2" in sw_text
    html = (root / "static" / "index.html").read_text(encoding="utf-8")
    assert html.index("/static/voice-fx.js") < html.index("/static/host-voice.js") < html.index("/static/app.js")
    assert 'url.pathname.startsWith("/api/")' in sw_text

    sounds_js = (root / "static" / "sounds.js").read_text(encoding="utf-8")
    for fname in ("sent.wav", "reply_claude.wav", "reply_gemini.wav", "reply_gpt.wav", "all_done.wav", "approve.wav", "error.wav"):
        assert fname in sounds_js

    readme = (root / "README.md").read_text(encoding="utf-8")
    for fname in ("sent.wav", "reply_claude.wav", "reply_gemini.wav", "reply_gpt.wav", "all_done.wav", "approve.wav", "error.wav"):
        assert fname in readme

