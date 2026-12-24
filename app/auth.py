"""Staff sign-in.

Guests never sign in. Staff enter one shared password (the STAFF_PASSWORD
environment variable) and get back a signed, HttpOnly session cookie. The
`require_staff` dependency then guards every staff-only route.

The cookie holds only an expiry time and a signature, so nothing is stored
server-side and it survives restarts as long as SESSION_SECRET stays the same.
The signing key mixes in the password, so changing STAFF_PASSWORD signs
everyone out.

No extra packages: just hmac + hashlib from the standard library.
"""
import hashlib
import hmac
import os
import secrets
import time

from fastapi import HTTPException, Request, Response

COOKIE_NAME = "chowly_staff"
SESSION_SECONDS = 12 * 60 * 60  # one long shift

# Used when SESSION_SECRET isn't set (local development). It's random per
# process, so staff are signed out whenever the server restarts.
_FALLBACK_SECRET = secrets.token_hex(32)


def staff_password() -> str:
    return os.environ.get("STAFF_PASSWORD", "")


def is_configured() -> bool:
    return bool(staff_password())


def _signing_key() -> bytes:
    secret = os.environ.get("SESSION_SECRET") or _FALLBACK_SECRET
    return hmac.new(secret.encode(), staff_password().encode(), hashlib.sha256).digest()


def _sign(expires: int) -> str:
    return hmac.new(_signing_key(), f"staff:{expires}".encode(), hashlib.sha256).hexdigest()


def check_password(candidate: str) -> bool:
    expected = staff_password()
    # With no password configured nobody gets in: fail closed.
    if not expected:
        return False
    return hmac.compare_digest(candidate.encode(), expected.encode())


def issue_token(now: float | None = None) -> str:
    expires = int((now if now is not None else time.time()) + SESSION_SECONDS)
    return f"{expires}.{_sign(expires)}"


def token_is_valid(token: str | None, now: float | None = None) -> bool:
    if not token or not is_configured():
        return False
    expires_text, _, signature = token.partition(".")
    try:
        expires = int(expires_text)
    except ValueError:
        return False
    if expires < (now if now is not None else time.time()):
        return False
    # Compare bytes: compare_digest refuses non-ASCII str, and a cookie can carry any byte.
    return hmac.compare_digest(signature.encode(), _sign(expires).encode())


def is_staff(request: Request) -> bool:
    return token_is_valid(request.cookies.get(COOKIE_NAME))


def require_staff(request: Request) -> None:
    """FastAPI dependency for staff-only routes."""
    if not is_staff(request):
        raise HTTPException(401, "Staff sign-in required")


def _is_https(request: Request) -> bool:
    # Render terminates TLS at its proxy and forwards plain HTTP, so trust
    # the forwarded scheme as well as the direct one.
    forwarded = request.headers.get("x-forwarded-proto", "").split(",")[0].strip()
    return request.url.scheme == "https" or forwarded == "https"


def set_session_cookie(response: Response, request: Request) -> None:
    response.set_cookie(
        COOKIE_NAME,
        issue_token(),
        max_age=SESSION_SECONDS,
        httponly=True,
        samesite="lax",
        secure=_is_https(request),
        path="/",
    )


def clear_session_cookie(response: Response) -> None:
    response.delete_cookie(COOKIE_NAME, path="/")
