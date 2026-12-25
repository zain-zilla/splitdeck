from pathlib import Path
import subprocess

from fastapi.testclient import TestClient

from app.db import Database
from app.main import create_app


def test_sound_list_only_includes_available_cues(tmp_path, monkeypatch):
    monkeypatch.setattr("app.main.STATIC_DIR", tmp_path)
    folder = tmp_path / "sounds"
    folder.mkdir()
    for name in ("sent.wav", "other.wav", "error.txt"):
        (folder / name).write_bytes(b"fake")
    client = TestClient(create_app(db=Database(tmp_path / "db"), runner=object()))
    assert client.get("/api/sounds").json() == ["sent"]


def test_first_click_uses_wav_without_missing_file_probes():
    subprocess.run(["node", "-e", """
const assert = require("node:assert/strict");
const calls = [], played = [], events = {};
global.window = {
  addEventListener: (k, fn) => events[k] = fn,
  async fetch(url) {
    calls.push(url);
    return {ok:true, json:async()=>["sent"], arrayBuffer:async()=>new ArrayBuffer(8)};
  },
  AudioContext: class {
    createGain() { return {gain:{setValueAtTime(){}}, connect(){}}; }
    async decodeAudioData() { return "custom"; }
    createBufferSource() { return {connect(){}, start(){played.push(this.buffer);}}; }
    createOscillator() { played.push("tone"); throw Error("stop synth"); }
  }
};
require("./static/sounds.js");
assert.deepEqual(calls, []);
events.click();
window.SplitDeckSounds.play("sent");
events.click();
setImmediate(() => {
  assert.deepEqual(played, ["custom"]);
  window.SplitDeckSounds.play("error");
  setImmediate(() => assert.deepEqual(calls, ["/api/sounds", "/static/sounds/sent.wav"]));
});
"""], cwd=Path(__file__).resolve().parents[1], check=True)


def test_speech_discards_ordinary_sounds_and_lowers_both_alerts():
    subprocess.run(["node", "-e", """
const assert = require("node:assert/strict");
const gains = [];
let click, finish;
global.window = {
  addEventListener: (name, fn) => { if (name === "click") click = fn; },
  async fetch() {
    return {ok:true, json:async()=>["sent","approve","error"], arrayBuffer:async()=>new ArrayBuffer(1)};
  },
  AudioContext: class {
    createGain() { return {gain:{setValueAtTime(v){gains.push(v);}}, connect(){}}; }
    decodeAudioData() { return new Promise(resolve => finish = resolve); }
    createBufferSource() { return {connect(){},start(){}}; }
  }
};
require("./static/sounds.js");
const sounds = window.SplitDeckSounds;
const tick = () => new Promise(resolve => setImmediate(resolve));
(async () => {
  click();
  sounds.play("sent");
  await tick();
  sounds.setDucked(true);
  assert.equal(sounds.play("all_done"), false);
  sounds.setDucked(false);
  finish("late sent");
  await tick();
  assert.deepEqual(gains, []);
  for (const alert of ["approve","error"]) {
    sounds.setDucked(true);
    sounds.play(alert);
    await tick();
    finish(alert);
    await tick();
  }
  assert.deepEqual(gains, [0.075, 0.075]);
})();
"""], cwd=Path(__file__).resolve().parents[1], check=True)
