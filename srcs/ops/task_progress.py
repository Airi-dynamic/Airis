"""Structured task events; terminal presentation belongs to task_runtime."""

import contextvars
import os
import sys
import threading
import time
import uuid
from pathlib import Path

from tasks.task_observation import Observation

VERSION = 1
_context = contextvars.ContextVar("task_observation", default=None)


def emit(event):
    """Instrumentation must never turn a successful operation into a failure."""
    try:
        from tasks.task_transport import send

        send(event)
    except (OSError, ValueError, TypeError, UnicodeError):
        pass


class Task:
    def __init__(
        self,
        label,
        *,
        total=None,
        unit="",
        parent=None,
        kind=None,
        object=None,
        action=None,
        action_id=None,
        capability=None,
        reason=None,
    ):
        self.id = uuid.uuid4().hex
        self.started = time.monotonic()
        self.parent = parent or getattr(_context.get(), "id", None) or os.environ.get("DOCS_TASK_PARENT")
        self.label = label
        self.ended = False
        self.last_update = 0
        self.pending = {}
        self.timer = None
        self.guard = threading.RLock()
        self.observation = Observation(
            label,
            {
                "total": total,
                "unit": unit,
                "object": object,
                "action": action,
                "action_id": action_id,
                "capability": capability,
                "reason": reason,
            },
            self._enqueue,
            lambda message: diagnostic(message, code="OBSERVATION_CONTRACT", level="warning", context=label),
            guard=self.guard,
        )
        emit(
            {
                "observation": self.observation.snapshot(),
                "type": "begin",
                "id": self.id,
                "parent": self.parent,
                "label": label[:500],
                "total": total,
                "unit": unit,
                "pid": os.getpid(),
                "kind": kind,
                "object": object,
            }
        )

    def _flush(self):
        with self.guard:
            if self.timer:
                self.timer.cancel()
                self.timer = None
            if self.pending and not self.ended:
                emit({"type": "update", "id": self.id, **self.pending})
                self.pending.clear()
                self.last_update = time.monotonic()

    def current(self, object, action=None):
        with self.guard:
            self.observation.current(object, action)

    def meter(self, key, **options):
        with self.guard:
            value = self.observation.meter(key, **options)
            self.observation.send()
            return value

    def opaque(self, reason, object=None):
        with self.guard:
            self.observation.opaque(reason, object)

    def phase(self, label, **options):
        return Task(label, parent=self.id, **options)

    def waiting(self, reason, object):
        result = self.phase(reason, action=reason, object=object, capability="waiting", kind="wait")
        result.update(state="waiting", waitingReason=reason)
        return result

    def update(self, **fields):
        with self.guard:
            if self.observation.legacy(fields) is False:
                return
            self._enqueue(**{**fields, "observation": self.observation.snapshot()})

    def _enqueue(self, **fields):
        with self.guard:
            if self.ended:
                return
            self.pending.update(fields)
            remaining = 0.125 - (time.monotonic() - self.last_update)
            if remaining <= 0:
                self._flush()
            elif self.timer is None:
                self.timer = threading.Timer(remaining, self._flush)
                self.timer.daemon = True
                self.timer.start()

    def end(self, status="success", **fields):
        with self.guard:
            if self.ended:
                return
            self.observation.legacy(fields)
            self._flush()
            self.ended = True
            emit(
                {
                    "type": "end",
                    "id": self.id,
                    "status": status,
                    "parent": self.parent,
                    "label": self.label,
                    "pid": os.getpid(),
                    "elapsedMs": (time.monotonic() - self.started) * 1000,
                    **fields,
                    "observation": self.observation.snapshot(),
                }
            )

    def __enter__(self):
        self.context_token = _context.set(self)
        return self

    def __exit__(self, kind, error, tb):
        self.end("cancelled" if kind is KeyboardInterrupt else "failed" if error else "success")
        _context.reset(self.context_token)


def diagnostic(message, *, level="error", code="", backend="", context="", location=""):
    emit(
        {
            "type": "diagnostic",
            "level": level,
            "message": str(message)[:1000],
            "code": code,
            "backend": backend,
            "context": context,
            "location": location,
        }
    )


def log(message):
    text = str(message)
    for offset in range(0, len(text), 600):
        emit({"type": "log", "message": text[offset : offset + 600]})


def ensure_progress(stage):
    """Direct Python entrypoints use the same supervisor as Make."""
    if os.environ.get("DOCS_TASK_SUPERVISED") or any(
        a in ("--help", "-h", "--version") for a in sys.argv[1:]
    ):
        return
    runner = Path(__file__).with_name("run_build_step.py")
    # Replace the bootstrap process so Ctrl-C has one supervisor owner.
    try:
        os.execv(
            sys.executable, [sys.executable, str(runner), "--stage", stage, "--", sys.executable, *sys.argv]
        )
    except OSError as error:
        print(f"[警告] 进度监管不可用，继续原命令：{error}", file=sys.stderr)
