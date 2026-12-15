"""Opt-in wire settings for complete, byte-addressed page records."""

from functools import lru_cache
from hashlib import sha256
from pathlib import Path


@lru_cache(maxsize=1)
def implementation():
    return sha256(Path(__file__).read_bytes()).hexdigest()


def settings(config, row, content_type):
    # The compiler's authenticated pointer supplies the role. All other .bin
    # consumers, including Range readers of the same directory, keep identity.
    if (
        not config.get("pageRecordGzip")
        or row.get("wireRole") != "whole-page-record"
        or not row["immutable"]
        or not row["key"].endswith("/content-shards/" + row["sha256"] + ".bin")
        or content_type(row["key"]) != "application/octet-stream"
    ):
        return config
    if config["pageRecordGzip"] != implementation():
        raise ValueError("whole-page wire producer differs from the frozen policy")
    return {**config, "compress": True, "suffixes": (*config["suffixes"], ".bin")}
