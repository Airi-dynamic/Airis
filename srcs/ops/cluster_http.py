"""Command-scoped HTTP transport for tools that fetch dependencies themselves."""

import argparse
import contextlib
import functools
import http.client
import os
import re
import select
import shlex
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from host_config import internal_host
from network_relay import relay_candidates, ssh_argv

# The peer opens only this connection. Bytes are carried over SSH rather
# than requiring a public proxy service or SSH TCP-forwarding permission.
BRIDGE = """
import os, socket, sys, threading
s = socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=8)
s.settimeout(None)
os.write(1,b"+")
def write():
    try:
        while data := os.read(0,65536): s.sendall(data)
        s.shutdown(socket.SHUT_WR)
    except OSError: pass
threading.Thread(target=write, daemon=True).start()
while data := s.recv(65536):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
"""


def endpoint(value):
    url = urllib.parse.urlsplit(value)
    host = url.hostname
    if url.scheme not in {"http", "https"} or not host or not internal_host(host):
        return None
    return host, url.port or {"http": 80, "https": 443}[url.scheme]


@functools.lru_cache(maxsize=128)
def direct(host, port):
    connection = (http.client.HTTPSConnection if port == 443 else http.client.HTTPConnection)(
        host, port, timeout=3
    )
    try:
        connection.request("HEAD", "/")
        connection.getresponse().close()
        return True
    except ssl.SSLCertVerificationError:
        raise
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


class Relay:
    def __init__(self, directory, preferred=None):
        self.directory = directory
        peers = relay_candidates()
        self.peers = list(dict.fromkeys([preferred, *peers])) if preferred else peers
        self.routes = {}
        self.lock = threading.Lock()
        # OpenSSH commonly allows ten sessions per upstream connection.
        self.slots = threading.BoundedSemaphore(6)
        self.masters = {}

    def command(self, peer):
        return [*ssh_argv(peer)[:-1], "-S", str(self.directory / str(self.peers.index(peer))), *["--", peer]]

    def ready(self, peer):
        if peer not in self.masters or self.masters[peer].poll() is not None:
            base = self.command(peer)
            proc = subprocess.Popen(
                [*base[:-2], "-MNT", *base[-2:]],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            self.masters[peer] = proc
            try:
                # The check is through the control socket after ssh publishes it.
                if proc.wait(timeout=0.2) is not None:
                    return False
            except subprocess.TimeoutExpired:
                pass
        return True

    def route(self, host, port, excluded=()):
        key = host, port
        with self.lock:
            known = self.routes.get(key)
            if known and known not in excluded:
                return known
            probe = (
                "import http.client,sys; p=int(sys.argv[2]);"
                "c=(http.client.HTTPSConnection if p==443 else http.client.HTTPConnection)(sys.argv[1],p,timeout=5);"
                "c.request('HEAD','/'); c.getresponse().close()"
            )
            for peer in self.peers:
                if peer in excluded or not self.ready(peer):
                    continue
                command = shlex.join(["python3", "-c", probe, host, str(port)])
                try:
                    result = subprocess.run([*self.command(peer), command], capture_output=True, timeout=18)
                except subprocess.TimeoutExpired:
                    continue
                if result.returncode == 0:
                    self.routes[key] = peer
                    print(f"[network:relay] {host}:{port} via {peer}", file=sys.stderr, flush=True)
                    return peer
            raise OSError(f"no configured SSH peer can reach {host}:{port} ({', '.join(self.peers)})")

    def close(self):
        for proc in self.masters.values():
            if proc.poll() is None:
                proc.terminate()
            proc.wait()

    @contextlib.contextmanager
    def connect(self, host, port):
        if not internal_host(host) or direct(host, port):
            with socket.create_connection((host, port), timeout=8) as conn:
                conn.settimeout(None)
                with conn.makefile("rb", buffering=0) as reader:
                    yield reader, conn.sendall, lambda: conn.shutdown(socket.SHUT_WR)
            return
        with self.slots:
            excluded = set()
            while True:
                peer = self.route(host, port, excluded)
                with subprocess.Popen(
                    [*self.command(peer), shlex.join(["python3", "-u", "-c", BRIDGE, host, str(port)])],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    bufsize=0,
                ) as proc:
                    try:
                        if select.select([proc.stdout], [], [], 18)[0] and proc.stdout.read(1) == b"+":

                            def send(data):
                                view = memoryview(data)
                                while view:
                                    view = view[os.write(proc.stdin.fileno(), view) :]

                            # A caller may be sending a mutation. Try another
                            # host only before exposing this open connection.
                            yield proc.stdout, send, proc.stdin.close
                            return
                    finally:
                        if proc.poll() is None:
                            proc.terminate()
                excluded.add(peer)
                with self.lock:
                    if self.routes.get((host, port)) == peer:
                        self.routes.pop((host, port))


class Handler(BaseHTTPRequestHandler):
    rbufsize = 0
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        url = urllib.parse.urlsplit("//" + self.path)
        if not url.hostname or url.username or url.path or not url.port:
            self.send_error(400)
            return
        self.exchange(url.hostname, url.port)

    def forward(self):
        url = urllib.parse.urlsplit(self.path)
        if url.scheme != "http" or not url.hostname or url.username:
            self.send_error(400)
            return
        target = urllib.parse.urlunsplit(("", "", url.path or "/", url.query, ""))
        headers = [f"{self.command} {target} HTTP/1.1", "Connection: close"]
        headers.extend(
            f"{key}: {value}"
            for key, value in self.headers.items()
            if key.lower() not in {"connection", "proxy-connection", "proxy-authorization"}
        )
        self.exchange(url.hostname, url.port or 80, ("\r\n".join(headers) + "\r\n\r\n").encode("latin1"))

    do_GET = do_HEAD = do_PUT = do_POST = do_DELETE = forward

    def exchange(self, host, port, headers=None):
        self.close_connection = True
        if not re.fullmatch(r"[A-Za-z0-9.-]+", host) or port not in {80, 443}:
            self.send_error(403)
            return
        started = False
        try:
            with self.server.relay.connect(host, port) as (reader, write, finish):
                if headers is None:
                    self.send_response_only(200, "Connection established")
                    self.end_headers()
                else:
                    write(headers)
                started = True

                def upload():
                    try:
                        while data := self.connection.recv(65536):
                            write(data)
                        finish()
                    except (OSError, ValueError):
                        pass

                thread = threading.Thread(target=upload, daemon=True)
                thread.start()
                try:
                    while data := reader.read(65536):
                        self.connection.sendall(data)
                finally:
                    with contextlib.suppress(OSError):
                        self.connection.shutdown(socket.SHUT_RDWR)
        except OSError as error:
            if not started:
                print(f"[network:relay] {error}", file=sys.stderr, flush=True)
                with contextlib.suppress(OSError):
                    self.send_error(502, "cluster route unavailable")


class Proxy(ThreadingHTTPServer):
    request_queue_size = socket.SOMAXCONN


@contextlib.contextmanager
def environment(urls, base, *, preferred_relay=None):
    targets = list(dict.fromkeys(filter(None, map(endpoint, urls))))
    if not targets or base.get("AIRI_DOCS_CLUSTER_PROXY") or all(direct(*item) for item in targets):
        yield base
        return
    with tempfile.TemporaryDirectory(prefix="docs-ssh-") as directory:
        relay = Relay(Path(directory), preferred_relay)
        try:
            for host, port in targets:
                if not direct(host, port):
                    relay.route(host, port)
            with Proxy(("127.0.0.1", 0), Handler) as proxy:
                proxy.relay = relay
                worker = threading.Thread(target=proxy.serve_forever, daemon=True)
                worker.start()
                url = f"http://127.0.0.1:{proxy.server_port}"
                bypass = "localhost,127.0.0.1,::1"
                try:
                    yield {
                        **base,
                        "AIRI_DOCS_CLUSTER_PROXY": url,
                        "HTTP_PROXY": url,
                        "HTTPS_PROXY": url,
                        "http_proxy": url,
                        "https_proxy": url,
                        "NO_PROXY": bypass,
                        "no_proxy": bypass,
                    }
                finally:
                    proxy.shutdown()
                    worker.join()
        finally:
            relay.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", action="append", default=[])
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("a command is required")
    try:
        with environment(args.url, os.environ) as env:
            raise SystemExit(subprocess.call(command, env=env))
    except OSError as error:
        raise SystemExit(str(error)) from None
