"""Bounded source-to-wire workers; destination ownership stays in the parent."""

import atexit
import hashlib
import multiprocessing
import signal
import threading
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from functools import partial
from pathlib import Path

import publication.publication_page_record_wire as page_record_wire
import publication.publication_wire as wire
from publication.publication_sources import read_source

_client = None
_wire_config = None
_bucket = None


def _missing_object(error):
    response = getattr(error, "response", None) or {}
    return (
        str(response.get("Error", {}).get("Code", "")) in {"404", "NoSuchKey", "NotFound"}
        or response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404
    )


def _transfer_owned_source(task, *, client, config, bucket, missing=_missing_object):
    if task is None:
        return "unchanged", None, None, 0
    try:
        file = Path(task["file"])
        if not file.is_absolute() or file.resolve() != file:
            raise ValueError("redirected publication source")
        raw = read_source(task["source"]) if "source" in task else file.read_bytes()
        if hashlib.sha256(raw).hexdigest() != task["sha256"] or "bytes" in task and len(raw) != task["bytes"]:
            raise ValueError("publication bytes changed: " + task["key"])
        data, options = wire.produce(
            raw,
            task["key"],
            config=page_record_wire.settings(config, task, wire.content_type),
            immutable=task["immutable"],
            pre_rewrite=task["rewrite"],
        )
        fact = wire.fact(data, options)
    except Exception as error:
        return "source-error", None, str(error), 0
    try:
        previous = task["previous"]
        if task["legacy"]:
            try:
                previous = wire.read_legacy_fact(client, bucket, task["key"])
            except Exception as error:
                if not missing(error):
                    raise
        if previous == fact:
            return "unchanged", fact, None, 0
        client.put_object(Bucket=bucket, Key=task["key"], Body=data, **options)
        # Count the successful object body after rewriting and compression.
        # This observation is not part of the durable wire identity.
        return "uploaded", fact, None, len(data)
    except Exception as error:
        return "error", fact, str(error), 0


def _initialize_client(spec, options, config, bucket, wire_file, page_record_file):
    global _client, _wire_config, _bucket, wire, page_record_wire
    import importlib.util

    import boto3
    from botocore.config import Config

    # A live host can import a retained frozen publisher alongside its current
    # checkout. Spawn must execute that publisher's wire producer too, rather
    # than resolving a different implementation through the child's sys.path.
    def frozen(module, file):
        if Path(module.__file__).resolve() == Path(file):
            return module
        spec = importlib.util.spec_from_file_location("_worker_" + Path(file).stem, file)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    wire = frozen(wire, wire_file)
    page_record_wire = frozen(page_record_wire, page_record_file)
    ak, sk, endpoint, region, _signature = spec
    _client = boto3.client(
        "s3",
        endpoint_url=endpoint,
        region_name=region,
        aws_access_key_id=ak,
        aws_secret_access_key=sk,
        config=Config(**options),
    )
    _wire_config, _bucket = config, bucket
    atexit.register(_client.close)


def _process_source(task):
    return _transfer_owned_source(task, client=_client, config=_wire_config, bucket=_bucket)


class OwnedSourceTransfers:
    """One network channel per admitted worker, with no multiplied thread pools.

    Spawned workers receive only durable source locators and small wire facts.
    A fake/nonreconstructible client keeps the same in-process transport. Both
    paths drain every submitted operation before releasing source ownership.
    """

    def __init__(self, upload, client, config):
        workers = upload._UPLOAD_WORKERS
        processes = min(workers, getattr(upload, "_UPLOAD_PROCESSES", 1))
        try:
            from botocore.client import BaseClient

            spec = getattr(client, "_airi_process_spec", None) if isinstance(client, BaseClient) else None
            # The configured relay owns a live SSH signer in this process.
            # Its custom signature cannot be restored from SDK options alone.
            reconstructible = spec is not None and client.meta.config.signature_version == spec[-1]
        except ImportError:
            reconstructible = False
        if processes > 1 and reconstructible:
            # Forking after source pinning starts would inherit live threads,
            # SQLite connections and reader lifetimes. Spawn imports only the
            # frozen worker implementation and reconstructs private sockets.
            self.pool = ProcessPoolExecutor(
                max_workers=processes,
                mp_context=multiprocessing.get_context("spawn"),
                initializer=_initialize_client,
                initargs=(
                    spec,
                    dict(client.meta.config._user_provided_options),
                    config,
                    upload._BUCKET,
                    str(Path(wire.__file__).resolve()),
                    str(Path(page_record_wire.__file__).resolve()),
                ),
            )
            self.operation = _process_source
        else:
            self.pool = ThreadPoolExecutor(max_workers=workers)
            self.operation = partial(
                _transfer_owned_source,
                client=client,
                config=config,
                bucket=upload._BUCKET,
                missing=upload._missing_object,
            )

    def __enter__(self):
        self.previous_termination = None
        self.terminating = False
        if (
            threading.current_thread() is threading.main_thread()
            and signal.getsignal(signal.SIGTERM) == signal.SIG_DFL
        ):

            def terminate(signum, _frame):
                if not self.terminating:
                    self.terminating = True
                    # Unwind source prefetch and the active network phase before
                    # the publisher releases its reader and producer handoff.
                    # Repeated TERM must not interrupt that same drain again.
                    raise SystemExit(128 + signum)

            self.previous_termination = signal.signal(signal.SIGTERM, terminate)
        return self

    def map(self, tasks):
        return self.pool.map(self.operation, tasks)

    def __exit__(self, *_error):
        interrupted = None
        try:
            while True:
                try:
                    self.pool.shutdown(wait=True)
                    break
                except SystemExit as error:
                    # TERM can first arrive during an otherwise normal join.
                    # Finish the join before propagating its original exit code.
                    if not self.terminating:
                        raise
                    interrupted = error
        finally:
            if self.previous_termination is not None:
                signal.signal(signal.SIGTERM, self.previous_termination)
        if interrupted is not None:
            raise interrupted
