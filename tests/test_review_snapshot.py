from __future__ import annotations

from pathlib import Path
from fastapi.testclient import TestClient

from app.adapters import AdapterRegistry, AdapterResult
from app.db import Database
from app.main import create_app
from app.runners import CliAgentRunner, read_project_snapshot


class BuildTestAdapter:
    def __init__(self, name: str, build_fn=None) -> None:
        self.name = name
        self.build_fn = build_fn
        self.is_fake = False
        self.calls: list[dict] = []

    def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
        self.calls.append({"role": role, "prompt": prompt})
        if role == "plan":
            return AdapterResult(ok=True, text="Plan ready", model=model or self.name)
        if role == "review_plan":
            return AdapterResult(ok=True, text="Plan ok\nSCORE: 8/10\nREADY TO APPROVE", model=model or self.name)
        if role == "build" and self.build_fn:
            self.build_fn(Path(work_dir))
            return AdapterResult(ok=True, text="Build complete.", model=model or self.name)
        if role == "review_build":
            return AdapterResult(ok=True, text="REASONS: none\nSCORE: 9/10\nSAFE TO MERGE", model=model or self.name)
        return AdapterResult(ok=True, text="ok", model=model or self.name)


def test_snapshot_includes_all_changed_files_full_content_including_cs_tsx_and_lists_unshown(tmp_path: Path):
    proj = tmp_path / "proj"
    proj.mkdir()

    # Pre-existing unchanged files (create 15 unchanged files so some aren't shown in full)
    for i in range(15):
        (proj / f"unchanged_{i:02d}.txt").write_text(f"unchanged file {i}\n", encoding="utf-8")

    # Build creates 14 changed files including .cs and .tsx files > 3,500 chars!
    big_cs_tail = "// END_OF_CS_FILE_SENTINEL"
    big_cs = ("// line of C# code\n" * 250) + big_cs_tail  # > 4,500 chars
    big_tsx_tail = "// END_OF_TSX_FILE_SENTINEL"
    big_tsx = ("export const x = 1;\n" * 220) + big_tsx_tail  # > 4,400 chars

    def do_build(root: Path) -> None:
        (root / "PlayerController.cs").write_text(big_cs, encoding="utf-8")
        (root / "Dashboard.tsx").write_text(big_tsx, encoding="utf-8")
        for i in range(12):
            (root / f"mod_{i:02d}.py").write_text(f"VAL_{i} = {i}\n", encoding="utf-8")

    adapters = {
        "claude": BuildTestAdapter("claude"),
        "gemini": BuildTestAdapter("gemini", build_fn=do_build),
        "gpt": BuildTestAdapter("gpt"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=Database(tmp_path / "snap.db"), runner=runner, gpt_mode="codex"))

    pid = client.post("/api/projects", json={"name": "Unity + React", "folder": str(proj), "brief": "Build files"}).json()["id"]
    ap_id = client.post(f"/api/projects/{pid}/plan").json()["state"]["approvals"][0]["id"]
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200
    gate = r_app.json()["gate"]
    assert gate["passed"] is True

    # Verify checkers saw FULL content of .cs, .tsx, and all 12 .py changed files (14 changed files total)
    chk_prompt = adapters["claude"].calls[-1]["prompt"]
    assert "PlayerController.cs" in chk_prompt
    assert big_cs_tail in chk_prompt
    assert "Dashboard.tsx" in chk_prompt
    assert big_tsx_tail in chk_prompt
    assert "mod_11.py" in chk_prompt
    assert "VAL_11 = 11" in chk_prompt
    # Any unchanged files not shown in full MUST be explicitly listed
    assert "FILES NOT SHOWN" in chk_prompt
    assert "unchanged_14.txt" in chk_prompt


def test_cut_or_omitted_changed_file_closes_gate_with_review_incomplete(tmp_path: Path):
    proj = tmp_path / "proj_cut"
    proj.mkdir()

    def do_build(root: Path) -> None:
        # Write a binary file and a huge text file that exceeds a tight safety cap
        (root / "huge.cs").write_text("A" * 5000, encoding="utf-8")
        (root / "asset.bin").write_bytes(b"\x00\x01\x02\xffbinarydata")

    adapters = {
        "claude": BuildTestAdapter("claude"),
        "gemini": BuildTestAdapter("gemini", build_fn=do_build),
        "gpt": BuildTestAdapter("gpt"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    # Even though BOTH checkers reply SAFE TO MERGE, a cut/omitted changed file MUST keep the gate CLOSED!
    client = TestClient(
        create_app(
            db=Database(tmp_path / "cut.db"),
            runner=runner,
            gpt_mode="codex",
            max_changed_file_chars=1000,
        )
    )

    pid = client.post("/api/projects", json={"name": "Cut Review", "folder": str(proj), "brief": "Build huge"}).json()["id"]
    ap_id = client.post(f"/api/projects/{pid}/plan").json()["state"]["approvals"][0]["id"]
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200
    gate = r_app.json()["gate"]

    assert gate["passed"] is False
    assert gate["verdict"] == "NOT SAFE"
    assert "review incomplete" in gate["summary"].lower()


def test_read_project_snapshot_supports_cs_and_tsx(tmp_path: Path):
    (tmp_path / "Script.cs").write_text("public class Foo {}", encoding="utf-8")
    (tmp_path / "App.tsx").write_text("export default function App() { return <div />; }", encoding="utf-8")
    snap = read_project_snapshot(str(tmp_path))
    assert "Script.cs" in snap
    assert "public class Foo {}" in snap
    assert "App.tsx" in snap
    assert "export default function App()" in snap
