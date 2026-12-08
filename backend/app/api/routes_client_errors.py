"""Crashes on hunters' phones, reported by the app itself.

A blank screen in a valley leaves no trace anywhere: the hunter kills the app,
opens it again and maybe mentions it a week later. The app now posts what broke
(the error, where it was, which build) here. Every report goes to the server log;
reports from a signed-in phone are also kept, the newest few hundred, so an admin
can read the last few in Settings without opening a log file.

Anyone can post, signed in or not (the login screen can break too), so it is
rate-limited per person and, for everyone not signed in, all together. A phone
stuck in a crash loop costs a handful of rows, not a full disk.

Only faults in the app are worth an owner's attention. The phone leaves out what is
not one (src/crash.ts), and so does this end, for builds older than that: no
signal, a request that timed out or was called off, the browser's own notices,
extensions' scripts. The same fault again from the same phone within the hour is
not kept twice, reports older than KEEP_DAYS are let go, and Settings reads them
grouped: one line per fault, with how often and on how many phones (`groups`),
cleared there once dealt with.
"""
from __future__ import annotations

import hashlib
import re
import threading
import time
from collections import deque
from datetime import UTC, datetime, timedelta
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ValidationError, field_validator
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api.deps import get_current_admin, user_from_token
from app.core.db import get_db
from app.core.logging import get_logger
from app.i18n import t
from app.models import ClientError, User
from app.people import name_for

router = APIRouter(tags=["client-errors"])
log = get_logger(__name__)

KINDS = {"error", "rejection", "render", "chunk"}
KEEP = 200  # rows kept; older ones go as new ones arrive
WINDOW_S = 600
PER_PERSON = 10  # reports per person per window
ANONYMOUS = 20  # reports per window from everyone not signed in, together
MAX_BODY = 16_000  # bytes; a report is a message and a stack, never more
# A report that waited on the phone for signal says when it happened. A phone
# whose clock is far out is not believed: the report keeps its arrival time.
OLDEST_CLAIM = timedelta(days=30)
CLOCK_SLACK = timedelta(minutes=10)
# Reports are let go after this long: what broke a month ago and never again is history.
KEEP_DAYS = 30
# The same fault from the same phone within this long is the same report.
SAME_WITHIN = timedelta(hours=1)

# Not faults in the app (src/crash.ts leaves these out too, by the same rules; older
# builds did not): no answer from the network in each browser's words, a request the
# app called off, the browser's own notices. Safari's "The operation couldn't be
# completed" is no signal only with its network error domains: with any other
# (IndexedDB, a Blob) it is a fault.
_NOISE = re.compile(
    r"^(TypeError: )?(Failed to fetch|Load failed|NetworkError when attempting to fetch"
    r" resource\.?|Network request failed|The network connection was lost\.?"
    r"|The Internet connection appears to be offline\.?|The request timed out\.?"
    r"|cancelled\.?$|The operation couldn.t be completed.*\b(NSURLErrorDomain"
    r"|kCFErrorDomainCFNetwork)\b)"
    r"|AbortError|The (operation|user|request) (was )?abort|signal is aborted"
    r"|ResizeObserver loop|^Script error\.?$|^You were signed out",
    re.IGNORECASE,
)
_CHUNK = re.compile(
    r"dynamically imported module|Importing a module script failed|Unable to preload CSS"
    r"|error loading dynamically imported|Expected a JavaScript", re.I)
# A line of a stack that is a frame: Chrome's "    at fn (url:1:2)", Firefox's and
# Safari's "fn@url:1:2" (Safari's "global code@url:1:2" too, and "[native code]").
_FRAME = re.compile(r"^\s*at\s|@(\S+:\d+(:\d+)?|\[native code\])\s*$")
_WHERE = re.compile(
    r"((?:\b[a-z][\w+.-]*-extension|\bwebkit-masked-url|\bhttps?|\bblob|\bfile)://[^\s)]*"
    r"|<anonymous>)", re.I)
_EXTENSION = re.compile(r"^((chrome|moz|safari(-web)?)-extension|webkit-masked-url):", re.I)


def not_the_apps(stack: str | None, host: str | None) -> bool:
    """Whether a stack says the fault is not the app's: the frame that threw (the
    first) is an extension's, or no frame at all is from the app's own host (another
    site's script, an extension's eval: "at <anonymous>"). A crash of the app's that
    merely passes through an extension wrapping fetch (an ad blocker) is the app's.
    No frame that says where it ran, or no host to compare with: kept."""
    frames = [line for line in (stack or "").splitlines() if _FRAME.search(line)]
    if not frames:
        return False
    where = [(m.group(1) if (m := _WHERE.search(line)) else "") for line in frames]
    if _EXTENSION.match(where[0]):
        return True
    if not host or not any(where):
        return False  # nothing says where it ran ("at Map"): kept
    return not any(urlsplit(url).netloc.lower() == host.lower() for url in where if url)


def is_noise(message: str, stack: str | None, host: str | None = None) -> bool:
    """Whether a report is a condition of the day (no signal, a timeout) or someone
    else's script, and not a fault in the app. `host` is the app's own (host:port),
    as the phone that sent the report saw it."""
    if _NOISE.search(message or "") and not _CHUNK.search(message or ""):
        return True
    return not_the_apps(stack, host)


def _app_host(request: Request) -> str | None:
    """The app's host as the phone saw it: the Origin it posted from (a proxy in front
    may change the Host it passes on), else the Host asked for."""
    origin = request.headers.get("origin")
    if origin and origin != "null":
        return urlsplit(origin).netloc or None
    return request.headers.get("x-forwarded-host") or request.headers.get("host")


def fault_key(kind: str, message: str) -> str:
    """One fault, whatever numbers are in its message (an id, a size, a line): what
    Settings groups by and clears by."""
    kind = "error" if kind == "rejection" else kind
    words = re.sub(r"[0-9a-f]{8,}|\d+", "#", message or "", flags=re.I)
    return hashlib.sha1(f"{kind}|{words}".encode()).hexdigest()[:16]

_hits: dict[str, deque[float]] = {}
_lock = threading.Lock()


def _allow(key: str, limit: int, now: float | None = None) -> bool:
    """Sliding window: at most `limit` reports per WINDOW_S for this key."""
    now = time.monotonic() if now is None else now
    with _lock:
        q = _hits.setdefault(key, deque())
        while q and now - q[0] > WINDOW_S:
            q.popleft()
        if len(q) >= limit:
            return False
        q.append(now)
        return True


def _reset_limits() -> None:
    """For tests: forget every window."""
    with _lock:
        _hits.clear()


def _cut(n: int):
    def clean(v):
        if v is None:
            return None
        return str(v)[:n]
    return clean


class ClientErrorIn(BaseModel):
    """What the phone sends. Long fields are cut to fit rather than refused: a report
    turned away for being too long is a crash nobody hears about."""

    kind: str = "error"
    message: str
    stack: str | None = None
    route: str | None = None
    build: str | None = None
    # When it happened, by the phone's clock. Anything unreadable is dropped, not refused.
    at: datetime | None = None

    _message = field_validator("message", mode="before")(_cut(500))
    _stack = field_validator("stack", mode="before")(_cut(4000))
    _route = field_validator("route", mode="before")(_cut(200))
    _build = field_validator("build", mode="before")(_cut(64))

    @field_validator("kind", mode="before")
    @classmethod
    def _kind(cls, v):
        return v if v in KINDS else "error"

    @field_validator("at", mode="before")
    @classmethod
    def _at(cls, v):
        if not isinstance(v, str):
            return None
        try:
            t = datetime.fromisoformat(v)
        except ValueError:
            return None
        return t if t.tzinfo else None


async def _report_body(request: Request) -> ClientErrorIn:
    """The report, read with a cap before anything is parsed.

    Declared as a body parameter, FastAPI would read and parse the whole body before
    the handler could look at its size, and a chunked upload has no length to look
    at. This endpoint is open to anyone, so the stream is cut off at MAX_BODY.
    """
    declared = request.headers.get("content-length") or ""
    if declared.isdigit() and int(declared) > MAX_BODY:
        raise HTTPException(413, t("crash.too_large"))
    raw = bytearray()
    async for chunk in request.stream():
        raw += chunk
        if len(raw) > MAX_BODY:
            raise HTTPException(413, t("crash.too_large"))
    try:
        return ClientErrorIn.model_validate_json(bytes(raw))
    except ValidationError as e:
        raise HTTPException(422, t("crash.not_a_report")) from e


def happened_at(claimed: datetime | None, now: datetime) -> datetime | None:
    """The phone's own time for the crash, when it is believable."""
    if claimed is None or claimed < now - OLDEST_CLAIM or claimed > now + CLOCK_SLACK:
        return None
    return min(claimed, now)


_optional_bearer = HTTPBearer(auto_error=False)


def _reporter(creds: HTTPAuthorizationCredentials | None, db: Session) -> User | None:
    """The signed-in person, if the report carried a good token. A bad or expired
    token is not refused: the report is still worth having, just without a name."""
    if creds is None:
        return None
    try:
        return user_from_token(creds.credentials, db)[0]
    except HTTPException:
        return None


def device_of(user_agent: str | None) -> str:
    """"iPhone", "Android", "Windows"...: enough to tell phones apart in a list, or
    "Unknown device" in the language being written in."""
    ua = user_agent or ""
    for needle, name in (
        ("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"),
        ("Windows", "Windows"), ("Macintosh", "Mac"), ("Linux", "Linux"),
    ):
        if needle in ua:
            return name
    return t("crash.unknown_device")


@router.post("/client-errors", status_code=202)
def report(
    body: Annotated[ClientErrorIn, Depends(_report_body)],
    request: Request,
    creds: Annotated[HTTPAuthorizationCredentials | None, Depends(_optional_bearer)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    user = _reporter(creds, db)
    key = f"user:{user.id}" if user else "anonymous"
    if not _allow(key, PER_PERSON if user else ANONYMOUS):
        raise HTTPException(429, t("crash.too_many"))

    if is_noise(body.message, body.stack, _app_host(request)):
        return {"status": "ignored"}
    ua = (request.headers.get("user-agent") or "")[:300] or None
    now = datetime.now(UTC)
    when = happened_at(body.at, now)
    # A fault on a phone is not the server's problem: INFO, not the service's
    # warnings. It is kept for Settings below; the log has it for the record.
    log.info(
        "client_error",
        kind=body.kind,
        happened_at=when.isoformat() if when else None,
        message=body.message,
        route=body.route,
        build=body.build,
        user=str(user.id) if user else None,
        device=device_of(ua),
        stack=(body.stack or "")[:2000] or None,
    )
    if user is None:
        return {"status": "logged"}

    message = body.message or "(no message)"
    # The same fault as Settings groups it (fault_key: the numbers in it aside), in the
    # same build; a phone's last hour is a few rows at most (PER_PERSON).
    key = fault_key(body.kind, message)
    lately = db.execute(
        select(ClientError.kind, ClientError.message).where(
            ClientError.user_id == user.id,
            ClientError.build.is_not_distinct_from(body.build),
            ClientError.created_at > now - SAME_WITHIN,
        )
    ).all()
    if any(fault_key(k, m) == key for k, m in lately):
        return {"status": "seen"}
    db.add(ClientError(
        user_id=user.id, kind=body.kind, message=message,
        stack=body.stack, route=body.route, build=body.build, user_agent=ua,
        happened_at=when,
    ))
    db.flush()
    _let_go(db, now)
    db.commit()
    return {"status": "saved"}


def _let_go(db: Session, now: datetime) -> None:
    """Keep the newest KEEP, none older than KEEP_DAYS."""
    db.execute(delete(ClientError).where(ClientError.created_at < now - timedelta(days=KEEP_DAYS)))
    db.execute(delete(ClientError).where(ClientError.id.in_(
        select(ClientError.id).order_by(ClientError.created_at.desc(), ClientError.id)
        .offset(KEEP)
    )))


def _iso(at: datetime | None) -> str | None:
    return at.isoformat() if isinstance(at, datetime) else None


@router.get("/client-errors")
def recent(
    _: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
    limit: Annotated[int, Query(ge=1, le=100)] = 10,
) -> list[dict]:
    """The newest reports, for the admin's Settings screen. `at` is when it happened
    on the phone; `reported_at` when it reached the server, later if it waited for
    signal."""
    when = func.coalesce(ClientError.happened_at, ClientError.created_at)
    rows = db.execute(
        select(ClientError, User)
        .outerjoin(User, User.id == ClientError.user_id)
        .order_by(when.desc(), ClientError.id)
        .limit(limit)
    ).all()

    def iso(t: datetime | None) -> str | None:
        return t.isoformat() if isinstance(t, datetime) else None

    return [
        {
            "id": str(e.id),
            "at": iso(e.happened_at or e.created_at),
            "reported_at": iso(e.created_at),
            "kind": e.kind,
            "message": e.message,
            "stack": e.stack,
            "route": e.route,
            "build": e.build,
            "device": device_of(e.user_agent),
            "who": name_for(u) if u is not None else t("people.removed"),
        }
        for e, u in rows
    ]


@router.get("/client-errors/groups")
def groups(
    _: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> list[dict]:
    """What broke on phones, one entry per fault, the most recent first: how many
    times it was reported and from how many phones, when first and last, the pages
    and builds it was on, the people, and the newest report's detail. `key` clears
    it (DELETE /client-errors?key=)."""
    _let_go(db, datetime.now(UTC))
    db.commit()
    rows = db.execute(
        select(ClientError, User).outerjoin(User, User.id == ClientError.user_id)
        .order_by(func.coalesce(ClientError.happened_at, ClientError.created_at).desc(),
                  ClientError.id)
    ).all()
    out: dict[str, dict] = {}
    for e, u in rows:
        key = fault_key(e.kind, e.message)
        at = e.happened_at or e.created_at
        g = out.get(key)
        if g is None:
            g = out[key] = {
                "key": key, "kind": "error" if e.kind == "rejection" else e.kind,
                "message": e.message, "stack": e.stack, "count": 0,
                "first_at": _iso(at), "last_at": _iso(at), "reported_at": _iso(e.created_at),
                "_phones": set(), "people": [], "devices": [], "routes": [], "builds": [],
            }
        g["count"] += 1
        g["first_at"] = _iso(at)  # newest first: the last one seen is the first
        if e.kind == "server":  # the API's own fault (api.refusal): no phone, no person
            for field, value in (("routes", e.route), ("builds", e.build)):
                if value and value not in g[field]:
                    g[field].append(value)
            continue
        g["_phones"].add((e.user_id, e.user_agent))
        who = name_for(u) if u is not None else t("people.removed")
        for field, value in (("people", who), ("devices", device_of(e.user_agent)),
                             ("routes", e.route), ("builds", e.build)):
            if value and value not in g[field]:
                g[field].append(value)
    for g in out.values():
        g["phones"] = len(g.pop("_phones"))
    return list(out.values())


@router.delete("/client-errors", status_code=204)
def clear(
    _: Annotated[User, Depends(get_current_admin)],
    db: Annotated[Session, Depends(get_db)],
    key: Annotated[str | None, Query(max_length=32)] = None,
) -> Response:
    """Clear what has been dealt with: one fault (`key`, from `groups`), or all."""
    if key is None:
        db.execute(delete(ClientError))
    else:
        rows = db.execute(select(ClientError.id, ClientError.kind, ClientError.message)).all()
        ids = [e.id for e in rows if fault_key(e.kind, e.message) == key]
        if ids:
            db.execute(delete(ClientError).where(ClientError.id.in_(ids)))
    db.commit()
    return Response(status_code=204)
