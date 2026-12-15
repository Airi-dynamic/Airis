"""One local authority per remote destination, independent of output roots."""

import hashlib
import json
import os
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit


def state_root():
    base = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    return (base / "airi-docs/publications").resolve()


def destination(upload, target_scope=None, namespace=None):
    endpoint = urlsplit(upload._ENDPOINT)
    endpoint = urlunsplit(
        (endpoint.scheme.lower(), endpoint.netloc.lower(), endpoint.path.rstrip("/"), "", "")
    )
    prefix = upload._REMOTE_PREFIX if namespace is None else namespace
    prefix = prefix.strip("/") + "/" if prefix.strip("/") else ""
    value = [endpoint, upload._BUCKET, prefix]
    if target_scope is not None:
        value.append(target_scope)
    identity = hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return identity, value


def ledger_file(upload, *, stamp_file=None, target_scope=None, namespace=None):
    # Explicit paths are an isolated authority injection for tests and recovery.
    # Production callers share the user-level registry across worktrees.
    if stamp_file is not None:
        return Path(stamp_file)
    identity, _ = destination(upload, target_scope, namespace)
    return state_root() / (identity + ".json")


def attach_output_reference(upload, file, identity):
    """Keep only the authority locator in an output's existing build stamp."""
    stamp = Path(upload._DIST_DIR) / ".build-stamp.json"
    if stamp == file:
        return
    stamp.parent.mkdir(parents=True, exist_ok=True)
    with open(str(stamp) + ".publication.lock", "a") as lock:
        import fcntl

        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            value = json.loads(stamp.read_bytes())
        except FileNotFoundError:
            value = {"v": 3}
        refs = value.setdefault("publicationDestinations", {})
        ref = {"version": 1, "file": str(file)}
        if refs.get(identity) == ref:
            return
        refs[identity] = ref
        temporary = stamp.with_name(stamp.name + ".publication-reference.tmp")
        temporary.write_bytes(json.dumps(value, sort_keys=True, separators=(",", ":")).encode() + b"\n")
        os.replace(temporary, stamp)


def pin_file(root, digest, source, *, reserved=False):
    """Retain managed immutable bytes independently of the producer checkout."""
    import fcntl
    import shutil
    import uuid

    from publication.publication_retention import reserve

    if not reserved:
        reserve(root, digest)
    target = Path(root) / "blobs" / digest[:2] / digest
    if target.exists():
        return {"root": str(root), "hash": digest}
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.resolve() != target:
        raise ValueError("redirected destination CAS")
    temporary = target.with_name(digest + "." + str(uuid.uuid4()) + ".tmp")
    try:
        with open(source, "rb") as original, temporary.open("xb") as retained:
            try:
                fcntl.ioctl(retained.fileno(), 0x40049409, original.fileno())
            except OSError:
                shutil.copyfileobj(original, retained)
            retained.flush()
            os.fsync(retained.fileno())
        temporary.chmod(0o444)
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
    return {"root": str(root), "hash": digest}


def pin_files(root, entries, pool):
    """Retain an admitted batch, keeping independent inodes and file durability.

    The caller journals the complete returned batch before sending its bytes.
    Unjournaled partial copies keep the ordinary retention grace after failure.
    """
    from publication.publication_retention import reserve_many

    unique = {digest: (source, size) for digest, source, size in entries}
    reserve_many(root, [(digest, size) for digest, (_source, size) in unique.items()])

    def retain(item):
        digest, (source, _size) = item
        return digest, pin_file(root, digest, source, reserved=True)

    return dict(pool.map(retain, unique.items()))


def migrate_target(value):
    """One-time transfer of legacy success ownership to persistent storage."""
    from publication.publication_state import PublicationSession, journal_contents, open_target, store_target

    root = state_root() / "compiler/shared"
    target = open_target(value)
    sources = target.get("sources", {})
    copied = {}

    def retain(source):
        if source is None:
            return None
        key = (source["root"], source["hash"])
        if key not in copied:
            file = Path(source["root"]) / "blobs" / source["hash"][:2] / source["hash"]
            copied[key] = pin_file(root, source["hash"], file)
        return {**source, **copied[key]}

    for scope in target.get("scopes", {}).values():
        for field, output in [("current", "sourcesCurrent"), ("previous", "sourcesPrevious")]:
            previous = scope.get(output) or sources
            scope[output] = {
                identity: retain(previous.get(identity)) for identity in scope.get(field, {}).values()
            }
    for scope in target.get("scopes", {}).values():
        if scope.get("ownership"):
            ownership = scope["ownership"]
            from publication.publication_state import get, open_map, put, store_map

            scope["ownership"] = {
                **ownership,
                "counts": store_map(root, open_map(ownership.get("counts", {}))),
                "parts": {
                    identity: put(root, get(ref)) for identity, ref in ownership.get("parts", {}).items()
                },
            }
    if target.get("pendingCleanup"):
        target["pendingCleanup"] = {
            key: ({**record, "source": retain(record.get("source"))} if isinstance(record, dict) else record)
            for key, record in target["pendingCleanup"].items()
        }
    if target.get("cleanupClaim", {}).get("records"):
        claim = target["cleanupClaim"]
        target["cleanupClaim"] = {
            **claim,
            "records": {
                key: {**record, "source": retain(record.get("source"))}
                for key, record in claim["records"].items()
            },
        }
    pending = target.get("inflight")
    if pending:
        session = PublicationSession()
        session.sync(pending)
        pinned, keys = journal_contents(pending)
        target["inflight"] = PublicationSession().append(
            root,
            {},
            generation=pending.get("generation"),
            sources={identity: retain(source) for identity, source in pinned.items()},
            completed=session.completed,
            keys=keys,
        )
        if pending.get("revoked"):
            target["inflight"]["revoked"] = True
    target["sourceSchema"] = 2
    target["reconcileRequired"] = True
    return store_target(root, target)


def delete_objects(upload, client, keys, namespace, *, preserve_live=False, on_progress=None):
    """Explicit deletion joins the destination owner and its existing claim."""
    import fcntl
    import time
    import uuid

    from publication.publication_retention import accept, restore
    from publication.publication_state import (
        DeltaMap,
        journal_contents,
        open_target,
        retirement_order,
        retirement_order_key,
        store_target,
    )

    identity, value = destination(upload, namespace=namespace)
    file = ledger_file(upload, namespace=namespace)
    file.parent.mkdir(parents=True, exist_ok=True)
    root = state_root() / "compiler/shared"

    def load():
        if not file.exists():
            restore(root, file)
        try:
            state = json.loads(file.read_bytes())
        except FileNotFoundError:
            state = {"v": 3, "destination": value, "destinationInitialized": True, "artifactRoot": str(root)}
            legacy_file = Path(upload._DIST_DIR) / ".build-stamp.json"
            try:
                legacy = json.loads(legacy_file.read_bytes())
            except FileNotFoundError:
                legacy = {}
            old = legacy.get("publish", {}).get(namespace, {}).get("objectsByTarget", {}).get(identity)
            if old:
                state["publish"] = {namespace: {"objectsByTarget": {identity: migrate_target(old)}}}
        targets = state.setdefault("publish", {}).setdefault(namespace, {}).setdefault("objectsByTarget", {})
        target = open_target(targets.get(identity, {"scopes": {}}), root=root)
        return state, targets, target

    deleted = set()
    with open(str(file) + ".maintenance.lock", "a") as maintenance:
        fcntl.flock(maintenance, fcntl.LOCK_EX)
        for start in range(0, len(keys), 1000):
            batch = keys[start : start + 1000]
            checked = start + len(batch)
            with open(str(file) + ".publication.lock", "a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                state, targets, target = load()
                if preserve_live:
                    inflight = journal_contents(target.get("inflight", {}))[1]
                    batch = [
                        key
                        for key in batch
                        if key not in inflight
                        and not any(
                            key in scope.get(field, {})
                            for scope in target["scopes"].values()
                            for field in ("current", "previous")
                        )
                    ]
                    if not batch:
                        if on_progress:
                            on_progress(checked, len(deleted))
                        continue
                previous = target.get("cleanupClaim")
                if previous and previous.get("mode") == "explicit" and set(previous["keys"]) != set(batch):
                    raise ValueError("unfinished explicit deletion; retry its exact target first")
                if previous and previous.get("mode") != "explicit":
                    records = previous.get("records", {key: {"at": 0} for key in previous["keys"]})
                    order = retirement_order(target, target.get("pendingCleanup", {}))
                    target["pendingCleanup"] = DeltaMap(target.get("pendingCleanup", {}), records)
                    target["retirementOrder"] = DeltaMap(
                        order, {retirement_order_key(record, key): key for key, record in records.items()}
                    )
                    target["nextCleanupAt"] = 0
                target["delivered"] = DeltaMap(target.get("delivered", {}), removed=batch)
                for scope in target["scopes"].values():
                    if any(key in scope.get("current", {}) for key in batch):
                        scope.pop("input", None)
                        scope["incomplete"] = True
                if target.get("inflight") and not preserve_live:
                    target["inflight"]["revoked"] = True
                token = str(uuid.uuid4())
                target["cleanupClaim"] = {
                    "token": token,
                    "keys": batch,
                    **(
                        {
                            "records": {
                                key: target.get("pendingCleanup", {}).get(key, {"at": time.time()})
                                for key in batch
                            }
                        }
                        if preserve_live
                        else {"mode": "explicit"}
                    ),
                }
                targets[identity] = store_target(root, target)
                accept(root, file, state)
            # Claim ownership, rather than a held publication lock, prevents
            # only intersecting writes while DELETE may wait on the network.
            response = client.delete_objects(
                Bucket=upload._BUCKET, Delete={"Objects": [{"Key": key} for key in batch], "Quiet": True}
            )
            if response.get("Errors"):
                raise RuntimeError("cleanup partially failed: " + json.dumps(response["Errors"]))
            with open(str(file) + ".publication.lock", "a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                state, targets, target = load()
                if target.get("cleanupClaim", {}).get("token") != token:
                    raise ValueError("explicit deletion claim changed")
                target.pop("cleanupClaim", None)
                if preserve_live:
                    queued = target.get("pendingCleanup", {})
                    order = retirement_order(target, queued)
                    target["pendingCleanup"] = DeltaMap(queued, removed=batch)
                    target["retirementOrder"] = DeltaMap(
                        order,
                        removed=[retirement_order_key(queued[key], key) for key in batch if key in queued],
                    )
                    target["nextCleanupAt"] = 0 if target["pendingCleanup"] else None
                targets[identity] = store_target(root, target)
                accept(root, file, state)
                deleted.update(batch)
            if on_progress:
                on_progress(checked, len(deleted))
    return deleted
