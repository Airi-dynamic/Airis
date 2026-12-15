"""Bounded, Unicode-aware presentation for structured task events."""

import collections
import functools
import math
import os
import re
import sys
import threading
import time
import unicodedata

from tasks.task_coverage import completion_change, coverage_kind, summary, valid_observation

ESC = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|$))")
SPINNER = "|/-\\"
TERMINAL = {"success", "failed", "cancelled", "skipped", "cached"}


def clean(text):
    return "".join(c for c in ESC.sub("", str(text)) if c >= " " and c != "\x7f")


def clusters(text):
    result = []
    for char in clean(text):
        if result and (
            unicodedata.combining(char)
            or char in "\ufe0f\u200d"
            or 0x1F3FB <= ord(char) <= 0x1F3FF
            or result[-1].endswith("\u200d")
        ):
            result[-1] += char
        else:
            result.append(char)
    return result


@functools.lru_cache(maxsize=4096)
def width(text):
    return sum(
        max(
            (
                2 if unicodedata.east_asian_width(c) in "WF" or ord(c) >= 0x1F300 else 1
                for c in cluster
                if c != "\u200d" and not unicodedata.combining(c)
            ),
            default=0,
        )
        for cluster in clusters(text)
    )


def fit(text, limit):
    parts, count = [], 0
    for cluster in clusters(text):
        size = width(cluster)
        if count + size > limit:
            return "".join(parts[:-1]) + "…" if parts else ""
        parts.append(cluster)
        count += size
    return "".join(parts)


def middle_fit(text, limit):
    text = clean(text)
    if width(text) <= limit:
        return text
    parts = clusters(text)
    left = fit(text, max(1, limit // 2)).rstrip("…")
    right, count = [], 0
    left_width = width(left)
    for part in reversed(parts):
        size = width(part)
        if count + size > limit - left_width - 1:
            break
        right.append(part)
        count += size
    return left + "…" + "".join(reversed(right))


class Renderer:
    def __init__(self, mode="auto", stream=None, heartbeat=5, directory=None, session="local"):
        from pathlib import Path

        self.stream = stream or sys.stderr
        self.tty = (
            mode == "auto"
            and self.stream.isatty()
            and os.environ.get("TERM") != "dumb"
            and not os.environ.get("CI")
            and os.environ.get("DOCS_VERBOSE", "").lower() not in ("1", "yes", "true")
        )
        self.color = self.tty and "NO_COLOR" not in os.environ
        self.mode, self.heartbeat = mode, heartbeat
        self.started = time.monotonic()
        self.tasks = collections.OrderedDict()
        self.closed = collections.deque(maxlen=4096)
        self.bad_observations = collections.deque(maxlen=256)
        self.counts = collections.Counter()
        self.groups, self.health = {}, {}
        self.group_overflow = 0
        self.lines = 0
        self.last_rows = []
        self.partial = False
        self.last_log, self.last_log_shown = None, False
        self.last_plain = self.started
        self.last_transition = self.started
        self.transition = False
        self.commands = collections.OrderedDict()
        self.coverage = collections.deque(maxlen=4096)
        self.directory = Path(directory) if directory else None
        self.prefix = "session-" + clean(session).replace("/", "_")
        self.lock = threading.RLock()
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._tick, daemon=True)
        self.thread.start()

    def _write(self, text):
        try:
            self.stream.write(text)
            self.stream.flush()
        except (OSError, ValueError):
            self.tty = False

    def _clear(self):
        if self.lines:
            physical = self.lines
            try:
                columns = max(1, os.get_terminal_size(self.stream.fileno()).columns)
                physical = sum(max(1, (width(row) + columns - 1) // columns) for row in self.last_rows)
            except (OSError, AttributeError):
                pass
            self._write("\r\x1b[2K" + "\x1b[1A\r\x1b[2K" * (physical - 1))
            self.lines = 0

    def output(self, text, stream=None):
        with self.lock:
            self._clear()
            destination = stream or self.stream
            try:
                destination.write(text)
                destination.flush()
            except (OSError, ValueError):
                pass
            # Never draw over an unfinished result or an input prompt.
            self.partial = bool(text and not text.endswith(("\n", "\r")))

    def _save(self, name, value):
        if self.directory is None:
            return
        import json

        try:
            self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            target = self.directory / (self.prefix + "." + name)
            temp = target.with_suffix(target.suffix + ".tmp")
            with open(os.open(temp, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "w") as handle:
                json.dump(value, handle, ensure_ascii=False, indent=2)
            os.replace(temp, target)
        except (OSError, ValueError):
            self.directory = None
            self.output("[警告] 会话索引无法保存；命令原始日志仍由监管器独立保存。\n")

    def _touch(self, parent, now, *, progressed=False):
        for _ in range(64):
            task = self.tasks.get(parent)
            if task is None:
                return
            # A measured child can own the work for minutes. Carry real
            # completions through the hierarchy, never keepalives or starts.
            if progressed:
                task["longestQuiet"] = max(
                    task.get("longestQuiet", 0), now - task.get("completionAt", task["changed"])
                )
                task["completionAt"] = now
            task["changed"] = now
            parent = task.get("parent")

    def event(self, event):
        with self.lock:
            kind, task_id = event.get("type"), event.get("id")
            now = time.monotonic()
            if "observation" in event and not valid_observation(event["observation"]):
                if task_id not in self.bad_observations:
                    self.bad_observations.append(task_id)
                    self.output("[警告] OBSERVATION_CONTRACT 无效观察信息；保留命令结果。\n")
                event = {k: v for k, v in event.items() if k != "observation"}
            # Old producers have no observation namespace. Invalid legacy counts
            # are diagnostics too, never inputs to terminal arithmetic.
            for key in ("completed", "total", "bytes", "totalBytes"):
                value = event.get(key)
                if value is not None and (
                    isinstance(value, bool)
                    or not isinstance(value, (int, float))
                    or not math.isfinite(value)
                    or value < 0
                ):
                    event = {k: v for k, v in event.items() if k != key}
            if kind == "health":
                self.health[event.get("pid")] = {**event, "observed": now}
                return
            if kind == "begin":
                if task_id in self.closed or task_id in self.tasks or event.get("parent") in self.closed:
                    return
                if len(self.tasks) >= 8192:
                    return
                self.tasks[task_id] = {
                    **event,
                    "started": now,
                    "changed": now,
                    "reportedAt": now,
                    "workflowAt": now,
                    "completionAt": now,
                    "stageStarted": now,
                    "longestQuiet": 0,
                    "gapSeconds": 0,
                    "completed": 0,
                    "samples": collections.deque(maxlen=24),
                }
                self._touch(event.get("parent"), now)
                if event.get("parent") in self.tasks:
                    self.tasks[event["parent"]]["hadChildren"] = True
                self.transition = True
                if not event.get("parent"):
                    self.commands[task_id] = {
                        "id": task_id,
                        "label": clean(event.get("label", "任务")),
                        "status": "running",
                        "log": event.get("log"),
                    }
                    if not self.tty and self.mode != "off":
                        self.output("[docs] " + clean(event.get("label", "任务")) + " 开始\n")
            elif kind == "update" and task_id in self.tasks:
                task = self.tasks[task_id]
                old_observation = task.get("observation", {})
                new_observation = event.get("observation", old_observation)
                if "observation" in event and not valid_observation(new_observation):
                    self.output("[警告] OBSERVATION_CONTRACT 无效观察信息；保留命令结果。\n")
                    event = {k: v for k, v in event.items() if k != "observation"}
                    new_observation = old_observation
                advance, moving = completion_change(task, event)
                workflow = new_observation.get("stage") != old_observation.get("stage") or any(
                    k in event and task.get(k) != event[k] for k in ("state", "waitingReason")
                )
                self.transition |= workflow or any(
                    k in event and task.get(k) != event[k] for k in ("detail",)
                )
                task["longestQuiet"] = max(
                    task["longestQuiet"], now - task.get("completionAt", task["changed"])
                )
                if new_observation.get("stage") != old_observation.get("stage"):
                    self._coverage_task(task, now)
                    self.coverage.append(summary(task, now))
                    task["stageStarted"] = now
                    task["coverageSince"] = now
                    task["longestQuiet"] = task["gapSeconds"] = 0
                    task.pop("gapSince", None)
                    task.pop("gapWarned", None)
                task.update(event)
                if moving is not None or new_observation.get("stage") != old_observation.get("stage"):
                    task["movingMeter"] = moving
                task["reportedAt"] = now
                if workflow:
                    task["workflowAt"] = now
                if advance or new_observation.get("stage") != old_observation.get("stage"):
                    task["completionAt"] = now
                if advance or workflow:
                    task["changed"] = now
                    self._touch(task.get("parent"), now, progressed=advance)
                amount = task.get("bytes")
                if isinstance(amount, (int, float)):
                    samples = task["samples"]
                    if not samples or now - samples[-1][0] >= 0.2:
                        samples.append((now, amount))
            elif kind == "activity" and task_id in self.tasks:
                self.tasks[task_id]["outputAt"] = now
            elif kind == "end":
                task = self.tasks.pop(task_id, None)
                if task is None:
                    if task_id not in self.closed:
                        self.closed.append(task_id)
                        # A result's final snapshot can overtake the live port.
                        # Retain its facts without resurrecting an ended view or
                        # pretending we observed its completion timing history.
                        elapsed = event.get("elapsedMs")
                        if (
                            valid_observation(event.get("observation"))
                            and isinstance(elapsed, (int, float))
                            and math.isfinite(elapsed)
                            and elapsed >= 0
                        ):
                            ended = {
                                **event,
                                "started": now - elapsed / 1000,
                                "changed": now,
                                "completionAt": now,
                            }
                            ended["coverageKind"] = coverage_kind(ended)
                            record = summary(ended, now)
                            record.update(
                                delivery="final-only", gapSeconds=None, longestCompletionQuietSeconds=None
                            )
                            self.coverage.append(record)
                    return
                status = event.get("status", "failed")
                self._touch(task.get("parent"), now, progressed=status == "success")
                if status not in TERMINAL:
                    status = "failed"
                task.update({k: v for k, v in event.items() if k in ("observation", "completed", "total")})
                self._coverage_task(
                    task,
                    now,
                    children=task.get("hadChildren", False)
                    or any(t.get("parent") == task_id for t in self.tasks.values()),
                )
                self.coverage.append(summary(task, now))
                self.closed.append(task_id)
                descendants = {task_id}
                while True:
                    found = {key for key, value in self.tasks.items() if value.get("parent") in descendants}
                    if not found:
                        break
                    for key in found:
                        self.tasks.pop(key)
                        self.closed.append(key)
                    descendants.update(found)
                self.counts[status] += 1
                if not task.get("parent"):
                    if event.get("log"):
                        self.last_log, self.last_log_shown = event["log"], False
                    self.commands[task_id] = {
                        **self.commands.get(task_id, {}),
                        **{
                            k: v
                            for k, v in event.items()
                            if k in ("status", "log", "events", "command", "cwd")
                        },
                        "seconds": round(now - task["started"], 3),
                    }
                    self._save(
                        "summary.json",
                        {
                            "version": 1,
                            "commands": list(self.commands.values()),
                            "observationCoverage": list(self.coverage),
                        },
                    )
                    if self.mode != "off" or status in ("failed", "cancelled"):
                        if self.partial:
                            self._write("\n")
                            self.partial = False
                        label = {
                            "success": "完成",
                            "failed": "失败",
                            "cancelled": "已取消",
                            "cached": "缓存复用",
                            "skipped": "跳过",
                        }[status]
                        self.output(
                            f"[docs] {clean(task.get('label', '任务'))} {label} · {now - task['started']:.2f}s\n"
                        )
                        if event.get("log") and (status in ("failed", "cancelled") or event.get("verbose")):
                            self.output("  日志：" + clean(event["log"]) + "\n")
                            self.last_log_shown = True
                self.transition = True
            elif kind == "diagnostic":
                key = tuple(clean(event.get(k, "")) for k in ("backend", "context", "code", "message"))
                group = self.groups.get(key)
                if group is None:
                    if len(self.groups) >= 10:
                        self.group_overflow += 1
                        if event.get("critical") or key[2] in (
                            "COMMAND_FAILED",
                            "COMMAND_START_FAILED",
                            "INTERRUPTED",
                            "LOG_IO",
                            "EVENT_CHANNEL",
                            "OUTPUT_DRAIN",
                        ):
                            self.output(f"[关键诊断] {key[2]} {key[3]}\n")
                        return
                    group = self.groups[key] = {"count": 0, "locations": []}
                group["count"] += 1
                location = clean(event.get("location", ""))
                if location and location not in group["locations"] and len(group["locations"]) < 3:
                    group["locations"].append(location)
                if group["count"] == 1:
                    label = "错误" if event.get("level", "error") == "error" else "警告"
                    self.output(f"[{label}] {key[2]} {key[3]}\n")
                if location and group["count"] <= 3:
                    self.output("  " + location + "\n")

    def _coverage_task(self, task, now, children=False):
        kind = coverage_kind(task, children)
        previous = task.get("coverageKind")
        if previous is not None and previous != kind:
            task["coverageSince"] = now
        since = task.get("coverageSince", task["started"])
        task["coverageKind"] = kind
        if kind == "gap" and now - since >= 5:
            task.setdefault("gapSince", since + 5)
            if not task.get("gapWarned"):
                task["gapWarned"] = True
                if self.mode != "off":
                    self.output(
                        "[警告] OBSERVATION_GAP "
                        + clean(task.get("label", "任务"))
                        + "：该阶段尚未接入详细进度；命令继续执行。\n"
                    )
        elif task.get("gapSince") is not None:
            task["gapSeconds"] += now - task.pop("gapSince")
        task["longestQuiet"] = max(
            task.get("longestQuiet", 0), now - task.get("completionAt", task["changed"])
        )

    def _evidence(self, task, now):
        quiet = now - (
            task.get("completionAt", task["changed"])
            if task.get("observation", {}).get("meters")
            else task["changed"]
        )
        if quiet < 30:
            return "", False
        suffix = f" · 计数/阶段未更新 {quiet:.0f}s"
        if task.get("state") in ("waiting", "queued", "retrying"):
            return suffix, False
        lineage, current = [], task
        for _ in range(64):
            lineage.append(current)
            current = self.tasks.get(current.get("parent"))
            if not current:
                break
        if any(now - value.get("outputAt", -1e9) < 10 for value in lineage):
            return suffix + " · 有输出", False
        health = self.health.get(task.get("pid"))
        if not health or now - health["observed"] > 12 or not health.get("available"):
            return suffix + " · 活动状态未知", False
        if health.get("processState") == "D":
            return suffix + " · 等待内核 I/O", False
        if health.get("active") or now - health.get("activeAt", -1e9) < 12:
            return suffix + " · 进程仍有计算/I/O活动", False
        if health.get("complete") is False:
            return suffix + " · 子进程活动证据不足", False
        suspect = quiet >= 90 and now - health.get("activeAt", task["started"]) >= 90
        return suffix + (" · 疑似停滞" if suspect else " · 暂未观察到进程活动"), suspect

    def _selection(self, now):
        parents = {t.get("parent") for t in self.tasks.values()}
        leaves = [t for key, t in self.tasks.items() if key not in parents]

        def rank(task):
            suspect = self._evidence(task, now)[1]
            wait = task.get("state") in ("waiting", "queued", "retrying")
            priority = 0 if suspect else 1 if wait and now - task["started"] >= 30 else 2 if not wait else 3
            return priority, task["started"]

        leaves.sort(key=rank)
        phase = leaves[0] if leaves else None
        node = phase
        for _ in range(64):
            if not node:
                break
            if node.get("kind") == "phase" or node.get("unit") == "文档":
                phase = node
                break
            node = self.tasks.get(node.get("parent"))

        # Keep a live aggregate's actual settlement visible even while a long
        # indivisible leaf is silent. Do not replace a progressing leaf merely
        # because a report or description arrived at an ancestor.
        def progressed(task):
            value = task.get("observation", {})
            done = max(
                [m.get("completed", 0) for m in value.get("meters", [])] + [task.get("completed", 0) or 0]
            )
            return done > 0 and now - task.get("completionAt", task["changed"]) < 5

        if phase and not progressed(phase):
            live = [t for t in self.tasks.values() if t.get("kind") == "phase" and progressed(t)]
            if live:
                phase = min(live, key=lambda t: (-t.get("completionAt", 0), t["started"]))
        return phase, leaves

    def _task_row(self, task, now, columns):
        observation = task.get("observation", {})
        meters = observation.get("meters", [])
        # One operation may enumerate directories, then place resources for
        # minutes. Keep the most recently advancing unit through heartbeats.
        primary = next((m for m in meters if m.get("key") == task.get("movingMeter")), None)
        if primary is None:
            primary = next((m for m in meters if m.get("primary")), meters[0] if meters else None)
        done, total = (
            (primary.get("completed", 0), primary.get("total"))
            if primary
            else (task.get("completed", 0), task.get("total"))
        )
        unit = primary.get("unit", "") if primary else task.get("unit", "")
        sealed = primary.get("closed", False) if primary else True
        state = task.get("state", "running")
        prefix = {"queued": "排队", "waiting": "等待", "running": "运行", "retrying": "重试"}.get(
            state, state
        )
        if sealed and isinstance(total, (int, float)) and total > 0:
            fraction = max(0, min(1, done / total))
            length = min(16, max(4, columns // 10))
            counter = f"[{'█' * int(length * fraction)}{'░' * (length - int(length * fraction))}] {done}/{total} {unit} {fraction:.0%}"
        elif sealed and total == 0:
            counter = "无须处理"
        else:
            counter = f"已处理 {done} {unit}" if unit else "尚未汇报完成量"
            if not unit and task.get("coverageKind") == "aggregate":
                active = sum(value.get("parent") == task.get("id") for value in self.tasks.values())
                counter = f"子任务计量 · 活跃 {active} 项"
            if total is not None:
                counter += f" · 已发现 {total}"
        if observation.get("capability") == "opaque" and not meters:
            counter = ""
        # Keep the filename independently abbreviated. Abbreviating a combined
        # path+reason string discards the basename and makes concurrent rows
        # look identical even when they process different documents.
        object = observation.get("object") or task.get("object") or ""
        object = middle_fit(object, max(12, columns // 3))
        detail = " · ".join(
            dict.fromkeys(
                str(v)
                for v in (
                    object,
                    task.get("waitingReason") or task.get("detail"),
                    observation.get("reason") if observation.get("capability") == "opaque" else None,
                )
                if v
            )
        )
        evidence, suspect = self._evidence(task, now)
        if task.get("coverageKind") == "gap" and now - task.get("coverageSince", task["started"]) >= 5:
            evidence = " · 该阶段尚未接入详细进度" + evidence
        if suspect:
            prefix = "疑似停滞"
        evidence = middle_fit(evidence, max(14, columns // 2))
        extra = []
        for name, label in (
            ("cached", "缓存"),
            ("reusedCode", "复用"),
            ("failed", "失败"),
            ("missingCandidates", "候选路径未命中"),
            ("rejected", "调用拒绝"),
            ("pending", "待完成"),
            ("unsupported", "不支持"),
            ("empty", "无结果"),
            ("skipped", "跳过"),
        ):
            if task.get(name):
                extra.append(f"{label} {task[name]}")
        if task.get("rejected") and task.get("lastRejection"):
            extra.append(middle_fit(task["lastRejection"], 52))
        samples = task["samples"]
        if len(samples) >= 3 and samples[-1][0] - samples[0][0] >= 2:
            speed = (samples[-1][1] - samples[0][1]) / (samples[-1][0] - samples[0][0])
            if speed > 0:
                extra.append(f"{speed / 1048576:.1f} MiB/s")
                if task.get("kind") == "transfer" and task.get("totalBytes", 0) > samples[-1][1]:
                    rates = [
                        (b[1] - a[1]) / (b[0] - a[0])
                        for a, b in zip(samples, list(samples)[1:], strict=False)
                        if b[0] > a[0]
                    ]
                    if rates and min(rates) > 0 and max(rates) / min(rates) < 1.5:
                        extra.append(f"约 {(task['totalBytes'] - samples[-1][1]) / speed:.0f}s")
        name = middle_fit(
            observation.get("action") or task.get("label", "任务"), max(8, min(36, columns // 3))
        )
        # Put progress before expendable paths; reserve the tail for waiting/health.
        text = f"{prefix} {name} {counter} · {now - task['started']:.0f}s"
        if detail:
            text += " · " + detail
        if extra:
            text += " · " + "，".join(extra)
        if evidence:
            text = fit(text, max(12, columns - width(evidence) - 1)) + evidence
        result = fit(text, max(1, columns - 1))
        if self.color:
            color = "33" if state in ("waiting", "queued", "retrying") else "36"
            result = f"\x1b[{color}m{result}\x1b[0m"
        return result

    def _rows(self):
        now = time.monotonic()
        try:
            size = os.get_terminal_size(self.stream.fileno())
            columns, height = max(8, size.columns), size.lines
        except (OSError, AttributeError):
            columns, height = 120 if not self.tty else 80, 24
        capacity = max(2, min(6, height - 4))
        if columns < 60 or height < 10:
            capacity = 2
        phase, leaves = self._selection(now)
        parents = {t.get("parent") for t in self.tasks.values()}
        for key, value in self.tasks.items():
            self._coverage_task(value, now, key in parents)
        roots = [t for t in self.tasks.values() if t.get("parent") not in self.tasks]
        labels = "/".join(dict.fromkeys(clean(t.get("label", "任务")) for t in roots)) or "等待"
        waiting = sum(t.get("state") in ("waiting", "queued", "retrying") for t in leaves)
        head = f"docs {middle_fit(labels, max(8, columns // 3))} · {int(now - self.started) // 60:02d}:{int(now - self.started) % 60:02d} · 运行 {len(leaves) - waiting} · 等待 {waiting}"
        displayed = [fit(head, columns - 1)]
        selected = []
        if phase:
            selected.append(phase)
        candidates = [t for t in leaves if t is not phase]
        slots = min(3, max(0, capacity - 2))
        if len(candidates) > slots and capacity > 2:
            slots = min(slots, capacity - 3)
        selected.extend(candidates[:slots])
        for task in selected:
            row = self._task_row(task, now, columns)
            displayed.append(row)
            _, suspect = self._evidence(task, now)
            if suspect and not task.get("snapshot"):
                task["snapshot"] = True
                self._save(
                    f"stall-{task['id']}.json",
                    {
                        "reason": "疑似停滞，不自动终止",
                        "task": {k: v for k, v in task.items() if k != "samples"},
                        "chain": [
                            {k: v for k, v in t.items() if k != "samples"} for t in self.tasks.values()
                        ],
                        "health": list(self.health.values()),
                        "commands": list(self.commands.values()),
                    },
                )
        hidden = len(candidates) - slots
        if hidden > 0 and len(displayed) < capacity:
            displayed.append(fit(f"另有 {hidden} 项活跃任务；完整信息见会话日志", columns - 1))
        return displayed[:capacity]

    def _tick(self):
        while not self.stop.wait(0.2):
            with self.lock:
                if self.mode == "off" or not self.tasks:
                    continue
                now = time.monotonic()
                if self.tty:
                    if self.partial or now - self.started < 0.2:
                        continue
                    self._clear()
                    lines = self._rows()
                    self._write("\n".join(lines))
                    self.lines = len(lines)
                    self.last_rows = lines
                elif now - self.last_plain >= self.heartbeat or (
                    self.transition and now - self.last_transition >= 1
                ):
                    self.last_plain = self.last_transition = now
                    self.transition = False
                    self.output("[docs] " + " · ".join(self._rows()[:3]).removeprefix("docs ") + "\n")

    def close(self):
        self.stop.set()
        self.thread.join(timeout=1)
        with self.lock:
            self._clear()
            if self.partial:
                self._write("\n")
                self.partial = False
            if self.directory is not None and self.commands and self.mode != "off":
                self.output("会话日志：" + str(self.directory / (self.prefix + ".summary.json")) + "\n")
            elif self.last_log and not self.last_log_shown and self.mode != "off":
                self.output("日志：" + clean(self.last_log) + "\n")
            repeats = sum(group["count"] - 1 for group in self.groups.values())
            if repeats or self.group_overflow:
                self.output(
                    f"[docs] 合并 {repeats} 条重复诊断，另有 {self.group_overflow} 条；完整信息见任务事件和命令日志。\n"
                )
