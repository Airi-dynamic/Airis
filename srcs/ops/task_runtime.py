"""One standard-library supervisor and renderer for repository commands."""

import argparse
import base64
import contextlib
import datetime
import fcntl
import json
import os
import select
import selectors
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

from tasks.task_render import Renderer

TAIL_BYTES = 65536
CANCELLATION_GRACE_SECONDS = 5


def process_alive(pid):
    """A zombie session owner can no longer own a foreground command."""
    try:
        os.kill(pid, 0)
        if sys.platform.startswith("linux"):
            state = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            return state not in ("Z", "X")
        if sys.platform == "darwin":
            observed = subprocess.run(
                ["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True, timeout=1
            )
            state = observed.stdout.strip()
            return bool(state) and not state.startswith("Z")
    except (ProcessLookupError, FileNotFoundError):
        return False
    except (PermissionError, subprocess.TimeoutExpired):
        pass
    return True


def ssh_output_watch():
    """Cancel when a required output closes, without reading stdin or writing probes."""
    descriptors = {
        stream.fileno()
        for stream in (sys.stdout, sys.stderr)
        if stat.S_ISFIFO(os.fstat(stream.fileno()).st_mode)
        or stat.S_ISSOCK(os.fstat(stream.fileno()).st_mode)
    }
    # sshd can retain stderr after the stdout channel has closed. Waiting for
    # both leaves a silent command running with no usable result channel.
    missing = set()
    if not descriptors:
        return lambda: False, lambda: None
    if hasattr(select, "poll"):
        poller = select.poll()
        for descriptor in descriptors:
            poller.register(descriptor, select.POLLERR | select.POLLHUP)

        def disconnected():
            for descriptor, flags in poller.poll(0):
                if flags & (select.POLLERR | select.POLLHUP | select.POLLNVAL):
                    missing.add(descriptor)
            return bool(missing)

        return disconnected, lambda: None
    # macOS exposes the same pipe/socket closure through EV_EOF.
    queue = select.kqueue()
    queue.control(
        [
            select.kevent(descriptor, filter=select.KQ_FILTER_WRITE, flags=select.KQ_EV_ADD)
            for descriptor in descriptors
        ],
        0,
        0,
    )

    def disconnected():
        for event in queue.control(None, len(descriptors), 0):
            if event.flags & (select.KQ_EV_EOF | select.KQ_EV_ERROR):
                missing.add(event.ident)
        return bool(missing)

    return disconnected, queue.close


class LocalSink:
    def __init__(self, mode, log_dir=None, session="local"):
        self.renderer = Renderer(mode, directory=log_dir, session=session)

    def event(self, event):
        self.renderer.event(event)

    def output(self, data, stream):
        self.renderer.output(data.decode("utf-8", "replace"), sys.stdout if stream == "stdout" else None)

    def close(self):
        self.renderer.close()


class SharedSink:
    """Only one transient presenter owns a parallel Make invocation."""

    def __init__(self, session, mode, log_dir):
        import hashlib

        key = hashlib.sha256(session.encode()).hexdigest()[:24]
        self.directory = Path(tempfile.gettempdir()) / f"docs-tasks-{os.getuid()}"
        self.directory.mkdir(mode=0o700, exist_ok=True)
        if self.directory.stat().st_uid != os.getuid() or self.directory.is_symlink():
            raise OSError("unsafe progress directory")
        self.path = self.directory / (key + ".sock")
        self.guard = threading.Lock()
        self.connection = socket.socket(socket.AF_UNIX)
        try:
            self.connection.connect(str(self.path))
        except OSError:
            self.connection.close()
            lock = self.directory / (key + ".lock")
            with lock.open("a") as handle:
                fcntl.flock(handle, fcntl.LOCK_EX)
                self.connection = socket.socket(socket.AF_UNIX)
                try:
                    self.connection.connect(str(self.path))
                except OSError:
                    self.connection.close()
                    owner = int(session.split("-", 1)[0])
                    ready_r, ready_w = os.pipe()
                    child = subprocess.Popen(
                        [
                            sys.executable,
                            str(Path(__file__).resolve()),
                            "--presenter",
                            str(self.path),
                            str(owner),
                            mode,
                            str(ready_w),
                            str(log_dir),
                        ],
                        stdin=subprocess.DEVNULL,
                        stdout=sys.stdout if sys.stdout.isatty() else subprocess.DEVNULL,
                        stderr=sys.stderr,
                        pass_fds=(ready_w,),
                        start_new_session=True,
                        env=os.environ.copy(),
                    )
                    os.close(ready_w)
                    with os.fdopen(ready_r, "rb") as ready:
                        selector = selectors.DefaultSelector()
                        selector.register(ready, selectors.EVENT_READ)
                        if not selector.select(3):
                            child.terminate()
                            raise OSError("progress presenter did not start") from None
                        ready.read(1)
                        selector.close()
                    self.connection = socket.socket(socket.AF_UNIX)
                    self.connection.connect(str(self.path))
        self.connection.settimeout(1)

    def event(self, event):
        self.send({"type": "event", "event": event})

    def output(self, data, stream):
        self.send({"type": "output", "stream": stream, "data": base64.b64encode(data).decode()})

    def send(self, value):
        with self.guard:
            self.connection.sendall((json.dumps(value, ensure_ascii=False) + "\n").encode())

    def close(self):
        with contextlib.suppress(OSError):
            self.connection.shutdown(socket.SHUT_WR)
        self.connection.close()


def presenter(path, owner, mode, ready_fd, log_dir=None):
    renderer = Renderer(mode, directory=log_dir, session=Path(path).stem)
    server = socket.socket(socket.AF_UNIX)
    path = Path(path)
    with contextlib.suppress(FileNotFoundError):
        path.unlink()
    server.bind(str(path))
    os.chmod(path, 0o600)
    server.listen(64)
    server.setblocking(False)
    selector = selectors.DefaultSelector()
    selector.register(server, selectors.EVENT_READ)
    clients = {}
    os.write(ready_fd, b"1")
    os.close(ready_fd)
    try:
        while True:
            for key, _mask in selector.select(0.125):
                if key.fileobj is server:
                    client, _address = server.accept()
                    client.setblocking(False)
                    clients[client] = bytearray()
                    selector.register(client, selectors.EVENT_READ)
                    continue
                client = key.fileobj
                chunk = client.recv(65536)
                if not chunk:
                    selector.unregister(client)
                    client.close()
                    clients.pop(client)
                    continue
                buffer = clients[client]
                buffer.extend(chunk)
                if len(buffer) > 2 * 1024 * 1024:
                    selector.unregister(client)
                    client.close()
                    clients.pop(client)
                    continue
                while b"\n" in buffer:
                    line, _, remainder = buffer.partition(b"\n")
                    buffer[:] = remainder
                    try:
                        value = json.loads(line)
                        if value.get("type") == "event":
                            renderer.event(value["event"])
                        elif value.get("type") == "output":
                            renderer.output(
                                base64.b64decode(value["data"]).decode("utf-8", "replace"),
                                sys.stdout if value.get("stream") == "stdout" else None,
                            )
                    except (ValueError, KeyError, TypeError):
                        continue
            owner_alive = process_alive(owner)
            if not owner_alive and not clients:
                break
    finally:
        renderer.close()
        for client in clients:
            client.close()
        selector.close()
        server.close()
        with contextlib.suppress(FileNotFoundError):
            path.unlink()
        # The bootstrap lock is no longer usable once the owning Make exits.
        with contextlib.suppress(FileNotFoundError):
            path.with_suffix(".lock").unlink()
    return 0


def supervise(argv=None, environment=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stage", required=True)
    parser.add_argument("--log-dir", type=Path)
    parser.add_argument("--hint")
    parser.add_argument("--stdout", choices=("result", "log"), default="result")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("-- 后必须提供要执行的命令")
    mode = os.environ.get("DOCS_PROGRESS", "auto")
    if mode not in ("auto", "plain", "off"):
        parser.error("DOCS_PROGRESS must be auto, plain or off")
    verbose = os.environ.get("DOCS_VERBOSE", "").lower() in ("1", "true", "yes")
    if args.log_dir is None:
        # The supervisor also runs dependency installation: its log location
        # must be available before Node and the YAML loader are installed.
        root = Path(__file__).resolve().parents[2]
        bootstrap = json.loads((root / "config/bootstrap.json").read_bytes())
        args.log_dir = root / bootstrap["site"]["buildCacheDir"] / "diagnostics/commands"
    ident = uuid.uuid4().hex
    stem = datetime.datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + ident
    raw_path = args.log_dir / (stem + ".log")
    handles = {}
    io_warning = None
    try:
        args.log_dir.mkdir(parents=True, exist_ok=True)
        for suffix in ("log", "stdout.log", "stderr.log", "events.ndjson"):
            file = args.log_dir / (stem + "." + suffix)
            handles[suffix] = open(os.open(file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb")
    except OSError as error:
        io_warning = str(error)
    try:
        session = os.environ.get("DOCS_TASK_SESSION")
        sink = SharedSink(session, mode, args.log_dir) if session else LocalSink(mode, args.log_dir, ident)
    except (OSError, ValueError):
        sink = LocalSink("plain" if mode != "off" else "off", args.log_dir, ident)
    tail = bytearray()
    lock = threading.RLock()
    io_failed = False
    last_output_event = 0
    sequence = 0
    known_pids = set()
    process_exited = threading.Event()
    drain_deadline = None

    def output(data, stream):
        nonlocal io_failed
        try:
            if stream == "stdout" and not sys.stdout.isatty():
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            else:
                sink.output(data, stream)
        except (OSError, ValueError):
            io_failed = True
            with contextlib.suppress(OSError):
                destination = sys.stdout.buffer if stream == "stdout" else sys.stderr.buffer
                destination.write(data)
                destination.flush()

    def event(value):
        nonlocal io_warning, sequence
        with lock:
            sequence += 1
            if value.get("type") != "health" and isinstance(value.get("pid"), int):
                known_pids.add(value["pid"])
            value = {
                **value,
                "version": 1,
                "invocation": ident,
                "sequence": sequence,
                "observedAt": time.monotonic(),
            }
            handle = handles.get("events.ndjson")
            if handle:
                try:
                    handle.write((json.dumps(value, ensure_ascii=False) + "\n").encode())
                    handle.flush()
                except OSError as error:
                    with contextlib.suppress(OSError):
                        handles.pop("events.ndjson").close()
                    io_warning = str(error)
                    output(f"[警告] 事件日志保存失败：{error}\n".encode(), "stderr")
            try:
                sink.event(value)
            except (OSError, ValueError):
                output(
                    f"[docs] {value.get('label') or value.get('message') or value.get('status', '')}\n".encode(),
                    "stderr",
                )

    def record(data, stream, expose):
        nonlocal io_warning, last_output_event
        with lock:
            now = time.monotonic()
            if now - last_output_event > 0.125:
                event({"type": "activity", "id": ident})
                last_output_event = now
            tail.extend(data[-TAIL_BYTES:])
            if len(tail) > TAIL_BYTES:
                del tail[:-TAIL_BYTES]
            for suffix in ("log", stream + ".log"):
                handle = handles.get(suffix)
                if handle:
                    try:
                        handle.write(data)
                        handle.flush()
                    except OSError as error:
                        with contextlib.suppress(OSError):
                            handles.pop(suffix).close()
                        io_warning = str(error)
                        output(f"[警告] 命令日志保存失败：{error}\n".encode(), "stderr")
            if expose or io_warning:
                output(data, stream)
            elif stream == "stderr" and "[进度]".encode() in data:
                # Our transport's emergency warning must remain visible even
                # when the event channel itself is the failing component.
                for line in data.splitlines():
                    if line.startswith("[进度]".encode()):
                        output(line + b"\n", "stderr")

    from tasks.task_commands import describe_command

    event(
        {
            "observation": describe_command(command, args.stage, os.getcwd()),
            "type": "begin",
            "id": ident,
            "label": args.stage,
            "log": str(raw_path),
            "events": str(args.log_dir / (stem + ".events.ndjson")),
        }
    )
    if io_warning:
        event({"type": "diagnostic", "level": "warning", "code": "LOG_IO", "message": io_warning})
    address, server = None, None
    try:
        event_directory = Path(tempfile.gettempdir()) / f"docs-events-{os.getuid()}"
        event_directory.mkdir(mode=0o700, exist_ok=True)
        if event_directory.is_symlink() or event_directory.stat().st_uid != os.getuid():
            raise OSError("unsafe task event directory")
        address = event_directory / (ident + ".sock")
        server = socket.socket(socket.AF_UNIX)
        server.bind(str(address))
        os.chmod(address, 0o600)
        server.listen(128)
        server.settimeout(0.02)
    except OSError as error:
        if server:
            server.close()
        server = None
        event(
            {
                "type": "diagnostic",
                "level": "warning",
                "code": "EVENT_CHANNEL",
                "message": f"结构化进度不可用，继续执行：{error}",
            }
        )
    done = threading.Event()
    env = environment() if environment else os.environ.copy()
    env.update(DOCS_TASK_PARENT=ident, DOCS_TASK_SUPERVISED="1")
    if server:
        env.update(DOCS_TASK_SOCKET=str(address), DOCS_TASK_TOKEN=ident)
    else:
        env.pop("DOCS_TASK_SOCKET", None)
        env.pop("DOCS_TASK_TOKEN", None)
    child = None
    caught_signal = None
    cancellation_started = None
    handlers = {}
    # SSH without a PTY need not deliver HUP when its caller disappears.
    # The child starts a private process group; keep its foreground session
    # owner explicitly. A caller using nohup has deliberately detached.
    hangup = signal.getsignal(signal.SIGHUP) != signal.SIG_IGN
    session_owner = None
    channel_disconnected, close_channel_watch = lambda: False, lambda: None
    if env.get("SSH_CONNECTION") and hangup:
        session_owner = os.getsid(0)
        if session_owner == os.getpid():
            session_owner = os.getppid()
        # A multiplexed sshd session can outlive one command channel.
        channel_disconnected, close_channel_watch = ssh_output_watch()
    code = 1
    started = time.monotonic()

    def forward(signum, frame):
        nonlocal caught_signal, cancellation_started
        if caught_signal is None:
            caught_signal = signum
            cancellation_started = time.monotonic()
        if child:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(child.pid, signum)

    def drain(pipe, stream):
        # A detached descendant can inherit stdout/stderr after its parent exits.
        # Nonblocking reads let the supervisor finish without killing that child.
        selector = selectors.DefaultSelector()
        fragment = False
        try:
            os.set_blocking(pipe.fileno(), False)
            selector.register(pipe, selectors.EVENT_READ)
            while True:
                if process_exited.is_set() and time.monotonic() >= drain_deadline:
                    event(
                        {
                            "type": "diagnostic",
                            "level": "warning",
                            "code": "OUTPUT_DRAIN",
                            "message": f"主进程已退出，但 {stream} 仍被后代持有；结束排空，保留已接收日志。",
                        }
                    )
                    break
                if not selector.select(0.1):
                    continue
                try:
                    data = os.read(pipe.fileno(), 65536)
                except BlockingIOError:
                    continue
                if not data:
                    break
                # Preserve interactive prompts, including stderr prompts from
                # tools otherwise kept in the raw log. Never infer task state.
                fragment = bool(
                    sys.stdin.isatty() and stream == "stderr" and (fragment or not data.endswith(b"\n"))
                )
                record(data, stream, stream == "stdout" and args.stdout == "result" or verbose or fragment)
                if data.endswith(b"\n"):
                    fragment = False
        finally:
            selector.close()
            pipe.close()

    def sample_health():
        try:
            from tasks.task_health import HealthSampler
        except ImportError:
            return
        sampler = HealthSampler()
        while not done.is_set() and not process_exited.is_set():
            with lock:
                pids = set(known_pids)
            if child:
                pids.add(child.pid)
            for observed in sampler.sample(pids, root=child.pid if child else None):
                event(observed)
            if process_exited.wait(5):
                break

    def drain_events():
        selector = selectors.DefaultSelector()
        server.setblocking(False)
        selector.register(server, selectors.EVENT_READ)
        clients = {}
        barrier = None
        sequences = {}

        def accept_event(raw, connection):
            nonlocal barrier
            try:
                value = json.loads(raw)
                if (
                    not isinstance(value, dict)
                    or value.get("version") != 1
                    or value.pop("token", None) != ident
                ):
                    return
                channel, ordered = value.get("channel"), value.get("channelSequence")
                if isinstance(channel, str) and isinstance(ordered, int):
                    if ordered <= sequences.get(channel, 0):
                        return
                    if len(sequences) < 128 or channel in sequences:
                        sequences[channel] = ordered
                if value.get("type") == "__close":
                    barrier = connection
                elif value.get("type") == "log":
                    record(value.get("message", "").encode(), "stderr", verbose)
                else:
                    event(value)
            except (OSError, ValueError, TypeError):
                pass

        def close(connection):
            with contextlib.suppress(Exception):
                selector.unregister(connection)
            clients.pop(connection, None)
            connection.close()

        try:
            while not done.is_set():
                for key, _mask in selector.select(0.1):
                    if key.fileobj is server:
                        connection, _ = server.accept()
                        connection.setblocking(False)
                        if len(clients) >= 128:
                            connection.close()
                            continue
                        clients[connection] = bytearray()
                        selector.register(connection, selectors.EVENT_READ)
                        continue
                    connection = key.fileobj
                    try:
                        chunk = connection.recv(65536)
                    except OSError:
                        close(connection)
                        continue
                    buffer = clients[connection]
                    if not chunk:
                        if buffer:  # v1 single JSON event ending at EOF.
                            accept_event(bytes(buffer), connection)
                            buffer.clear()
                        if connection is not barrier:
                            close(connection)
                        else:
                            selector.unregister(connection)
                        continue
                    buffer.extend(chunk)
                    while b"\n" in buffer:
                        line, _, remainder = buffer.partition(b"\n")
                        buffer[:] = remainder
                        if len(line) <= 4096:
                            accept_event(line, connection)
                    if len(buffer) > 4096:
                        close(connection)
                # Child producers have exited and their streams have drained.
                # A barrier on a different socket must not overtake queued EOFs.
                if barrier is not None and all(c is barrier for c in clients):
                    with contextlib.suppress(OSError):
                        barrier.sendall(b"1")
                    done.set()
        finally:
            for connection in list(clients):
                close(connection)
            selector.close()

    readers = []
    try:
        signals = [signal.SIGINT, signal.SIGTERM]
        if hangup:
            signals.append(signal.SIGHUP)
        for signum in signals:
            handlers[signum] = signal.signal(signum, forward)
        child = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, start_new_session=True
        )
        if caught_signal is not None:
            forward(caught_signal, None)
        event({"type": "update", "id": ident, "pid": child.pid})
        for function, arguments in (
            (drain, (child.stdout, "stdout")),
            (drain, (child.stderr, "stderr")),
            *(([(drain_events, ())]) if server else []),
        ):
            thread = threading.Thread(target=function, args=arguments, daemon=True)
            readers.append(thread)
            thread.start()
        health_thread = threading.Thread(target=sample_health, daemon=True)
        health_thread.start()
        while True:
            try:
                code = child.wait(timeout=0.5)
                break
            except subprocess.TimeoutExpired:
                if caught_signal is None and (
                    (session_owner is not None and not process_alive(session_owner)) or channel_disconnected()
                ):
                    forward(signal.SIGHUP, None)
                if (
                    cancellation_started is not None
                    and time.monotonic() - cancellation_started >= CANCELLATION_GRACE_SECONDS
                ):
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
        drain_deadline = time.monotonic() + 2
        process_exited.set()
        for thread in readers[:2]:
            thread.join()
        # A FIFO barrier drains already submitted events and wakes accept(),
        # avoiding a polling timeout on every short command.
        try:
            if not server:
                raise OSError("no event channel")
            with socket.socket(socket.AF_UNIX) as closing_socket:
                closing_socket.settimeout(1)
                closing_socket.connect(str(address))
                closing_socket.sendall(json.dumps({"version": 1, "token": ident, "type": "__close"}).encode())
                closing_socket.shutdown(socket.SHUT_WR)
                closing_socket.recv(1)
        except OSError:
            done.set()
        if server:
            server.close()
            readers[-1].join(timeout=1)
    except OSError as error:
        event({"type": "diagnostic", "code": "COMMAND_START_FAILED", "message": str(error)})
    finally:
        close_channel_watch()
        done.set()
        if server:
            server.close()
        if address:
            with contextlib.suppress(FileNotFoundError):
                address.unlink()
        for signum, handler in handlers.items():
            signal.signal(signum, handler)
    if code != 0:
        kind = "INTERRUPTED" if caught_signal else "COMMAND_FAILED"
        event(
            {
                "type": "diagnostic",
                "code": kind,
                "context": args.stage,
                "message": f"{args.stage}：退出码 {code}",
            }
        )
        if not verbose:
            text = bytes(tail).decode("utf-8", "replace")
            lines = text.splitlines()
            useful = [line for line in lines if line.strip()]
            if useful:
                # A small fallback, not another complete log dump.
                output(("\n".join(useful[-8:])[:4000] + "\n").encode(), "stderr")
        if args.hint:
            output(("处理：" + args.hint + "\n").encode(), "stderr")
    event(
        {
            "type": "end",
            "id": ident,
            "status": "cancelled" if caught_signal else "success" if code == 0 else "failed",
            "log": str(raw_path),
            "events": str(args.log_dir / (stem + ".events.ndjson")),
            "command": command,
            "cwd": os.getcwd(),
            "verbose": verbose,
        }
    )
    report = {
        "version": 1,
        "stage": args.stage,
        "command": command,
        "cwd": os.getcwd(),
        "exitCode": code,
        "seconds": time.monotonic() - started,
        "signal": caught_signal,
        "log": str(raw_path),
        "ioWarning": io_warning,
    }
    try:
        with open(
            os.open(args.log_dir / (stem + ".json"), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w"
        ) as report_file:
            json.dump(report, report_file, ensure_ascii=False, indent=2)
            report_file.write("\n")
    except OSError:
        pass
    for handle in handles.values():
        with contextlib.suppress(OSError):
            handle.close()
    sink.close()
    if caught_signal:
        return 128 + caught_signal
    return 128 - code if code < 0 else code


if __name__ == "__main__":
    if sys.argv[1:2] == ["--presenter"]:
        raise SystemExit(
            presenter(
                sys.argv[2],
                int(sys.argv[3]),
                sys.argv[4],
                int(sys.argv[5]),
                sys.argv[6] if len(sys.argv) > 6 else None,
            )
        )
    raise SystemExit(supervise())
