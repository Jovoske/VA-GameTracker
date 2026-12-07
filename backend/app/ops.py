"""What the server's own upkeep last did, for Settings -> App version and System.

deploy/update.ps1 (every 10 minutes), deploy/backup.ps1 (nightly) and
deploy/restore-check.ps1 (weekly) run as scheduled tasks on the server, outside the
app. Each leaves a small JSON file beside the job locks (app.jobs.data_dir():
C:\\GameSense\\data on Db01) saying what it last did, and this reads them. A missing
file means the task has never run on this server, and an old one means it stopped:
both are what the owner needs to see, because a backup nobody checks is not a backup
(audit H-10), and "Up to date" from a check that never ran is not an answer (D-22).

Also the free space where the photos are kept (H-18): the same disk holds the
database and the nightly dumps, and a full one stops all three.
"""
from __future__ import annotations

import json
import shutil
from datetime import UTC, datetime, timedelta

from app import jobs
from app.core.config import settings
from app.i18n import localize, t

DEPLOY_FILE = "deploy-status.json"
BACKUP_FILE = "backup-status.json"
RESTORE_FILE = "restore-check.json"

# The update task runs every 10 minutes: three missed runs is a stopped task.
DEPLOY_LATE = timedelta(minutes=30)
# The backup runs nightly: a day and a half without one is a night missed.
BACKUP_LATE = timedelta(hours=36)
# The restore check runs weekly.
RESTORE_LATE = timedelta(days=8)

# Free space where the photos are kept. Below LOW_DISK Settings says so in amber;
# below FULL_DISK in red, and the photo fetch stops downloading (app.ingestion.fetch)
# so the database, which shares the disk, keeps room to work.
LOW_DISK_BYTES = 20 * 1024**3
FULL_DISK_BYTES = 5 * 1024**3


def read_status(name: str) -> dict | None:
    """A task's status file, None when there is none, {"unreadable": True} when it
    can't be read as one (half-written, or edited by hand)."""
    try:
        # utf-8-sig: Windows PowerShell 5.1 may start a file with a byte-order mark.
        raw = (jobs.data_dir() / name).read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return None
    except OSError:
        return {"unreadable": True}
    try:
        value = json.loads(raw)
    except ValueError:
        return {"unreadable": True}
    return value if isinstance(value, dict) else {"unreadable": True}


def _when(value) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        at = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return at if at.tzinfo else at.replace(tzinfo=UTC)


def _int(value) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _text(value, limit: int = 300) -> str | None:
    return value.strip()[:limit] or None if isinstance(value, str) else None


def deploy(now: datetime | None = None) -> dict | None:
    """The self-update as update.ps1 last left it; None when it never ran here."""
    s = read_status(DEPLOY_FILE)
    if s is None:
        return None
    now = now or datetime.now(UTC)
    checked = _when(s.get("checked_at"))
    failed = s.get("failed") if isinstance(s.get("failed"), dict) else None
    return {
        "checked_at": checked,
        "late": checked is None or now - checked > DEPLOY_LATE,
        # "deploy": only commits that passed the tests; "main": every push (no CI yet).
        "source": s.get("source") if s.get("source") in ("deploy", "main") else None,
        "running": _text(s.get("running"), 40),
        "running_subject": _text(s.get("running_subject"), 120),
        "running_since": _when(s.get("running_since")),
        "waiting_for_tests": _int(s.get("waiting_for_tests")),
        "offline": s.get("state") == "offline",
        "failed": failed and {
            "commit": _text(failed.get("commit"), 40),
            "subject": _text(failed.get("subject"), 120),
            "step": _text(failed.get("step"), 40),
            "reason": _text(failed.get("reason")),
            "at": _when(failed.get("at")),
            "attempts": _int(failed.get("attempts")),
            "gave_up": bool(failed.get("gave_up")),
            "rolled_back": bool(failed.get("rolled_back")),
        },
    }


def backup(now: datetime | None = None) -> dict | None:
    """The nightly backup as backup.ps1 last left it; None when it never ran here."""
    s = read_status(BACKUP_FILE)
    if s is None:
        return None
    now = now or datetime.now(UTC)
    at = _when(s.get("finished_at"))
    ok = s.get("ok") is True
    # The last one that worked, so a failed night still says how old the good copy is.
    last_ok = at if ok else _when(s.get("last_ok_at"))
    return {
        "at": at, "ok": ok, "last_ok_at": last_ok,
        "late": last_ok is None or now - last_ok > BACKUP_LATE,
        "target": _text(s.get("target"), 200),
        "dump_mb": s.get("dump_mb") if isinstance(s.get("dump_mb"), int | float) else None,
        # Photos in the media folder and in its copy: the copy never has fewer.
        "photos_on_server": _int(s.get("photos_on_server")),
        "photos_in_backup": _int(s.get("photos_in_backup")),
        "target_free_gb": (s.get("target_free_gb")
                           if isinstance(s.get("target_free_gb"), int | float) else None),
        "error": localize(_text(s.get("error"))) or (t("ops.unreadable")
                                                     if s.get("unreadable") else None),
    }


def restore_check(now: datetime | None = None) -> dict | None:
    """The weekly restore rehearsal; None when it never ran here."""
    s = read_status(RESTORE_FILE)
    if s is None:
        return None
    now = now or datetime.now(UTC)
    at = _when(s.get("finished_at"))
    return {
        "at": at, "ok": s.get("ok") is True,
        "late": at is None or now - at > RESTORE_LATE,
        "dump": _text(s.get("dump"), 200),
        "photos_checked": _int(s.get("photos_checked")),
        "photos_found": _int(s.get("photos_found")),
        "error": _problems(s) or (t("ops.unreadable") if s.get("unreadable") else None),
    }


def _problems(s: dict) -> str | None:
    """What the restore rehearsal found wrong, in the reader's language (kept in
    English, each on its own, by app.backup_check)."""
    problems = s.get("problems")
    if isinstance(problems, list) and problems and all(isinstance(p, str) for p in problems):
        return " ".join(localize(p) for p in problems)[:300]
    return localize(_text(s.get("error")))


# A scheduled job that has not finished a run for this long has stopped (its task was
# disabled, or the server was off): several of its intervals, so one skipped run
# (it gave way to a long job) is not an alarm.
JOB_LATE = {
    "sync": timedelta(hours=2), "notify": timedelta(hours=2), "sex": timedelta(hours=4),
    "plan": timedelta(hours=30), "score": timedelta(hours=30),
}
# What a failed run's last ERROR line (app.jobs.record_run) is called in Settings.
# How a run ends early (pipeline.py _locked): the database not there at the start, or
# an outage that escaped the run (pipeline.stopped: the database or the network, by
# its cause), a fault in the code (pipeline.crashed), stopped by hand, or overtaken
# after it stalled (lock_lost). Any other ERROR line is a fault the run carried on past.
_JOB_PROBLEMS = (
    ("pipeline.database_unreachable", "jobs.database"),
    ("pipeline.crashed", "jobs.fault"),
    ("pipeline.interrupted", "jobs.stopped"),
    ("pipeline.lock_timeout", "jobs.lock_timeout"),
    ("pipeline.lock_lost", "jobs.lock_lost"),
    ("fetch.disk_full", "jobs.disk_full"),
    ("ai.", "jobs.photo_check"), ("detector.", "jobs.photo_check"),
    ("classifier.", "jobs.photo_check"), ("fetch.ai_failed", "jobs.photo_check"),
    ("vision_sex.", "jobs.photo_check"),
)
# A run that failed on something no retry mends (app.core.logging.needs_person): the
# AI key refused, not allowed, out of credit, the model gone, a camera provider's
# answer changed. Settings says what to do instead of what went wrong.
_NEEDS = ("key", "permission", "credit", "model", "format")


def scheduled_jobs(now: datetime | None = None) -> list[dict]:
    """How the last run of each scheduled job went (the photo fetch, the alerts, the
    stag/hind pass, tonight's plan, the morning score), for the ones that have run
    on this server. `problem` is in the reader's words; `detail` is the log's."""
    now = now or datetime.now(UTC)
    out = []
    for mode in jobs.SCHEDULED:
        s = read_status(jobs.run_file(mode).name)
        if s is None:
            continue
        at = _when(s.get("finished_at"))
        ok = s.get("exit") == 0
        problem = None
        if s.get("unreadable"):
            problem = t("ops.unreadable")
        elif not ok:
            event = s.get("event") if isinstance(s.get("event"), str) else ""
            key = next((k for prefix, k in _JOB_PROBLEMS if event.startswith(prefix)), "jobs.error")
            if event == "pipeline.stopped":
                key = "jobs.database" if s.get("cause") == "database" else "jobs.unreachable"
            if s.get("needs") in _NEEDS:
                key = f"jobs.needs.{s['needs']}"  # it will not mend itself: what to do
            problem = t(key)
        out.append({
            "job": mode, "at": at, "ok": ok,
            "late": at is None or now - at > JOB_LATE[mode],
            "last_ok_at": at if ok else _when(s.get("last_ok_at")),
            "problem": problem,
            "detail": None if ok else _text(" ".join(
                str(part) for part in (s.get("event"), s.get("error")) if part)),
            # Where the whole story is, for whoever looks on the server.
            "log": f"task-{mode}.err.log",
        })
    return out


def disk_free(path: str | None = None) -> int | None:
    """Free bytes on the disk that holds `path` (the photos by default), or None."""
    try:
        return shutil.disk_usage(path or settings.media_root).free
    except OSError:
        return None


def disk() -> dict | None:
    """Free space where the photos are kept; None when it can't be read."""
    try:
        use = shutil.disk_usage(settings.media_root)
    except OSError:
        return None
    return {"free_gb": round(use.free / 1024**3, 1), "total_gb": round(use.total / 1024**3, 1),
            "low": use.free < LOW_DISK_BYTES, "full": use.free < FULL_DISK_BYTES}
