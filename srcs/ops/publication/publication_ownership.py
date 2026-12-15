"""Project only changed compiler-owned manifest leaves for a selected scope."""

import hashlib
import json
import re

from publication.publication_sources import source_digest
from publication.publication_state import DeltaMap, get, open_map, put, store_map
from publication.publication_wire import reader_html


def http_collection_output(name, prefix):
    # Only file: loads a second, script-wrapped copy of an indexed payload.
    # Keep the original blobs and controls, including all non-search scripts.
    return not (
        name.startswith(prefix)
        and re.fullmatch(
            r"(?:search-assets/[a-f0-9]{64}\.bin|search-release-[a-f0-9]{64}\.json)\.js",
            name[len(prefix) :],
        )
    )


def collection_delta(inputs, owner, previous, root, prefix, *, accept=None):
    descriptor = owner.get("outputsParts")
    if descriptor is not None and descriptor.get("version") != 1:
        raise ValueError("unknown output ownership parts")
    parts = descriptor["parts"] if descriptor else [owner.get("outputs", {})]
    known = previous.get("ownership", {})
    old_parts = known.get("parts", {})
    current_parts = {}
    changes = {}
    values = {}
    counts = open_map(known.get("counts", {}))

    def public(name):
        return (
            not any(part.startswith(".") for part in name.split("/"))
            and http_collection_output(name, prefix)
            and (accept is None or accept(name))
        )

    def visit(outputs, direction):
        if not isinstance(outputs, dict):
            raise ValueError("invalid output ownership leaf")
        for name, digest in outputs.items():
            if not public(name):
                continue
            changes[name] = changes.get(name, 0) + direction
            if direction > 0:
                values[name] = digest

    for part in parts:
        if isinstance(part, str):
            if (
                len(part) != 69
                or not part.endswith(".json")
                or any(c not in "0123456789abcdef" for c in part[:64])
            ):
                raise ValueError("invalid ownership leaf address")
            identity = part[:64]
            if identity in old_parts:
                current_parts[identity] = old_parts[identity]
                continue
            from publication_manifest import read_output_part

            data = read_output_part(inputs["cache"], part, captured=inputs.get("outputParts"))
            outputs = json.loads(data)
        else:
            outputs = part
            data = json.dumps(part, sort_keys=True, separators=(",", ":")).encode()
            identity = hashlib.sha256(data).hexdigest()
            if identity in old_parts:
                current_parts[identity] = old_parts[identity]
                continue
        current_parts[identity] = put(root, outputs)
        visit(outputs, 1)
    for identity, ref in old_parts.items():
        if identity not in current_parts:
            visit(get(ref), -1)
    changes = {name: counts.get(name, 0) + change for name, change in sorted(changes.items())}
    if any(value < 0 for value in changes.values()):
        raise ValueError("invalid prior output ownership count")
    removed = {name for name, count in changes.items() if count == 0}
    # A legacy success without leaf ownership is expanded once before using
    # this new delta. No guessed absence or provider result authorizes reuse.
    bootstrap = not known
    selected = {name: digest for name, digest in values.items() if changes[name] > 0}
    count = (
        previous.get("count", 0)
        + sum(name.startswith(prefix) and value > 0 and name not in counts for name, value in changes.items())
        - sum(name.startswith(prefix) and name in counts for name in sorted(removed))
    )
    updated = DeltaMap(counts, {name: count for name, count in changes.items() if count > 0}, removed)
    return {
        "outputs": selected,
        "removed": removed,
        "bootstrap": bootstrap,
        "count": count,
        "ownership": {"version": 2, "parts": current_parts, "counts": store_map(root, updated)},
    }


def shared_delta(inputs, previous, root, collections, upload):
    """Shared union from independently retained root/page and collection leaves.

    Compiler part addresses are demand hints; actual bytes are digest checked.
    The destination's accepted ownership/count/source maps authorize reuse.
    """
    known = previous.get("ownership", {})
    if known and known.get("version") != 2:
        raise ValueError("shared contribution ownership requires migration")
    old_parts = known.get("parts", {})
    counts = open_map(known.get("counts", {}))
    current_parts, changes, values, kinds, removed_claims = {}, {}, {}, {}, {}
    from publication_manifest import transfer_row_identity

    import publication.publication_wire as wire

    wire_config = wire.settings(upload)
    wire_recipe = wire.recipe(wire_config)

    def visit(outputs, direction, owner=None):
        if not isinstance(outputs, dict):
            raise ValueError("invalid shared ownership leaf")
        for name, digest in outputs.items():
            changes[name] = changes.get(name, 0) + direction
            if direction < 0:
                removed_claims[name] = removed_claims.get(name, 0) + 1
                continue
            if name in values and values[name] != digest:
                raise ValueError("conflicting shared output ownership")
            values[name] = digest
            kind = upload.resource_identity(name, digest, (owner or {}).get("resourceKinds", {}).get(name))
            kind = "content" if kind["immutable"] else "mutable"
            if name in kinds and kinds[name] != kind:
                raise ValueError("conflicting shared resource kinds")
            kinds[name] = kind

    receipt = inputs["receipt"]
    owners = [
        ("root", receipt["root"]),
        *[("collection:" + name, receipt["collections"][name]) for name in sorted(collections)],
    ]
    for scope, owner in owners:
        # Kind changes alter wire/cache policy even when the same output part
        # bytes remain current. Compute this projection once per owner, not
        # once per native page leaf.
        kind_projection = hashlib.sha256(
            json.dumps(owner.get("resourceKinds", {}), sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        descriptor = owner.get("outputsParts")
        if descriptor is not None and (descriptor.get("version") != 1 or "outputs" in owner):
            raise ValueError("unknown shared output ownership parts")
        parts = descriptor["parts"] if descriptor else [owner.get("outputs", {})]
        for part in parts:
            if isinstance(part, str):
                if (
                    len(part) != 69
                    or not part.endswith(".json")
                    or any(c not in "0123456789abcdef" for c in part[:64])
                ):
                    raise ValueError("invalid shared ownership part")
                source = part[:64]
            elif isinstance(part, dict):
                source = hashlib.sha256(
                    json.dumps(part, sort_keys=True, separators=(",", ":")).encode()
                ).hexdigest()
            else:
                raise ValueError("invalid shared ownership part")
            identity = hashlib.sha256(
                json.dumps(
                    ["shared-contribution/2", scope, source, kind_projection], separators=(",", ":")
                ).encode()
            ).hexdigest()
            if identity in current_parts:
                continue
            if identity in old_parts:
                current_parts[identity] = old_parts[identity]
                continue
            if isinstance(part, str):
                from publication_manifest import read_output_part

                outputs = json.loads(
                    read_output_part(inputs["cache"], part, captured=inputs.get("outputParts"))
                )
            else:
                outputs = part
            selected = {}
            for name, digest in outputs.items():
                if any(component.startswith(".") for component in name.split("/")):
                    continue
                if scope == "root":
                    from publication_manifest import shared_root_output

                    if not shared_root_output(upload, name):
                        continue
                else:
                    if name.startswith(scope.removeprefix("collection:") + "/"):
                        continue
                    if not upload._content_addressed(name):
                        raise ValueError("collection output outside ownership: " + name)
                selected[name] = digest
            current_parts[identity] = put(root, selected)
            visit(selected, 1, owner)
    for identity, ref in old_parts.items():
        if identity not in current_parts:
            visit(get(ref), -1)
    updates = {}
    for name, change in sorted(changes.items()):
        before = counts.get(name, 0)
        after = before + change
        if after < 0:
            raise ValueError("invalid prior shared ownership count")
        # A retained owner still claims these bytes. Check a changed contributor
        # against the accepted scope's actual source identity before unioning.
        if name in values and before > removed_claims.get(name, 0):
            key = upload._remote_key(name)
            identity = previous.get("current", {}).get(key)
            source = previous.get("sourcesCurrent", {}).get(identity)
            expected = transfer_row_identity(
                upload,
                {
                    "key": name,
                    "sha256": values[name],
                    "immutable": kinds[name] == "content",
                    "rewrite": bool(upload._REMOTE_PREFIX and reader_html(name)),
                },
                wire_recipe,
                wire_config,
            )
            if not source or source_digest(source) != values[name] or identity != expected:
                raise ValueError("shared output conflicts with retained owner: " + name)
        updates[name] = after
    removed = {name for name, count in updates.items() if count == 0}
    count = (
        previous.get("count", 0)
        + sum(value > 0 and name not in counts for name, value in updates.items())
        - sum(name in counts for name in removed)
    )
    return {
        "outputs": {name: digest for name, digest in values.items() if updates[name] > 0},
        "resourceKinds": kinds,
        "removed": removed,
        "bootstrap": not known,
        "count": count,
        "ownership": {
            "version": 2,
            "parts": current_parts,
            "counts": store_map(
                root, DeltaMap(counts, {name: value for name, value in updates.items() if value > 0}, removed)
            ),
        },
    }
