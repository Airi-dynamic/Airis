"""Reusable, bounded, best-effort producer channel for v1 task events."""

import atexit
import collections
import json
import os
import socket
import threading
import time
import uuid

LIMIT = 256 * 1024


class Transport:
    def __init__(self, address, token):
        self.address, self.token = address, token
        self.queue = collections.deque()
        self.channel = uuid.uuid4().hex
        self.sequence = 0
        self.inflight_bytes = 0
        self.bytes = 0
        self.peak_bytes = 0
        self.socket = None
        self.guard = threading.Condition()
        self.busy = False
        self.closed = False
        self.warned = False
        self.oversize_warned = False
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def send(self, event):
        value = {**event, "version": 1, "token": self.token}
        with self.guard:
            self.sequence += 1
            value.update(channel=self.channel, channelSequence=self.sequence)
            if event.get("type") == "update":
                for previous in list(self.queue):
                    if previous[0].get("type") == "update" and previous[0].get("id") == value.get("id"):
                        value = {**previous[0], **value}
                        self.queue.remove(previous)
                        self.bytes -= len(previous[1])
                        break
            raw = (json.dumps(value, ensure_ascii=False) + "\n").encode()
            if len(raw) > 4096:
                if not self.oversize_warned:
                    self.oversize_warned = True
                    os.write(
                        2, "[进度] 单条事件超过 4KiB，已跳过；后续事件继续上报，工具日志保留。\n".encode()
                    )
                return
            while self.queue and self.bytes + self.inflight_bytes + len(raw) > LIMIT:
                old = next((p for p in self.queue if p[0].get("type") == "update"), self.queue[0])
                self.queue.remove(old)
                self.bytes -= len(old[1])
                if old[0].get("type") != "update" and not self.warned:
                    self.warned = True
                    os.write(2, "[进度] 队列达到预算，已聚合；原始日志继续保留。\n".encode())
            self.queue.append((value, raw))
            self.bytes += len(raw)
            self.peak_bytes = max(self.peak_bytes, self.bytes + self.inflight_bytes)
            self.guard.notify_all()

    def run(self):
        while True:
            with self.guard:
                while not self.queue and not self.closed:
                    self.guard.wait()
                if self.closed and not self.queue:
                    break
                batch = []
                for _ in range(min(32, len(self.queue))):
                    _, raw = self.queue.popleft()
                    self.bytes -= len(raw)
                    batch.append(raw)
                self.inflight_bytes = sum(map(len, batch))
                self.busy = True
            try:
                for attempt in range(4):
                    try:
                        if self.socket is None:
                            self.socket = socket.socket(socket.AF_UNIX)
                            self.socket.settimeout(0.1)
                            self.socket.connect(self.address)
                        self.socket.sendall(b"".join(batch))
                        break
                    except OSError:
                        if self.socket:
                            self.socket.close()
                        self.socket = None
                        if attempt < 3:
                            time.sleep((0.01, 0.03, 0.1)[attempt])
                        elif not self.warned:
                            self.warned = True
                            os.write(2, "[进度] 通道暂不可用；新事件将重试，命令继续执行。\n".encode())
            finally:
                with self.guard:
                    self.inflight_bytes = 0
                    self.busy = False
                    self.guard.notify_all()
        if self.socket:
            self.socket.close()

    def flush(self, timeout=0.8):
        until = time.monotonic() + timeout
        with self.guard:
            while (self.queue or self.busy) and time.monotonic() < until:
                self.guard.wait(max(0.001, until - time.monotonic()))
            return not self.queue and not self.busy

    def close(self):
        self.flush()
        with self.guard:
            self.closed = True
            self.guard.notify_all()
        self.thread.join(timeout=0.2)


_current = None


def send(event):
    global _current
    address, token = os.environ.get("DOCS_TASK_SOCKET"), os.environ.get("DOCS_TASK_TOKEN")
    if not address:
        return
    if _current is None or (_current.address, _current.token) != (address, token):
        if _current:
            _current.close()
        _current = Transport(address, token)
    _current.send(event)


@atexit.register
def close():
    if _current:
        _current.close()
