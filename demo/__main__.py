"""Run with python -m demo. Never open a browser on someone else's port."""
import asyncio
import os
import socket
import sys

import uvicorn

from .server import app

PORTS = range(8766, 8776)   # the next free one, if another program has the first


def free_port(sock):
    for port in PORTS:
        try:
            sock.bind(("127.0.0.1", port))
            return port
        except OSError:
            continue
    raise SystemExit(f"Ports {PORTS[0]} to {PORTS[-1]} are all in use. Close another program and try again.")


async def run():
    with socket.socket() as sock:
        port = free_port(sock)
        url = f"http://127.0.0.1:{port}"
        server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, access_log=False))
        task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started and not task.done():
            await asyncio.sleep(.05)
        if server.started:
            print(f"SplitDeck demo is at {url}  |  Press Ctrl+C to stop.", flush=True)
            if sys.platform == "win32" and "--no-browser" not in sys.argv:
                try:
                    os.startfile(url)
                except OSError:
                    print("Open the local address above in your browser.")
        await task


if __name__ == "__main__":
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        pass
