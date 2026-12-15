"""Durable publication sources: individual CAS objects or verified pack slices.

The transfer identity always names the original source bytes. Retention owns
the physical CAS object; a slice is never sent as its containing pack.
"""

import hashlib
import os
import re
import uuid
from contextlib import closing, suppress
from pathlib import Path

_DIGEST = re.compile(r"[a-f0-9]{64}\Z")
_PACK_BYTES = 16 * 1024 * 1024
_READ_BYTES = 128 * 1024 * 1024


def source_digest(source):
    return source.get("sha256", source["hash"])


def source_file(source):
    root, digest = Path(source["root"]), source["hash"]
    if not isinstance(digest, str) or not _DIGEST.fullmatch(digest) or not root.is_absolute():
        raise ValueError("invalid retained publication source")
    file = root / "blobs" / digest[:2] / digest
    if file.resolve() != file:
        raise ValueError("redirected retained publication source")
    return file


def source_range(source):
    if "offset" not in source:
        return None
    offset, size, digest = source["offset"], source.get("bytes"), source.get("sha256")
    if (
        type(offset) is not int
        or offset < 0
        or type(size) is not int
        or size < 0
        or not isinstance(digest, str)
        or not _DIGEST.fullmatch(digest)
    ):
        raise ValueError("invalid publication source slice")
    return offset, size


def read_source(source):
    file = source_file(source)
    extent = source_range(source)
    if extent is None:
        return file.read_bytes()
    offset, size = extent
    with file.open("rb") as stream:
        if offset + size > os.fstat(stream.fileno()).st_size:
            raise ValueError("truncated publication source pack")
        stream.seek(offset)
        raw = stream.read(size)
    if len(raw) != size:
        raise ValueError("truncated publication source slice")
    return raw


def _sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _mkdir_durable(directory):
    missing, ancestor = [], directory
    while not ancestor.exists():
        missing.append(ancestor)
        ancestor = ancestor.parent
    directory.mkdir(parents=True, exist_ok=True)
    for child in reversed(missing):
        _sync_directory(child.parent)


def _source_reads(pool, entries, read):
    """Read bounded windows; join their IO even if packing fails midway.

    Known sizes are checked before allocation; unknown members reserve the
    full pack limit. Large members retain their reflink path, with no payload
    allocation here. A window owns at most 128 MiB and 64 queued reads.
    """
    window, allocated = [], 0

    def consume():
        pending = []
        try:
            for item in window:
                pending.append(pool.submit(read, item))
            for index in range(len(pending)):
                yield pending[index].result()
                pending[index] = None
        finally:
            for future in pending:
                if future is not None:
                    future.cancel()
            for future in pending:
                if future is not None:
                    with suppress(BaseException):
                        future.result()

    for item in entries:
        expected = item[1][1]
        charge = min(_PACK_BYTES, max(1, expected)) if type(expected) is int else _PACK_BYTES
        if window and (len(window) >= 64 or allocated + charge > _READ_BYTES):
            yield from consume()
            window, allocated = [], 0
        window.append(item)
        allocated += charge
    if window:
        yield from consume()


def pin_source_batch(root, entries, pool):
    """Pack a bounded batch's small misses; keep large reflink sources intact.

    Each member is hashed while read. Payload prefetch has a fixed bound,
    independent of batch size. A pack is referenceable after file/rename/directory
    durability; the caller journals the returned references before any PUT.
    """
    from publication.publication_destination import pin_files
    from publication.publication_retention import reserve

    root = Path(root)
    if not root.is_absolute() or root.resolve() != root:
        raise ValueError("redirected publication source store")
    _mkdir_durable(root)
    unique = {digest: (Path(file), expected) for digest, file, expected in entries}
    retained, large = {}, []
    temporary = stream = None
    members, pack_size = [], 0
    pack_digest = hashlib.sha256()

    def flush():
        nonlocal temporary, stream, members, pack_size, pack_digest
        if stream is None:
            return
        stream.flush()
        os.fsync(stream.fileno())
        stream.close()
        stream = None
        digest = pack_digest.hexdigest()
        reserve(root, digest, pack_size)
        target = root / "blobs" / digest[:2] / digest
        if target.resolve() != target:
            raise ValueError("redirected publication source pack")
        _mkdir_durable(target.parent)
        temporary.chmod(0o444)
        os.replace(temporary, target)
        temporary = None
        _sync_directory(target.parent)
        for raw_digest, offset, size in members:
            retained[raw_digest] = {
                "root": str(root),
                "hash": digest,
                "offset": offset,
                "bytes": size,
                "sha256": raw_digest,
            }
        members, pack_size, pack_digest = [], 0, hashlib.sha256()

    def read_member(item):
        digest, (file, expected) = item
        if not isinstance(digest, str) or not _DIGEST.fullmatch(digest):
            raise ValueError("invalid publication source address")
        existing = root / "blobs" / digest[:2] / digest
        if existing.is_file():
            # Reserve under the collector's catalog lock before publishing a
            # reused address. If collection won the race, rebuild from source.
            reserve(root, digest, expected or 0)
            if existing.is_file():
                return digest, None, None
        if not file.is_absolute() or file.resolve() != file:
            raise ValueError("redirected publication source")
        with file.open("rb") as original:
            size = os.fstat(original.fileno()).st_size
            if expected is not None and size != expected:
                raise ValueError("publication source size differs: " + str(file))
            if size >= _PACK_BYTES:
                return digest, size, None
            raw = original.read(size)
            if len(raw) != size or original.read(1) or hashlib.sha256(raw).hexdigest() != digest:
                raise ValueError("publication source bytes differ: " + str(file))
            return digest, size, raw

    try:
        with closing(_source_reads(pool, unique.items(), read_member)) as members_read:
            for digest, size, raw in members_read:
                if size is None:
                    retained[digest] = {"root": str(root), "hash": digest}
                    continue
                if raw is None:
                    large.append((digest, unique[digest][0], size))
                    continue
                if stream is not None and pack_size + size > _PACK_BYTES:
                    flush()
                if stream is None:
                    temporary = root / (".publication-source-" + str(uuid.uuid4()) + ".tmp")
                    stream = temporary.open("xb")
                stream.write(raw)
                pack_digest.update(raw)
                members.append((digest, pack_size, size))
                pack_size += size
                del raw
        flush()
        retained.update(pin_files(root, large, pool))
        return retained
    finally:
        if stream is not None:
            stream.close()
        if temporary is not None:
            temporary.unlink(missing_ok=True)
