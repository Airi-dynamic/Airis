"""Bounded health sampling of registered processes, never a filesystem sweep."""

import subprocess
import sys
import time
from pathlib import Path


class HealthSampler:
    def __init__(self):
        self.previous = {}
        self.active = {}

    def sample(self, pids, root=None):
        now = time.monotonic()
        candidates = sorted({p for p in pids if isinstance(p, int) and p > 0})
        pids = ([root] if root else []) + [p for p in candidates if p != root]
        complete = len(pids) <= 64 and sys.platform.startswith("linux")
        pids = pids[:64]
        descendants = {root} if root else set()
        observed = {}
        if sys.platform.startswith("linux"):
            # Discover only direct descendants of already registered processes.
            # Worker threads' CPU time is included in the containing process.
            for pid in pids:
                try:
                    children = Path(f"/proc/{pid}/task/{pid}/children").read_text().split()
                    for child in children:
                        value = int(child)
                        if pid in descendants:
                            descendants.add(value)
                        if value not in pids and len(pids) >= 64:
                            complete = False
                        if value not in pids and len(pids) < 64:
                            pids.append(value)
                except (OSError, ValueError):
                    pass
            for pid in pids:
                try:
                    fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
                    io = {}
                    try:
                        io = dict(
                            line.split(":", 1) for line in Path(f"/proc/{pid}/io").read_text().splitlines()
                        )
                    except OSError:
                        pass
                    observed[pid] = (
                        fields[19],
                        int(fields[11]) + int(fields[12]),
                        int(io.get("read_bytes", 0)) + int(io.get("write_bytes", 0)),
                        fields[0],
                    )
                except (OSError, ValueError, IndexError):
                    pass
        elif pids:
            try:
                result = subprocess.run(
                    ["ps", "-p", ",".join(map(str, pids)), "-o", "pid=,time=,state="],
                    capture_output=True,
                    text=True,
                    timeout=0.5,
                )
                for line in result.stdout.splitlines():
                    pid, cpu, state = line.split()
                    parts = cpu.split(":")
                    seconds = sum(float(v) * 60**i for i, v in enumerate(reversed(parts)))
                    observed[int(pid)] = ("ps", seconds, 0, state)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                pass
        events = []
        for pid in pids:
            value = observed.get(pid)
            previous = self.previous.get(pid)
            # First observation establishes a baseline; it is not progress.
            active = bool(value and previous and value[0] == previous[0] and value[1:3] != previous[1:3])
            if active:
                self.active[pid] = now
            if value:
                self.previous[pid] = value
            events.append(
                {
                    "type": "health",
                    "pid": pid,
                    "available": value is not None,
                    "active": active,
                    "activeAt": self.active.get(pid, now if not previous else 0),
                    "complete": complete,
                    "processState": value[3] if value else "unknown",
                }
            )
        if len(self.previous) > 128:
            self.previous = {p: v for p, v in self.previous.items() if p in pids}
            self.active = {p: v for p, v in self.active.items() if p in pids}
        # Child activity belongs to the root process group, not to a specific task.
        if root and any(e["active"] and e["pid"] in descendants for e in events):
            for e in events:
                if e["pid"] == root:
                    e.update(active=True, activeAt=now)
        return events
