"""The byte and HTTP-policy producer for committed publication objects.

Its recipe observes executable inputs; its output fact describes the actual PUT
bytes and headers. A changed recipe can therefore prove equal output without
sending that output again. State ownership stays in publication source records.
"""

import gzip
import hashlib
import json
import mimetypes
import re
import sys
import zlib
from functools import lru_cache
from pathlib import Path

LIVE_READER_STYLE = re.compile(r"(?:^|/)_assets/reader-style-(?:entry-)?[a-f0-9]{64}\.js$")
READER_STYLE_ENTRY = re.compile(r"(?:^|/)_assets/reader-style-entry-[a-f0-9]{64}\.js$")
READER_STYLE_BODY = re.compile(r"(?:^|/)_assets/reader-style-entry-[a-f0-9]{64}/[a-f0-9]{64}\.js$")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def settings(upload):
    return {
        "bucket": upload._BUCKET,
        "prefix": upload._REMOTE_PREFIX,
        "cache": upload._CACHE_CONTROL,
        "index": upload._INDEX_FILE,
        "release": upload._RELEASE_FILE,
        "compress": upload._COMPRESS_ENABLED,
        "level": upload._COMPRESS_LEVEL,
        "suffixes": upload._COMPRESSIBLE_SUFFIXES,
        "ownerKey": upload._OWNER_META,
        "ownerValue": upload._OWNER_VALUE,
        "cacheKey": upload._CACHE_POLICY_META,
        "encodingKey": upload._ENCODING_META,
    }


@lru_cache(maxsize=1)
def implementation():
    # A publication worker runs one frozen implementation. Hash bytes rather
    # than installation paths; loaded libz matters even when its version string
    # stayed constant across a system package rebuild.
    files = {Path(__file__), Path(gzip.__file__), Path(mimetypes.__file__), Path(sys.executable)}
    # Some Python distributions link zlib into the interpreter. In that case
    # the executable above and loaded libz below identify it; no module file
    # exists. Never substitute a fabricated path into the runtime module.
    zlib_file = getattr(zlib, "__file__", None)
    if zlib_file:
        files.add(Path(zlib_file))
    maps = Path("/proc/self/maps")
    if maps.exists():
        for line in maps.read_text().splitlines():
            fields = line.split(None, 5)
            if (
                len(fields) == 6
                and fields[5].startswith("/")
                and Path(fields[5]).name.startswith(("libz.so", "libpython"))
            ):
                files.add(Path(fields[5]))
    return digest(
        canonical(
            [
                sorted(digest(file.read_bytes()) for file in files),
                sys.implementation.name,
                sys.version,
                zlib.ZLIB_RUNTIME_VERSION,
            ]
        )
    )


def recipe(config):
    if not mimetypes.inited:
        mimetypes.init()
    mime = [mimetypes.types_map, mimetypes.common_types, mimetypes.suffix_map, mimetypes.encodings_map]
    return digest(canonical([implementation(), config, mime]))


def content_type(key):
    value, _ = mimetypes.guess_type(key)
    value = value or "application/octet-stream"
    if value.startswith("text/") or value in ("application/javascript", "application/json"):
        value += "; charset=utf-8"
    return value


def reader_html(key):
    return key.endswith(".html") and not re.search(r"(?:^|/)inline-apps/[a-f0-9]{64}/", key)


def direct_navigation_record(key, config):
    logical = key.removeprefix(config["prefix"]) if config["prefix"] else key
    return re.search(r"(?:^|/)symbol-records/[a-f0-9]{64}\.js$", logical) is not None


def cache_control(key, config, immutable):
    if direct_navigation_record(key, config):
        return "public, max-age=31536000, immutable, no-transform" if immutable else "no-transform"
    if LIVE_READER_STYLE.search(key):
        return "no-cache, max-age=0"
    if (
        key.endswith(".html")
        or key.endswith(config["index"])
        or key == config["release"]
        or key.endswith("/" + config["release"])
    ):
        return config["cache"]
    if re.search(r"(?:^|/)reading-map/[a-f0-9]{64}\.(?:json|js)$", key):
        return config["cache"]
    if re.search(r"(?:^|/)symbol-resources(?:\.batch-[a-f0-9]{64})?\.(?:json|js)$", key):
        return config["cache"]
    return "public, max-age=31536000, immutable" if immutable else None


def compressible(key, config):
    logical = key.removeprefix(config["prefix"]) if config["prefix"] else key
    return logical.endswith(tuple(config["suffixes"]))


def encoding(key, config):
    return (
        "gzip"
        if config["compress"] and not direct_navigation_record(key, config) and compressible(key, config)
        else None
    )


def metadata(body_digest, ctype, cache, encode, config):
    value = {"sha256": body_digest, "ctype": ctype, config["ownerKey"]: config["ownerValue"]}
    if cache is not None:
        value[config["cacheKey"]] = cache
    if encode is not None:
        value[config["encodingKey"]] = encode
    return value


def rewrite(data, config):
    base = ("/" + config["bucket"] + "/").encode()
    return data.replace(
        b'data-search-index-url="' + base, b'data-search-index-url="' + base + config["prefix"].encode()
    )


def produce(data, key, *, config, immutable, pre_rewrite):
    if pre_rewrite:
        data = rewrite(data, config)
    ctype, cache, encode = content_type(key), cache_control(key, config, immutable), encoding(key, config)
    headers = {"ContentType": ctype, "Metadata": metadata(digest(data), ctype, cache, encode, config)}
    if cache is not None:
        headers["CacheControl"] = cache
    if encode:
        headers["ContentEncoding"] = encode
        data = gzip.compress(data, config["level"], mtime=0)
    return data, headers


def fact(data, headers):
    headers = {**headers, "Metadata": {name.lower(): value for name, value in headers["Metadata"].items()}}
    return {"sha256": digest(data), "policy": digest(canonical(headers))}


def read_legacy_source(client, bucket, key, *, media_type=None):
    """One-time migration of a known successful key lacking wire evidence.

    Authenticated gateways may rewrite response cache headers. Only our v1
    metadata describes the policy that was actually stored by that producer.
    Unknown owners, missing evidence and failed reads never establish success.
    """
    response = client.get_object(Bucket=bucket, Key=key)
    body = response["Body"]
    try:
        data = body.read()
    finally:
        body.close()
    meta = {str(name).lower(): str(value) for name, value in response.get("Metadata", {}).items()}
    if (
        meta.get("airiowner") != "airi-docs-publisher/v1"
        or not re.fullmatch("[a-f0-9]{64}", meta.get("sha256", ""))
        or not meta.get("ctype")
    ):
        raise ValueError("legacy publication policy evidence missing: " + key)
    if media_type is not None and meta["ctype"].split(";", 1)[0].strip().lower() != media_type:
        raise ValueError("legacy publication content type differs: " + key)
    encode = meta.get("enc")
    if encode not in (None, "gzip"):
        raise ValueError("legacy publication encoding evidence invalid: " + key)
    plain = gzip.decompress(data) if encode else data
    if digest(plain) != meta["sha256"]:
        raise ValueError("legacy publication bytes do not match metadata: " + key)
    headers = {"ContentType": meta["ctype"], "Metadata": meta}
    if "cachepolicy" in meta:
        headers["CacheControl"] = meta["cachepolicy"]
    if encode:
        headers["ContentEncoding"] = encode
    return plain, fact(data, headers)


def read_legacy_fact(client, bucket, key):
    return read_legacy_source(client, bucket, key)[1]
