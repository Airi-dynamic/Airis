#!/usr/bin/env python3
"""One producer transport; configured S3 and loopback differ only in client.

Configured transport requires an explicit publication request. Ordinary builds
only enter the opt-in loopback adapter and never load real credentials.
"""

import contextlib
import errno
import hashlib
import http.server
import json
import os
import resource
import socket
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
import xml.etree.ElementTree as ET
from pathlib import Path

import publication_manifest as manifest


def now():
    return time.time_ns() / 1_000_000


def memory_metrics():
    inherited = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
    if sys.platform.startswith("linux"):
        status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines())
        return {
            "peakRssBytes": int(status["VmHWM"].split()[0]) * 1024,
            "rssBytes": int(status["VmRSS"].split()[0]) * 1024,
            "peakRssSource": "linux-proc-vmhwm",
            "rusageMaxRssBytes": inherited,
        }
    return {
        "peakRssBytes": inherited,
        "peakRssSource": "rusage-includes-pre-exec-high-water",
        "rusageMaxRssBytes": inherited,
    }


def is_encoding_probe(key):
    return "/.airi-probe/" in "/" + key


class LoopbackServer(http.server.ThreadingHTTPServer):
    request_queue_size = socket.SOMAXCONN


class LoopbackStore:
    def __init__(self, report, fail_key=None, *, lazy=False):
        self.report = Path(report)
        self.directory = Path(report + ".objects")
        self.directory.mkdir(parents=True, exist_ok=True)
        self.fail_key = fail_key
        self.content_addressed = lambda key: False
        self.receipt_generation = lambda: None
        self.lock = threading.Lock()
        self.stats = {
            "requests": {"PUT": 0, "HEAD": 0, "GET": 0, "POST": 0},
            "bytes": 0,
            "firstPutAtMs": None,
            "firstMutablePutAtMs": None,
            "closedAtMs": None,
            "stagedUploaded": 0,
            "stagedUnchanged": 0,
            "stageBatches": 0,
            "committed": False,
            "listenerStarted": False,
            "transportClientStarted": False,
            "errors": [],
            "startedAtMs": now(),
        }
        store = self
        # Serialize a key's body and metadata together; unrelated uploads can
        # write concurrently just as they would at the configured destination.
        object_locks = [threading.Lock() for _ in range(256)]

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_PUT(self):
                if self.headers.get("Content-Length") is None:
                    self.send_error(411)
                    return
                try:
                    length = int(self.headers["Content-Length"])
                    if length < 0:
                        raise ValueError
                except ValueError:
                    self.send_error(400, "Invalid Content-Length")
                    return
                key = urllib.parse.unquote(urllib.parse.urlparse(self.path).path).lstrip("/")
                rejected = store.fail_key and store.fail_key in key
                with store.lock:
                    store.stats["requests"]["PUT"] += 1
                    if not is_encoding_probe(key):
                        if store.stats["firstPutAtMs"] is None:
                            store.stats["firstPutAtMs"] = now()
                            store.stats["firstPutReceiptGeneration"] = store.receipt_generation()
                        if not store.content_addressed(key):
                            store.stats["firstMutablePutAtMs"] = store.stats["firstMutablePutAtMs"] or now()
                name = hashlib.sha256(key.encode()).hexdigest()
                fd, temporary = tempfile.mkstemp(dir=store.directory, prefix=".upload-")
                try:
                    with os.fdopen(fd, "wb") as upload:
                        remaining = length
                        while remaining:
                            chunk = self.rfile.read(min(remaining, 256 * 1024))
                            if not chunk:
                                self.close_connection = True
                                break
                            remaining -= len(chunk)
                            if not rejected:
                                upload.write(chunk)
                    if not remaining and not rejected:
                        # Readers can still fetch the previous object throughout
                        # a slow or interrupted upload to this same key.
                        with object_locks[int(name[:2], 16)]:
                            os.replace(temporary, store.directory / name)
                            (store.directory / (name + ".json")).write_text(
                                json.dumps({"key": key, "headers": dict(self.headers)})
                            )
                        with store.lock:
                            store.stats["bytes"] += length
                finally:
                    Path(temporary).unlink(missing_ok=True)
                self.send_response(400 if remaining or rejected else 200)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def forbidden(self):
                with store.lock:
                    store.stats["requests"][self.command] += 1
                self.send_response(405)
                self.send_header("Content-Length", "0")
                self.end_headers()

            do_HEAD = forbidden

            def do_GET(self):
                key = urllib.parse.unquote(urllib.parse.urlparse(self.path).path).lstrip("/")
                name = hashlib.sha256(key.encode()).hexdigest()
                with store.lock:
                    store.stats["requests"]["GET"] += 1
                with object_locks[int(name[:2], 16)]:
                    data_file = store.directory / name
                    metadata_file = store.directory / (name + ".json")
                    if data_file.is_file() and metadata_file.is_file():
                        data = data_file.read_bytes()
                        headers = json.loads(metadata_file.read_bytes())["headers"]
                    else:
                        data, headers = None, {}
                self.send_response(200 if data is not None else 404)
                self.send_header("Content-Length", str(len(data) if data is not None else 0))
                for header, value in headers.items():
                    lower = header.lower()
                    if lower in {"content-type", "content-encoding", "cache-control"} or lower.startswith(
                        "x-amz-meta-"
                    ):
                        self.send_header(header, value)
                self.end_headers()
                if data is not None:
                    self.wfile.write(data)

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                bucket = urllib.parse.urlparse(self.path).path.strip("/")
                deleted = ET.Element("DeleteResult", xmlns="http://s3.amazonaws.com/doc/2006-03-01/")
                with store.lock:
                    store.stats["requests"]["POST"] += 1
                for entry in ET.fromstring(body).iter():
                    if entry.tag.rsplit("}", 1)[-1] != "Key":
                        continue
                    name = hashlib.sha256((bucket + "/" + entry.text).encode()).hexdigest()
                    with object_locks[int(name[:2], 16)]:
                        (store.directory / name).unlink(missing_ok=True)
                        (store.directory / (name + ".json")).unlink(missing_ok=True)
                    ET.SubElement(ET.SubElement(deleted, "Deleted"), "Key").text = entry.text
                encoded = ET.tostring(deleted)
                self.send_response(200)
                self.send_header("Content-Type", "application/xml")
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        self.address = Path(report + ".endpoint.json")
        self.port = json.loads(self.address.read_bytes())["port"] if self.address.exists() else 0
        if not isinstance(self.port, int) or not 0 <= self.port < 65536:
            raise ValueError("invalid persistent loopback port")
        self.handler, self.server, self.thread = Handler, None, None
        self.endpoint = self.destination_endpoint
        if not lazy or not self.port:
            self.activate()

    @property
    def destination_endpoint(self):
        return "http://127.0.0.1:" + str(self.port)

    def activate(self):
        if self.server is not None:
            return
        # The recorded endpoint identifies the same object store even if an
        # unrelated socket has taken its port. Connect only to our own listener.
        try:
            self.server = LoopbackServer(("127.0.0.1", self.port), self.handler)
        except OSError as error:
            if error.errno != errno.EADDRINUSE or not self.port:
                raise
            self.server = LoopbackServer(("127.0.0.1", 0), self.handler)
        self.server.daemon_threads = True
        self.endpoint = "http://127.0.0.1:" + str(self.server.server_port)
        if not self.port:
            self.address.write_text(json.dumps({"port": self.server.server_port}))
            self.port = self.server.server_port
        self.stats["listenerStarted"] = True
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
        )
        self.thread.start()

    def save(self):
        with self.lock:
            value = {
                **self.stats,
                "endpoint": self.endpoint,
                "finishedAtMs": now(),
                "cpuSeconds": resource.getrusage(resource.RUSAGE_SELF).ru_utime
                + resource.getrusage(resource.RUSAGE_SELF).ru_stime,
                **memory_metrics(),
                "readBlocks": resource.getrusage(resource.RUSAGE_SELF).ru_inblock,
                "writeBlocks": resource.getrusage(resource.RUSAGE_SELF).ru_oublock,
            }
            temporary = self.report.with_name(self.report.name + ".tmp")
            temporary.write_text(json.dumps(value, sort_keys=True) + "\n")
            os.replace(temporary, self.report)

    def close(self):
        self.save()
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join()


class DeferredClient:
    """No SDK, credential read or socket until transfer needs an operation."""

    def __init__(self, factory):
        self.factory, self.client, self.lock = factory, None, threading.Lock()

    def __getattr__(self, name):
        with self.lock:
            if self.client is None:
                self.client = self.factory()
        return getattr(self.client, name)

    def close(self):
        if self.client is not None:
            self.client.close()


class ConfiguredStore:
    """Existing CLI client with the same producer timing/result interface."""

    def __init__(self, endpoint, report=None):
        self.endpoint = endpoint
        self.report = Path(report) if report else None
        self.lock = threading.Lock()
        self.stats = {
            "requests": {"PUT": 0, "HEAD": 0, "GET": 0, "POST": 0},
            "bytes": 0,
            "firstPutAtMs": None,
            "firstMutablePutAtMs": None,
            "closedAtMs": None,
            "stagedUploaded": 0,
            "stagedUnchanged": 0,
            "stageBatches": 0,
            "committed": False,
            "errors": [],
            "startedAtMs": now(),
        }

    def save(self):
        self.stats.update(
            endpoint=self.endpoint,
            finishedAtMs=now(),
            cpuSeconds=resource.getrusage(resource.RUSAGE_SELF).ru_utime
            + resource.getrusage(resource.RUSAGE_SELF).ru_stime,
            **memory_metrics(),
            readBlocks=resource.getrusage(resource.RUSAGE_SELF).ru_inblock,
            writeBlocks=resource.getrusage(resource.RUSAGE_SELF).ru_oublock,
        )
        if self.report:
            self.report.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.report.with_name(self.report.name + ".tmp")
            temporary.write_text(json.dumps(self.stats, sort_keys=True) + "\n")
            os.replace(temporary, self.report)

    close = save

    def measure(self, client):
        store = self

        class MeasuredClient:
            def head_object(self, **options):
                with store.lock:
                    store.stats["requests"]["HEAD"] += 1
                return client.head_object(**options)

            def get_object(self, **options):
                with store.lock:
                    store.stats["requests"]["GET"] += 1
                return client.get_object(**options)

            def put_object(self, **options):
                with store.lock:
                    store.stats["requests"]["PUT"] += 1
                    if not is_encoding_probe(options["Key"]):
                        store.stats["firstPutAtMs"] = store.stats["firstPutAtMs"] or now()
                        if "immutable" not in options.get("CacheControl", ""):
                            store.stats["firstMutablePutAtMs"] = store.stats["firstMutablePutAtMs"] or now()
                result = client.put_object(**options)
                with store.lock:
                    store.stats["bytes"] += len(options["Body"])
                return result

            def close(self):
                client.close()

            def __getattr__(self, name):
                return getattr(client, name)

        return MeasuredClient()


def run(lines, respond):
    init = json.loads(next(lines))
    if init.get("operation") != "init":
        raise ValueError("pipeline requires initialization")
    # Import policy helpers only after receiving the captured configuration.
    import config as captured_config

    # This module may execute inside a frozen runtime whose .cache is a link
    # into the origin. Bootstrap the captured origin before uploader import;
    # receipt admission must inspect real origin paths, never weaken redirects.
    captured_config._PROJECT_ROOT = Path(init["root"])
    captured_config._cache = init["publication"]["config"]
    os.environ["AIRI_COMPILER_OUTPUT_ROOT"] = init["outputRoot"]
    with manifest.captured_publication_policy(init["publication"]):
        import upload_to_s3 as upload
    target = init.get("target")
    if not isinstance(target, dict):
        raise ValueError("pipeline requires an explicit publication target and scope")
    if target.get("kind") not in {"loopback", "configured", "website"}:
        raise ValueError("unknown publication transport")
    website = None
    if target["kind"] == "website" and (
        "--all" not in target.get("args", [])
        or any(arg not in {"--all", "--dry-run"} for arg in target.get("args", []))
    ):
        raise ValueError("website publication requires an explicit full release")
    args = upload.argument_parser().parse_args(target.get("args", []))
    if args.delete_target or args.accepted_plan or args.force_upload:
        raise ValueError("producer transport requires an ordinary publication scope")
    report = Path(init["report"]) if init.get("report") else None
    if report and (not report.is_absolute() or report.resolve() != report):
        raise ValueError("publication report must be an absolute real path")
    upload._PROJECT_ROOT = init["root"]
    upload._DIST_DIR = init["outputRoot"]
    upload._CFG = init["publication"]["config"]
    upload._FROZEN_PUBLICATION = init["publication"]
    upload._REMOTE_PREFIX = "pre/" if args.pre else ""
    upload._BUCKET = upload._CFG["s3"]["bucket"]
    upload._CACHE_CONTROL = upload._CFG["s3"]["cacheControl"]
    upload._INDEX_FILE = upload._CFG["site"]["indexFile"]
    upload._RELEASE_FILE = upload._CFG["site"]["releaseFile"]
    upload._COMPRESS_ENABLED = args.compress == "on"
    upload._PAGE_RECORD_GZIP = False
    upload._UPLOAD_WORKERS = max(1, min(upload._UPLOAD_WORKERS, init.get("workers", 1)))
    if target["kind"] == "website":
        from publish_website import WebsitePublication

        website = WebsitePublication(
            upload, target["stageId"], dry_run=args.dry_run, owner_pid=target.get("ownerPid")
        )
        store = ConfiguredStore(str(website.root), report)
        client = None
    elif target["kind"] == "loopback":
        if not report:
            raise ValueError("loopback publication requires its persistent report path")
        store = LoopbackStore(str(report), init.get("failKey"), lazy=True)
        upload._ENDPOINT = store.destination_endpoint

        def connect():
            import boto3
            from botocore.config import Config

            store.activate()
            client = boto3.client(
                "s3",
                endpoint_url=store.endpoint,
                aws_access_key_id="local-only",
                aws_secret_access_key="local-only",
                region_name="us-east-1",
                config=Config(
                    proxies={},
                    retries={"max_attempts": 0},
                    s3={"addressing_style": "path"},
                    max_pool_connections=upload._UPLOAD_WORKERS,
                ),
            )
            store.stats["transportClientStarted"] = True
            return client

        client = DeferredClient(connect)
    else:
        store = ConfiguredStore(upload._ENDPOINT, report)
        if args.dry_run:
            client = None
        else:

            def connect():
                ak, sk = upload._load_credentials()
                if not ak or not sk:
                    raise ValueError("publication credentials are unavailable")
                client = store.measure(upload._create_client(ak, sk))
                store.stats["transportClientStarted"] = True
                return client

            client = DeferredClient(connect)
    store.content_addressed = upload._content_addressed
    target_scope = str(report) if target["kind"] == "loopback" else None
    artifact = Path(init["artifactRoot"])
    cache = Path(init["root"]) / upload._CFG["site"]["buildCacheDir"] / "compiler"
    scoped = None

    def producer_cache():
        nonlocal scoped
        if scoped is None:
            scoped = cache / manifest.sha(str(Path(upload._DIST_DIR).resolve()).encode())[:16]
            if artifact not in {scoped, cache / "shared"} or artifact.resolve() != artifact:
                raise ValueError("invalid simulation CAS root")
        return scoped

    def receipt_generation():
        try:
            return json.loads((producer_cache() / "state.json").read_bytes()).get("generation")
        except FileNotFoundError:
            return None

    store.receipt_generation = receipt_generation
    session = manifest.PublicationSession()
    prepared_transfer = None
    captured_plan = None
    staging_error = None
    failed_key = None

    def finish_prepared(identity):
        uploaded, unchanged, errors = prepared_transfer.finish(identity)
        store.stats.update(finalUploaded=uploaded, finalUnchanged=unchanged)
        if errors:
            first = f"，首个失败对象 {failed_key}" if failed_key else ""
            raise RuntimeError(
                f"发布传输失败 {errors} 个对象，已上传 {uploaded} 个，复用 {unchanged} 个{first}"
            )
        store.stats["committed"] = not args.dry_run
        store.stats["dryRun"] = args.dry_run
        if website is not None:
            store.stats["skipped"] = website.prepared["unchanged"]
        if website is None and not args.dry_run:
            store.stats["pendingRetirement"] = manifest.retire_after_commit(
                upload, client, target_scope=target_scope
            )
        store.save()
        respond({"ok": True, "report": store.stats})

    def report_progress(value):
        nonlocal failed_key
        failed_key = failed_key or value.get("failedKey")
        if init.get("transferProgress"):
            respond({"progress": value})

    try:
        with contextlib.ExitStack() as producer_reader:
            reader_active = False
            wire_ready = False

            def ensure_producer_reader():
                nonlocal reader_active
                if not reader_active:
                    producer_cache()
                    producer_reader.enter_context(manifest.renderer_reader(upload))
                    reader_active = True

            def wire_policy(*, nonblocking=False):
                nonlocal wire_ready
                if wire_ready:
                    return True
                wire_ready = upload.configure_compression(
                    client,
                    args.compress,
                    dry_run=args.dry_run,
                    target_scope=target_scope,
                    nonblocking=nonblocking,
                    output_reference=captured_plan is None,
                )
                return wire_ready

            excluded = upload._CFG.get("collections", {}).get("excludeDefault", [])
            quality_collections = (
                args.collections
                if args.collections is not None
                else [
                    name
                    for name, config in init["publication"]["collections"].items()
                    if config.get("publish")
                    and not any(name == prefix or name.startswith(prefix + "/") for prefix in excluded)
                ]
            )
            stage_collections = {
                name
                for name in quality_collections
                if manifest.collection_publishable(
                    init["publication"]["collections"].get(name, {}),
                    explicit_pre=args.pre and args.collections is not None,
                )
            }
            respond(
                {
                    "ok": True,
                    "collections": quality_collections,
                    "portal": upload._PUBLISH["portal"],
                }
            )
            for line in lines:
                message = json.loads(line)
                operation = message["operation"]
                if operation == "ready":
                    if prepared_transfer is not None or captured_plan is not None:
                        raise ValueError("immutable readiness arrived after publication takeover")
                    if staging_error is not None:
                        respond({"ok": True, "stagingError": staging_error})
                        continue
                    ensure_producer_reader()
                    rows = []
                    collection = message.get("collection")
                    if args.dry_run or (collection and collection not in stage_collections):
                        respond({"ok": True})
                        continue
                    control = message.get("pageCurrent")
                    records = manifest.recovery_records(artifact, [control]) if control else {}
                    for key, digest in message["outputs"].items():
                        identity = upload.resource_identity(key, digest)
                        if not identity["immutable"]:
                            continue
                        file = artifact / "blobs" / digest[:2] / digest
                        # A reused resource can survive in the committed output
                        # tree after its loose cache copy is retired. The final
                        # transfer resolves and verifies it after commit.
                        if not file.is_file():
                            continue
                        scope = (
                            "collection:" + collection
                            if collection and key.startswith(collection + "/")
                            else "shared"
                        )
                        rows.append(
                            {
                                "key": key,
                                "sha256": digest,
                                "file": str(file),
                                "scope": scope,
                                "phase": 0,
                                "immutable": True,
                            }
                        )
                        manifest.mark_recovery_row(rows[-1], records)
                    if rows:
                        if website is not None:
                            staged = website.ready(rows)
                        elif not wire_policy(nonblocking=True):
                            respond({"ok": True, "deferred": True})
                            continue
                        else:
                            plan = {
                                "generation": init["generation"],
                                "scopes": sorted({row["scope"] for row in rows}),
                                "objects": rows,
                            }
                            staged = manifest.stage_immutable(
                                upload,
                                client,
                                plan,
                                target_scope=target_scope,
                                session=session,
                                nonblocking=True,
                            )
                        if staged is None:
                            respond({"ok": True, "deferred": True})
                            continue
                        uploaded, unchanged, errors = staged
                        store.stats["stageBatches"] += 1
                        store.stats["stagedUploaded"] += uploaded
                        store.stats["stagedUnchanged"] += unchanged
                        if errors:
                            # A rejected speculative upload is a delivery failure.
                            # Its journaled successes still belong to the next attempt.
                            staging_error = f"local immutable transfer failed: {errors}"
                            store.stats["errors"].append(staging_error)
                    store.save()
                    respond({"ok": True, "stagingError": staging_error})
                elif operation in ("closed", "prepare", "capture"):
                    if prepared_transfer is not None:
                        raise ValueError("publication was already prepared")
                    ensure_producer_reader()
                    policy = message["publication"]

                    def transport_policy(value):
                        return {
                            key: entry
                            for key, entry in value.items()
                            if key not in ("gates", "gatePolicy", "collections")
                        }

                    if transport_policy(policy) != transport_policy(init["publication"]) or any(
                        value != init["publication"]["collections"].get(name)
                        for name, value in policy["collections"].items()
                    ):
                        raise ValueError("publication transfer policy changed after immutable staging")
                    # Quality facts are produced later than immutable resources.
                    # Accept those completed facts, then authenticate the whole
                    # policy against the successful receipt with the usual reader.
                    upload._FROZEN_PUBLICATION = policy
                    if captured_plan is not None:
                        if (
                            operation != "prepare"
                            or policy != captured_plan["ownershipInputs"]["receipt"]["publication"]
                        ):
                            raise ValueError("publication was already captured")
                        inputs = captured_plan["ownershipInputs"]
                    else:
                        inputs = manifest.committed_inputs(upload)
                    state = inputs["receipt"]
                    if (
                        state["generation"] != message["generation"]
                        or Path(state.get("artifactRoot", str(scoped))) != artifact
                    ):
                        raise ValueError("closed receipt differs from pipeline generation")
                    if captured_plan is None:
                        journal = Path(str(scoped / "state.json") + ".journal")
                        if journal.exists() and json.loads(journal.read_bytes()).get(
                            "transaction"
                        ) != state.get("transaction"):
                            raise ValueError("uncommitted output transaction")
                    store.stats["closedAtMs"] = now()
                    store.stats["generation"] = state["generation"]
                    if staging_error is not None:
                        producer_reader.close()
                        store.save()
                        if operation == "capture":
                            # Let the command owner issue its local receipt before
                            # rejecting delivery. A new command can resume the journal.
                            respond({"ok": True, "stagingError": staging_error, "report": store.stats})
                            continue
                        respond({"ok": False, "error": staging_error})
                        break
                    if init.get("target"):
                        selected = upload._publication_scope(args.collections, inputs=inputs)
                        portal = upload._PUBLISH["portal"]
                    else:
                        selected = [
                            name
                            for name in init["collections"]
                            if policy["collections"].get(name, {}).get("publish")
                        ]
                        portal = init.get("portal", False)
                    if website is not None and captured_plan is None:
                        plan = manifest.committed_plan(upload, selected, portal=portal, inputs=inputs)
                        if website.reuse(plan):
                            prepared_transfer = website
                            producer_reader.close()
                            store.stats["prepared"] = website.prepared
                            store.stats["preparedAtMs"] = now()
                            store.save()
                            if operation in ("prepare", "capture"):
                                respond({"ok": True, "prepared": website.prepared, "report": store.stats})
                                continue
                            finish_prepared(website.prepared["id"])
                            break
                    full_site = args.all and website is None
                    if operation == "capture" and artifact == cache / "shared":
                        inputs = manifest.capture_committed_inputs(inputs, selected)
                        legacy = {}
                        if website is None:
                            import build_stamp
                            from publication.publication_destination import (
                                attach_output_reference,
                                destination,
                                ledger_file,
                            )

                            stamp = ledger_file(upload, target_scope=target_scope)
                            attach_output_reference(upload, stamp, destination(upload, target_scope)[0])
                            try:
                                legacy = json.loads(
                                    (Path(upload._DIST_DIR) / build_stamp.STAMP_NAME).read_bytes()
                                )
                            except FileNotFoundError:
                                pass
                        captured_plan = {
                            **manifest.committed_plan(
                                upload,
                                selected,
                                portal=portal,
                                inputs=inputs,
                                full_site=full_site,
                                explicit_selection=args.collections is not None,
                            ),
                            "capturedInputs": True,
                            "legacyStamp": legacy,
                        }
                        store.receipt_generation = lambda generation=state["generation"]: generation
                        captured = {"version": 1, "generation": state["generation"], "restartable": False}
                        store.stats.update(captured=captured, capturedAtMs=now())
                        store.save()
                        respond({"ok": True, "captured": captured, "report": store.stats})
                        continue
                    # Scoped legacy payloads do not share the live reader's
                    # lifetime. Keep their original durable-prepare boundary.
                    plan = captured_plan or manifest.committed_plan(
                        upload,
                        selected,
                        portal=portal,
                        inputs=inputs,
                        full_site=full_site,
                        explicit_selection=args.collections is not None,
                    )
                    if website is not None:
                        website.prepare(plan)
                        prepared_transfer = website
                    else:
                        wire_policy()
                        prepared_transfer = manifest.prepare_transfer(
                            upload,
                            client,
                            plan,
                            target_scope=target_scope,
                            dry_run=args.dry_run,
                            session=session,
                            on_progress=report_progress,
                        )
                    producer_reader.close()
                    store.receipt_generation = lambda generation=state["generation"]: generation
                    store.stats["preparedAtMs"] = now()
                    store.stats["prepared"] = prepared_transfer.prepared
                    store.save()
                    if operation in ("prepare", "capture"):
                        respond({"ok": True, "prepared": prepared_transfer.prepared, "report": store.stats})
                        continue
                    finish_prepared(prepared_transfer.prepared["id"])
                    break
                elif operation == "finish":
                    if prepared_transfer is None:
                        if website is not None:
                            raise ValueError("website publication must be prepared before activation")
                        plan = manifest.load_prepared_plan(upload, message["id"], target_scope=target_scope)
                        if not args.dry_run:
                            # Both reader capabilities belong to the authenticated
                            # prepared recipe. Recovery does not contact the target.
                            manifest.restore_prepared_compression(upload, plan, args.compress)
                        upload._FROZEN_PUBLICATION = plan["publication"]
                        prepared_transfer = manifest.prepare_transfer(
                            upload,
                            client,
                            plan,
                            target_scope=target_scope,
                            dry_run=args.dry_run,
                            session=session,
                            on_progress=report_progress,
                        )
                        producer_reader.close()
                        store.receipt_generation = lambda generation=plan["generation"]: generation
                        store.stats["generation"] = plan["generation"]
                        store.stats["prepared"] = prepared_transfer.prepared
                        store.stats["preparedAtMs"] = now()
                    finish_prepared(message["id"])
                    break
                else:
                    raise ValueError("unknown pipeline operation")
    except Exception as error:
        detail = str(error) or type(error).__name__
        traceback.print_exc()
        store.stats["errors"].append(detail)
        # The owner may terminate this process as soon as it receives the error.
        # Persist the failed transfer's counters before handing control back.
        store.save()
        respond({"ok": False, "error": detail})
    finally:
        if prepared_transfer is not None:
            prepared_transfer.close()
        elif website is not None:
            website.close()
        session.clear()
        if client is not None:
            client.close()
        store.close()


if __name__ == "__main__":
    # Transport helpers print diagnostics; reserve stdout for protocol replies.
    protocol = sys.stdout

    def respond(value):
        protocol.write(json.dumps(value) + "\n")
        protocol.flush()

    with contextlib.redirect_stdout(sys.stderr):
        run(iter(sys.stdin), respond)
