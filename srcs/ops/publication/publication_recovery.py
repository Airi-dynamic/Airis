"""Identify whole-page reads from the reader's authenticated recovery controls."""

import hashlib
import json
import posixpath
import re
from functools import lru_cache

_SHA = re.compile(r"[a-f0-9]{64}")


def _object(root, digest):
    if not isinstance(digest, str) or not _SHA.fullmatch(digest):
        raise ValueError("invalid page recovery digest")
    file = root / "blobs" / digest[:2] / digest
    if file.resolve() != file:
        raise ValueError("redirected page recovery control")
    raw = file.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("unverified page recovery control")
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError("invalid page recovery control")
    return value


@lru_cache(maxsize=512)
def _page_records(root, current_digest):
    current = _object(root, current_digest)
    if current.get("version") != 1 or current.get("gone"):
        return ()
    snapshot = current["pageVersion"]
    delivery = current["delivery"]
    descriptor = delivery["digest"]
    if not isinstance(snapshot, str) or not _SHA.fullmatch(snapshot) or snapshot == descriptor:
        return ()
    descriptor_name = f"content-shards/{descriptor}.bin"
    snapshot_name = f"content-shards/{snapshot}.bin"
    if delivery["file"] != descriptor_name:
        return ()
    record = _object(root, descriptor)
    if (
        record.get("version") != 1
        or record.get("pageVersion") != snapshot
        or record.get("snapshot") != {"file": snapshot_name, "digest": snapshot}
        or record["resources"].get(snapshot_name) != snapshot
        or descriptor_name in record["resources"]
    ):
        return ()
    return ((descriptor_name, descriptor), (snapshot_name, snapshot))


def recovery_records(root, controls):
    records = {}
    for name, digest in controls:
        if not name.endswith(".html.current.json"):
            continue
        try:
            for file, identity in _page_records(root, digest):
                records[posixpath.join(posixpath.dirname(name), file)] = identity
        except (FileNotFoundError, KeyError, TypeError, ValueError, AttributeError):
            # Older, missing or unproven controls confer no wire role.
            continue
    return records


def mark_recovery_row(row, records):
    if row["immutable"] and row["phase"] == 0 and records.get(row["key"]) == row["sha256"]:
        row["wireRole"] = "whole-page-record"
