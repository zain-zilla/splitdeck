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


def test_review_names_deleted_files_for_checkers(tmp_path: Path):
    proj = tmp_path / "proj_del"
    proj.mkdir()
    (proj / "keep.py").write_text("print('keep')\n", encoding="utf-8")
    (proj / "legacy_auth.py").write_text("print('old')\n", encoding="utf-8")

    def do_build(root: Path) -> None:
        (root / "legacy_auth.py").unlink()
        (root / "new_auth.py").write_text("print('new')\n", encoding="utf-8")

    adapters = {
        "claude": BuildTestAdapter("claude"),
        "gemini": BuildTestAdapter("gemini", build_fn=do_build),
        "gpt": BuildTestAdapter("gpt"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=Database(tmp_path / "del.db"), runner=runner, gpt_mode="codex"))

    pid = client.post("/api/projects", json={"name": "Delete Test", "folder": str(proj), "brief": "Replace auth"}).json()["id"]
    ap_id = client.post(f"/api/projects/{pid}/plan").json()["state"]["approvals"][0]["id"]
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200

    chk_prompt = adapters["claude"].calls[-1]["prompt"]
    assert "DELETED FILES" in chk_prompt
    assert "legacy_auth.py" in chk_prompt
    assert "new_auth.py" in chk_prompt


def test_env_and_key_files_changed_named_without_contents_and_close_gate(tmp_path: Path):
    proj = tmp_path / "proj_env"
    proj.mkdir()
    secret_payload = "SUPER_HIDDEN_VALUE_XYZ_999"

    def do_build(root: Path) -> None:
        (root / "app.py").write_text("ok = True\n", encoding="utf-8")
        (root / ".env").write_text(f"MY_PASS={secret_payload}\n", encoding="utf-8")
        (root / "signing.key").write_text(f"KEY={secret_payload}\n", encoding="utf-8")

    adapters = {
        "claude": BuildTestAdapter("claude"),
        "gemini": BuildTestAdapter("gemini", build_fn=do_build),
        "gpt": BuildTestAdapter("gpt"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=Database(tmp_path / "env_gate.db"), runner=runner, gpt_mode="codex"))

    r_create = client.post("/api/projects", json={"name": "Env Touch", "folder": str(proj), "brief": "Build app"})
    assert r_create.status_code == 200
    pid = r_create.json()["id"]
    ap_id = client.post(f"/api/projects/{pid}/plan").json()["state"]["approvals"][0]["id"]
    r_app = client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")
    assert r_app.status_code == 200
    gate = r_app.json()["gate"]

    chk_prompt = adapters["claude"].calls[-1]["prompt"]
    # Secrets files MUST be named, their contents MUST NEVER appear, and the gate MUST stay closed!
    assert ".env" in chk_prompt
    assert "signing.key" in chk_prompt
    assert secret_payload not in chk_prompt
    assert gate["passed"] is False
    assert gate["verdict"] == "NOT SAFE"
    assert ".env" in gate["summary"]
    assert "signing.key" in gate["summary"]


def test_fix_review_sends_full_text_of_everything_changed_since_approve(tmp_path: Path):
    proj = tmp_path / "proj_cumul"
    proj.mkdir()
    # Pre-existing files so unchanged budget is busy
    for i in range(14):
        (proj / f"pre_{i:02d}.txt").write_text(f"pre {i}\n", encoding="utf-8")

    big_file_b_tail = "// FILE_B_TAIL_SENTINEL_FROM_BUILD"
    big_file_b = ("// file b content\n" * 260) + big_file_b_tail  # > 4,600 chars (> 3,500 unchanged limit!)

    class BuildAndFixAdapter:
        name = "gemini"
        is_fake = False

        def send(self, prompt, role, mode, *, model="", work_dir="", session_id="", extra_dirs=None, timeout_sec=300):
            root = Path(work_dir)
            if role == "build":
                # Build creates BOTH file_a.py and big file_b.cs, and deletes pre_00.txt
                (root / "file_a.py").write_text("a = 1  # buggy\n", encoding="utf-8")
                (root / "file_b.cs").write_text(big_file_b, encoding="utf-8")
                (root / "pre_00.txt").unlink()
                return AdapterResult(ok=True, text="Built file_a.py and file_b.cs, deleted pre_00.txt", model=model)
            if role == "fix":
                # Fix ONLY touches file_a.py (does NOT touch file_b.cs!)
                (root / "file_a.py").write_text("a = 2  # fixed\n", encoding="utf-8")
                return AdapterResult(ok=True, text="Fixed file_a.py only", model=model)
            return AdapterResult(ok=True, text="ok", model=model)

    adapters = {
        "claude": BuildTestAdapter("claude"),
        "gemini": BuildAndFixAdapter(),
        "gpt": BuildTestAdapter("gpt"),
    }
    runner = CliAgentRunner(registry=AdapterRegistry(adapters=adapters, gpt_mode="codex"))
    client = TestClient(create_app(db=Database(tmp_path / "cumul.db"), runner=runner, gpt_mode="codex"))

    pid = client.post("/api/projects", json={"name": "Cumulative F", "folder": str(proj), "brief": "Build & fix"}).json()["id"]
    ap_id = client.post(f"/api/projects/{pid}/plan").json()["state"]["approvals"][0]["id"]
    client.post(f"/api/projects/{pid}/approve/{ap_id}?decision=approved")

    # Now press F (fix) — fix ONLY modifies file_a.py, NOT file_b.cs
    r_fix = client.post(f"/api/projects/{pid}/fix")
    assert r_fix.status_code == 200

    # After F, checkers MUST STILL receive FULL text of file_b.cs (changed since Approve!) AND deleted pre_00.txt!
    fix_chk_prompt = adapters["claude"].calls[-1]["prompt"]
    assert "file_a.py" in fix_chk_prompt
    assert "a = 2  # fixed" in fix_chk_prompt
    assert "file_b.cs" in fix_chk_prompt
    assert big_file_b_tail in fix_chk_prompt
    assert "DELETED FILES" in fix_chk_prompt
    assert "pre_00.txt" in fix_chk_prompt
