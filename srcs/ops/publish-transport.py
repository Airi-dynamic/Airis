#!/usr/bin/env python3
"""Publish with the configured host credentials and cluster destination route."""

import json
import os
import sys

from publication_manifest import (
    committed_inputs,
    committed_plan,
    immutable_staging_plan,
    renderer_reader,
    stage_immutable,
)


def check_destination(upload):
    """Check credentials and one bounded read before any build or mutation."""
    ak, sk = upload._load_credentials()
    if not ak or not sk:
        raise RuntimeError("publication credentials are missing; configure this host's .s3env")
    client = upload._create_client(ak, sk, preflight=True)
    try:
        client.list_objects_v2(Bucket=upload._BUCKET, MaxKeys=1)
    finally:
        client.close()
    return {"schema": "publication-transport-preflight/1", "ready": True}


def stage_direct(upload, args):
    """Stage immutable objects through the configured S3 client."""
    upload._REMOTE_PREFIX = "pre/" if args.pre else ""
    inputs = committed_inputs(upload)
    selected = upload._publication_scope(args.collections, inputs=inputs)
    plan = immutable_staging_plan(
        upload,
        committed_plan(
            upload,
            selected,
            inputs=inputs,
            portal=not args.collections and upload._PUBLISH["portal"],
            explicit_selection=args.pre,
        ),
    )
    # Stage owns only concrete immutable CAS rows, never lazy receipt controls.
    from publication.publication_handoff import captured, report_delivery

    captured(plan["generation"])
    if args.dry_run:
        report_delivery(plan, {"bytes": 0}, len(plan["objects"]), 0, 0, dry_run=True)
        return 0
    ak, sk = upload._load_credentials()
    if not ak or not sk:
        raise RuntimeError("publication credentials are missing")
    client = upload._create_client(ak, sk)
    try:
        upload.configure_compression(client, args.compress)
        metrics = {"bytes": 0}
        uploaded, unchanged, errors = stage_immutable(upload, client, plan, metrics=metrics)
        report_delivery(plan, metrics, uploaded, unchanged, errors)
        print(f"预传对象正文共 {metrics['bytes']} 字节（编码后）")
        return 1 if errors else 0
    finally:
        client.close()


def main():
    import upload_to_s3 as upload

    if sys.argv[1:] == ["--preflight"]:
        print(json.dumps(check_destination(upload)), flush=True)
        return 0
    if os.environ.get("AIRI_PUBLICATION_STAGE_ONLY") == "1":
        with renderer_reader(upload):
            return stage_direct(upload, upload.argument_parser().parse_args())
    return upload.main() or 0


if __name__ == "__main__":
    raise SystemExit(main())
