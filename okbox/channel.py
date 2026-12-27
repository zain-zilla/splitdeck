"""Authenticated local socket. The page token has no role here."""
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import socket
import socketserver
import time

HOST, PORT = "127.0.0.1", 8770
install = hashlib.sha256(os.fsencode(Path(__file__).resolve())).hexdigest()[:16]
HOME = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "SplitDeck" / install
KEY = HOME / "window.key"


def signature(key, *parts):
    return hmac.digest(key, b"\0".join(parts), "sha256").hex().encode()


def line(stream, limit=1000000):
    data = stream.readline(limit + 1)
    if not data.endswith(b"\n") or len(data) > limit:
        raise ValueError("Incomplete OK box message")
    return data[:-1]


def call(payload, port=PORT, timeout=130):
    start = time.monotonic()
    key = KEY.read_bytes()
    if len(key) != 32:
        raise ValueError("Bad window key")
    nonce = secrets.token_hex(32).encode()
    body = json.dumps(payload).encode()
    with socket.create_connection((HOST, port), timeout=min(timeout, 2)) as sock, sock.makefile("rb") as stream:
        sock.sendall(b"BOX1 " + nonce + b"\n")
        proof = line(stream, 160)
        challenge = proof[:64]
        if not hmac.compare_digest(proof, challenge + signature(key, b"window", nonce, challenge)):
            raise ValueError("Unknown window")
        sock.settimeout(timeout)
        sock.sendall(signature(key, b"request", proof, body) + body + b"\n")
        reply = line(stream)
        if (time.monotonic() - start >= timeout or
                not hmac.compare_digest(reply[:64], signature(key, b"reply", proof, body, reply[64:]))):
            raise ValueError("Invalid or late reply")
        return json.loads(reply[64:])


class Handler(socketserver.StreamRequestHandler):
    timeout = 4

    def handle(self):
        try:
            hello = line(self.rfile, 512)
            if not hello.startswith(b"BOX1 ") or len(hello) != 69:
                self.wfile.write(b"HTTP/1.0 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                return
            key = self.server.key
            challenge = secrets.token_hex(32).encode()
            proof = challenge + signature(key, b"window", hello[5:], challenge)
            self.wfile.write(proof + b"\n")
            request = line(self.rfile)
            body = request[64:]
            if not hmac.compare_digest(request[:64], signature(key, b"request", proof, body)):
                return
            result = json.dumps(self.server.dispatch(json.loads(body))).encode()
            self.wfile.write(signature(key, b"reply", proof, body, result) + result + b"\n")
        except (ValueError, KeyError, TypeError, OSError, AttributeError):
            return


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def __init__(self, dispatch, port=PORT):
        super().__init__((HOST, port), Handler)
        self.dispatch = dispatch
        KEY.parent.mkdir(parents=True, exist_ok=True)
        self.key = secrets.token_bytes(32)
        with KEY.open("wb") as f:
            os.chmod(KEY, 0o600)
            f.write(self.key)
