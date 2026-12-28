"""Dedicated loopback app. Nothing here imports the production application."""
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from starlette.middleware.trustedhost import TrustedHostMiddleware

from .story import Story

HERE = Path(__file__).resolve().parent
STATIC = HERE.parent / "static"


@asynccontextmanager
async def lifespan(app):
    app.state.story = Story()
    try:
        yield
    finally:
        app.state.story.close()


app = FastAPI(lifespan=lifespan, openapi_url=None, docs_url=None, redoc_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])


@app.middleware("http")
async def offline(request: Request, call_next):
    response = await call_next(request)
    response.headers["Content-Security-Policy"] = (
        "default-src 'none'; script-src 'self'; connect-src 'self'; img-src 'self'; "
        "style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'; "
        "base-uri 'none'; form-action 'none'"
    )
    response.headers["Permissions-Policy"] = "microphone=(), camera=(), geolocation=()"
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/")
def home():
    return FileResponse(HERE / "index.html")


@app.get("/story")
def state():
    return app.state.story.state()


@app.post("/story/{action}")
def advance(action: str, request: Request):
    # Custom header and no CORS. Old clicks cannot advance a restarted story.
    try:
        result = app.state.story.advance(action, request.headers.get("X-Story"))
    except (ValueError, OSError):
        raise HTTPException(409, "The sample changed. Choose Start again.") from None
    if result is None:
        raise HTTPException(409, "The story moved on. Refresh this page.")
    return result


@app.get("/static/{name}")
def asset(name: str):
    if name in ("demo.js", "demo.css"):
        return FileResponse(HERE / name)
    if name in ("comic.css", "violet.css", "robots.js", "host-face.js", "read-along.js", "favicon-32.png"):
        return FileResponse(STATIC / name)
    raise HTTPException(404)


app.mount("/static/look", StaticFiles(directory=STATIC / "look"))
