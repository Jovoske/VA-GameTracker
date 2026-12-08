"""A refusal the app acts on, not only shows.

Its words are in the reader's language (app.i18n), so the app cannot tell one
refusal from another by them. `code` names it the same in every language, next to
the words: {"detail": "Tämä kuva on merkitty tyhjäksi…", "code": "empty_frame"}.
An app that only shows the words reads `detail` as it always did.
"""
import traceback

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool


class Refusal(HTTPException):
    """An HTTPException with a `code` the app branches on ("empty_frame",
    "signed_out")."""

    def __init__(self, status_code: int, code: str, detail: str,
                 headers: dict[str, str] | None = None) -> None:
        super().__init__(status_code, detail, headers)
        self.code = code


async def refusal_handler(_: Request, exc: Refusal) -> JSONResponse:
    return JSONResponse({"detail": exc.detail, "code": exc.code},
                        status_code=exc.status_code, headers=exc.headers)


async def fault_handler(request: Request, exc: Exception) -> JSONResponse:
    """A fault nobody planned for. A bare 500 reached the phone as "the server isn't
    answering", the same words as a server that is down, so the owner went looking
    for the wrong thing. It says "server_fault" and what failed instead; the phone
    words it (api.serverFault). Starlette raises the fault again once this has
    answered, so its traceback still reaches the API's error log; it is also kept
    with the phones' problems, so an admin reads it in Settings without the server."""
    await run_in_threadpool(_keep, request.method, request.url.path, exc)
    return JSONResponse({"detail": None, "code": "server_fault",
                         "error": type(exc).__name__}, status_code=500)


def _keep(method: str, path: str, exc: Exception) -> None:
    """The fault as a "server" entry of Settings > Problems (routes_client_errors).
    Never a second fault: a database that is down is why some faults happen."""
    from datetime import UTC, datetime

    from app.api.routes_client_errors import SAME_WITHIN, _let_go, fault_key
    from app.core.db import SessionLocal
    from app.models import ClientError
    from app.version import COMMIT

    try:
        message = f"{method} {path}: {type(exc).__name__}: {exc}"[:500]
        stack = "".join(traceback.format_exception(exc))[-4000:]
        now = datetime.now(UTC)
        with SessionLocal() as db:
            lately = db.query(ClientError.kind, ClientError.message).filter(
                ClientError.kind == "server", ClientError.created_at > now - SAME_WITHIN,
            ).all()
            key = fault_key("server", message)
            if any(fault_key(k, m) == key for k, m in lately):
                return
            db.add(ClientError(kind="server", message=message, stack=stack,
                               route=path[:200], build=(COMMIT or "")[:12] or None))
            db.flush()
            _let_go(db, now)
            db.commit()
    except Exception:  # noqa: BLE001 - the fault itself is what matters
        pass
