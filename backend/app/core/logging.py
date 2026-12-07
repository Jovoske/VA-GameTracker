"""Where GameSense's log lines go, and what one looks like.

One line per event, the same from the app's own code (structlog) and from the
libraries (Python's logging):

    2026-12-06T19:13:22Z WARNING sync    spypoint.account_failed account=me@example.com error="..."

The time (UTC), the level, the job that wrote it ("api", or the pipeline mode: sync,
notify, plan...), the event, then what is needed to act on it as key=value.

By level, because of where each stream ends up on the server (deploy/register-tasks.ps1
runs every job with `1>NUL 2>>logs\\task-<job>.err.log`):

* below WARNING: stdout, which a scheduled task throws away, and the job's own log
  file (pipeline.log), so what a run did can still be read.
* WARNING and above: stderr, so a task's .err.log holds problems and nothing else,
  and the log file too.

Everything used to go to stdout, so a task's error file never held the reason a job
failed (it was in pipeline.log only), while the libraries' INFO lines, their warnings
and their progress bars went to stderr and filled it.

What goes wrong comes in three kinds, and they are not logged alike (expected,
needs_person, failure):

* an outage, which mends itself: no network, a provider that times out, is busy
  (429, overloaded), answers 5xx or refuses a camera login (shown on that login in
  Settings), the database away. Nothing in the app is at fault and nothing in a
  traceback helps: one WARNING line.
* something that will not mend itself but whose cause is known: the AI key refused
  (401), not allowed (403), the account out of credit (400 billing), the model gone
  (404), or a camera provider's answer that has changed format. One ERROR line that
  says which (needs=key|permission|credit|model|format) and no traceback, once an
  hour; the run exits 1 and Settings says what to do (app.ops).
* anything else is a fault in the app: an ERROR with its traceback, once (the same
  one again within the hour is one line that says so).

A WARNING that says the same thing word for word is written once an hour, the next
one saying how many were held back (repeated=12): a provider that is down all night
is a handful of lines in the API's log, not one per request.

pipeline.py exits non-zero when its run logged an ERROR (errors_logged), so Task
Scheduler's "Last Run Result" and the error file agree.

No file here grows without bound: a log file is rolled over past LOG_MAX_BYTES, as it
is opened and while it is written, keeping LOG_KEEP old ones beside it.
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
import threading
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path

import structlog

# A log file is rolled over past this size, keeping this many old files beside it.
LOG_MAX_BYTES = 5 * 1024 * 1024
LOG_KEEP = 3
# The same outage, or the same traceback, is written once in this long.
REPEAT_SECONDS = 3600
_REMEMBERED = 500


class _State:
    job = "app"
    file: _LogFile | None = None  # everything (pipeline.log)
    access: _LogFile | None = None  # the API's requests (api-access.log)
    # stderr is the log file itself (a job a button started, app.jobs.spawn): a
    # warning written to both would be in it twice.
    stderr_is_file = False
    errors = 0
    last_error: dict | None = None  # {"event", "error"} of the newest ERROR line
    configured = False


_state = _State()
_lock = threading.RLock()
_seen: dict[str, list] = {}  # what was written: [when, times held back since]


# ── files ─────────────────────────────────────────────────────────────────────


class _LogFile:
    """A log file that cannot grow without bound.

    Rolled over (name.1, name.2 ... LOG_KEEP of them) when it is opened past
    LOG_MAX_BYTES, and again while it is written, so a server that runs for months
    between restarts is covered too. Each record is one write, so two processes
    appending to the same file never splice their lines.

    On Windows a file another process has open cannot be renamed: the roll-over is
    then left for a later write, or the next run.
    """

    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._roll_if_big()
        self._file = self._open()
        self._since_check = 0

    def _open(self):
        return open(self.path, "a", encoding="utf-8", errors="backslashreplace")  # noqa: SIM115

    def _roll_if_big(self) -> bool:
        # The live file is moved aside first: on Windows that is the step refused while
        # another run has it open, and then nothing has moved. Shifting the older ones
        # first lost one of them at every refused try.
        held = self.path.with_name(f"{self.path.name}.{os.getpid()}.rolling")
        try:
            if not self.path.exists() or self.path.stat().st_size <= LOG_MAX_BYTES:
                return False
            os.replace(self.path, held)
        except OSError:
            return False  # another run has it open (Windows): it rolls over later
        try:
            for n in range(LOG_KEEP - 1, 0, -1):
                older = self.path.with_name(f"{self.path.name}.{n}")
                if older.exists():
                    os.replace(older, self.path.with_name(f"{self.path.name}.{n + 1}"))
        except OSError:
            pass
        try:
            os.replace(held, self.path.with_name(f"{self.path.name}.1"))
        except OSError:
            pass
        return True

    def write(self, text: str) -> None:
        try:
            self._file.write(text)
            self._file.flush()
        except (OSError, ValueError):
            return  # a full disk or a closed file must never stop the job
        self._since_check += len(text)
        if self._since_check < 64 * 1024:
            return
        self._since_check = 0
        try:
            if self.path.stat().st_size <= LOG_MAX_BYTES:
                return
            self._file.close()
            self._roll_if_big()
            self._file = self._open()
        except OSError:
            try:
                self._file = self._open()
            except OSError:
                pass

    def same_file_as(self, stream) -> bool:
        try:
            return os.path.samestat(os.fstat(stream.fileno()), os.stat(self.path))
        except (OSError, ValueError, AttributeError):
            return False

    def close(self) -> None:
        try:
            self._file.close()
        except OSError:
            pass


def _to_stream(stream, text: str) -> None:
    try:
        stream.write(text)
        stream.flush()
    except (OSError, ValueError):
        pass  # a closed stream must never stop the job


def _emit(levelno: int, text: str) -> None:
    """One whole record, written in one go to each place it belongs."""
    with _lock:
        if levelno >= logging.WARNING:
            if not _state.stderr_is_file:
                _to_stream(sys.stderr, text)
        else:
            _to_stream(sys.stdout, text)
        if _state.file is not None:
            _state.file.write(text)


# ── what a line looks like ────────────────────────────────────────────────────


_TOKEN = re.compile(r"((?:^|[?&])token=)[^&\s\"]+")
_BARE = re.compile(r"[^\s\"'=]+")


def _stamp(when: float | None = None) -> str:
    at = datetime.fromtimestamp(when, UTC) if when is not None else datetime.now(UTC)
    return at.strftime("%Y-%m-%dT%H:%M:%SZ")


def _value(v) -> str:
    """A value as it stands in a line: bare when it is one word, else as JSON, so a
    sentence, a list or a dict stays one piece and a newline never breaks the line."""
    if isinstance(v, str):
        return v if _BARE.fullmatch(v) else json.dumps(v, ensure_ascii=False)
    try:
        return json.dumps(v, ensure_ascii=False, default=str, separators=(",", ":"))
    except (TypeError, ValueError):
        return json.dumps(str(v), ensure_ascii=False)


def _head(level: str, when: float | None = None) -> str:
    return f"{_stamp(when)} {level.upper():<7} {_state.job:<7}"


def _indent(trace: str) -> str:
    return "".join(f"    {line}\n" for line in trace.rstrip().splitlines())


def parse_line(line: str) -> dict | None:
    """A line back into its parts (time, level, job, event, then its fields); None
    for a line that is not one of ours (a traceback's). For the tests, and for
    whoever wants to count or filter a log."""
    parts = line.rstrip("\n").split(None, 4)
    if len(parts) < 4 or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", parts[0]):
        return None
    out: dict = {"time": parts[0], "level": parts[1].lower(), "job": parts[2], "event": parts[3]}
    rest = parts[4] if len(parts) > 4 else ""
    decoder = json.JSONDecoder()
    at = 0
    while at < len(rest):
        if rest[at].isspace():
            at += 1
            continue
        eq = rest.find("=", at)
        if eq < 0:
            break
        key = rest[at:eq]
        at = eq + 1
        if at < len(rest) and rest[at] in '"[{':
            try:
                out[key], at = decoder.raw_decode(rest, at)
                continue
            except ValueError:
                pass
        end = at
        while end < len(rest) and not rest[end].isspace():
            end += 1
        word = rest[at:end]
        try:
            out[key] = json.loads(word)
        except ValueError:
            out[key] = word
        at = end
    return out


# ── outages and faults ────────────────────────────────────────────────────────


# By name, so nothing is imported that the caller has not: the database away
# (SQLAlchemy's and psycopg's errors share these names), a connection that fails or
# times out (httpx, the Anthropic client), and a camera provider or a mailbox that
# says no (app.ingestion: each is turned into words on the login it belongs to).
_OUTAGES = frozenset({
    "TransportError", "TimeoutException",
    "APIConnectionError", "APITimeoutError", "RateLimitError", "InternalServerError",
    "OverloadedError", "ServiceUnavailableError", "DeadlineExceededError",
    "SpypointError", "UboxError", "NordicError", "InboxError", "LoginProblem",
    "WebPushException",
})
_BUILTIN_OUTAGES: tuple[type[BaseException], ...] = (ConnectionError, TimeoutError)
# httpx counts these as transport errors, but they are this app's own request at
# fault (a URL without its scheme, a header that cannot be sent), not the network.
_NOT_OUTAGES = frozenset({"UnsupportedProtocol", "LocalProtocolError"})
_DATABASE = frozenset({"OperationalError", "InterfaceError"})


def _database_away(exc: BaseException) -> bool:
    """A database error that says the database is not there: no code (the connection
    failed or was lost), or one of PostgreSQL's for that: a connection exception (08),
    the server shutting down or starting up (57P), too many connections (53300). Any
    other code is a fault in the app's own query: a deadlock (40P01), a statement
    timeout (57014)."""
    for e in (exc, getattr(exc, "orig", None)):
        code = getattr(e, "sqlstate", None) or getattr(e, "pgcode", None)
        if isinstance(code, str) and code:
            return code.startswith(("08", "57P")) or code == "53300"
    return True


def _is_outage(exc: BaseException) -> bool:
    if isinstance(exc, _BUILTIN_OUTAGES):
        return True
    names = {c.__name__ for c in type(exc).__mro__}
    if names & _NOT_OUTAGES:
        return False
    if names & _DATABASE:
        return _database_away(exc)
    if names & _OUTAGES or names & {"gaierror", "herror", "SSLError"}:
        return True
    if "HTTPStatusError" in names:
        # A provider's answer: 5xx is theirs to mend, and so is "not you, not now".
        status = getattr(getattr(exc, "response", None), "status_code", 0) or 0
        return status >= 500 or status in (401, 403, 408, 429)
    return False


# What the Anthropic client's refusals that need a person mean (its status codes):
# 401 a wrong or revoked key, 403 a key not allowed to do this, 404 a model that is no
# longer offered. A 400 is the app's own request, except "out of credit".
_REFUSED = {401: "key", 403: "permission", 404: "model"}
_BILLING = re.compile(r"credit balance|billing|purchase credits", re.I)


def _attention(exc: BaseException) -> str | None:
    if getattr(exc, "answer_changed", False) is True:
        return "format"  # app.ingestion.answers
    if type(exc).__module__.split(".")[0] != "anthropic":
        return None
    status = getattr(exc, "status_code", None)
    if not isinstance(status, int):
        return None
    if status == 400 and _BILLING.search(str(exc)):
        return "credit"
    return _REFUSED.get(status)


def _needing(exc: BaseException | None) -> tuple[str, BaseException] | None:
    for _ in range(5):
        if exc is None:
            return None
        kind = _attention(exc)
        if kind:
            return kind, exc
        exc = exc.__cause__
    return None


def needs_person(exc: BaseException | None) -> str | None:
    """What `exc` needs a person to do, when it will not mend itself and its cause is
    known (see the top of this file): "key", "permission", "credit", "model" or
    "format"; None for an outage or a fault. `raise X from it` is that too."""
    found = _needing(exc)
    return found[0] if found else None


def _attention_fields(exc: BaseException) -> dict:
    """needs=..., and for a changed answer what is needed to fix the parser: which
    provider, which call, a short sample (secrets left out)."""
    kind, cause = _needing(exc) or ("", exc)
    out: dict = {"needs": kind}
    if kind == "format":
        out.update(provider=getattr(cause, "provider", "") or None,
                   call=getattr(cause, "call", "") or None,
                   sample=getattr(cause, "sample", None))
    return {k: v for k, v in out.items() if v is not None}


def database_error(exc: BaseException | None) -> bool:
    """Whether `exc` (or what it was raised from) is the database's: an outage that is
    the database away, not the network or a provider."""
    for _ in range(5):
        if exc is None:
            return False
        if {c.__name__ for c in type(exc).__mro__} & _DATABASE:
            return True
        exc = exc.__cause__
    return False


def expected(exc: BaseException | None) -> bool:
    """Whether `exc` is an outage (the network, a provider, the database) and not a
    fault in the app. `raise X from outage` is that outage too. What needs a person
    (needs_person) is not, whatever class it shares with an outage."""
    if needs_person(exc):
        return False
    for _ in range(5):
        if exc is None:
            return False
        if _is_outage(exc):
            return True
        exc = exc.__cause__
    return False


def one_line(exc: BaseException, limit: int = 300) -> str:
    """An exception as one line: its class and its message, without SQLAlchemy's
    "(Background on this error ...)" and without line breaks."""
    text = str(exc).split("(Background on this error", 1)[0]
    text = " ".join(text.split())
    name = type(exc).__name__
    return (f"{name}: {text}" if text else name)[:limit]


def failure(log, event: str, exc: BaseException, **fields) -> None:
    """Log something that failed at the level it deserves: an outage is one WARNING
    line, what needs a person one ERROR line, anything else an ERROR with its
    traceback (see the top of this file)."""
    if expected(exc):
        log.warning(event, **fields, error=one_line(exc), exc_info=exc)
    else:
        log.error(event, **fields, error=one_line(exc), exc_info=exc)


def _again(key: str) -> tuple[bool, int]:
    """Whether `key` was written within REPEAT_SECONDS; if not, how many times it was
    held back since it last was (and it is noted as written now)."""
    now = time.monotonic()
    with _lock:
        last = _seen.get(key)
        if last is not None and now - last[0] < REPEAT_SECONDS:
            last[1] += 1
            return True, 0
        if len(_seen) >= _REMEMBERED:
            for old in sorted(_seen, key=lambda k: _seen[k][0])[: _REMEMBERED // 2]:
                del _seen[old]
        _seen[key] = [now, 0]
        return False, last[1] if last is not None else 0


def _exception(value) -> BaseException | None:
    if value is True:
        value = sys.exc_info()[1]
    elif isinstance(value, tuple):
        value = value[1] if len(value) > 1 else None
    return value if isinstance(value, BaseException) else None


def errors_logged() -> int:
    """How many ERROR lines this process has written. pipeline.py compares it before
    and after a run: a run that logged an error exits non-zero."""
    return _state.errors


def last_error() -> dict | None:
    """The newest ERROR line's event and what it said went wrong, for the note a
    failed run leaves for Settings (app.jobs.record_run)."""
    return _state.last_error


def _note_error(event: str, said, needs=None, cause=None) -> None:
    _state.errors += 1
    _state.last_error = {"event": event, "error": str(said)[:300] if said else None,
                         "needs": needs if isinstance(needs, str) else None,
                         "cause": cause if isinstance(cause, str) else None}


# ── structlog: the app's own lines ────────────────────────────────────────────


def _explain(_logger, _method, event: dict) -> dict:
    """What an event's exception becomes: one line and a WARNING for an outage, a
    traceback for a fault."""
    exc = _exception(event.pop("exc_info", None))
    if exc is None:
        return event
    event.setdefault("error", one_line(exc))
    if needs_person(exc):
        # Its cause is known and no traceback helps: one ERROR line that says what to do.
        for key, value in _attention_fields(exc).items():
            event.setdefault(key, value)
        if event.get("level") in ("warning", "info", "debug"):
            event["level"] = "error"
        return event
    if expected(exc):
        if event.get("level") in ("error", "critical", "exception"):
            event["level"] = "warning"
        return event
    trace = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    if _again(f"fault|{trace}")[0]:
        event["traceback"] = "above"
    else:
        event["_trace"] = trace
    return event


def _render(_logger, _method, event: dict) -> str:
    level = str(event.pop("level", "info"))
    if level == "exception":
        level = "error"
    trace = event.pop("_trace", None)
    name = event.pop("event", "")
    event.pop("timestamp", None)
    body = f"{name}{''.join(f' {k}={_value(v)}' for k, v in event.items())}"
    if level == "warning":
        # The same warning, word for word: once an hour, with how often it came.
        again, held_back = _again(f"warning|{body}")
        if again:
            raise structlog.DropEvent
        if held_back:
            body += f" repeated={held_back}"
    elif level in ("error", "critical"):
        what = "|".join(str(event.get(k)) for k in ("needs", "provider", "call", "error"))
        if event.get("needs") and _again(f"needs|{name}|{what}")[0]:
            # Once an hour: the run still fails (an earlier line said so), but forty
            # cameras behind one changed answer are not forty lines.
            _state.errors += 1
            raise structlog.DropEvent
        _note_error(name, event.get("error") or event.get("reason"), event.get("needs"),
                    event.get("cause"))
    line = _TOKEN.sub(r"\1…", f"{_head(level)} {body}")
    return line + "\n" + (_indent(trace) if trace else "")


class _Sink:
    """What structlog hands a finished line to: the level it was logged at decides
    where it goes (_emit)."""

    def _at(levelno: int):  # noqa: N805 - builds the methods below
        def put(self, text: str) -> None:
            _emit(levelno, text)
        return put

    debug = _at(logging.DEBUG)
    info = msg = log = _at(logging.INFO)
    warning = warn = _at(logging.WARNING)
    error = err = exception = failure = _at(logging.ERROR)
    critical = fatal = _at(logging.CRITICAL)
    del _at


def _sink(*_args) -> _Sink:
    return _Sink()


# ── Python's logging: the libraries' lines ────────────────────────────────────


class RedactTokens(logging.Filter):
    """Blank ?token= in the access log's request lines.

    uvicorn logs each request's path with its query string, and a photo's address
    carries a photo pass there (app.core.security). A pass is short-lived and opens
    only photos, but a log is read by more people than it should be, for longer than
    a pass lasts; an old app on a phone may still send its sign-in (audit D-08, H-13).
    """

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.args, tuple):
            record.args = tuple(
                _TOKEN.sub(r"\1…", a) if isinstance(a, str) else a for a in record.args
            )
        if isinstance(record.msg, str):
            record.msg = _TOKEN.sub(r"\1…", record.msg)
        return True


def redact_access_log() -> None:
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, RedactTokens) for f in access.filters):
        access.addFilter(RedactTokens())


# Libraries that log every HTTP request at INFO: a photo fetch makes hundreds (full
# addresses, signed query strings and all).
QUIET = ("httpx", "httpcore")

_WARNING_AT = re.compile(r"^(?P<file>.*?):(?P<line>\d+): (?P<kind>\w+): (?P<text>.*)", re.S)


def _warning_line(message: str) -> str:
    """Python's own warning ("path:12: FutureWarning: ...", then the source line) as
    one line that still says where it came from."""
    found = _WARNING_AT.match(message)
    if not found:
        return " ".join(message.split())
    text = " ".join(found["text"].splitlines()[0].split())
    where = "/".join(Path(found["file"]).parts[-2:])
    return f"{found['kind']}: {text} ({where}:{found['line']})"


class _Lines(logging.Handler):
    """The libraries' records, written as the app's own lines are.

    A library's notice (Python's warnings: a deprecation, a FutureWarning from torch)
    is something to read one day, not a problem with this run: it is written at INFO,
    once per place it came from, and stays out of the error files. A request the API
    answered goes to the access log when there is one (serve.py), and to stderr as
    well when the answer was a 5xx.
    """

    def emit(self, record: logging.LogRecord) -> None:
        try:
            level, name = record.levelno, record.name
            if name == "uvicorn.access" and _access_line(record):
                return
            message = record.getMessage()
            if name == "py.warnings":
                level, name, message = logging.INFO, "python.warning", _warning_line(message)
            else:
                message = " ".join(message.split())
            if name == "uvicorn.error":
                name = "uvicorn"  # uvicorn's name for its ordinary log
            trace = None
            exc = _exception(record.exc_info)
            if exc is not None:
                message += f" error={_value(one_line(exc))}"
                if needs_person(exc):
                    message += "".join(f" {k}={_value(v)}"
                                       for k, v in _attention_fields(exc).items())
                    level = max(level, logging.ERROR)
                elif expected(exc):
                    level = min(level, logging.WARNING)
                else:
                    text = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
                    if _again(f"fault|{text}")[0]:
                        message += " traceback=above"
                    else:
                        trace = text
            body = f"{name}: {message}"
            if logging.WARNING <= level < logging.ERROR:
                again, held_back = _again(f"warning|{body}")
                if again:
                    return
                if held_back:
                    body += f" repeated={held_back}"
            elif level >= logging.ERROR:
                _note_error(name, message, needs_person(exc))
            word = next(w for at, w in _WORDS if level >= at)
            line = _TOKEN.sub(r"\1…", f"{_head(word, record.created)} {body}")
            _emit(level, line + "\n" + (_indent(trace) if trace else ""))
        except Exception:  # a log line must never be what stops the job
            self.handleError(record)


_WORDS = ((logging.CRITICAL, "CRITICAL"), (logging.ERROR, "ERROR"), (logging.WARNING, "WARNING"),
          (logging.INFO, "INFO"), (0, "DEBUG"))


def _access_line(record: logging.LogRecord) -> bool:
    """A request uvicorn answered, as a line of ours. True when it was written here
    (uvicorn's usual five arguments), False to treat it as any other record."""
    args = record.args
    if not isinstance(args, tuple) or len(args) != 5:
        return False
    client, method, path, _version, status = args
    try:
        failed = int(status) >= 500
    except (TypeError, ValueError):
        return False
    text = (f"{_head('WARNING' if failed else 'INFO', record.created)} request "
            f"status={status} method={method} path={_value(str(path))} from={client}\n")
    with _lock:
        if _state.access is not None:
            _state.access.write(text)
    if failed:
        # A 5xx is the server's own failure: it belongs with the problems too, once an
        # hour per address (whoever asked, whatever the query), as any warning is: the
        # database away all night is not a line per request in the service's log.
        again, held_back = _again(f"request|{status} {method} {str(path).split('?', 1)[0]}")
        if not again:
            _emit(logging.WARNING, text if not held_back else
                  f"{text[:-1]} repeated={held_back}\n")
    elif _state.access is None:
        _emit(logging.INFO, text)
    return True


# ── set-up ────────────────────────────────────────────────────────────────────


def _plain_streams() -> None:
    """stdout and stderr write UTF-8 and never refuse a character: on Windows a
    redirected stream is in the machine's code page, and one camera named in
    another alphabet would otherwise lose the whole line."""
    for stream in (sys.stdout, sys.stderr):
        try:
            if not stream.isatty():
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
        except (AttributeError, ValueError, OSError):
            pass  # not a text stream of Python's own (a test's capture): left as it is


def configured() -> bool:
    return _state.configured


def configure_logging(
    level: str = "INFO",
    log_file: str | Path | None = None,
    job: str | None = None,
    access_file: str | Path | None = None,
) -> None:
    """Set up both kinds of logging for this process.

    `job` is the name on every line ("api", or the pipeline mode). `log_file` gets
    everything (pipeline.log); `access_file` gets the API's request lines instead of
    stdout (api-access.log), so the service's own log holds what happened and what
    went wrong, not one line per photo shown.
    """
    threshold = getattr(logging, level, logging.INFO)
    with _lock:
        for old in (_state.file, _state.access):
            if old is not None:
                old.close()
        _state.file = _state.access = None
        _state.stderr_is_file = False
        _state.job = job or "app"
        _state.configured = True
        for target, path in (("file", log_file), ("access", access_file)):
            if path is None:
                continue
            try:
                setattr(_state, target, _LogFile(Path(path)))
            except OSError:
                pass  # no log file is no reason not to run
        if _state.file is not None:
            _state.stderr_is_file = _state.file.same_file_as(sys.stderr)
    _plain_streams()

    root = logging.getLogger()
    for handler in list(root.handlers):
        if isinstance(handler, _Lines) or type(handler) is logging.StreamHandler:
            root.removeHandler(handler)
    root.addHandler(_Lines())
    root.setLevel(threshold)
    for name in QUIET:
        logging.getLogger(name).setLevel(logging.WARNING)
    # Python's warnings come through logging too (logger "py.warnings", see _Lines).
    logging.captureWarnings(True)
    redact_access_log()
    if _state.job == "api":
        # uvicorn's loggers bring handlers of their own when it is started from its
        # command line (Docker, a laptop): its lines are written as every other is.
        for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
            theirs = logging.getLogger(name)
            theirs.handlers = []
            theirs.propagate = True

    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            _explain,
            _render,
        ],
        wrapper_class=structlog.make_filtering_bound_logger(threshold),
        logger_factory=_sink,
        cache_logger_on_first_use=True,
    )


def get_logger(name: str | None = None) -> structlog.stdlib.BoundLogger:
    return structlog.get_logger(name)
