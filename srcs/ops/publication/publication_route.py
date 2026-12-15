"""Keep a publication relay's secret on the host where it was configured."""

import atexit
import contextlib
import functools
import json
import os
import queue
import shlex
import subprocess
import threading
from concurrent.futures import Future
from concurrent.futures import TimeoutError as FutureTimeout

from cluster_http import environment
from host_config import load_host_config
from network_relay import ssh_argv

RELAY_IDENTITY = ("airi-docs-ssh-signer", "airi-docs-ssh-signer")


def relay_settings():
    value = load_host_config().get("publish", {}).get("relay") or {}
    if not isinstance(value, dict):
        raise ValueError("publish.relay must specify ssh, project and optional python")
    return value


# The remote side checks the signed scope using its own publication config.
# Only a request-specific authorization is returned over SSH. The secret
# never enters the build snapshot, client environment or upload worker spec.
SIGNER = """
import json, re, sys
from pathlib import Path
from urllib.parse import urlsplit, unquote
sys.path.insert(0,"srcs/ops" if Path("srcs/ops/upload_to_s3.py").is_file() else "scripts")
import upload_to_s3 as up
from botocore.auth import S3SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials
ak, sk = up._load_local_credentials() if hasattr(up, "_load_local_credentials") else up._load_credentials()
if not ak or not sk:
    print(json.dumps({"error":"publication credentials missing on relay"}),flush=True)
    sys.exit(1)
endpoint=urlsplit(up._ENDPOINT)
for line in sys.stdin:
    sequence=None
    try:
        msg=json.loads(line)
        sequence=msg["id"]
        url=urlsplit(msg["url"])
        target=unquote(url.path)
        bucket="/"+up._BUCKET
        if (url.scheme,url.netloc)!=(endpoint.scheme,endpoint.netloc) or url.fragment or not (target==bucket or target.startswith(bucket+"/")) or any(p in {".",".."} for p in target.split("/")):
            raise ValueError("request outside configured publication bucket")
        if msg["method"] not in {"GET","HEAD","PUT","POST","DELETE"} or msg["region"]!=up._REGION:
            raise ValueError("unexpected publication request")
        if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z",msg["date"]):
            raise ValueError("invalid request date")
        headers=msg["headers"]
        if any(k.lower() in {"authorization", "proxy-authorization", "x-amz-security-token"} for k,v in headers):
            raise ValueError("unexpected authorization header")
        if any(k.lower()=="host" and v!=endpoint.netloc for k,v in headers):
            raise ValueError("unexpected request host")
        req=AWSRequest(method=msg["method"],url=msg["url"])
        for key,value in headers: req.headers.add_header(key,value)
        req.context["timestamp"]=msg["date"]
        auth=S3SigV4Auth(Credentials(ak,sk),"s3",msg["region"])
        canonical=auth.canonical_request(req)
        signature=auth.signature(auth.string_to_sign(req,canonical),req)
        auth._inject_signature_to_request(req,signature)
        print(json.dumps({"id":sequence,"authorization":req.headers["Authorization"]}),flush=True)
    except (KeyError,TypeError,ValueError) as exc:
        print(json.dumps({"id":sequence,"error":str(exc)}),flush=True)
"""


class Signer:
    def __init__(self):
        settings = relay_settings()
        project = settings["project"]
        if not os.path.isabs(project):
            raise ValueError("publication relay project must be an absolute path")
        self.lock = threading.Lock()
        self.pending = queue.SimpleQueue()
        self.sequence = 0
        program = shlex.join([settings.get("python", "python3"), "-B", "-u", "-c", SIGNER])
        self.process = subprocess.Popen(
            [*ssh_argv(settings["ssh"]), "cd " + shlex.quote(project) + " && exec " + program],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        self.reader = threading.Thread(target=self._receive, name="publication-signer", daemon=True)
        self.reader.start()

    def _receive(self):
        # The peer emits exactly one line per request, in input order. Drain
        # stdout independently so a slow round trip never holds the write lock.
        failure = None
        while (item := self.pending.get()) is not None:
            sequence, reply = item
            if failure is None:
                try:
                    line = self.process.stdout.readline()
                    if not line:
                        raise ConnectionError("publication relay signer closed its connection")
                    response = json.loads(line)
                    if response.get("id") != sequence:
                        raise RuntimeError(response.get("error") or "unexpected publication relay reply")
                    if "error" in response:
                        reply.set_exception(RuntimeError("publication relay signer: " + response["error"]))
                    else:
                        reply.set_result(response["authorization"])
                    continue
                except OSError as error:
                    failure = (ConnectionError, str(error))
                except (ValueError, KeyError, TypeError, AttributeError, RuntimeError) as error:
                    failure = (RuntimeError, str(error))
                self.process.kill()
            kind, reason = failure
            reply.set_exception(kind(reason))

    def close(self):
        with self.lock:
            try:
                self.process.stdin.close()
            except BrokenPipeError:
                pass
            self.pending.put(None)
        try:
            self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self.reader.join()
        self.process.stdout.close()

    def sign(self, request, region):
        message = {
            "method": request.method,
            "url": request.url,
            "region": region,
            "date": request.context["timestamp"],
            "headers": [
                (k, v.decode("utf-8") if isinstance(v, bytes) else v) for k, v in request.headers.items()
            ],
        }
        reply = Future()
        with self.lock:
            if self.process.stdin.closed:
                raise ConnectionError("publication relay signer is closed")
            self.sequence += 1
            line = json.dumps({**message, "id": self.sequence}) + "\n"
            self.pending.put((self.sequence, reply))
            try:
                self.process.stdin.write(line)
                self.process.stdin.flush()
            except OSError:
                self.process.kill()
                raise
        try:
            return reply.result(timeout=30)
        except FutureTimeout:
            self.process.kill()
            raise TimeoutError("publication relay signer did not respond") from None


class ReconnectingSigner:
    def __init__(self):
        self.lock = threading.Lock()
        self.connection = None

    def sign(self, request, region):
        for attempt in range(2):
            with self.lock:
                if self.connection is None:
                    self.connection = Signer()
                connection = self.connection
            try:
                return connection.sign(request, region)
            except (ConnectionError, TimeoutError):
                with self.lock:
                    retired = self.connection is connection
                    if retired:
                        self.connection = None
                if retired:
                    connection.close()
                # Only a signature has been requested. The HTTP operation is
                # still owned by botocore and has not been sent.
                if attempt:
                    raise

    def close(self):
        with self.lock:
            connection, self.connection = self.connection, None
        if connection is not None:
            connection.close()


_lock = threading.Lock()
_lifetime = contextlib.ExitStack()
atexit.register(_lifetime.close)


@functools.lru_cache(maxsize=None)
def _proxies(endpoint, preferred):
    env = _lifetime.enter_context(environment([endpoint], os.environ, preferred_relay=preferred))
    proxy = env.get("AIRI_DOCS_CLUSTER_PROXY")
    return {"http": proxy, "https": proxy} if proxy else {}


def client_options(endpoint, signature, credentials):
    from botocore.auth import AUTH_TYPE_MAPS, S3SigV4Auth

    remote = credentials == RELAY_IDENTITY
    with _lock:
        proxies = _proxies(endpoint, relay_settings().get("ssh") if remote else None)
        if remote and "airi-ssh-s3v4" not in AUTH_TYPE_MAPS:
            signer = ReconnectingSigner()
            _lifetime.callback(signer.close)

            class RelayS3Auth(S3SigV4Auth):
                def _inject_signature_to_request(self, request, _signature):
                    request.headers["Authorization"] = signer.sign(request, self._region_name)

                def signature(self, _string_to_sign, _request):
                    return ""

            AUTH_TYPE_MAPS["airi-ssh-s3v4"] = RelayS3Auth
    if remote and signature != "s3v4":
        raise ValueError("publication relay requires the S3 SigV4 configuration")
    return {
        "signature_version": "airi-ssh-s3v4" if remote else signature,
        "proxies": proxies,
        **({"s3": {"addressing_style": "path"}} if remote else {}),
    }
