#!/usr/bin/env python3
"""Execute one explicitly registered retirement job; never discover destinations."""

import json
import os
import resource
import signal
import sys
import time
from pathlib import Path

import publication_manifest as manifest
from local_publication_pipeline import LoopbackStore, memory_metrics


class RetirementStore(LoopbackStore):
    # Reopen the same address and persisted remote bytes without replacing the
    # foreground publication report with a later DELETE-only measurement.
    def save(self):
        pass


def checked_path(value, *, directory=False, allow_missing=False):
    path = Path(value)
    if (
        not path.is_absolute()
        or path.resolve() != path
        or (
            not (allow_missing and not path.exists()) and not (path.is_dir() if directory else path.is_file())
        )
    ):
        raise ValueError("missing or redirected publication maintenance path")
    return path


def run(request):
    target = request["target"]
    if target.get("kind") not in {"loopback", "configured"}:
        raise ValueError("explicit publication destination required")
    root = checked_path(request["root"], directory=True, allow_missing=True)
    output = checked_path(request["outputRoot"], directory=True, allow_missing=True)
    config = request["publication"]["config"]
    descriptor = request["pendingRetirement"]
    if descriptor.get("version") != 1 or not isinstance(descriptor.get("target"), str):
        raise ValueError("invalid retirement descriptor")
    # Bootstrap solely from the authorized frozen config. Importing the uploader
    # here cannot read today's config or implicitly resolve real credentials.
    import config as captured_config

    captured_config._PROJECT_ROOT = root
    captured_config._cache = config
    os.environ["AIRI_COMPILER_OUTPUT_ROOT"] = str(output)
    with manifest.captured_publication_policy(request["publication"]):
        import upload_to_s3 as upload
    args = upload.argument_parser().parse_args(target.get("args", []))
    if args.dry_run or args.delete_target or args.accepted_plan:
        raise ValueError("retirement requires an authorized successful publication")
    upload._PROJECT_ROOT = str(root)
    upload._DIST_DIR = str(output)
    upload._CFG = config
    upload._REMOTE_PREFIX = "pre/" if args.pre else ""
    upload._BUCKET = config["s3"]["bucket"]
    upload._ENDPOINT = config["s3"]["endpoint"]
    scope = None
    if target["kind"] == "loopback":
        report = checked_path(request["report"])
        checked_path(str(report) + ".objects", directory=True)
        endpoint_file = checked_path(str(report) + ".endpoint.json")
        port = json.loads(endpoint_file.read_bytes())["port"]
        if not isinstance(port, int) or not 0 < port < 65536:
            raise ValueError("invalid persistent loopback port")
        scope = str(report)
        upload._ENDPOINT = "http://127.0.0.1:" + str(port)
    from publication.publication_destination import destination

    if destination(upload, scope)[0] != descriptor["target"]:
        raise ValueError("retirement destination differs from registered publication")
    stamp = descriptor.get("stampFile")
    if stamp is not None:
        authority_file = checked_path(stamp, allow_missing=True)
        if not authority_file.exists():
            from publication.publication_destination import state_root
            from publication.publication_retention import restore

            restore(state_root() / "compiler/shared", authority_file)
        checked_path(stamp)
    options = {"stamp_file": stamp, "target_scope": scope}
    pending = manifest.pending_retirement(upload, **options)
    if pending is None:
        return {"pending": None, "deferred": [], "metrics": {"deleted": 0, "failed": 0, "deleteRequests": 0}}
    if pending.get("notBefore", 0) > time.time():
        return {
            "pending": pending,
            "deferred": [
                {
                    "code": "PUBLICATION_RETIREMENT_PENDING",
                    "reason": "retention grace window",
                    "retryAt": pending["notBefore"],
                }
            ],
            "metrics": {"deleted": 0, "failed": 0, "deleteRequests": 0},
        }
    from publication.publication_retention import drain as drain_local

    authority = json.loads(Path(pending["stampFile"]).read_bytes())
    local = drain_local(Path(authority.get("artifactRoot", str(root / ".cache/site/compiler/shared"))))
    if not pending.get("remotePending", pending["pending"]):
        pending = manifest.pending_retirement(upload, **options)
        return {
            "pending": pending,
            "deferred": (
                [
                    {
                        "code": "PUBLICATION_RETIREMENT_PENDING",
                        "reason": "local CAS retirement remains",
                        "retryAt": pending.get("notBefore", 0),
                    }
                ]
                if pending
                else []
            ),
            "metrics": {
                "deleted": 0,
                "failed": 0,
                "deleteRequests": 0,
                "casDeleted": local["deleted"],
                "casDeletedBytes": local["bytes"],
            },
        }
    store = client = None
    calls = 0
    try:
        if target["kind"] == "loopback":
            import boto3
            from botocore.config import Config

            store = RetirementStore(str(report))
            client = boto3.client(
                "s3",
                endpoint_url=store.endpoint,
                aws_access_key_id="local-only",
                aws_secret_access_key="local-only",
                region_name="us-east-1",
                config=Config(
                    proxies={},
                    retries={"max_attempts": 0},
                    connect_timeout=5,
                    read_timeout=15,
                    s3={"addressing_style": "path"},
                ),
            )
        else:
            ak, sk = upload._load_credentials()
            if not ak or not sk:
                raise ValueError("publication credentials are unavailable")
            client = upload._create_client(ak, sk)

        class MeasuredClient:
            def delete_objects(self, **kwargs):
                nonlocal calls
                calls += 1
                return client.delete_objects(**kwargs)

        deleted, failed = manifest.drain_retired(upload, MeasuredClient(), **options)
        pending = manifest.pending_retirement(upload, **options)
        return {
            "pending": pending,
            "deferred": (
                [
                    {
                        "code": "PUBLICATION_RETIREMENT_PENDING",
                        "reason": "known retirement remains; retry after contention or transfer failure",
                        "retryAt": pending.get("notBefore", 0),
                    }
                ]
                if pending
                else []
            ),
            "metrics": {
                "deleted": deleted,
                "failed": failed,
                "deleteRequests": calls,
                "casDeleted": local["deleted"],
                "casDeletedBytes": local["bytes"],
            },
        }
    finally:
        if client is not None:
            client.close()
        if store is not None:
            store.close()


def main():
    started = time.monotonic()

    # Bound one queue turn even if a configured endpoint stops responding. The
    # existing durable cleanup claim makes a timed-out DELETE safe to retry.
    def timeout(signum, frame):
        raise TimeoutError("publication maintenance turn exceeded 120 seconds")

    signal.signal(signal.SIGALRM, timeout)
    signal.alarm(120)
    try:
        result = run(json.load(sys.stdin))
    except (Exception, SystemExit) as error:
        # The queue retains failed jobs. Only transient OS/client failures retry
        # automatically; malformed destinations and missing credentials block.
        retry = isinstance(error, OSError)
        result = {
            "deferred": [
                {
                    "code": "PUBLICATION_RETIREMENT_PENDING" if retry else "PUBLICATION_RETIREMENT_FAILED",
                    "reason": str(error),
                }
            ]
        }
    finally:
        signal.alarm(0)
    usage = resource.getrusage(resource.RUSAGE_SELF)
    metrics = {
        "wallMs": (time.monotonic() - started) * 1000,
        "cpuSeconds": usage.ru_utime + usage.ru_stime,
        "readBlocks": usage.ru_inblock,
        "writeBlocks": usage.ru_oublock,
        **memory_metrics(),
    }
    if sys.platform.startswith("linux"):
        io = dict(line.split(":", 1) for line in Path("/proc/self/io").read_text().splitlines())
        metrics.update(readBytes=int(io["read_bytes"]), writeBytes=int(io["write_bytes"]))
    result["metrics"] = {**metrics, **result.get("metrics", {})}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
