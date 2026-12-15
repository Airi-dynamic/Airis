"""Incremental references for the existing user-level publication CAS.

This catalog owns no payload bytes. Accepted ledgers, current/previous scopes
and in-flight journals are the roots; immutable map pages provide the edges.
Only zero-reference candidates enter the existing maintenance queue.
"""

import contextlib
import hashlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path

_GRACE = 86400
_LOCK = threading.RLock()
_CONNECTIONS = {}


def managed(root):
    root = Path(root)
    return (
        root.name == "shared"
        and root.parent.name == "compiler"
        and root.parent.parent.name == "publications"
        and root.parent.parent.parent.name == "airi-docs"
    )


@contextlib.contextmanager
def catalog(root):
    root = Path(root)
    if not managed(root):
        yield None
        return
    root.mkdir(parents=True, exist_ok=True)
    if not root.is_absolute() or root.resolve() != root:
        raise ValueError("redirected publication retention catalog")
    with _LOCK:
        key = str(root)
        db = _CONNECTIONS.get(key)
        if db is None:
            db = sqlite3.connect(root / "publication-retention.sqlite", timeout=30, check_same_thread=False)
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA synchronous=NORMAL")
            db.executescript("""
              CREATE TABLE IF NOT EXISTS objects(hash TEXT PRIMARY KEY, refs INTEGER NOT NULL DEFAULT 0,
                retired REAL NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, metadata INTEGER NOT NULL DEFAULT 0);
              CREATE INDEX IF NOT EXISTS candidates ON objects(refs,retired);
              CREATE TABLE IF NOT EXISTS edges(parent TEXT NOT NULL,child TEXT NOT NULL,PRIMARY KEY(parent,child));
              CREATE TABLE IF NOT EXISTS roots(owner TEXT PRIMARY KEY,hash TEXT NOT NULL);
              CREATE TABLE IF NOT EXISTS pending(file TEXT PRIMARY KEY,hash TEXT NOT NULL);
            """)
            if db.execute("PRAGMA user_version").fetchone()[0] < 2:
                with db:
                    heads = db.execute("SELECT owner,hash FROM roots").fetchall()
                    db.execute("UPDATE objects SET metadata=0,refs=0,retired=? WHERE refs>0", (time.time(),))
                    db.execute("UPDATE objects SET metadata=0")
                    db.execute("DELETE FROM edges")
                    db.execute("DELETE FROM roots")
                    for owner, head in heads:
                        _object(db, root, head, metadata=True)
                        _root(db, owner, head)
                    db.execute("PRAGMA user_version=2")
            _CONNECTIONS[key] = db
            if len(_CONNECTIONS) > 16:
                oldest = next(iter(_CONNECTIONS))
                if oldest != key:
                    _CONNECTIONS.pop(oldest).close()
        try:
            db.execute("BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise


def reserve(root, digest, size=0):
    reserve_many(root, [(digest, size)])


def reserve_many(root, entries):
    """Admit one bounded source batch before its parallel payload IO."""
    entries = list(entries)
    for digest, _size in entries:
        if (
            not isinstance(digest, str)
            or len(digest) != 64
            or any(c not in "0123456789abcdef" for c in digest)
        ):
            raise ValueError("invalid publication retention address")
    if not entries:
        return
    with catalog(root) as db:
        if db is not None:
            now = time.time()
            db.executemany(
                "INSERT INTO objects(hash,retired,bytes) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET retired=CASE WHEN refs=0 THEN excluded.retired ELSE retired END",
                [(digest, now, size) for digest, size in entries],
            )


def refs(root, value, field=None):
    if isinstance(value, dict):
        if "at" in value and "identity" in value and "source" in value:
            return  # Wire evidence is a weak source hint, not a second grace lease.
        if isinstance(value.get("root"), str) and Path(value["root"]).is_absolute() and "hash" in value:
            if Path(value["root"]) != Path(root):
                raise ValueError("publication retention reference escapes its persistent CAS")
            digest = value["hash"]
            if (
                not isinstance(digest, str)
                or len(digest) != 64
                or any(c not in "0123456789abcdef" for c in digest)
            ):
                raise ValueError("invalid publication retention address")
            yield (
                digest,
                value.get("kind") in ("publication-map", "publication-target-body")
                or field in ("head", "previous"),
            )
            return
        if value.get("kind") == "publication-map-parts" and value.get("version") in (1, 2):
            for part in value["parts"]:
                yield part["hash"], True
            return
        for key, item in value.items():
            yield from refs(root, item, key)
    elif isinstance(value, list):
        for item in value:
            yield from refs(root, item, field)


def _change(db, digest, amount):
    pending = [(digest, amount)]
    now = time.time()
    while pending:
        key, step = pending.pop()
        row = db.execute("SELECT refs FROM objects WHERE hash=?", (key,)).fetchone()
        if row is None or row[0] + step < 0:
            raise ValueError("publication reference index is incomplete")
        count = row[0] + step
        db.execute(
            "UPDATE objects SET refs=?,retired=CASE WHEN ?=0 THEN ? ELSE retired END WHERE hash=?",
            (count, count, now, key),
        )
        if (row[0] == 0 and step > 0) or (count == 0 and step < 0):
            pending.extend(
                (child, 1 if step > 0 else -1)
                for (child,) in db.execute("SELECT child FROM edges WHERE parent=?", (key,))
            )


def _object(db, root, digest, value=None, metadata=False, seen=None):
    seen = set() if seen is None else seen
    if not isinstance(digest, str) or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("invalid publication retention address")
    if digest in seen:
        raise ValueError("cyclic publication reference graph")
    known = db.execute("SELECT metadata FROM objects WHERE hash=?", (digest,)).fetchone()
    if known is not None and (known[0] or not metadata):
        return
    file = Path(root) / "blobs" / digest[:2] / digest
    data = file.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("corrupt publication retention object")
    if known is None:
        db.execute("INSERT INTO objects(hash,retired,bytes) VALUES(?,?,?)", (digest, time.time(), len(data)))
    if not metadata:
        return
    if value is None:
        value = json.loads(data)
    seen.add(digest)
    children = {}
    for key, structural in refs(root, value):
        children[key] = children.get(key, False) or structural
    for key, structural in children.items():
        _object(db, root, key, metadata=structural, seen=seen)
        inserted = db.execute("INSERT OR IGNORE INTO edges(parent,child) VALUES(?,?)", (digest, key)).rowcount
        if inserted and db.execute("SELECT refs FROM objects WHERE hash=?", (digest,)).fetchone()[0]:
            _change(db, key, 1)
    seen.remove(digest)
    db.execute("UPDATE objects SET metadata=1 WHERE hash=?", (digest,))


def record(root, digest, value):
    with catalog(root) as db:
        if db is not None:
            _object(db, root, digest, value=value, metadata=True)


def _root(db, owner, digest):
    previous = db.execute("SELECT hash FROM roots WHERE owner=?", (owner,)).fetchone()
    if previous and previous[0] == digest:
        return
    if digest is not None:
        _change(db, digest, 1)
        db.execute(
            "INSERT INTO roots(owner,hash) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET hash=excluded.hash",
            (owner, digest),
        )
    else:
        db.execute("DELETE FROM roots WHERE owner=?", (owner,))
    if previous:
        _change(db, previous[0], -1)


def accept(root, file, value):
    """Pin before atomic ledger replacement, then release the obsolete root."""
    from publication.publication_state import put

    if not managed(root):
        temporary = Path(str(file) + ".publication.tmp")
        temporary.write_bytes(json.dumps(value, sort_keys=True, separators=(",", ":")).encode() + b"\n")
        os.replace(temporary, file)
        return
    ref = put(root, value)
    owner = str(Path(file).absolute())
    with catalog(root) as db:
        _root(db, owner + "#pending", ref["hash"])
        db.execute(
            "INSERT INTO pending(file,hash) VALUES(?,?) ON CONFLICT(file) DO UPDATE SET hash=excluded.hash",
            (owner, ref["hash"]),
        )
    temporary = Path(owner + ".publication.tmp")
    temporary.write_bytes(json.dumps(value, sort_keys=True, separators=(",", ":")).encode() + b"\n")
    os.replace(temporary, file)
    with catalog(root) as db:
        _root(db, owner, ref["hash"])
        _root(db, owner + "#pending", None)
        db.execute("DELETE FROM pending WHERE file=?", (owner,))


def adopt(root, file, value):
    """One-time adoption of a ledger created before this reference catalog."""
    if not managed(root):
        return
    owner = str(Path(file).absolute())
    with catalog(root) as db:
        known = db.execute("SELECT 1 FROM roots WHERE owner=?", (owner,)).fetchone()
        interrupted = db.execute("SELECT 1 FROM pending WHERE file=?", (owner,)).fetchone()
    if known and not interrupted:
        return
    accept(root, file, value)


def pending(root):
    if not managed(root):
        return None
    with catalog(root) as db:
        row = db.execute("SELECT retired FROM objects WHERE refs=0 ORDER BY retired LIMIT 1").fetchone()
    return row[0] + _GRACE if row else None


def recover(root):
    if not managed(root):
        return
    with catalog(root) as db:
        owners = [file for (file,) in db.execute("SELECT file FROM pending")]
    # Join the destination owner rather than taking its ledger view while a
    # live writer is between prepare and rename. Never hold SQLite while waiting.
    import fcntl

    for owner in owners:
        with open(owner + ".publication.lock", "a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            try:
                value = json.loads(Path(owner).read_bytes())
            except FileNotFoundError:
                with catalog(root) as db:
                    _root(db, owner + "#pending", None)
                    db.execute("DELETE FROM pending WHERE file=?", (owner,))
            else:
                adopt(root, owner, value)


def drain(root, limit=128):
    if not managed(root):
        return {"deleted": 0, "bytes": 0}
    # SQLite serializes only this bounded local unlink batch with reference
    # activation. Remote DELETE still runs outside the destination lock.
    recover(root)
    with catalog(root) as db:
        if db.execute("SELECT 1 FROM pending LIMIT 1").fetchone():
            return {"deleted": 0, "bytes": 0, "deferred": "interrupted ledger acceptance retains both roots"}
    migrated = inventory(root)
    if migrated.get("deferred"):
        return {"deleted": 0, "bytes": 0, "deferred": migrated["deferred"]}
    deleted = 0
    size = 0
    with catalog(root) as db:
        if db.execute("SELECT 1 FROM pending LIMIT 1").fetchone():
            return {"deleted": 0, "bytes": 0, "deferred": "interrupted ledger acceptance retains both roots"}
        rows = db.execute(
            "SELECT hash,bytes FROM objects WHERE refs=0 AND retired<=? ORDER BY retired LIMIT ?",
            (time.time() - _GRACE, limit),
        ).fetchall()
        for digest, bytes_ in rows:
            if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
                raise ValueError("invalid retired publication address")
            file = Path(root) / "blobs" / digest[:2] / digest
            try:
                info = file.lstat()
            except FileNotFoundError:
                info = None
            if info:
                import stat

                if not stat.S_ISREG(info.st_mode):
                    raise ValueError("invalid retired publication object")
                bytes_ = info.st_size
            file.unlink(missing_ok=True)
            db.execute("DELETE FROM edges WHERE parent=?", (digest,))
            db.execute("DELETE FROM objects WHERE hash=?", (digest,))
            deleted += 1
            size += bytes_
    return {"deleted": deleted, "bytes": size}


def restore(root, file):
    """Recover a lost accepted control pointer from its retained CAS header."""
    if not managed(root):
        return False
    owner = str(Path(file).absolute())
    with catalog(root) as db:
        row = db.execute("SELECT hash FROM roots WHERE owner=?", (owner,)).fetchone()
    if row is None:
        return False
    data = (Path(root) / "blobs" / row[0][:2] / row[0]).read_bytes()
    if hashlib.sha256(data).hexdigest() != row[0]:
        raise ValueError("missing/corrupt accepted publication header")
    accept(root, file, json.loads(data))
    return True


def inventory(root):
    """One-time migration of pre-catalog garbage; ordinary drains never scan."""
    if not managed(root):
        return {"imported": 0}
    with catalog(root) as db:
        db.execute("CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY)")
        if db.execute("SELECT 1 FROM migrations WHERE name='cas-inventory/1'").fetchone():
            return {"imported": 0}
    import fcntl

    directory = Path(root).parent.parent
    for file in sorted(directory.glob("*.json")):
        if len(file.stem) != 64 or any(c not in "0123456789abcdef" for c in file.stem):
            continue
        with open(str(file) + ".publication.lock", "a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {"imported": 0, "deferred": "publication owner is active during catalog migration"}
            adopt(root, file, json.loads(file.read_bytes()))
    imported = 0
    with catalog(root) as db:
        blobs = Path(root) / "blobs"
        for prefix in blobs.iterdir() if blobs.exists() else ():
            if not prefix.is_dir() or prefix.is_symlink() or len(prefix.name) != 2:
                raise ValueError("invalid managed publication CAS directory")
            for file in prefix.iterdir():
                if file.name.endswith(".tmp"):
                    continue
                if (
                    len(file.name) != 64
                    or not file.name.startswith(prefix.name)
                    or any(c not in "0123456789abcdef" for c in file.name)
                    or file.is_symlink()
                    or not file.is_file()
                ):
                    raise ValueError("invalid managed publication CAS entry")
                imported += db.execute(
                    "INSERT OR IGNORE INTO objects(hash,retired,bytes) VALUES(?,?,?)",
                    (file.name, time.time(), file.stat().st_size),
                ).rowcount
        db.execute("INSERT OR IGNORE INTO migrations(name) VALUES('cas-inventory/1')")
    return {"imported": imported}
