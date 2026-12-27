"""A pretend helper with the real way of talking. The sound decides what happens."""
import json
import os
import sys
import time

mode = sys.argv[1] if len(sys.argv) > 1 else "ok"
say = lambda **answer: print(json.dumps(answer), flush=True)
if mode == "crash_at_start":
    sys.exit(3)
if mode == "full":
    say(status="full")
    sys.exit(0)
if mode == "slow":
    time.sleep(.6)
if mode == "never":
    time.sleep(60)
print("a library prints something", flush=True)
say(status="ready")
while line := sys.stdin.buffer.readline():
    ask = json.loads(line)
    sound = sys.stdin.buffer.read(ask["bytes"])
    if sound == b"crash":
        os._exit(5)
    if sound == b"hang":
        time.sleep(60)
    if sound in (b"nothing", b"silent"):
        say(status=sound.decode())
    elif sound == b"env":
        say(status="ok", text=" ".join(k for k in os.environ if "KEY" in k.upper()), ms=1)
    elif sound == b"words":
        say(status="ok", text=ask["words"], ms=1)
    else:
        text = sound.decode("utf-8", "ignore") if sound[:5] == b"text:" else "What is a looper?"
        say(status="ok", text=text.removeprefix("text:"), ms=5)
