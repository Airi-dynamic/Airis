"""Small publication stamp references into the renderer's existing CAS.

Success maps are immutable sorted leaves. An active transfer appends a CAS
journal head; a checkpoint never rewrites previously successful object maps.
"""

import bisect
import hashlib
import json
import os
import uuid
from collections import OrderedDict
from collections.abc import Mapping
from pathlib import Path


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def address(data):
    return hashlib.sha256(data).hexdigest()


def put(root, value):
    ref = put_bytes(root, encoded(value))
    from publication.publication_retention import record

    record(root, ref["hash"], value)
    return ref


def put_bytes(root, data):
    digest = address(data)
    from publication.publication_retention import reserve

    reserve(root, digest, len(data))
    file = Path(root) / "blobs" / digest[:2] / digest
    file.parent.mkdir(parents=True, exist_ok=True)
    if file.resolve() != file:
        raise ValueError("redirected publication CAS")
    try:
        if address(file.read_bytes()) == digest:
            return {"root": str(root), "hash": digest}
    except FileNotFoundError:
        pass
    temp = file.with_name(digest + "." + str(uuid.uuid4()) + ".tmp")
    try:
        with temp.open("xb") as output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temp, file)
    finally:
        temp.unlink(missing_ok=True)
    return {"root": str(root), "hash": digest}


def get(ref):
    digest = ref["hash"]
    if not isinstance(digest, str) or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
        raise ValueError("invalid publication CAS address")
    file = Path(ref["root"]) / "blobs" / digest[:2] / digest
    if not file.is_absolute() or file.resolve() != file:
        raise ValueError("redirected publication CAS")
    data = file.read_bytes()
    if address(data) != digest:
        raise ValueError("corrupt publication CAS")
    return json.loads(data)


class LazyMap(Mapping):
    """Range leaves permit a ready batch to query only its relevant keys."""

    def __init__(self, ref, cache=None):
        if ref.get("version") not in (1, 2) or ref.get("kind") != "publication-map":
            raise ValueError("unknown publication map")
        self.ref, self.parts, self.first = ref, None, None
        self.cache = cache if cache is not None else OrderedDict()
        self.height = ref.get("height", 1)
        if not isinstance(self.height, int) or not 1 <= self.height <= 32:
            raise ValueError("invalid publication map height")

    def _index(self):
        if self.parts is None:
            index = get(self.ref)
            if (
                index.get("kind") != "publication-map-parts"
                or index.get("version") != self.ref["version"]
                or self.ref["version"] == 2
                and index.get("height") != self.height
            ):
                raise ValueError("unknown publication map parts")
            self.parts = index["parts"]
            self.first = [part["first"] for part in self.parts]
            if (
                self.ref["version"] == 2
                and len(self.parts) > MAP_BRANCH
                or self.first != sorted(set(self.first))
                or any(part["count"] <= 0 or part["first"] > part["last"] for part in self.parts)
                or any(
                    left["last"] >= right["first"]
                    for left, right in zip(self.parts, self.parts[1:], strict=False)
                )
                or sum(part["count"] for part in self.parts) != self.ref["count"]
                or "first" in self.ref
                and (not self.parts or self.parts[0]["first"] != self.ref["first"])
                or "last" in self.ref
                and (not self.parts or self.parts[-1]["last"] != self.ref["last"])
            ):
                raise ValueError("invalid publication map ranges")

    def _part(self, number):
        part = self.parts[number]
        key = (self.height, part["hash"])
        if key not in self.cache:
            if self.ref["version"] == 2 and self.height > 1:
                value = LazyMap(
                    {
                        "root": self.ref["root"],
                        "hash": part["hash"],
                        "kind": "publication-map",
                        "version": 2,
                        "height": self.height - 1,
                        "count": part["count"],
                        "first": part["first"],
                        "last": part["last"],
                    },
                    self.cache,
                )
                self.cache[key] = value
                if len(self.cache) > 32:
                    self.cache.popitem(last=False)
                return value
            value = get({"root": self.ref["root"], "hash": part["hash"]})
            if (
                not isinstance(value, dict)
                or len(value) != part["count"]
                or min(value) != part["first"]
                or max(value) != part["last"]
            ):
                raise ValueError("invalid publication map leaf")
            self.cache[key] = value
            if len(self.cache) > 32:
                self.cache.popitem(last=False)
        self.cache.move_to_end(key)
        return self.cache[key]

    def __getitem__(self, key):
        self._index()
        number = bisect.bisect_right(self.first, key) - 1
        if number < 0 or key > self.parts[number]["last"]:
            raise KeyError(key)
        return self._part(number)[key]

    def __iter__(self):
        self._index()
        for number in range(len(self.parts)):
            yield from self._part(number)

    def __len__(self):
        return self.ref["count"]

    def items(self):
        self._index()
        for number in range(len(self.parts)):
            yield from self._part(number).items()


class DeltaMap(Mapping):
    def __init__(self, base, changes=None, removed=()):
        self.base, self.removed = base, set(removed)
        self.changes = {key: value for key, value in (changes or {}).items() if key not in self.removed}

    def __getitem__(self, key):
        if key in self.changes:
            return self.changes[key]
        if key in self.removed:
            raise KeyError(key)
        return self.base[key]

    def __iter__(self):
        yield from self.changes
        for key in self.base:
            if key not in self.changes and key not in self.removed:
                yield key

    def __len__(self):
        return (
            len(self.base)
            - sum(key in self.base for key in sorted(self.removed))
            + sum(key not in self.base for key in sorted(self.changes))
        )


class SourceUnion(Mapping):
    def __init__(self, scopes):
        self.maps = [
            scope.get(field, {})
            for scope in scopes.values()
            for field in ("sourcesCurrent", "sourcesPrevious")
        ]

    def __getitem__(self, key):
        for value in self.maps:
            if key in value:
                return value[key]
        raise KeyError(key)

    def __iter__(self):
        seen = set()
        for value in self.maps:
            for key in value:
                if key not in seen:
                    seen.add(key)
                    yield key

    def __len__(self):
        return sum(1 for _ in self)


def open_map(value):
    return LazyMap(value) if value.get("kind") == "publication-map" else value


MAP_BRANCH = 64
MAP_LEAF = 256


def _map_nodes(root, parts, height):
    """A bounded range node; untouched children retain their existing CAS address."""
    result = []
    for offset in range(0, len(parts), MAP_BRANCH):
        children = parts[offset : offset + MAP_BRANCH]
        ref = put(root, {"kind": "publication-map-parts", "version": 2, "height": height, "parts": children})
        result.append(
            {
                "first": children[0]["first"],
                "last": children[-1]["last"],
                "hash": ref["hash"],
                "count": sum(part["count"] for part in children),
            }
        )
    return result


def _map_root(root, parts, height=1):
    nodes = _map_nodes(root, parts, height)
    while len(nodes) > 1:
        height += 1
        nodes = _map_nodes(root, nodes, height)
    if not nodes:
        ref = put(root, {"kind": "publication-map-parts", "version": 2, "height": 1, "parts": []})
        return {**ref, "kind": "publication-map", "version": 2, "height": 1, "count": 0}
    return {
        "root": str(root),
        "hash": nodes[0]["hash"],
        "kind": "publication-map",
        "version": 2,
        "height": height,
        "count": nodes[0]["count"],
    }


def _map_leaves(root, value):
    keys = sorted(value)
    parts = []
    chunks = max(1, (len(keys) + MAP_LEAF - 1) // MAP_LEAF)
    width = max(1, (len(keys) + chunks - 1) // chunks)
    for offset in range(0, len(keys), width):
        names = keys[offset : offset + width]
        ref = put(root, {key: value[key] for key in names})
        parts.append({"first": names[0], "last": names[-1], "hash": ref["hash"], "count": len(names)})
    return parts


def _rewrite_map(root, base, changes, removed):
    base._index()
    affected = {}
    for key in set(changes) | removed:
        number = max(0, bisect.bisect_right(base.first, key) - 1)
        affected.setdefault(number, []).append(key)
    parts = []
    for number in range(max(1, len(base.parts))):
        if number not in affected:
            parts.append(base.parts[number])
            continue
        keys = affected[number]
        patch = {key: changes[key] for key in keys if key in changes}
        retired = {key for key in keys if key in removed}
        child = base._part(number) if base.parts else {}
        if base.height > 1:
            parts.extend(_rewrite_map(root, child, patch, retired))
        else:
            leaf = {**child, **patch}
            for key in retired:
                leaf.pop(key, None)
            if leaf == child and base.parts:
                parts.append(base.parts[number])
            else:
                parts.extend(_map_leaves(root, leaf))
    if parts == base.parts and parts:
        return [
            {
                "first": parts[0]["first"],
                "last": parts[-1]["last"],
                "hash": base.ref["hash"],
                "count": len(base),
            }
        ]
    return _map_nodes(root, parts, base.height)


def store_map(root, value):
    if isinstance(value, LazyMap):
        return value.ref if Path(value.ref["root"]) == Path(root) else store_map(root, dict(value))
    if isinstance(value, DeltaMap):
        if not isinstance(value.base, LazyMap) or Path(value.base.ref["root"]) != Path(root):
            return store_map(root, dict(value))
        base = value.base
        if not value.changes and not value.removed:
            return base.ref
        if base.ref["version"] == 1:
            # One-time index migration reuses every authenticated legacy leaf.
            # It never reads or materializes the old success records.
            base._index()
            base = LazyMap(_map_root(root, base.parts))
        nodes = _rewrite_map(root, base, value.changes, value.removed)
        if not nodes:
            return _map_root(root, [])
        height = base.height
        while len(nodes) > 1:
            height += 1
            nodes = _map_nodes(root, nodes, height)
        return {
            "root": str(root),
            "hash": nodes[0]["hash"],
            "kind": "publication-map",
            "version": 2,
            "height": height,
            "count": nodes[0]["count"],
        }
    if len(value) <= 128:
        return value
    return _map_root(root, _map_leaves(root, value))


def unpack_target(value, *, root=None, session=None):
    """Expand the authenticated stable body; map pages remain encoded/lazy."""
    if value.get("kind") != "publication-target":
        return value
    if (
        value.get("version") != 1
        or value.get("sourceSchema") != 3
        or not set(value) <= {"kind", "version", "sourceSchema", "body", "inflight"}
        or not isinstance(value.get("body"), dict)
        or set(value["body"]) != {"root", "hash", "kind", "version"}
        or value["body"].get("kind") != "publication-target-body"
        or value["body"].get("version") != 1
    ):
        raise ValueError("unknown publication target wrapper")
    if root is not None and Path(value["body"]["root"]) != Path(root):
        raise ValueError("publication target body escapes its persistent CAS")
    body = get(value["body"])
    if (
        not isinstance(body, dict)
        or set(body) != {"kind", "version", "target"}
        or body.get("kind") != "publication-target-body"
        or body.get("version") != 1
        or not isinstance(body.get("target"), dict)
        or "inflight" in body["target"]
        or body["target"].get("kind") == "publication-target"
        or not isinstance(body["target"].get("scopes"), dict)
    ):
        raise ValueError("unknown publication target body")
    # The new body is a real CAS node. Validate all of its structural/source
    # reference ownership as well as its own bytes before exposing its fields.
    from publication.publication_retention import refs

    body_root = Path(value["body"]["root"])
    body_identity = (body_root, value["body"]["hash"])
    # get() still authenticates the physical bytes on every read. Only the
    # structure of those exact bytes is reusable within one transfer.
    if session is None or session.checked_target_body != body_identity:
        list(refs(body_root, body))
        if session is not None:
            session.checked_target_body = body_identity
    if "inflight" in value:
        list(refs(body_root, value["inflight"]))
    target = dict(body["target"])
    if "inflight" in value:
        target["inflight"] = value["inflight"]
    return target


def open_target(value, session=None, *, root=None):
    value = unpack_target(value, root=root, session=session)

    def opened(value):
        return session.open_map(value) if session else open_map(value)

    target = dict(value)
    target["scopes"] = {
        name: {
            **scope,
            **{
                field: opened(scope.get(field, {}))
                for field in (
                    "current",
                    "previous",
                    "sourcesCurrent",
                    "sourcesPrevious",
                    "identityCounts",
                    "previousRetirements",
                )
            },
        }
        for name, scope in value.get("scopes", {}).items()
    }
    for field in ("sources", "delivered", "pendingCleanup", "retirementOrder", "observedWire"):
        if field in value and isinstance(value[field], dict):
            target[field] = opened(value[field])
    if target.get("sourceSchema") == 2:
        target["sources"] = SourceUnion(target["scopes"])
    elif target.get("sourceSchema") is not None:
        raise ValueError("unknown publication source schema")
    return target


def store_target(root, target):
    value = dict(target)
    value["scopes"] = {
        name: {
            **scope,
            **{
                field: store_map(root, scope.get(field, {}))
                for field in (
                    "current",
                    "previous",
                    "sourcesCurrent",
                    "sourcesPrevious",
                    "identityCounts",
                    "previousRetirements",
                )
            },
        }
        for name, scope in target.get("scopes", {}).items()
    }
    if value.get("sourceSchema") == 2:
        value.pop("sources", None)
    for field in ("sources", "delivered"):
        if field in value:
            value[field] = store_map(root, value[field])
    if "observedWire" in value:
        value["observedWire"] = store_map(root, value["observedWire"])
    if "retirementOrder" in value:
        value["retirementOrder"] = store_map(root, value["retirementOrder"])
    if "pendingCleanup" in value:
        value["pendingCleanup"] = store_map(
            root,
            value["pendingCleanup"]
            if isinstance(value["pendingCleanup"], Mapping)
            else {key: True for key in value["pendingCleanup"]},
        )
    # Stable ownership belongs to one immutable, authenticated body. A transfer
    # checkpoint changes only the existing wrapper's inflight journal head.
    inflight = value.pop("inflight", None)
    body = put(root, {"kind": "publication-target-body", "version": 1, "target": value})
    return {
        "kind": "publication-target",
        "version": 1,
        # Old readers already reject unknown source schemas before transfer.
        # Keep this wire marker outside the authenticated schema2 target body.
        "sourceSchema": 3,
        "body": {**body, "kind": "publication-target-body", "version": 1},
        **({"inflight": inflight} if "inflight" in target else {}),
    }


def migrate_targets(root, state):
    """One-time legacy stamp compaction, including currently unselected targets."""
    for namespace in state.get("publish", {}).values():
        for name, value in namespace.get("objectsByTarget", {}).items():
            target = open_target(value, root=root)
            if target.get("sourceSchema") != 2:
                sources = target.get("sources", {})
                for scope in target["scopes"].values():
                    for field, output in (("current", "sourcesCurrent"), ("previous", "sourcesPrevious")):
                        scope[output] = {
                            identity: sources[identity] for identity in scope.get(field, {}).values()
                        }
                target["sourceSchema"] = 2
            pending = target.get("inflight", {})
            if pending and pending.get("version") is None:
                session = PublicationSession()
                session.sync(pending)
                target["inflight"] = session.append(root, pending, generation=pending.get("generation"))
            namespace["objectsByTarget"][name] = store_target(root, target)


def _retain_wire_fact(source, previous):
    # A later key can pin the same bytes and wire policy before its PUT.
    # That pin must keep the proof earned by any earlier completed key.
    if "wire" not in source and previous and "wire" in previous:
        return {**source, "wire": previous["wire"]}
    return source


class PublicationSession:
    """One active transfer's completion index; released at commit/abort.

    Source pins and success maps stay in CAS. A worker restart reconstructs this
    index once from its durable head instead of trusting process-local state.
    """

    def __init__(self):
        self.head = None
        self.completed = {}
        self.sources = {}
        self.maps = OrderedDict()
        self.checked_target_body = None

    def open_map(self, value):
        if value.get("kind") != "publication-map":
            return value
        key = value["root"], value["hash"]
        if key not in self.maps:
            self.maps[key] = LazyMap(value)
            if len(self.maps) > 8:
                self.maps.popitem(last=False)
        self.maps.move_to_end(key)
        return self.maps[key]

    def clear(self):
        self.head = None
        self.completed.clear()
        self.sources.clear()
        self.maps.clear()
        self.checked_target_body = None

    def sync(self, pending):
        if pending.get("version") not in (None, 2):
            raise ValueError("unknown publication inflight schema")
        head = pending.get("head")
        if pending and pending.get("version") != 2:
            self.clear()
            self.completed.update(pending.get("completed", {}))
            self.sources.update(pending.get("sources", {}))
            return
        if head == self.head:
            return
        nodes, cursor = [], head
        while cursor and cursor != self.head:
            node = get(cursor)
            if node.get("kind") != "publication-batch" or node.get("version") != 1:
                raise ValueError("unknown publication journal node")
            nodes.append(node)
            cursor = node.get("previous")
        if cursor != self.head:
            self.clear()
        for node in reversed(nodes):
            self.completed.update(node["completed"])
            for identity, source in open_map(node["sources"]).items():
                self.sources[identity] = _retain_wire_fact(source, self.sources.get(identity))
        self.head = head

    def append(self, root, pending, *, generation, sources=None, completed=None, keys=()):
        if pending and pending.get("version") != 2:
            self.sources.update(pending.get("sources", {}))
            self.head = put(
                root,
                {
                    "kind": "publication-batch",
                    "version": 1,
                    "previous": None,
                    "sources": store_map(root, pending.get("sources", {})),
                    "completed": pending.get("completed", {}),
                    "keys": store_map(root, {key: True for key in pending.get("keys", [])}),
                },
            )
        recorded_sources = {
            identity: _retain_wire_fact(source, self.sources.get(identity))
            for identity, source in (sources or {}).items()
        }
        self.head = put(
            root,
            {
                "kind": "publication-batch",
                "version": 1,
                "previous": self.head,
                "sources": store_map(root, recorded_sources),
                "completed": completed or {},
                "keys": store_map(root, {key: True for key in keys}),
            },
        )
        self.completed.update(completed or {})
        self.sources.update(recorded_sources)
        return {"version": 2, "generation": generation, "head": self.head}


def journal_contents(pending):
    if pending.get("version") not in (None, 2):
        raise ValueError("unknown publication inflight schema")
    if not pending or pending.get("version") != 2:
        return pending.get("sources", {}), set(pending.get("keys", []))
    sources, keys, cursor = {}, set(), pending["head"]
    while cursor:
        node = get(cursor)
        if node.get("kind") != "publication-batch" or node.get("version") != 1:
            raise ValueError("unknown publication journal node")
        for identity, source in open_map(node["sources"]).items():
            sources[identity] = _retain_wire_fact(sources.get(identity, source), source)
        keys.update(open_map(node["keys"]))
        cursor = node.get("previous")
    return sources, keys


def journal_keys(pending):
    if pending.get("version") not in (None, 2):
        raise ValueError("unknown publication inflight schema")
    if pending.get("version") != 2:
        return set(pending.get("keys", []))
    keys, cursor = set(), pending["head"]
    while cursor:
        node = get(cursor)
        if node.get("kind") != "publication-batch" or node.get("version") != 1:
            raise ValueError("unknown publication journal node")
        keys.update(open_map(node["keys"]))
        cursor = node.get("previous")
    return keys


def retirement_order_key(record, key):
    return f"{record.get('at', 0) if isinstance(record, dict) else 0:020.6f}:" + key


def retirement_order(target, queued):
    # Legacy queues are indexed once. Subsequent commits patch only actual
    # retirements/references and drains stop at the first future candidate.
    if "retirementOrder" in target:
        return target["retirementOrder"]
    return dict(sorted((retirement_order_key(record, key), key) for key, record in queued.items()))
