"""What ends up in the server's log files (app.core.logging, pipeline.py).

On Db01 a scheduled task keeps only stderr, in logs\\task-<job>.err.log. That file
used to fill with INFO lines and library notices while the reason a job failed went
to stdout, which the task throws away; a database that was down for a night wrote
54 KB of tracebacks per fetch, and the photo check that could not start exited 0.
"""
from __future__ import annotations

import logging
import uuid
import warnings
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
import structlog

from app import jobs, ops
from app.core import logging as logs
from app.core.logging import configure_logging, failure, parse_line


@pytest.fixture
def logged(tmp_path, capsys):
    path = tmp_path / "logs" / "pipeline.log"
    configure_logging(log_file=path, job="sync")
    capsys.readouterr()
    try:
        yield path
    finally:
        configure_logging()


def _lines(text: str) -> list[dict]:
    return [x for x in map(parse_line, text.splitlines()) if x]


def test_problems_go_to_stderr_and_the_rest_to_stdout_and_all_of_it_to_the_file(logged, capsys):
    log = structlog.get_logger("t")
    word = uuid.uuid4().hex
    log.info("fetch.done", photos=3, note=word)
    log.warning("camera.quiet", camera="Oak ridge", note=word)
    said = capsys.readouterr()
    assert [x["event"] for x in _lines(said.out)] == ["fetch.done"]
    err = _lines(said.err)
    assert [(x["event"], x["level"], x["job"], x["camera"]) for x in err] == [
        ("camera.quiet", "warning", "sync", "Oak ridge")]
    assert [x["event"] for x in _lines(logged.read_text())] == ["fetch.done", "camera.quiet"]


def test_an_outage_is_one_warning_line_and_a_fault_keeps_its_traceback_once(logged, capsys):
    log = structlog.get_logger("t")
    request = httpx.Request("GET", "https://api.example.com/cameras")
    answer = httpx.Response(503, request=request)
    down = httpx.HTTPStatusError("503", request=request, response=answer)
    failure(log, "spypoint.account_failed", down, account="a@b.c")
    failure(log, "ubox.account_failed", httpx.ConnectError("refused", request=request), account="x")
    for _ in range(2):
        try:
            {}["k"]
        except KeyError as fault:
            failure(log, "fetch.provider_failed", fault, provider="nordic")
    err = capsys.readouterr().err
    lines = _lines(err)
    assert [(x["event"], x["level"]) for x in lines] == [
        ("spypoint.account_failed", "warning"), ("ubox.account_failed", "warning"),
        ("fetch.provider_failed", "error"), ("fetch.provider_failed", "error")]
    assert err.count("Traceback (most recent call last)") == 1
    assert lines[3]["traceback"] == "above"


def test_the_same_warning_all_night_is_written_once_an_hour(logged, capsys, monkeypatch):
    log = structlog.get_logger("t")
    note = uuid.uuid4().hex
    for _ in range(5):
        log.warning("weather.fetch_failed", note=note)
    assert len(_lines(capsys.readouterr().err)) == 1
    clock = [logs.time.monotonic() + logs.REPEAT_SECONDS + 1]
    monkeypatch.setattr(logs.time, "monotonic", lambda: clock[0])
    log.warning("weather.fetch_failed", note=note)
    [again] = _lines(capsys.readouterr().err)
    assert again["repeated"] == 4


def test_library_notices_stay_out_of_the_error_file(logged, capsys):
    logging.getLogger("httpx").info("HTTP Request: GET https://x?token=secret")
    # Python's warnings reach logging as records on "py.warnings" (captureWarnings,
    # which configure_logging turns on). pytest takes warnings for itself while a test
    # runs, on some Python versions before logging sees them, so the record is made
    # here the way captureWarnings makes it.
    note = "old thing " + uuid.uuid4().hex
    text = warnings.formatwarning(note, FutureWarning, "lib/thing.py", 12, "x = old()")
    logging.getLogger("py.warnings").warning("%s", text)
    said = capsys.readouterr()
    assert said.err == ""
    assert "python.warning" in said.out and "FutureWarning" in said.out


def test_a_run_that_logged_an_error_exits_non_zero_and_leaves_a_note(monkeypatch, tmp_path):
    import pipeline

    monkeypatch.setattr(pipeline, "configure_logging", lambda **kw: None)
    monkeypatch.setattr(jobs, "data_dir", lambda: tmp_path)

    class _Db:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, *_a, **_k):
            return None

        def rollback(self):
            pass

    monkeypatch.setattr(pipeline, "SessionLocal", lambda: _Db())

    def broke(mode, args, db):
        structlog.get_logger("t").error("fetch.ai_failed", error="the model would not start")
        return 0

    monkeypatch.setattr(pipeline, "_run", broke)
    assert pipeline.main(["sync"]) == 1
    [job] = ops.scheduled_jobs()
    assert (job["job"], job["ok"], job["late"]) == ("sync", False, False)
    assert job["problem"] and "fetch.ai_failed" in job["detail"]

    monkeypatch.setattr(pipeline, "_run", lambda mode, args, db: 0)
    assert pipeline.main(["sync"]) == 0
    [job] = ops.scheduled_jobs()
    assert job["ok"] and job["problem"] is None and job["last_ok_at"] is not None
    later = datetime.now(UTC) + ops.JOB_LATE["sync"] + timedelta(minutes=1)
    assert ops.scheduled_jobs(now=later)[0]["late"]


def test_a_run_with_the_database_away_is_one_line_and_a_failed_run(monkeypatch, tmp_path, capsys):
    import pipeline

    monkeypatch.setattr(jobs, "data_dir", lambda: tmp_path)
    monkeypatch.setattr(pipeline, "DB_PAUSE_SECONDS", 0)

    class _Away:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, *_a, **_k):
            raise ConnectionRefusedError("connection refused")

        def rollback(self):
            pass

    monkeypatch.setattr(pipeline, "SessionLocal", lambda: _Away())
    try:
        assert pipeline.main(["notify"]) == 1
    finally:
        configure_logging()
    err = capsys.readouterr().err
    assert "Traceback" not in err
    assert [x["event"] for x in _lines(err)] == ["pipeline.database_unreachable"]


def test_a_log_file_is_rolled_over_and_never_grows_without_bound(tmp_path, monkeypatch):
    monkeypatch.setattr(logs, "LOG_MAX_BYTES", 100_000)
    path = tmp_path / "pipeline.log"
    f = logs._LogFile(path)
    for _ in range(400):
        f.write("x" * 999 + "\n")
    f.close()
    assert path.stat().st_size <= 100_000 + 70 * 1024
    assert path.with_name("pipeline.log.1").exists()
    assert not path.with_name(f"pipeline.log.{logs.LOG_KEEP + 1}").exists()


def test_a_deadlock_or_a_bad_url_is_a_fault_and_a_lost_connection_an_outage():
    import psycopg.errors as pe
    import sqlalchemy.exc as se

    def wrapped(err):
        return se.OperationalError("SELECT 1", {}, err)

    assert not logs.expected(wrapped(pe.DeadlockDetected("deadlock detected")))
    assert not logs.expected(wrapped(pe.QueryCanceled("canceling statement due to timeout")))
    assert not logs.expected(httpx.UnsupportedProtocol("Request URL is missing a protocol"))
    assert logs.expected(wrapped(pe.OperationalError("server closed the connection")))
    assert logs.expected(wrapped(pe.AdminShutdown("terminating connection")))
    assert logs.expected(httpx.ConnectError("refused"))


def test_a_roll_over_refused_on_windows_loses_none_of_the_older_files(tmp_path, monkeypatch):
    monkeypatch.setattr(logs, "LOG_MAX_BYTES", 10_000)
    path = tmp_path / "pipeline.log"
    for n, word in ((1, "one"), (2, "two"), (3, "three")):
        path.with_name(f"pipeline.log.{n}").write_text(word)
    path.write_text("x" * 20_000)
    real = logs.os.replace

    def held_open(src, dst):  # Windows: another run has the live file open
        if Path(src) == path:
            raise PermissionError(32, "being used by another process")
        return real(src, dst)

    monkeypatch.setattr(logs.os, "replace", held_open)
    f = logs._LogFile(path)
    for _ in range(4):
        f.write("y" * 70 * 1024 + "\n")
    f.close()
    assert [path.with_name(f"pipeline.log.{n}").read_text() for n in (1, 2, 3)] == [
        "one", "two", "three"]


def test_a_server_failure_per_request_is_one_line_an_hour_in_the_error_stream(logged, capsys):
    path = "/api/cameras-" + uuid.uuid4().hex
    for port in range(5):
        logging.getLogger("uvicorn.access").info(
            '%s - "%s %s HTTP/%s" %d', f"10.0.0.2:{50000 + port}", "GET", f"{path}?p={port}",
            "1.1", 500)
    lines = _lines(capsys.readouterr().err)
    assert [(x["event"], x["status"]) for x in lines] == [("request", 500)]
