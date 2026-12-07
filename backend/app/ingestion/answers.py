"""A camera provider's answer this app can no longer read.

A provider that is down, slow or refuses a login mends itself, or is mended in
Settings. One whose answer has changed shape never does: the parser has to be
changed. The provider's error for that carries `answer_changed = True` (which
app.core.logging turns into one ERROR line and a failed run), which call it was, and
a short sample of what came back: its shape (keys and value types, never the values,
which can hold a token or an email) or, for an answer that was not JSON, its first
characters with anything that looks like a token or an address left out.
"""
from __future__ import annotations

import json
import re
from typing import Any

SAMPLE_LIMIT = 200
_KEYS = 12
_SECRETISH = re.compile(
    r"[^\s\"'<>]*@[^\s\"'<>]*"  # an address
    r"|[A-Za-z0-9+/=_.\-]{16,}"  # anything as long as a token
    r"|(?i:token|password|passwd|secret|session|cookie|key|auth)\W{0,3}[:=]\W{0,3}[^\s\"'<>&]+")
_NOTHING = object()


def _shape(value: Any, depth: int = 0) -> Any:
    if isinstance(value, dict):
        if depth >= 2:
            return f"object({len(value)})"
        keys = list(value)[:_KEYS]
        out = {str(k): _shape(value[k], depth + 1) for k in keys}
        if len(value) > _KEYS:
            out["..."] = len(value) - _KEYS
        return out
    if isinstance(value, list):
        if depth >= 2 or not value:
            return f"list({len(value)})"
        return [f"list({len(value)})", _shape(value[0], depth + 1)]
    if value is None:
        return None
    return type(value).__name__


def sample(answer: Any = _NOTHING) -> str | None:
    """What came back, short and with nothing secret in it (see the top of this file)."""
    if answer is _NOTHING:
        return None
    if isinstance(answer, bytes | bytearray):
        text = bytes(answer[:600]).decode("utf-8", "replace")
        return _SECRETISH.sub("…", " ".join(text.split()))[:SAMPLE_LIMIT] or "(empty)"
    return json.dumps(_shape(answer), separators=(",", ":"))[:SAMPLE_LIMIT]


class AnswerChanged:
    """Mixed into a provider's error class: its answer has changed format."""

    answer_changed = True
    provider = ""
    call = ""
    sample: str | None = None

    def _note(self, call: str, answer: Any) -> None:
        self.call = call
        self.sample = sample(answer)
