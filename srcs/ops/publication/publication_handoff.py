"""Transfer output ownership to a captured public CAS projection.

The caller retains renderer_reader until all use of the projection has drained.
No network operation or website installation may precede the acknowledgement.
"""

import json
import os
import sys


def report_delivery(plan, metrics, uploaded, unchanged, errors, *, dry_run=False):
    """Best-effort diagnostics. Never enter the capture/acknowledgement path."""
    if os.environ.get("AIRI_PUBLICATION_METRICS_FD") != "4":
        return
    result = {
        "generation": plan["generation"],
        "uploaded": 0 if dry_run else uploaded,
        "unchanged": unchanged,
        "bytes": metrics["bytes"],
        "errors": errors,
    }
    if dry_run:
        result["candidates"] = uploaded
    if "planned" in metrics:
        result["planned"] = metrics["planned"]
    try:
        os.write(4, json.dumps(result).encode())
    except OSError as error:
        print(f"[warning] 未能回传发布计量: {error}", file=sys.stderr)


def captured(generation):
    channel = os.environ.get("AIRI_PUBLICATION_HANDOFF_FD")
    if channel is None:
        return
    if channel != "3" or generation != os.environ.get("AIRI_PUBLICATION_HANDOFF_GENERATION"):
        raise ValueError("publication handoff differs from admitted generation")
    message = json.dumps({"version": 1, "generation": generation}).encode() + b"\n"
    with os.fdopen(3, "r+b", buffering=0) as stream:
        stream.write(message)
        if stream.read(1) != b"1":
            raise RuntimeError("publication output handoff was not acknowledged")
