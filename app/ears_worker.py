"""The ears of live mode. Runs as its own program, in the Python that has faster-whisper.

SplitDeck sends:  one JSON line {"bytes": N, "words": "..."} and then N bytes of sound
It answers:       one JSON line {"status": "ok", "text": "...", "ms": 341}
The sound stays in memory. Nothing is written to the disk and no words go into a log.
"""
import io
import json
import os
import sys
import time
from pathlib import Path

GPU_MODEL, CPU_MODEL = "large-v3-turbo", "small.en"


def find_cuda_files():
    """The graphics card needs cublas64_12.dll. Ollama often brings it already."""
    if os.name != "nt":
        return
    places = [Path(sys.prefix) / "Lib/site-packages/nvidia",
              Path(os.environ.get("LOCALAPPDATA", "")) / "Programs/Ollama/lib/ollama"]
    for place in places:
        for dll in place.glob("**/cublas64_12.dll") if place.is_dir() else ():
            os.add_dll_directory(str(dll.parent))
            os.environ["PATH"] = str(dll.parent) + os.pathsep + os.environ["PATH"]
            return


def load(folder):
    import ctranslate2
    from faster_whisper import WhisperModel
    find_cuda_files()
    gpu = ctranslate2.get_cuda_device_count() > 0
    return WhisperModel(GPU_MODEL if gpu else CPU_MODEL, device="cuda" if gpu else "cpu",
                        compute_type="int8_float16" if gpu else "int8",
                        download_root=str(folder), local_files_only=True)


def read_sound(data):
    """Any recording -> 16,000 numbers per second. Newer versions of av break faster-whisper's own reader."""
    import av
    import numpy
    maker = av.AudioResampler(format="s16", layout="mono", rate=16000)
    parts = []
    with av.open(io.BytesIO(data)) as file:
        for frame in file.decode(audio=0):
            parts += [f.to_ndarray().reshape(-1) for f in maker.resample(frame)]
    parts += [f.to_ndarray().reshape(-1) for f in maker.resample(None)]
    return numpy.concatenate(parts).astype("float32") / 32768


def listen(model, data, words):
    start = time.perf_counter()
    sound = read_sound(data)
    # In silence the model makes up sentences like "Thank you." So look at the loudness first.
    if len(sound) < 16000 * .3:
        return {"status": "nothing"}
    peak = float(abs(sound).max())
    if peak < .003:
        return {"status": "silent"}
    if peak < .3:
        sound = sound * (.3 / peak)     # a quiet microphone
    parts, _ = model.transcribe(sound, language="en", beam_size=5, hotwords=words or None,
                                condition_on_previous_text=False)
    text = " ".join(p.text.strip() for p in parts if not (p.no_speech_prob > .6 and p.avg_logprob < -.8)).strip()
    if not any(c.isalnum() for c in text):
        return {"status": "nothing"}
    return {"status": "ok", "text": text, "ms": round((time.perf_counter() - start) * 1000)}


def problem(exc):
    text = f"{type(exc).__name__} {exc}".lower()
    if "memory" in text or "alloc" in text:
        return "full"
    if isinstance(exc, ImportError) or "localentrynotfound" in text or "snapshot" in text or "no such file" in text:
        return "not_set_up"
    return "failed"


def main(folder):
    # Libraries like to print. Their words must not get mixed up with our answers.
    out = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
    os.dup2(2, 1)
    inp = sys.stdin.buffer

    def say(answer):
        out.write(json.dumps(answer) + "\n")
        out.flush()

    try:
        model = load(folder)
        import numpy
        list(model.transcribe(numpy.zeros(16000, dtype="float32"), language="en")[0])   # the first run is slow
    except Exception as exc:
        say({"status": problem(exc)})
        return
    say({"status": "ready"})
    while line := inp.readline():       # SplitDeck is gone: the line ends, and so does this program
        ask = json.loads(line)
        data = inp.read(ask["bytes"])
        try:
            say(listen(model, data, ask.get("words", "")))
        except Exception as exc:
            say({"status": problem(exc)})


if __name__ == "__main__":
    main(Path(sys.argv[1]))
