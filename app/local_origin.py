"""Additional checks for the existing HTTP Host middleware."""
import re

from fastapi import Request


def allowed_request(request: Request) -> bool:
    hosts = request.headers.getlist("host")
    if len(hosts) != 1 or not re.fullmatch(r"[a-zA-Z0-9.]+(?::[0-9]{1,5})?", hosts[0]):
        return False
    if request.method not in {"POST", "PUT", "PATCH", "DELETE"}:
        return True
    if any(value.strip().lower() == "cross-site" for value in request.headers.getlist("sec-fetch-site")):
        return False
    origins = request.headers.getlist("origin")
    return not origins or origins == [f"{request.url.scheme}://{hosts[0]}"]
