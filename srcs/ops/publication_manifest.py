"""Committed-output projection and durable, scoped transfer reuse.

The build receipt owns object names; its CAS owns source bytes. Transfer records
extend the existing build stamp and are partitioned by actual destination.
"""

import base64
import contextlib
import contextvars
import fcntl
import hashlib
import json
import os
import re
import socket
import sys
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import publication.publication_page_record_wire as page_record_wire
import publication.publication_wire as wire
from publication.publication_destination import (
    attach_output_reference,
    destination,
    ledger_file,
    migrate_target,
    state_root,
)
from publication.publication_ownership import http_collection_output
from publication.publication_recovery import mark_recovery_row, recovery_records
from publication.publication_sources import (
    pin_source_batch,
    read_source,
    source_digest,
    source_file,
    source_range,
)
from publication.publication_state import PublicationSession


def _identity_count_changes(current, new, removed, counts):
    # Object keys and wire identities have unrelated hash order. Join each
    # authenticated range map in its own order; random probes otherwise reopen
    # the same bounded-cache leaves hundreds of thousands of times.
    changes = {}
    for key in sorted(set(new) | removed):
        before, after = current.get(key), new.get(key)
        if before == after:
            continue
        if before:
            changes[before] = changes.get(before, 0) - 1
        if after:
            changes[after] = changes.get(after, 0) + 1
    return {identity: counts.get(identity, 0) + change for identity, change in sorted(changes.items())}


def transfer_policy(upload, recipe, page_record_recipe=None):
    inputs = [recipe, upload._CFG["site"]["indexFile"], upload._CFG["site"]["releaseFile"]]
    if page_record_recipe:
        inputs.append(["whole-page-record", page_record_recipe])
    return sha(canonical(inputs))


def restore_prepared_compression(upload, plan, mode):
    config = wire.settings(upload)
    for enabled in (False, True) if mode == "auto" else (mode == "on",):
        recipe = wire.recipe({**config, "compress": enabled})
        for record in (False, True) if mode != "off" else (False,):
            extension = page_record_wire.implementation() if record else None
            if transfer_policy(upload, recipe, extension) == plan["wirePolicy"]:
                upload._COMPRESS_ENABLED = enabled
                upload._PAGE_RECORD_GZIP = record
                return
    raise ValueError("prepared publication wire policy differs")


def transfer_row_identity(upload, row, wire_recipe, wire_config):
    key = upload._remote_key(row["key"])
    effective = page_record_wire.settings(wire_config, row, wire.content_type)
    if effective is not wire_config:
        wire_recipe = [wire_recipe, effective["pageRecordGzip"]]
    return sha(
        canonical(
            [
                "publication-transfer/2",
                row["sha256"],
                bool(row.get("rewrite")),
                wire_recipe,
                wire.content_type(key),
                wire.cache_control(key, wire_config, row["immutable"]),
                wire.encoding(key, effective),
            ]
        )
    )


def unowned_retirements(candidates, scopes):
    # Range-backed ownership maps have bounded leaf caches. Visiting hash keys
    # in order reads each relevant leaf once, instead of reopening it per key.
    return {
        key
        for key in sorted(candidates)
        if not any(
            key in scope.get(field, {}) for scope in scopes.values() for field in ("current", "previous")
        )
    }


_captured_policy = contextvars.ContextVar("compiler_captured_publication_policy", default=None)


@contextlib.contextmanager
def captured_publication_policy(policy):
    """Only compiler-owned local workers bootstrap before a receipt exists.

    This process-local context is not a public CLI admission override. A worker
    must still authenticate the closed receipt and its controls before commit.
    """
    token = _captured_policy.set(policy)
    try:
        yield
    finally:
        _captured_policy.reset(token)


def publication_bootstrap_policy():
    return _captured_policy.get()


def sha(data):
    return hashlib.sha256(data).hexdigest()


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def relative(name):
    if (
        not isinstance(name, str)
        or not name
        or "\\" in name
        or "\0" in name
        or any(part in ("", ".", "..") or part.startswith(".") for part in name.split("/"))
    ):
        raise ValueError("invalid public output path: " + str(name))
    return name


def read_output_part(cache, part, *, captured=None):
    if (
        not isinstance(part, str)
        or len(part) != 69
        or not part.endswith(".json")
        or any(c not in "0123456789abcdef" for c in part[:64])
    ):
        raise ValueError("invalid output part address")
    # A live publication owner may outlast the scoped receipt's producer lock.
    # Its exact authenticated part bytes replace that mutable directory lookup.
    data = captured[part] if captured is not None else (cache / "state.json.parts" / part).read_bytes()
    if sha(data) + ".json" != part:
        raise ValueError("corrupt output part")
    return data


def capture_committed_inputs(inputs, collections):
    """Freeze only output parts named by this final, admitted receipt.

    Payloads stay protected by the live shared renderer reader until durable
    prepare. This process-local snapshot is not a restartable prepared plan.
    """
    captured = {}
    receipt = inputs["receipt"]
    # Match committed_plan's scope projection. An unrelated collection's
    # missing private parts cannot invalidate a selected publication.
    owners = [receipt["root"], *(receipt["collections"][name] for name in collections)]
    for owner in owners:
        descriptor = owner.get("outputsParts")
        if descriptor is None:
            continue
        if descriptor.get("version") != 1 or "outputs" in owner:
            raise ValueError("invalid output manifest parts")
        for part in descriptor["parts"]:
            if isinstance(part, str) and part not in captured:
                captured[part] = read_output_part(inputs["cache"], part)
    frozen = {**inputs, "outputParts": captured, "manifests": dict(inputs["manifests"])}
    for owner in owners:
        # Reuse the existing ownership codec/cache as well as its digest
        # checks, so malformed JSON or conflicting leaves fail before capture.
        owned_outputs(frozen, owner)
    return frozen


def read_outputs(cache, owner, *, captured=None):
    if "outputsParts" not in owner:
        return owner.get("outputs", {})
    descriptor = owner["outputsParts"]
    if descriptor.get("version") != 1 or "outputs" in owner:
        raise ValueError("invalid output manifest parts")
    result = {}
    for part in descriptor["parts"]:
        if isinstance(part, str):
            part = json.loads(read_output_part(cache, part, captured=captured))
        for name, digest in part.items():
            if name in result and result[name] != digest:
                raise ValueError("conflicting output ownership")
            result[name] = digest
    return result


def committed_receipt(root, config, *, optional=False, output_root=None):
    root = Path(root).resolve()
    output = (
        Path(output_root).resolve()
        if output_root is not None
        else (root / config["site"]["distRoot"]).resolve()
    )
    cache = (
        root
        / config["site"].get("buildCacheDir", ".cache/site")
        / "compiler"
        / sha(str(output).encode())[:16]
    )
    state = cache / "state.json"
    try:
        data = state.read_bytes()
    except FileNotFoundError:
        data = None
    if data is None:
        if optional:
            return None
        raise ValueError("no committed publication receipt; run make build")
    if state.resolve() != state:
        raise ValueError("redirected committed publication receipt")
    receipt = json.loads(data)
    generation = receipt.get("generation", "")
    if (
        receipt.get("version") != 1
        or len(generation) != 64
        or any(c not in "0123456789abcdef" for c in generation)
        or not isinstance(receipt.get("collections"), dict)
    ):
        raise ValueError("invalid committed publication receipt")
    journal = Path(str(state) + ".journal")
    try:
        pending = json.loads(journal.read_bytes())
    except FileNotFoundError:
        pending = None
    if pending and (
        not receipt.get("transaction")
        or pending.get("transaction") != receipt.get("transaction")
        or pending.get("generation") != generation
    ):
        raise ValueError("publication output transaction is not committed")
    artifact_root = Path(receipt.get("artifactRoot", str(cache)))
    if (
        not artifact_root.is_absolute()
        or artifact_root.resolve() != artifact_root
        or artifact_root not in {cache, cache.parent / "shared"}
    ):
        raise ValueError("invalid committed artifact root")
    policy, inputs = receipt.get("publication"), receipt.get("commandInputs")
    root_owner = receipt.get("root", {})
    controls = root_owner.get("controlOutputs")
    outputs = controls if controls is not None else read_outputs(cache, root_owner)
    if controls is not None and (
        not isinstance(controls, dict) or set(controls) != {".publication.json", ".input-retention.json"}
    ):
        raise ValueError("invalid publication control outputs")

    def control(name, value):
        digest = outputs.get(name, "")
        if (
            not isinstance(digest, str)
            or len(digest) != 64
            or any(c not in "0123456789abcdef" for c in digest)
        ):
            return False
        blob = artifact_root / "blobs" / digest[:2] / digest
        if blob.resolve() != blob:
            raise ValueError("redirected publication control object")
        data = blob.read_bytes()
        return sha(data) == digest and json.loads(data) == value

    if (
        not isinstance(policy, dict)
        or policy.get("version") != 1
        or not isinstance(policy.get("collections"), dict)
        or not control(".publication.json", policy)
    ):
        raise ValueError("committed publication policy identity differs")
    if (
        not isinstance(inputs, dict)
        or inputs.get("origin") != str(root)
        or inputs.get("output") != str(output)
        or receipt.get("outputRoot", inputs.get("output")) != str(output)
        or not control(".input-retention.json", inputs)
    ):
        raise ValueError("committed frozen source identity differs")
    return {
        "cache": cache,
        "receipt": receipt,
        "artifactRoot": artifact_root,
        "manifests": {} if controls is not None else {id(receipt["root"]): (receipt["root"], outputs)},
    }


def committed_inputs(upload):
    """One authenticated receipt observation shared by selection and projection."""
    inputs = committed_receipt(upload._PROJECT_ROOT, upload._CFG, output_root=upload._DIST_DIR)
    if inputs["receipt"]["publication"] != upload._FROZEN_PUBLICATION:
        raise ValueError("publication policy differs from committed receipt")
    return inputs


def owned_outputs(inputs, owner):
    key = id(owner)
    if key not in inputs["manifests"]:
        inputs["manifests"][key] = (
            owner,
            read_outputs(inputs["cache"], owner, captured=inputs.get("outputParts")),
        )
    return inputs["manifests"][key][1]


def shared_root_output(upload, name):
    cfg = upload._CFG
    portal = cfg["site"]["portal"]
    if name == portal["output"] or ("intro" in portal and name == portal["intro"]["output"]):
        return False
    if name in {cfg["site"]["indexFile"], cfg["site"]["indexFile"] + ".js", cfg["site"]["releaseFile"]}:
        return True
    if wire.LIVE_READER_STYLE.fullmatch(name):
        return True
    if name.endswith(".current.json") or upload._content_addressed(name) or "/reading-map/" in "/" + name:
        return True
    raise ValueError("unclassified root output: " + name)


def non_minimap_root_outputs(inputs):
    """Root controls and portal bytes do not belong to minimap leaves."""
    owner = inputs["receipt"]["root"]
    descriptor = owner.get("outputsParts")
    if descriptor is None:
        outputs = owner.get("outputs", {})
    else:
        minimap_parts = {
            part
            for row in inputs["receipt"].get("minimap", {}).values()
            for part in row.get("outputsParts", {}).get("parts", [])
            if isinstance(part, str)
        }
        outputs = read_outputs(
            inputs["cache"],
            {
                "outputsParts": {
                    **descriptor,
                    "parts": [
                        part
                        for part in descriptor["parts"]
                        if not isinstance(part, str) or part not in minimap_parts
                    ],
                }
            },
            captured=inputs.get("outputParts"),
        )
    return outputs


def shared_page_controls(upload, inputs):
    outputs = non_minimap_root_outputs(inputs)
    controls = {
        name: outputs[name]
        for name in (upload._CFG["site"]["indexFile"], upload._CFG["site"]["releaseFile"])
        if name in outputs
    }
    if len(controls) != 2:
        raise ValueError("missing committed shared page control")
    mirror = upload._CFG["site"]["indexFile"] + ".js"
    if mirror in outputs:
        controls[mirror] = outputs[mirror]
    return controls


class DeferredObjects:
    def __init__(self, factory):
        self.factory, self.value = factory, None

    def materialize(self):
        if self.value is None:
            self.value = self.factory()
        return self.value

    def __iter__(self):
        return iter(self.materialize())

    def __len__(self):
        return len(self.materialize())

    def __getitem__(self, index):
        return self.materialize()[index]


def collection_publishable(config, *, explicit_pre=False):
    return config.get("publish") is True or (
        explicit_pre and config.get("publish") is False and config.get("previewPublish") is True
    )


def committed_plan(
    upload,
    collections,
    *,
    portal=False,
    inputs=None,
    full_site=False,
    explicit_selection=False,
    clean_namespace=False,
):
    inputs = inputs or committed_inputs(upload)
    state = inputs["receipt"]
    publication = state.get("publication", {})
    for name, policy in (("本次构建", publication), *publication.get("collections", {}).items()):
        limit = policy.get("deliveryLimit")
        if limit == "local":
            raise ValueError(f"本地调试产物不能发布：{name}")
        if (limit or policy.get("preOnlyDocuments")) and upload._REMOTE_PREFIX != "pre/":
            raise ValueError(f"使用显式例外的构建只允许发往 PRE：{name}")
    for owner in (state.get("root", {}), *state["collections"].values()):
        bypass = owner.get("contextCoverageBypass")
        if bypass and not (bypass == "pre" and upload._REMOTE_PREFIX == "pre/"):
            raise ValueError("Context coverage is required outside the explicit PRE compatibility build")

    def ownership(owner):
        explicit = owner.get("publicationOutputsIdentity")
        if explicit is not None:
            if (
                not isinstance(explicit, str)
                or len(explicit) != 64
                or any(c not in "0123456789abcdef" for c in explicit)
            ):
                raise ValueError("invalid publication ownership identity")
            return explicit
        if "outputsParts" in owner:
            return sha(canonical(owner["outputsParts"]))
        return sha(
            canonical(
                {key: value for key, value in owner.get("outputs", {}).items() if not key.startswith(".")}
            )
        )

    scopes = ["shared"] + (["portal"] if portal else []) + ["collection:" + name for name in collections]
    owners = {"shared": state.get("root", {}), "portal": state.get("root", {})}
    explicit_pre = explicit_selection and not full_site and upload._REMOTE_PREFIX == "pre/"
    # A full PRE sweep publishes the default review collections and keeps only
    # tracked, still eligible collections from earlier explicit PRE runs.
    retained_catalog_collections = None
    if clean_namespace and explicit_pre:
        retained_catalog_collections = publication.get("previewEligibleCollections")
        if not isinstance(retained_catalog_collections, list):
            raise ValueError("full PRE cleanup needs a frozen PRE collection inventory")
    for name in collections:
        if not collection_publishable(
            state["publication"]["collections"].get(name, {}), explicit_pre=explicit_pre
        ):
            raise ValueError("non-public collection: " + name)
        owners["collection:" + name] = state["collections"][name]
    # Older native transactions retained the body's cached root identity.
    # Bind the derived products too, so completing them cannot look like a noop.
    native_outputs = {page: ownership(record) for page, record in state.get("minimap", {}).items()}
    shared_identity = ownership(state.get("root", {}))
    if native_outputs:
        shared_identity = sha(canonical(["native-publication-outputs/1", shared_identity, native_outputs]))
    summaries = {
        scope: sha(
            canonical(
                [
                    "publication-projection/3"
                    if full_site and scope == "shared"
                    else "publication-projection/2",
                    *(["http-collection/2"] if scope.startswith("collection:") else []),
                    shared_identity if scope == "shared" else ownership(owners[scope]),
                    owners[scope].get("resourceKinds", {}),
                    [
                        (
                            name,
                            state["collections"][name].get(
                                "publicationSharedOutputsIdentity", ownership(state["collections"][name])
                            ),
                            state["collections"][name].get("resourceKinds", {}),
                        )
                        for name in sorted(collections)
                    ]
                    if scope == "shared"
                    else None,
                    *(
                        ["clean-pre-catalog/1", retained_catalog_collections]
                        if scope == "shared" and retained_catalog_collections is not None
                        else []
                    ),
                ]
            )
        )
        for scope in scopes
    }
    plan = {
        "generation": state["generation"],
        "scopes": scopes,
        "scopeInputs": summaries,
        "artifactRoot": str(inputs["artifactRoot"]),
        "selectedCollections": list(collections),
        **({"fullSite": True} if full_site else {}),
        **(
            {"retainedCatalogCollections": retained_catalog_collections}
            if retained_catalog_collections is not None
            else {}
        ),
        "sharedCollectionInputs": {
            name: state["collections"][name].get(
                "publicationSharedOutputsIdentity", ownership(state["collections"][name])
            )
            for name in collections
        },
    }

    def expand(include=None):
        result = _expanded_committed_plan(
            upload,
            collections,
            portal=portal and (include is None or "portal" in include),
            inputs=inputs,
            include_scopes=include,
        )
        rows = []
        for row in result["objects"]:
            owners = [row["scope"], *row.get("alsoScopes", [])]
            selected = owners if include is None else [scope for scope in owners if scope in include]
            if selected:
                rows.append(
                    {
                        **row,
                        "scope": selected[0],
                        "alsoScopes": selected[1:],
                        "countScope": row["scope"],
                        "counted": include is None or row["scope"] in include,
                    }
                )
        return rows

    plan["objects"] = DeferredObjects(expand)
    plan["expand"] = expand

    def deltas(target, include, root):
        from publication.publication_ownership import collection_delta, shared_delta

        rows = []
        patches = {}
        fallback = set(include)
        prior_shared = target["scopes"].get("shared", {})
        if (
            "shared" in include
            and prior_shared.get("ownership")
            and not prior_shared.get("incomplete")
            and prior_shared["ownership"].get("version") == 2
        ):
            change = shared_delta(inputs, prior_shared, root, collections, upload)
            owner = {
                **state["root"],
                "resourceKinds": {**state["root"].get("resourceKinds", {}), **change["resourceKinds"]},
            }
            view = {**inputs, "receipt": {**state, "root": owner}, "manifests": dict(inputs["manifests"])}
            view["manifests"][id(owner)] = (
                owner,
                {**change["outputs"], **shared_page_controls(upload, inputs)},
            )
            projected = _expanded_committed_plan(upload, collections, inputs=view, include_scopes={"shared"})
            rows.extend(
                {**row, "alsoScopes": [], "countScope": "shared", "counted": True}
                for row in projected["objects"]
                if row["scope"] == "shared"
            )
            change["ownership"]["sharedCollections"] = plan["sharedCollectionInputs"]
            patches["shared"] = change
            fallback.discard("shared")
        for name in collections:
            scope = "collection:" + name
            prior = target["scopes"].get(scope, {})
            # Reproject the old full file inventory once. Its leaf counts
            # include offline mirrors even for byte-identical inputs.
            if (
                scope not in include
                or prior.get("ownership", {}).get("version") != 2
                or prior.get("incomplete")
            ):
                continue
            change = collection_delta(inputs, state["collections"][name], prior, root, name + "/")
            # Reuse the exact projection and kind rules with a delta ownership
            # view. Shared controls remain independently scoped.
            view = {**inputs, "manifests": dict(inputs["manifests"])}
            owner = state["collections"][name]
            view["manifests"][id(owner)] = (owner, change["outputs"])
            projected = _expanded_committed_plan(upload, [name], inputs=view, include_scopes={scope})
            for row in projected["objects"]:
                owners = [row["scope"], *row.get("alsoScopes", [])]
                if scope in owners:
                    rows.append(
                        {
                            **row,
                            "scope": scope,
                            "alsoScopes": [],
                            "countScope": row["scope"],
                            "counted": row["scope"] == scope,
                        }
                    )
            patches[scope] = change
            fallback.discard(scope)
        if fallback:
            rows.extend(expand(fallback))
        return _unique_projection_rows(rows), patches

    plan["deltas"] = deltas
    plan["ownershipInputs"] = inputs
    return plan


def _delivery_phase(key, phase, release_file):
    # Page recovery consumes the new HTML and its resources. Only announce a
    # collection once its pointers are readable, and the site after all of them.
    if key == release_file:
        return 7
    if key.endswith("/" + release_file):
        return 6
    if key.endswith(".current.json"):
        return 5
    return phase


def _expanded_committed_plan(upload, collections, *, portal=False, inputs=None, include_scopes=None):
    """Expand collections admitted by committed_plan from committed CAS objects."""
    inputs = inputs or committed_inputs(upload)
    cfg, receipt, artifact_root = upload._CFG, inputs["receipt"], inputs["artifactRoot"]
    roots = (
        non_minimap_root_outputs(inputs)
        if include_scopes is not None and "shared" not in include_scopes and {"portal"} & include_scopes
        else owned_outputs(inputs, receipt.get("root", {}))
        if include_scopes is None or {"shared", "portal"} & include_scopes
        else {}
    )
    rows = []
    scopes = []
    portal_config = cfg["site"]["portal"]
    portals = {portal_config["output"]}
    if "intro" in portal_config:
        portals.add(portal_config["intro"]["output"])
    # Every page reads the release control, and its global-search site scope
    # reads the root catalog. Both travel with collection-only publication.
    page_controls = {cfg["site"]["indexFile"]: 3, cfg["site"]["releaseFile"]: 7}
    if cfg["site"]["indexFile"] + ".js" in roots:
        page_controls[cfg["site"]["indexFile"] + ".js"] = 3
    records = recovery_records(artifact_root, roots.items())

    def add(name, digest, scope, phase, key=None, declared=None):
        relative(name)
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            raise ValueError("invalid output digest")
        file = artifact_root / "blobs" / digest[:2] / digest
        resource = upload.resource_identity(name, digest, declared)
        rows.append(
            {
                "key": relative(key or name),
                "file": str(file),
                "sha256": digest,
                "immutable": resource["immutable"],
                "scope": scope,
                "phase": _delivery_phase(name, phase or resource["phase"], cfg["site"]["releaseFile"]),
                "rewrite": bool(upload._REMOTE_PREFIX and wire.reader_html(name)),
            }
        )
        mark_recovery_row(rows[-1], records)

    scopes.append("shared")
    if (
        (include_scopes is None or "shared" in include_scopes)
        and (collections or portal)
        and not page_controls.keys() <= roots.keys()
    ):
        raise ValueError("missing committed shared page control")
    for name, digest in roots.items():
        if name.startswith("."):
            continue
        if name in page_controls:
            add(name, digest, "shared", page_controls[name])
            if name == cfg["site"]["indexFile"]:
                rows[-1]["siteCatalog"] = True
        elif name.endswith(".current.json"):
            add(name, digest, "shared", 5)
        elif name in portals:
            if portal:
                add(name, digest, "portal", 4)
        elif shared_root_output(upload, name):
            add(name, digest, "shared", 0, declared=receipt["root"].get("resourceKinds", {}).get(name))
        else:
            raise ValueError("unclassified root output: " + name)
    if portal:
        scopes.append("portal")
        if not portals.issubset(roots):
            raise ValueError("missing committed portal output")
    for collection in collections:
        if include_scopes is not None and "collection:" + collection not in include_scopes:
            continue
        scope = "collection:" + collection
        scopes.append(scope)
        outputs = owned_outputs(inputs, receipt["collections"][collection])
        records = recovery_records(artifact_root, outputs.items())
        for name, digest in outputs.items():
            if name.startswith(".") or any(part.startswith(".") for part in name.split("/")):
                continue
            if not name.startswith(collection + "/"):
                # Shared immutable resources can be attributed to a collection.
                if upload._content_addressed(name):
                    add(
                        name,
                        digest,
                        "shared",
                        0,
                        declared=receipt["collections"][collection].get("resourceKinds", {}).get(name),
                    )
                    rows[-1]["alsoScopes"] = [scope]
                    continue
                raise ValueError("collection output outside ownership: " + name)
            if not http_collection_output(name, collection + "/"):
                continue
            add(
                name,
                digest,
                scope,
                0
                if upload._content_addressed(name)
                else 2
                if name.endswith(("/" + cfg["site"]["indexFile"], "/" + cfg["site"]["indexFile"] + ".js"))
                or re.search(r"/symbol-resources(?:\.batch-[a-f0-9]{64})?\.(?:json|js)$", name)
                else 1,
                declared=receipt["collections"][collection].get("resourceKinds", {}).get(name),
            )
    return {
        "generation": receipt["generation"],
        "scopes": scopes,
        "objects": _unique_projection_rows(rows),
    }


def _unique_projection_rows(rows):
    """Transfer shared bytes once while retaining every selected scope owner."""
    unique = {}
    transient = {"scope", "alsoScopes", "countScope", "counted", "wireRole"}
    for row in rows:
        old = unique.get(row["key"])
        if old is None:
            unique[row["key"]] = dict(row)
            continue
        if {key: value for key, value in old.items() if key not in transient} != {
            key: value for key, value in row.items() if key not in transient
        }:
            raise ValueError("conflicting publication object")
        if old.get("wireRole") != row.get("wireRole"):
            old.pop("wireRole", None)
        owners = {old["scope"], row["scope"], *old.get("alsoScopes", []), *row.get("alsoScopes", [])}
        if "counted" in old or "counted" in row:
            # The shared projection counts this object; collection projections
            # can also own it without charging another transfer or result row.
            before, after = old.get("counted", True), row.get("counted", True)
            if after and not before:
                old["scope"] = row["scope"]
                if "countScope" in row:
                    old["countScope"] = row["countScope"]
            old["counted"] = before or after
        old["alsoScopes"] = sorted(owners - {old["scope"]})
    return sorted(unique.values(), key=lambda row: (row["phase"], row["key"]))


def accepted_plan(plan):
    """Normalize a sealed batch without changing its authenticated projection."""
    directory = Path(plan["manifest"]).parent
    batch = plan.get("documentBatch")
    # Metadata addresses each recipe; retirement follows the same document set
    # across revisions of that recipe.
    scope = "batch-docs:" + sha(canonical(sorted(batch["documents"]))) if batch else "accepted:full"
    rows = []
    for row in plan["objects"]:
        row = {**row, "scope": scope}
        row.pop("wireRole", None)  # A sealed file list carries no page recovery control proof.
        if "file" in row:
            from publication_upload_plan import contained

            row["file"] = str(contained(directory, row["file"]))
        rows.append(row)
    return {"generation": plan["generation"], "scopes": [scope], "objects": rows}


_renderer_readers = contextvars.ContextVar("publication_renderer_readers", default=frozenset())


def _yield_renderer(gate):
    """Request the same safe handoff as a compiler reader. Never clear a gate."""
    if gate.is_symlink():
        raise ValueError("redirected renderer maintenance gate")
    try:
        record = json.loads((gate / "owner.json").read_bytes())
    except FileNotFoundError:
        return False
    owner = record.get("owner", {})
    pid = owner.get("pid")
    if (
        record.get("abi") != "disk-exclusive-owner/1"
        or record.get("cooperative") is not True
        or owner.get("host") != socket.gethostname()
        or not isinstance(pid, int)
        or pid <= 0
        or pid == os.getpid()
    ):
        return False
    try:
        if sys.platform.startswith("linux"):
            stat = Path(f"/proc/{pid}/stat").read_text()
            if stat[stat.rfind(")") + 2 :].split(" ")[19] != owner.get("start"):
                return False
        else:
            os.kill(pid, 0)
    except (FileNotFoundError, ProcessLookupError):
        return False
    (gate.parent / "disk-maintenance-demand").mkdir(exist_ok=True)
    return True


@contextlib.contextmanager
def renderer_reader(upload):
    """Join the compiler's existing reader/maintenance protocol.

    The public Python CLI also needs exclusion when invoked without the Node
    publication command. Linux uses the start tick; macOS uses live PID checks.
    """
    shared = Path(upload._PROJECT_ROOT) / upload._CFG["site"]["buildCacheDir"] / "compiler" / "shared"
    if shared in _renderer_readers.get() or not shared.exists():
        yield
        return
    if shared.resolve() != shared:
        raise ValueError("redirected shared publication cache")
    directory, gate = shared / "disk-leases", shared / "disk-maintenance"
    directory.mkdir(exist_ok=True)
    if directory.resolve() != directory:
        raise ValueError("redirected publication reader leases")
    pid = os.getpid()
    start = "0"
    if sys.platform.startswith("linux"):
        stat = Path(f"/proc/{pid}/stat").read_text()
        start = stat[stat.rfind(")") + 2 :].split(" ")[19]
    owner = {"pid": pid, "start": start, "host": socket.gethostname()}
    retried = False
    while True:
        if not (gate.exists() or gate.is_symlink()):
            file = directory / f"{pid}-{uuid.uuid4()}.json"
            with file.open("x") as output:
                json.dump(
                    {"abi": "cache-reader-lease/1", "owner": owner, "purpose": "publication-transport"},
                    output,
                )
            if not (gate.exists() or gate.is_symlink()):
                break
            file.unlink(missing_ok=True)
        if not _yield_renderer(gate):
            if retried:
                raise RuntimeError("cache maintenance in progress; retry")
            retried = True
        time.sleep(0.025)
    try:
        token = _renderer_readers.set(_renderer_readers.get() | {shared})
        try:
            yield
        finally:
            _renderer_readers.reset(token)
    finally:
        file.unlink(missing_ok=True)


def project_site_catalog(upload, plan, target, *, delta_scopes=None, client=None, publication_root=None):
    """Project the selected catalog against successful collection indexes.

    Only partial publication keeps discovery entries from the prior published
    catalog. A full publication owns the complete configured catalog.
    """
    catalogs = [row for row in plan["objects"] if row.get("siteCatalog")]
    if not catalogs:
        return plan
    if len(catalogs) != 1 or catalogs[0]["scope"] != "shared":
        raise ValueError("invalid shared site catalog")
    row = catalogs[0]
    index_file = upload._CFG["site"]["indexFile"]

    def read_cas(file, digest):
        if wait := plan.get("waitSourceBatch"):
            wait([{"file": str(file), "sha256": digest}])
        if file.resolve() != file:
            raise ValueError("redirected site catalog source")
        data = file.read_bytes()
        if sha(data) != digest:
            raise ValueError("corrupt site catalog source")
        return json.loads(data)

    def read_retained(source):
        data = read_source(source)
        if sha(data) != source_digest(source):
            raise ValueError("corrupt retained site catalog source")
        return json.loads(data)

    def entries(value):
        if (
            value.get("v") != 5
            or value.get("collection") != "site"
            or not isinstance(value.get("collections"), list)
        ):
            raise ValueError("invalid site catalog")
        result = {}
        for entry in value["collections"]:
            name = relative(entry["name"])
            if entry.get("file") != name + "/" + index_file or name in result:
                raise ValueError("invalid site catalog collection")
            result[name] = entry
        return result

    file = Path(row["file"])
    if (
        not file.is_absolute()
        or file.name != row["sha256"]
        or file.parent.name != file.name[:2]
        or file.parent.parent.name != "blobs"
    ):
        raise ValueError("site catalog must belong to CAS")
    current = entries(read_cas(file, row["sha256"]))
    remote_key = upload._remote_key(row["key"])
    scopes = target.get("scopes", {})
    full_site = plan.get("fullSite", False)
    prior_identity = None if full_site else scopes.get("shared", {}).get("current", {}).get(remote_key)
    legacy_catalog = not prior_identity
    if not full_site and prior_identity is None:
        prior_identity = scopes.get("portal", {}).get("current", {}).get(remote_key)
    prior_source = target.get("sources", {}).get(prior_identity) if prior_identity else None
    if prior_identity and prior_source is None:
        raise ValueError("published catalog source retention missing")
    selected = set(
        plan.get(
            "selectedCollections",
            [
                scope.removeprefix("collection:")
                for scope in plan["scopes"]
                if scope.startswith("collection:")
            ],
        )
    )
    retained = plan.get("retainedCatalogCollections")
    baseline = None if full_site or retained is not None else target.get("catalogBaseline")
    if (
        not full_site
        and retained is None
        and prior_source is None
        and baseline is None
        and client is not None
    ):
        # A new intranet publisher may have no output-local/host ledger, while
        # the destination still serves other collections. Recover only their
        # actual discovery bytes; this is not complete collection ownership or
        # a fabricated successful transfer of their resources.
        try:
            data, fact = wire.read_legacy_source(
                client, upload._BUCKET, remote_key, media_type="application/json"
            )
        except Exception as error:
            if not upload._missing_object(error):
                raise
        else:
            from publication.publication_state import put_bytes

            observed = entries(json.loads(data))
            persistent = Path(publication_root or state_root() / "compiler/shared")
            baseline = {
                "key": remote_key,
                "source": put_bytes(persistent, data),
                "wire": fact,
                "collections": {},
            }
            for name in observed.keys() - selected:
                entry = observed[name]
                source, evidence = wire.read_legacy_source(
                    client,
                    upload._BUCKET,
                    upload._remote_key(entry["file"]),
                    media_type="application/json",
                )
                index = json.loads(source)
                if index.get("collection") != name or index.get("version") != entry.get("version"):
                    raise ValueError("remote site catalog collection version differs: " + name)
                baseline["collections"][name] = {
                    "source": put_bytes(persistent, source),
                    "wire": evidence,
                    "entry": entry,
                }
    previous = {}
    if prior_source:
        previous = entries(read_retained(prior_source))
    elif baseline:
        previous = entries(read_retained(baseline["source"]))
    rows = {item["key"]: item for item in plan["objects"]}
    merged = {}
    for name, entry in previous.items():
        if (
            name in selected
            or (retained is not None and name not in retained)
            or scopes.get("collection:" + name, {}).get("incomplete")
        ):
            continue
        scope = scopes.get("collection:" + name, {}).get("current", {})
        # Also filter legacy catalogs which were published before collections.
        identity = scope.get(upload._remote_key(entry["file"]))
        source = target.get("sources", {}).get(identity) if identity else None
        if identity and source is None:
            raise ValueError("published collection source retention missing")
        if source:
            # Shared catalogs were already projected against successful scope
            # ownership. Only the old portal projection needs version repair.
            if legacy_catalog:
                index = read_retained(source)
                entry = {**entry, "version": index["version"]}
            merged[name] = entry
        elif baseline and name in baseline["collections"]:
            observed = baseline["collections"][name]
            index = read_retained(observed["source"])
            if observed["entry"] != entry or index.get("version") != entry.get("version"):
                raise ValueError("retained catalog observation differs: " + name)
            merged[name] = entry
    for name in selected & current.keys():
        entry = current[name]
        index_row = rows.get(entry["file"])
        retained_index = None
        scope_name = "collection:" + name
        delta = (delta_scopes or {}).get(scope_name)
        retained_unchanged = scope_name not in plan["scopes"] or (
            delta is not None
            and entry["file"] not in delta["removed"]
            and entry["file"] not in delta["outputs"]
        )
        if not index_row and retained_unchanged:
            prior_id = (
                target.get("scopes", {})
                .get("collection:" + name, {})
                .get("current", {})
                .get(upload._remote_key(entry["file"]))
            )
            prior = target.get("sources", {}).get(prior_id) if prior_id else None
            if prior:
                retained_index = prior
                index_row = {
                    "scope": "collection:" + name,
                    "sha256": source_digest(prior),
                }
        if not index_row or index_row["scope"] != "collection:" + name:
            raise ValueError("site catalog refers to an unpublished collection index: " + entry["file"])
        index = (
            read_retained(retained_index)
            if retained_index is not None
            else read_cas(Path(index_row["file"]), index_row["sha256"])
        )
        if index.get("version") != entry.get("version"):
            raise ValueError("site catalog collection version differs")
        merged[name] = entry
    data = canonical({"v": 5, "collection": "site", "collections": [merged[name] for name in sorted(merged)]})

    def project_control(control, data):
        digest = sha(data)
        destination = file.parent.parent / digest[:2] / digest
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.resolve() != destination:
            raise ValueError("redirected projected site catalog")
        try:
            existing = destination.read_bytes()
        except FileNotFoundError:
            existing = None
        if existing != data:
            temporary = destination.with_name(digest + "." + str(uuid.uuid4()) + ".tmp")
            try:
                with temporary.open("xb") as output:
                    output.write(data)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, destination)
            finally:
                temporary.unlink(missing_ok=True)
        return {**control, "file": str(destination), "sha256": digest, "bytes": len(data)}

    projected = {row["key"]: project_control(row, data)}
    mirror = rows.get(index_file + ".js")
    if mirror is not None:
        if mirror["scope"] != "shared" or mirror["immutable"]:
            raise ValueError("invalid shared site catalog mirror")
        # Partial publication projects the JSON against successful destination
        # scopes. Its file:// transport must expose those exact same bytes.
        mirror_data = b'airiPayload("' + base64.b64encode(data) + b'")\n'
        projected[mirror["key"]] = project_control(mirror, mirror_data)
    return {
        **plan,
        "objects": [projected.get(item["key"], item) for item in plan["objects"]],
        **({"catalogBaseline": baseline} if baseline is not None else {}),
    }


def _cas_source_file(row):
    file = Path(row["file"]) if "file" in row else None
    if (
        file
        and file.is_absolute()
        and file.name == row["sha256"]
        and file.parent.name == file.name[:2]
        and file.parent.parent.name == "blobs"
    ):
        return file
    return None


def _transfer_sources(
    ordered_rows, workers, identity_for, old_identity, source_for, pin_sources, *, pool=None
):
    """Bound source IO while preserving ordered reads of lazy success maps.

    Only immutable CAS addresses share a pin. Mutable paths and generated
    bodies keep their own admission. The pool drains its bounded submitted
    batch on failure, before the caller can persist an inflight source root.
    """
    sources, jobs = {}, {}
    for row in ordered_rows:
        identity = identity_for(row)
        if old_identity(row["key"]) == identity:
            sources.setdefault(identity, None)
            continue
        key = ("cas", row["sha256"]) if _cas_source_file(row) else ("row", id(row))
        if key not in jobs:
            jobs[key] = (row, [])
        jobs[key][1].append(identity)
    if jobs:
        pending = list(jobs.values())
        batch_size = max(64, workers * 8)
        with contextlib.ExitStack() as work:
            if pool is None:
                pool = work.enter_context(ThreadPoolExecutor(max_workers=workers))
            for offset in range(0, len(pending), batch_size):
                batch = pending[offset : offset + batch_size]
                rows = [row for row, _ in batch]
                # One retention transaction precedes this bounded batch's IO.
                # pin_sources joins all durable copies before source assembly.
                pinned = pin_sources(rows, pool)
                for (_, identities), source in zip(
                    batch,
                    pool.map(lambda row, pinned=pinned: source_for(row, pinned), rows),
                    strict=True,
                ):
                    for identity in identities:
                        sources[identity] = source
    return sources


def _transfer_source_batches(batches, workers, prepare, *, cancel=None):
    """One current batch and one prefetched batch; join before losing sources.

    prepare runs on the owner thread to capture lazy proof lookups. Only the
    returned independent filesystem operation enters the background executor.
    """
    pending = None
    with ThreadPoolExecutor(max_workers=workers) as io, ThreadPoolExecutor(max_workers=1) as producer:
        try:
            batches = iter(batches)
            current = next(batches, None)
            if current is not None:
                pending = producer.submit(prepare(current), io)
            while current is not None:
                sources = pending.result()
                following = next(batches, None)
                pending = producer.submit(prepare(following), io) if following is not None else None
                yield current, sources
                current = following
        finally:
            # Cancellation/HTTP failure still owns every launched durable copy.
            # A later preparation failure must not replace the primary error.
            primary = sys.exc_info()[1]
            if primary is not None and cancel is not None:
                cancel()
            if pending is not None:
                try:
                    pending.result()
                except BaseException as error:
                    if primary is None:
                        raise
                    note = getattr(primary, "add_note", None)
                    if error is not primary and note is not None:
                        note("Publication source preparation also failed: " + repr(error))


class PreparedTransfer:
    """A destination owner paused after durable source/plan takeover."""

    def __init__(self, steps, *, generation, destination_value):
        self.steps, self.result = steps, None
        self.done = False
        try:
            self.prepared = next(steps)
        except StopIteration as completed:
            self.result, self.done = completed.value, True
            # Already committed: this token only closes the current protocol
            # session. A restarted command retries ordinary publication.
            self.prepared = {
                "version": 1,
                "generation": generation,
                "destination": destination_value,
                "completed": True,
                "result": self.result,
                "id": sha(canonical(["publication-completed/1", generation, destination_value])),
            }

    def finish(self, identity):
        if identity != self.prepared["id"]:
            raise ValueError("publication handoff identity differs")
        if not self.done:
            try:
                next(self.steps)
            except StopIteration as completed:
                self.result, self.done = completed.value, True
            else:
                raise RuntimeError("publication transfer yielded twice")
        return self.result

    def close(self):
        self.steps.close()


def prepare_transfer(upload, client, plan, **options):
    if not options.get("commit", True):
        raise ValueError("publication takeover requires a closing transfer")
    return PreparedTransfer(
        _transfer_steps(upload, client, plan, prepare=True, **options),
        generation=plan["generation"],
        destination_value=destination(upload, options.get("target_scope"))[1],
    )


def load_prepared_plan(upload, identity, *, target_scope=None):
    """Recover a takeover without consulting the compiler receipt or CAS."""
    from publication.publication_state import open_map, open_target

    file = ledger_file(upload, target_scope=target_scope)
    root = state_root() / "compiler/shared"
    with open(str(file) + ".publication.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(file.read_bytes())
        target_key, destination_value = destination(upload, target_scope)
        target = open_target(
            state["publish"][upload._REMOTE_PREFIX]["objectsByTarget"][target_key], root=root
        )
        handoff = target.get("inflight", {}).get("handoff", {})
        descriptor_ref = handoff.get("descriptor", {})
        descriptor = open_map(descriptor_ref).get("value", {})
        if (
            handoff.get("id") != identity
            or sha(canonical(descriptor)) != identity
            or descriptor.get("version") != 1
            or descriptor.get("destination") != destination_value
        ):
            raise ValueError("prepared publication identity is unavailable")
        rows = list(open_map(descriptor["objects"]).values())
        retained_files = {}
        for row in rows:
            source = row.get("source", {})
            extent = source_range(source)
            fields = {"root", "hash", "offset", "bytes", "sha256"} if extent is not None else {"root", "hash"}
            if (
                set(source) != fields
                or source.get("root") != str(root)
                or source_digest(source) != row["sha256"]
            ):
                raise ValueError("prepared publication source escapes persistent CAS")
            digest = source["hash"]
            if digest not in retained_files:
                file = source_file(source)
                retained_files[digest] = file, file.stat().st_size
            file, size = retained_files[digest]
            if (
                row.get("file") != str(file)
                or extent is not None
                and (sum(extent) > size or "bytes" in row and extent[1] != row["bytes"])
            ):
                raise ValueError("prepared publication source slice differs")
        return {
            **descriptor,
            "objects": rows,
            "artifactRoot": str(root),
            "detached": True,
            "expectedHandoff": identity,
        }


def transfer(upload, client, plan, **options):
    """Synchronous entry retained for CLI and immutable producer batches."""
    steps = _transfer_steps(upload, client, plan, **options)
    try:
        next(steps)
    except StopIteration as completed:
        return completed.value
    finally:
        steps.close()
    raise RuntimeError("unexpected prepared publication")


def _transfer_steps(
    upload,
    client,
    plan,
    *,
    dry_run=False,
    receipt=None,
    stamp_file=None,
    commit=True,
    target_scope=None,
    session=None,
    prepare=False,
    nonblocking=False,
    on_progress=None,
    force_upload=False,
    metrics=None,
):
    """Publish phased rows and commit success only after every phase completes.

    Local success is authoritative until explicit remote reconciliation. Scope
    merges preserve unselected collections. Inflight writes are not success.
    """
    import build_stamp

    legacy_stamp = Path(upload._DIST_DIR) / build_stamp.STAMP_NAME
    explicit_stamp = stamp_file is not None and Path(stamp_file) != ledger_file(
        upload, target_scope=target_scope
    )
    if prepare and explicit_stamp:
        raise ValueError("publication takeover requires its persistent destination authority")
    stamp_file = ledger_file(upload, stamp_file=stamp_file, target_scope=target_scope)
    from publication.publication_state import (
        DeltaMap,
        journal_contents,
        journal_keys,
        migrate_targets,
        open_target,
        store_target,
    )

    if dry_run:
        return len(plan["objects"]), 0, 0
    stamp_file.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.ExitStack() as compiler_reader, open(str(stamp_file) + ".publication.lock", "a") as lock:
        if not plan.get("detached"):
            compiler_reader.enter_context(renderer_reader(upload))
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
        except BlockingIOError:
            return None  # Ready is an optional overlap; final prepare retries.

        def read():
            try:
                return json.loads(stamp_file.read_bytes())
            except FileNotFoundError:
                from publication.publication_retention import restore

                if not explicit_stamp and restore(state_root() / "compiler/shared", stamp_file):
                    return json.loads(stamp_file.read_bytes())
                return {"v": build_stamp.VERSION}

        state = read()
        if not explicit_stamp and stamp_file.exists():
            from publication.publication_retention import adopt

            adopt(state_root() / "compiler/shared", stamp_file, state)
        target_key, destination_value = destination(upload, target_scope)
        if not explicit_stamp:
            if not plan.get("detached") and not plan.get("capturedInputs"):
                attach_output_reference(upload, stamp_file, target_key)
            # Import only this destination, once. A later output's stale stamp
            # must never overwrite the authority's last successful facts.
            if not state.get("destinationInitialized"):
                if plan.get("capturedInputs"):
                    legacy = plan["legacyStamp"]
                else:
                    try:
                        legacy = json.loads(legacy_stamp.read_bytes())
                    except FileNotFoundError:
                        legacy = {}
                old = (
                    legacy.get("publish", {})
                    .get(upload._REMOTE_PREFIX, {})
                    .get("objectsByTarget", {})
                    .get(target_key)
                )
                if old and target_key not in state.get("publish", {}).get(upload._REMOTE_PREFIX, {}).get(
                    "objectsByTarget", {}
                ):
                    state.setdefault("publish", {}).setdefault(upload._REMOTE_PREFIX, {}).setdefault(
                        "objectsByTarget", {}
                    )[target_key] = migrate_target(old)
                    state["destinationInitialized"] = True
                    from publication.publication_retention import accept

                    accept(state_root() / "compiler/shared", stamp_file, state)
            initialized = state.get("destinationInitialized", False)
            state["destination"] = destination_value
            state["artifactRoot"] = str(state_root() / "compiler/shared")
            state["destinationInitialized"] = True
            if not initialized:
                from publication.publication_retention import accept

                accept(state_root() / "compiler/shared", stamp_file, state)
        targets = (
            state.setdefault("publish", {})
            .setdefault(upload._REMOTE_PREFIX, {})
            .setdefault("objectsByTarget", {})
        )
        durable = targets.setdefault(target_key, {"scopes": {}})
        session = session or getattr(upload, "_publication_session", None)
        if session is None:
            session = upload._publication_session = PublicationSession()
        target = open_target(durable, session=session, root=state.get("artifactRoot"))
        if plan.get("detached") and target.get("inflight", {}).get("handoff", {}).get("id") != plan.get(
            "expectedHandoff"
        ):
            raise ValueError("prepared publication was superseded")
        if target.get("reconcileRequired"):
            # Old output-local ledgers disagree about the last writer. Only
            # remote bytes/policy may establish the initial destination truth.
            confirmed = {}
            observed_wire = {}
            for key, identity in target.get("delivered", {}).items():
                source = target.get("sources", {}).get(identity)
                expected = source.get("wire") if isinstance(source, dict) else None
                try:
                    actual = wire.read_legacy_fact(client, upload._BUCKET, key)
                except Exception as error:
                    if upload._missing_object(error):
                        continue
                    raise
                if expected is not None and actual == expected:
                    confirmed[key] = identity
                else:
                    observed_wire[key] = actual
            target["observedWire"] = observed_wire
            target["delivered"] = confirmed
            for scope in target["scopes"].values():
                if any(confirmed.get(key) != identity for key, identity in scope.get("current", {}).items()):
                    scope.pop("input", None)
                    scope["incomplete"] = True
            if target.get("inflight"):
                target["inflight"]["revoked"] = True
            target.pop("reconcileRequired", None)
            targets[target_key] = store_target(
                state_root() / "compiler/shared" if not explicit_stamp else Path(plan["artifactRoot"]), target
            )
            from publication.publication_retention import accept

            accept(
                state_root() / "compiler/shared" if not explicit_stamp else Path(plan["artifactRoot"]),
                stamp_file,
                state,
            )
        wire_config = wire.settings(upload)
        wire_recipe = wire.recipe(wire_config)
        if getattr(upload, "_PAGE_RECORD_GZIP", False):
            wire_config["pageRecordGzip"] = page_record_wire.implementation()
        policy = transfer_policy(upload, wire_recipe, wire_config.get("pageRecordGzip"))
        if plan.get("detached") and (
            plan.get("wirePolicy") != policy or plan.get("destination") != destination_value
        ):
            raise ValueError("prepared publication destination or wire policy differs")
        summaries = {
            scope: sha(canonical([value, policy])) for scope, value in plan.get("scopeInputs", {}).items()
        }
        unchanged_scopes = {
            scope
            for scope, value in summaries.items()
            if not force_upload
            and target["scopes"].get(scope, {}).get("input") == value
            and not target["scopes"][scope].get("previous")
        }
        skipped = 0
        if commit and not target.get("inflight") and summaries and receipt is None:
            skipped = sum(target["scopes"][scope]["count"] for scope in unchanged_scopes)
            if unchanged_scopes == set(plan["scopes"]):
                return 0, skipped, 0
            if (
                unchanged_scopes
                and "expand" in plan
                and not ("deltas" in plan and target.get("projectionPolicy") == policy)
            ):
                include = set(plan["scopes"]) - unchanged_scopes
                plan = {
                    **plan,
                    "objects": plan["expand"](include),
                    "scopes": [scope for scope in plan["scopes"] if scope in include],
                }
        delta_scopes = plan.get("preparedDeltaScopes", {})
        artifact_root = (
            Path(
                plan.get("artifactRoot")
                or Path(upload._PROJECT_ROOT) / upload._CFG["site"]["buildCacheDir"] / "compiler/shared"
            )
            if explicit_stamp
            else state_root() / "compiler/shared"
        )
        if commit and not force_upload and "deltas" in plan and target.get("projectionPolicy") == policy:
            include = set(plan["scopes"]) - unchanged_scopes
            rows, delta_scopes = plan["deltas"](target, include, artifact_root)
            plan = {
                **plan,
                "objects": rows,
                "scopes": [scope for scope in plan["scopes"] if scope in include],
            }
        seen = set()
        for row in plan["objects"]:
            key = relative(row["key"])
            if (
                key in seen
                or any(scope not in plan["scopes"] for scope in [row["scope"], *row.get("alsoScopes", [])])
                or not isinstance(row["phase"], int)
            ):
                raise ValueError("invalid publication scope or phase")
            seen.add(key)
            classification = upload.resource_identity(
                key,
                row["sha256"],
                "content"
                if row.get("immutable") is True
                else "mutable"
                if row.get("immutable") is False
                else None,
            )
            row["immutable"] = classification["immutable"]
            if row["phase"] == 0:
                row["phase"] = classification["phase"]
        claim = target.get("cleanupClaim", {})
        if set(claim.get("keys", [])) & {upload._remote_key(key) for key in seen}:
            if nonblocking:
                return None
            # A retiring name can be reused. Join only that conflicting drain,
            # releasing the publication lock before waiting for its completion.
            fcntl.flock(lock, fcntl.LOCK_UN)
            with open(str(stamp_file) + ".maintenance.lock", "a") as maintenance:
                fcntl.flock(maintenance, fcntl.LOCK_EX)
                with open(str(stamp_file) + ".publication.lock", "a") as recovery:
                    fcntl.flock(recovery, fcntl.LOCK_EX)
                    latest = read()
                    current = open_target(
                        latest["publish"][upload._REMOTE_PREFIX]["objectsByTarget"][target_key],
                        root=latest.get("artifactRoot"),
                    )
                    if current.get("cleanupClaim", {}).get("token") == claim.get("token"):
                        # The maintenance process died. Requeue known names;
                        # source delivery proofs were already retired.
                        from publication.publication_state import (
                            open_map,
                            retirement_order,
                            retirement_order_key,
                            store_map,
                        )

                        queue = open_map(current.get("pendingCleanup", {}))
                        records = claim.get("records", {key: {"at": 0} for key in claim["keys"]})
                        recovery_root = Path(
                            latest.get(
                                "artifactRoot",
                                str(
                                    Path(upload._PROJECT_ROOT)
                                    / upload._CFG["site"]["buildCacheDir"]
                                    / "compiler/shared"
                                ),
                            )
                        )
                        order = (
                            open_map(current["retirementOrder"])
                            if "retirementOrder" in current
                            else retirement_order({}, queue)
                        )
                        current["pendingCleanup"] = store_map(recovery_root, DeltaMap(queue, records))
                        current["retirementOrder"] = store_map(
                            recovery_root,
                            DeltaMap(
                                order,
                                {retirement_order_key(record, key): key for key, record in records.items()},
                            ),
                        )
                        current["nextCleanupAt"] = 0
                        current.pop("cleanupClaim", None)
                        latest["publish"][upload._REMOTE_PREFIX]["objectsByTarget"][target_key] = (
                            store_target(recovery_root, current)
                        )
                        from publication.publication_retention import accept

                        accept(
                            Path(
                                latest.get(
                                    "artifactRoot",
                                    str(
                                        Path(upload._PROJECT_ROOT)
                                        / upload._CFG["site"]["buildCacheDir"]
                                        / "compiler/shared"
                                    ),
                                )
                            ),
                            stamp_file,
                            latest,
                        )
            # The retry owns its own reader. Keeping this outer lease across
            # its prepared yield would retain the compiler cache during PUT.
            compiler_reader.close()
            return (
                yield from _transfer_steps(
                    upload,
                    client,
                    plan,
                    dry_run=dry_run,
                    receipt=receipt,
                    stamp_file=stamp_file,
                    commit=commit,
                    target_scope=target_scope,
                    session=session,
                    prepare=prepare,
                    force_upload=force_upload,
                )
            )
        artifact_root = (
            Path(
                plan.get("artifactRoot")
                or Path(upload._PROJECT_ROOT) / upload._CFG["site"]["buildCacheDir"] / "compiler/shared"
            )
            if explicit_stamp
            else state_root() / "compiler/shared"
        )
        if not plan.get("detached"):
            plan = project_site_catalog(
                upload,
                plan,
                target,
                delta_scopes=delta_scopes,
                client=client,
                publication_root=artifact_root,
            )
        # Overlapping document/collection batches can publish the same key.
        # Only the last delivered proof describes its current remote bytes.
        delivered = target.get("delivered", {})
        pending = target.get("inflight", {})
        session.sync(pending)
        revoked_sources, revoked_keys = ({}, set())
        if pending.get("revoked"):
            revoked_sources, revoked_keys = journal_contents(pending)
            session.clear()
            pending = {}
        observed = {}

        def old_identity(key):
            # A batch validates each key once. Reuse its proof when choosing
            # pins and dispatching rows; random content names otherwise evict
            # each other's bounded range-leaf reads between those passes.
            if key not in observed:
                observed[key] = session.completed.get(key) or (None if force_upload else delivered.get(key))
            return observed[key]

        def save():
            from publication.publication_retention import accept

            accept(artifact_root, stamp_file, state)

        baseline = plan.get("catalogBaseline")
        if baseline is not None and baseline != target.get("catalogBaseline"):
            target["catalogBaseline"] = baseline
            targets[target_key] = store_target(artifact_root, target)
            save()

        identities = {}

        def identity_for(row):
            if id(row) not in identities:
                identities[id(row)] = transfer_row_identity(upload, row, wire_recipe, wire_config)
            return identities[id(row)]

        if delta_scopes:
            # A changed compiler ownership leaf can contain thousands of
            # byte-identical native outputs. Existing delta maps already own
            # their successful current/source records; do not detach and
            # rebuild those same records again just because the leaf changed.
            # Full-scope rows still need a complete replacement map. A newly
            # attributed owner or a newer conflicting delivery needs its row.
            redundant = set()
            for row in sorted(plan["objects"], key=lambda row: upload._remote_key(row["key"])):
                owners = [row["scope"], *row.get("alsoScopes", [])]
                if not all(scope in delta_scopes for scope in owners):
                    continue
                key, identity = upload._remote_key(row["key"]), identity_for(row)
                if old_identity(key) == identity and all(
                    target["scopes"].get(scope, {}).get("current", {}).get(key) == identity
                    for scope in owners
                ):
                    redundant.add(id(row))
            plan = {**plan, "objects": [row for row in plan["objects"] if id(row) not in redundant]}

        def pin_sources(rows, pool):
            if wait := plan.get("waitSourceBatch"):
                wait(rows)
            if explicit_stamp:
                return {}
            entries = []
            for row in rows:
                file = _cas_source_file(row)
                if file is None:
                    continue
                if plan.get("ownershipInputs") and not file.exists() and file.resolve() == file:
                    # Reused outputs can outlive their compiler cache copies.
                    # The pin and transfer still verify the committed digest.
                    materialized = Path(upload._DIST_DIR).resolve() / relative(row["key"])
                    if materialized.is_file():
                        file = materialized
                entries.append((row["sha256"], file, row.get("bytes")))
            return pin_source_batch(artifact_root, entries, pool)

        def source_for(row, pinned):
            # _transfer_sources only calls this for changed sources. Keep its
            # filesystem work independent of the owner's lazy success maps.
            if plan.get("detached") and "source" in row:
                source = row["source"]
                if source.get("root") != str(artifact_root) or source_digest(source) != row["sha256"]:
                    raise ValueError("prepared source differs from retained publication")
                source_file(source)
                return source
            file = Path(row["file"]) if "file" in row else None
            if _cas_source_file(row) is not None:
                return (
                    {"root": str(file.parent.parent.parent), "hash": row["sha256"]}
                    if explicit_stamp
                    else pinned[row["sha256"]]
                )
            from publication.publication_state import put_bytes

            if file and (not file.is_absolute() or file.resolve() != file):
                raise ValueError("redirected publication source")
            raw = file.read_bytes() if file else base64.b64decode(row["body"], validate=True)
            reference = put_bytes(artifact_root, raw)
            if reference["hash"] != row["sha256"] or "bytes" in row and len(raw) != row["bytes"]:
                raise ValueError("publication bytes changed: " + row["key"])
            return reference

        # Read bounded success-map leaves in key order. The transfer itself
        # retains the original phase/order; only proof lookup is reordered.
        stream_sources = not prepare and not plan.get("detached")
        ordered_sources = sorted(plan["objects"], key=lambda row: upload._remote_key(row["key"]))
        if stream_sources:
            sources = {
                identity_for(row): None
                for row in ordered_sources
                if old_identity(upload._remote_key(row["key"])) == identity_for(row)
            }
        else:
            sources = _transfer_sources(
                ordered_sources,
                upload._UPLOAD_WORKERS,
                identity_for,
                lambda key: old_identity(upload._remote_key(key)),
                source_for,
                pin_sources,
            )
        projected = {scope: {} for scope in plan["scopes"]}
        for row in plan["objects"]:
            for scope in [row["scope"], *row.get("alsoScopes", [])]:
                projected[scope][upload._remote_key(row["key"])] = identity_for(row)
        if not commit and all(
            old_identity(upload._remote_key(row["key"])) == identity_for(row) for row in plan["objects"]
        ):
            return 0, len(plan["objects"]), 0
        if (
            commit
            and not delta_scopes
            and not pending
            and all(
                not target["scopes"].get(scope, {}).get("previous")
                and len(current) == len(target["scopes"].get(scope, {}).get("current", {}))
                and current == target["scopes"].get(scope, {}).get("current")
                for scope, current in projected.items()
            )
            and all(
                old_identity(key) == identity
                for current in projected.values()
                for key, identity in current.items()
            )
        ):
            if summaries and any(
                target["scopes"][scope].get("input") != summaries[scope]
                for scope in projected
                if scope in summaries
            ):
                for scope, _current in projected.items():
                    if scope in summaries:
                        target["scopes"][scope].update(
                            input=summaries[scope],
                            count=delta_scopes[scope]["count"]
                            if scope in delta_scopes
                            else sum(row.get("countScope", row["scope"]) == scope for row in plan["objects"]),
                        )
                targets[target_key] = store_target(artifact_root, target)
                save()
            if receipt:
                for row in plan["objects"]:
                    receipt.record(upload._remote_key(row["key"]), "unchanged")
            return 0, sum(row.get("counted", True) for row in plan["objects"]) + skipped, 0
        # Source roots belong to the same success/inflight record as transfer
        # identities. Shared CAS maintenance retains their complete union.
        migrate_targets(artifact_root, state)
        target = open_target(targets[target_key], session=session, root=artifact_root)
        durable = store_target(artifact_root, target)
        targets[target_key] = durable
        changed = [
            row
            for row in plan["objects"]
            if old_identity(upload._remote_key(row["key"])) != identity_for(row)
        ]
        # Final byte/policy facts live with the existing source ownership. Only
        # closing/revalidating an active attempt needs its source journal; steady
        # ready batches and unchanged scope summaries never enumerate it.
        prior_sources = {}
        # Retirement records are weak hints: their packs lose retention once the
        # grace ends. A revived key re-pins its bytes instead of inheriting one.
        repinned = []
        for row in sorted(
            plan["objects"], key=lambda row: old_identity(upload._remote_key(row["key"])) or ""
        ):
            key, identity = upload._remote_key(row["key"]), identity_for(row)
            prior = old_identity(key)
            if prior is None:
                continue
            weak = False
            if session.completed.get(key) == prior:
                source = session.sources.get(prior)
            else:
                source = target.get("sources", {}).get(prior)
                if source is None:
                    retired = target.get("pendingCleanup", {}).get(key, {})
                    if isinstance(retired, dict) and retired.get("identity") == prior:
                        source = retired.get("source")
                        weak = True
            prior_sources[key] = source
            if prior == identity:
                if not isinstance(source, dict) or not isinstance(source.get("wire"), dict):
                    raise ValueError("publication wire proof source missing: " + key)
                if weak:
                    repinned.append((row, identity, source["wire"]))
                else:
                    sources[identity] = {**(sources[identity] or source), "wire": source["wire"]}
        if repinned:
            repin_rows = [item[0] for item in repinned]
            with ThreadPoolExecutor(max_workers=upload._UPLOAD_WORKERS) as repin_pool:
                repin_pinned = pin_sources(repin_rows, repin_pool)
                fresh_sources = list(repin_pool.map(lambda item: source_for(item, repin_pinned), repin_rows))
            for (_row, ident, fact), fresh in zip(repinned, fresh_sources, strict=True):
                sources[ident] = {**fresh, "wire": fact}
        if (changed and not stream_sources) or revoked_sources or revoked_keys:
            acknowledged_handoff = target.get("inflight", {}).get("handoff") if plan.get("detached") else None
            target["inflight"] = session.append(
                artifact_root,
                pending,
                generation=plan["generation"],
                sources={
                    **revoked_sources,
                    **(
                        {}
                        if stream_sources
                        else {identity_for(row): sources[identity_for(row)] for row in changed}
                    ),
                },
                keys=revoked_keys
                | (set() if stream_sources else {upload._remote_key(row["key"]) for row in changed}),
            )
            if acknowledged_handoff:
                # Re-preparing an acknowledged attempt must retain its exact
                # recovery locator through every intermediate checkpoint.
                target["inflight"]["handoff"] = acknowledged_handoff
            durable["inflight"] = target["inflight"]
            save()  # Pin new source bytes before the first network operation.
        else:
            # Already delivered/staged bytes retain their existing proof roots.
            # Ownership-only changes need one final commit, no empty checkpoints.
            target["inflight"] = target.get("inflight") or {
                "version": 2,
                "generation": plan["generation"],
                "head": None,
            }
        prepared_ownership = dict(plan.get("preparedOwnership", {}))
        handoff = None
        if prepare:
            from publication.publication_ownership import collection_delta, shared_delta
            from publication.publication_state import _map_leaves, _map_root, store_map

            # Complete every compiler-dependent projection before releasing its
            # reader. Delta ownership already belongs to publication CAS.
            for scope in plan["scopes"]:
                if scope in delta_scopes or scope in prepared_ownership or "ownershipInputs" not in plan:
                    continue
                inputs = plan["ownershipInputs"]
                if scope.startswith("collection:"):
                    owner = inputs["receipt"]["collections"][scope[11:]]
                    prepared_ownership[scope] = collection_delta(
                        inputs, owner, {}, artifact_root, scope[11:] + "/"
                    )["ownership"]
                elif scope == "shared":
                    ownership = shared_delta(
                        inputs, {}, artifact_root, plan.get("selectedCollections", []), upload
                    )["ownership"]
                    ownership["sharedCollections"] = plan.get("sharedCollectionInputs", {})
                    prepared_ownership[scope] = ownership
            detached_rows = {}
            for row in plan["objects"]:
                source = sources[identity_for(row)]
                if (
                    not source
                    or source["root"] != str(artifact_root)
                    or source_digest(source) != row["sha256"]
                ):
                    raise ValueError("publication handoff source is not retained: " + row["key"])
                detached_rows[row["key"]] = {
                    **{
                        key: value for key, value in row.items() if key not in ("file", "body", "siteCatalog")
                    },
                    "file": str(source_file(source)),
                    "source": {key: value for key, value in source.items() if key != "wire"},
                }
            frozen_deltas = {}
            for scope, patch in delta_scopes.items():
                frozen_deltas[scope] = {
                    "removed": sorted(patch["removed"]),
                    "count": patch["count"],
                    "ownership": patch["ownership"],
                }
            descriptor = {
                "version": 1,
                "generation": plan["generation"],
                "destination": destination_value,
                "wirePolicy": policy,
                "publication": upload._FROZEN_PUBLICATION,
                "scopes": plan["scopes"],
                "scopeInputs": plan.get("scopeInputs", {}),
                "selectedCollections": plan.get("selectedCollections", []),
                "objects": store_map(artifact_root, detached_rows),
                "preparedOwnership": prepared_ownership,
                "preparedDeltaScopes": frozen_deltas,
            }
            # A real immutable map owns the descriptor. Checkpoints retain one
            # authenticated ref, rather than traversing its ownership roots on
            # every completion batch.
            descriptor_ref = _map_root(artifact_root, _map_leaves(artifact_root, {"value": descriptor}))
            handoff = {"id": sha(canonical(descriptor)), "descriptor": descriptor_ref}
            target["inflight"]["handoff"] = handoff
            durable["inflight"] = target["inflight"]
            save()
            compiler_reader.close()
            # No callbacks, output ownership parts or original source paths
            # may be consulted by the network/final-commit half below.
            plan = {
                key: value
                for key, value in plan.items()
                if key not in ("ownershipInputs", "deltas", "expand")
            }
            plan["objects"] = list(detached_rows.values())
            yield {
                "version": 1,
                "id": handoff["id"],
                "generation": plan["generation"],
                "destination": destination_value,
            }
        selected = {scope: {} for scope in plan["scopes"]}
        uploaded, unchanged, errors = 0, skipped, 0
        processed = 0

        def transfer_task(row):
            # Freeze lazy ownership lookups in the destination owner. A worker
            # only reads an already-journaled source and returns its wire fact.
            key, identity = upload._remote_key(relative(row["key"])), identity_for(row)
            prior = old_identity(key)
            if prior == identity:
                return None
            source = sources[identity]
            if not isinstance(source, dict):
                raise ValueError("publication source was not retained: " + key)
            previous = (prior_sources.get(key) or {}).get("wire") or target.get("observedWire", {}).get(key)
            return {
                "key": key,
                "sha256": row["sha256"],
                "immutable": row["immutable"],
                "rewrite": bool(row.get("rewrite")),
                "previous": None if force_upload else previous,
                "legacy": not force_upload and prior is not None and previous is None,
                "file": str(source_file(source)),
                "source": source,
                **({"wireRole": row["wireRole"]} if "wireRole" in row else {}),
                **({"bytes": row["bytes"]} if "bytes" in row else {}),
            }

        def prepare_source_batch(batch):
            # These memo lookups belong to the destination owner. Freezing them
            # here keeps background pinning out of mutable lazy-map caches.
            identities = {id(row): identity_for(row) for row in batch}
            previous = {row["key"]: old_identity(upload._remote_key(row["key"])) for row in batch}
            return lambda pool: _transfer_sources(
                batch,
                upload._UPLOAD_WORKERS,
                lambda row: identities[id(row)],
                previous.get,
                source_for,
                pin_sources,
                pool=pool,
            )

        from publication.publication_transfer import OwnedSourceTransfers

        with OwnedSourceTransfers(upload, client, wire_config) as pool:
            groups = {}
            release_file = upload._CFG["site"]["releaseFile"]
            for row in plan["objects"]:
                # Sealed and resumed plans can carry older phase numbers. Apply
                # the same dependencies without rewriting the accepted plan.
                phase = _delivery_phase(row["key"], row["phase"], release_file)
                # A style-only release changes the mutable entry for pages
                # already open. Install its immutable sheet before switching it.
                group = phase, bool(wire.READER_STYLE_ENTRY.search(row["key"]))
                groups.setdefault(group, []).append(row)
            for (phase, _style_entry), rows in sorted(groups.items()):
                if phase > 0 and (complete := plan.get("receiveComplete")):
                    complete()
                batch_size = max(64, upload._UPLOAD_WORKERS * 8)
                batches = (rows[offset : offset + batch_size] for offset in range(0, len(rows), batch_size))
                frontier = (
                    _transfer_source_batches(
                        batches,
                        upload._UPLOAD_WORKERS,
                        prepare_source_batch,
                        cancel=plan.get("cancelReceive"),
                    )
                    if stream_sources
                    else ((batch, None) for batch in batches)
                )
                with contextlib.closing(frontier):
                    for batch, prepared_sources in frontier:
                        if prepared_sources is not None:
                            # Inherited wire proofs were already restored above;
                            # a batch's unchanged placeholder must not erase them.
                            sources.update(
                                {
                                    identity: source
                                    for identity, source in prepared_sources.items()
                                    if source is not None
                                }
                            )
                            changed_batch = [
                                row
                                for row in batch
                                if old_identity(upload._remote_key(row["key"])) != identity_for(row)
                            ]
                            if changed_batch:
                                target["inflight"] = session.append(
                                    artifact_root,
                                    target["inflight"],
                                    generation=plan["generation"],
                                    sources={
                                        identity_for(row): sources[identity_for(row)] for row in changed_batch
                                    },
                                    keys={upload._remote_key(row["key"]) for row in changed_batch},
                                )
                                durable["inflight"] = target["inflight"]
                                save()  # Every byte in this batch is durable before its first PUT.
                        batch_completed = {}
                        source_error = None
                        failed_key = None
                        tasks = [transfer_task(row) for row in batch]
                        for row, (outcome, fact, detail, body_bytes) in zip(
                            batch, pool.map(tasks), strict=False
                        ):
                            if metrics is not None:
                                metrics["bytes"] += body_bytes
                            key, identity = upload._remote_key(row["key"]), identity_for(row)
                            if fact is not None:
                                sources[identity] = {**sources[identity], "wire": fact}
                            for scope in [row["scope"], *row.get("alsoScopes", [])]:
                                selected[scope][key] = identity
                            if outcome == "source-error":
                                source_error = (
                                    source_error or detail or "publication source preparation failed"
                                )
                                outcome = "error"
                            if outcome == "error":
                                errors += 1
                                failed_key = failed_key or row["key"]
                                print(f"[publication] {row['key']}: {detail}")
                            else:
                                if old_identity(key) != identity:
                                    batch_completed[key] = identity
                                uploaded += outcome == "uploaded"
                                unchanged += outcome == "unchanged" and row.get("counted", True)
                            if receipt:
                                receipt.record(key, outcome, detail)
                        if batch_completed:
                            target["inflight"] = session.append(
                                artifact_root,
                                target["inflight"],
                                generation=plan["generation"],
                                sources={
                                    identity: sources[identity] for identity in batch_completed.values()
                                },
                                completed=batch_completed,
                            )
                            if handoff:
                                target["inflight"]["handoff"] = handoff
                            durable["inflight"] = target["inflight"]
                            save()
                        processed += len(batch)
                        if on_progress is not None:
                            on_progress(
                                {
                                    "completed": processed,
                                    "total": len(plan["objects"]),
                                    "uploaded": uploaded,
                                    "unchanged": unchanged,
                                    "errors": errors,
                                    **({"failedKey": failed_key} if failed_key else {}),
                                }
                            )
                        print(
                            f"[publication:progress] objects={processed}/{len(plan['objects'])} "
                            f"uploaded={uploaded} unchanged={unchanged} errors={errors} phase={phase}",
                            flush=True,
                        )
                        if source_error is not None and not commit:
                            raise RuntimeError(source_error)
                        if errors:
                            # This batch has drained and its successes are durable.
                            # Let the next attempt submit the remaining batches.
                            return uploaded, unchanged, errors
        if complete := plan.get("receiveComplete"):
            complete()
        if not commit:
            return uploaded, unchanged, errors
        retired = journal_keys(target["inflight"])
        for scope in selected:
            old = target["scopes"].get(scope, {})
            # Older ledgers retained a second version. Drop it only after the
            # replacement has completed all transfer phases.
            retired.update(old.get("previous", {}))
        for scope, patch in delta_scopes.items():
            old = target["scopes"].get(scope, {})
            removed = {upload._remote_key(key) for key in patch["removed"]}
            new = selected.get(scope, {})
            counts = old.get("identityCounts", {})
            changed_counts = _identity_count_changes(old.get("current", {}), new, removed, counts)
            removed_sources = {identity for identity, count in changed_counts.items() if count <= 0}
            patch["identityCounts"] = DeltaMap(
                counts,
                {identity: count for identity, count in changed_counts.items() if count > 0},
                removed_sources,
            )
            patch["sources"] = DeltaMap(
                old.get("sourcesCurrent", {}),
                {identity: sources[identity] for identity in new.values()},
                removed_sources,
            )
            selected[scope] = DeltaMap(old.get("current", {}), new, removed)
            retired.update(removed)

        for scope, current in selected.items():
            prior = target["scopes"].get(scope, {})
            if scope in delta_scopes or current != prior.get("current") or prior.get("previous"):
                target["scopes"][scope] = {
                    "current": current,
                    "sourcesCurrent": delta_scopes[scope]["sources"]
                    if scope in delta_scopes
                    else {identity: sources[identity] for identity in current.values()},
                    "generation": plan["generation"],
                }
                if scope in delta_scopes:
                    target["scopes"][scope].update(
                        ownership=delta_scopes[scope]["ownership"],
                        identityCounts=delta_scopes[scope]["identityCounts"],
                    )
                else:
                    counts = {}
                    for identity in current.values():
                        counts[identity] = counts.get(identity, 0) + 1
                    target["scopes"][scope]["identityCounts"] = counts
                    retired.update(key for key in prior.get("current", {}) if key not in current)
                    if scope in prepared_ownership:
                        target["scopes"][scope]["ownership"] = prepared_ownership[scope]
                    elif scope.startswith("collection:") and "ownershipInputs" in plan:
                        from publication.publication_ownership import collection_delta

                        owner = plan["ownershipInputs"]["receipt"]["collections"][scope[11:]]
                        target["scopes"][scope]["ownership"] = collection_delta(
                            plan["ownershipInputs"], owner, {}, artifact_root, scope[11:] + "/"
                        )["ownership"]
                    elif scope == "shared" and "ownershipInputs" in plan:
                        from publication.publication_ownership import shared_delta

                        inputs = plan["ownershipInputs"]
                        ownership = shared_delta(
                            inputs, {}, artifact_root, plan.get("selectedCollections", []), upload
                        )["ownership"]
                        ownership["sharedCollections"] = plan.get("sharedCollectionInputs", {})
                        target["scopes"][scope]["ownership"] = ownership
            target["scopes"][scope].pop("incomplete", None)
            if scope in summaries:
                target["scopes"][scope].update(
                    input=summaries[scope],
                    count=delta_scopes[scope]["count"]
                    if scope in delta_scopes
                    else sum(row.get("countScope", row["scope"]) == scope for row in plan["objects"]),
                )
        touched = {
            key: identity
            for key, identity in sorted(session.completed.items())
            if delivered.get(key) != identity
        }
        for scope, proof in target["scopes"].items():
            if (
                scope not in selected
                and "input" in proof
                and any(
                    proof.get("current", {}).get(key) not in (None, identity)
                    for key, identity in touched.items()
                )
            ):
                proof.pop("input", None)
        target.pop("inflight", None)
        if target.get("observedWire"):
            target["observedWire"] = DeltaMap(target["observedWire"], removed=seen)
        # Check only actual retirement candidates against unselected scopes.
        # Their range maps remain lazy: no global success table is enumerated.
        retired = unowned_retirements(retired, target["scopes"])
        queued = target.get("pendingCleanup", {})
        if not hasattr(queued, "get"):
            queued = {key: {"at": time.time()} for key in queued}
        from publication.publication_state import retirement_order, retirement_order_key

        order = retirement_order(target, queued)
        revived = {
            key
            for scope in selected.values()
            for key in (scope.changes if isinstance(scope, DeltaMap) else scope)
            if key in queued
            and any(
                key in owner.get(field, {})
                for owner in target["scopes"].values()
                for field in ("current", "previous")
            )
        }

        def retirement_record(key):
            existing = queued.get(key)
            if isinstance(existing, dict):
                return existing
            # Abandoned staging may have reached the destination without ever
            # entering a committed delivered map. Its journal owns that proof.
            identity = session.completed.get(key) or delivered.get(key)
            source = session.sources.get(identity) if identity is not None else None
            if source is None and identity is not None:
                source = target.get("sources", {}).get(identity)
            return {"at": time.time(), "identity": identity, "source": source}

        added = {key: retirement_record(key) for key in sorted(retired)}
        target["pendingCleanup"] = DeltaMap(queued, added, revived)
        target["retirementOrder"] = DeltaMap(
            order,
            {retirement_order_key(record, key): key for key, record in added.items()},
            [retirement_order_key(queued[key], key) for key in revived],
        )
        target["nextCleanupAt"] = 0 if target["pendingCleanup"] else None
        # A retained object can be reused before DELETE. Revoke its proof when
        # a deletion is claimed, including uncertain responses, never earlier.
        target["delivered"] = DeltaMap(delivered, session.completed.copy())
        target["sourceSchema"] = 2
        target["projectionPolicy"] = policy
        targets[target_key] = store_target(artifact_root, target)
        save()
        session.clear()
        # The caller drains the durable retirement list outside this lock.
        return uploaded, unchanged, errors


def pending_retirement(upload, *, stamp_file=None, target_scope=None):
    """Small maintenance locator; no credentials, remote IO or map expansion."""

    file = ledger_file(upload, stamp_file=stamp_file, target_scope=target_scope)
    try:
        state = json.loads(file.read_bytes())
    except FileNotFoundError:
        return None
    identity, _ = destination(upload, target_scope)
    target = (
        state.get("publish", {}).get(upload._REMOTE_PREFIX, {}).get("objectsByTarget", {}).get(identity, {})
    )
    from publication.publication_state import unpack_target

    target = unpack_target(target, root=state.get("artifactRoot"))
    queued = target.get("pendingCleanup", {})
    count = (
        queued.get("count", 0)
        if isinstance(queued, dict) and queued.get("kind") == "publication-map"
        else len(queued)
    )
    count += len(target.get("cleanupClaim", {}).get("keys", []))
    from publication.publication_retention import pending as pending_local

    local_root = Path(
        state.get(
            "artifactRoot",
            str(Path(upload._PROJECT_ROOT) / upload._CFG["site"]["buildCacheDir"] / "compiler/shared"),
        )
    )
    local_due = pending_local(local_root)
    if not count and local_due is None:
        return None
    remote_count = count
    if local_due is not None:
        count += 1
    locator = {
        "version": 1,
        "target": identity,
        "pending": count,
        "remotePending": remote_count,
        "notBefore": 0 if remote_count else local_due,
    }
    locator["stampFile"] = str(file)
    return locator


def retire_after_commit(upload, client, *, target_scope=None):
    """Drain this destination now. The durable queue retries interrupted work."""
    pending = pending_retirement(upload, target_scope=target_scope)
    if not pending or not pending["remotePending"]:
        return pending
    try:
        deleted, failed = drain_retired(upload, client, target_scope=target_scope, blocking=True)
        print(f"[publish] 已回收 {deleted} 个退役对象，{failed} 个待重试", file=sys.stderr)
    except Exception as error:
        print(f"[publish] 发布已提交，回收等待重试：{error}", file=sys.stderr)
    return pending_retirement(upload, target_scope=target_scope)


def drain_retired(upload, client, *, stamp_file=None, target_scope=None, blocking=False):
    """Drain known retirement work outside the transfer lock.

    A small claim prevents a concurrently reintroduced key from racing DELETE.
    Unrelated publication continues; a crashed claim is recoverable by either
    the next drain or a publication which needs that exact key.
    """
    from publication.publication_state import journal_contents, open_target, store_target

    file = ledger_file(upload, stamp_file=stamp_file, target_scope=target_scope)
    if not file.exists():
        return 0, 0
    target_key, _ = destination(upload, target_scope)
    root = Path(
        json.loads(file.read_bytes()).get(
            "artifactRoot",
            str(Path(upload._PROJECT_ROOT) / upload._CFG["site"]["buildCacheDir"] / "compiler/shared"),
        )
    )

    def save(value):
        from publication.publication_retention import accept

        accept(root, file, value)

    deleted = failed_count = 0
    inflight_head = object()
    inflight_keys = set()
    with renderer_reader(upload), open(str(file) + ".maintenance.lock", "a") as maintenance:
        try:
            fcntl.flock(maintenance, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        except BlockingIOError:
            return 0, 0
        while True:
            with open(str(file) + ".publication.lock", "a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
                except BlockingIOError:
                    return deleted, failed_count
                state = json.loads(file.read_bytes())
                targets = state.get("publish", {}).get(upload._REMOTE_PREFIX, {}).get("objectsByTarget", {})
                if target_key not in targets:
                    return deleted, failed_count
                target = open_target(targets[target_key], root=root)
                from publication.publication_state import DeltaMap, retirement_order, retirement_order_key

                queued = target.get("pendingCleanup", {})
                if not hasattr(queued, "get"):
                    queued = {key: {"at": time.time()} for key in queued}
                pending = target.get("inflight", {})
                head = canonical(pending)
                if head != inflight_head:
                    inflight_keys = journal_contents(pending)[1]
                    inflight_head = head
                old_claim = target.get("cleanupClaim", {})
                recovered = old_claim.get("keys", [])
                order = retirement_order(target, queued)
                candidates = []
                protected = []
                consumed = []
                earliest = None

                def live(key, inflight_keys=inflight_keys, target=target, old_claim=old_claim):
                    if old_claim.get("mode") == "explicit" and key in old_claim.get("keys", []):
                        return False
                    return key in inflight_keys or any(
                        key in scope.get(field, {})
                        for scope in target["scopes"].values()
                        for field in ("current", "previous")
                    )

                for key in recovered:
                    if live(key):
                        protected.append(key)
                    else:
                        candidates.append(key)
                for ordered, key in order.items():
                    record = queued.get(key)
                    if record is None:
                        consumed.append(ordered)
                        continue
                    if len(candidates) >= 1000:
                        earliest = 0
                        break
                    consumed.append(ordered)
                    if live(key):
                        protected.append(key)
                    else:
                        candidates.append(key)
                candidates = list(dict.fromkeys(candidates))[:1000]
                if not candidates:
                    if protected or consumed or target.get("nextCleanupAt") != earliest or old_claim:
                        target.pop("cleanupClaim", None)
                        target["pendingCleanup"] = DeltaMap(queued, removed=protected)
                        target["retirementOrder"] = DeltaMap(order, removed=consumed)
                        target["nextCleanupAt"] = earliest
                        targets[target_key] = store_target(root, target)
                        save(state)
                    return deleted, failed_count
                token = str(uuid.uuid4())
                records = {
                    key: queued.get(key, old_claim.get("records", {}).get(key, {"at": 0}))
                    for key in candidates
                }
                target["cleanupClaim"] = {
                    "token": token,
                    "keys": candidates,
                    "records": records,
                    **({"mode": "explicit"} if old_claim.get("mode") == "explicit" else {}),
                }
                target["pendingCleanup"] = DeltaMap(queued, removed=[*protected, *candidates])
                target["retirementOrder"] = DeltaMap(order, removed=consumed)
                target["nextCleanupAt"] = earliest
                target["delivered"] = DeltaMap(target.get("delivered", {}), removed=candidates)
                targets[target_key] = store_target(root, target)
                save(state)
            try:
                response = client.delete_objects(
                    Bucket=upload._BUCKET,
                    Delete={"Objects": [{"Key": key} for key in candidates], "Quiet": True},
                )
                failed = {entry["Key"] for entry in response.get("Errors", [])}
            except Exception:
                failed = set(candidates)
            deleted += len(candidates) - len(failed)
            failed_count += len(failed)
            with open(str(file) + ".publication.lock", "a") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
                except BlockingIOError:
                    return deleted, failed_count
                state = json.loads(file.read_bytes())
                targets = state["publish"][upload._REMOTE_PREFIX]["objectsByTarget"]
                target = open_target(targets[target_key], root=root)
                if target.get("cleanupClaim", {}).get("token") != token:
                    raise ValueError("publication maintenance claim changed")
                target.pop("cleanupClaim", None)
                from publication.publication_state import DeltaMap

                target["pendingCleanup"] = DeltaMap(
                    target.get("pendingCleanup", {}), {key: records[key] for key in failed}
                )
                target["retirementOrder"] = DeltaMap(
                    target.get("retirementOrder", {}),
                    {retirement_order_key(records[key], key): key for key in failed},
                )
                if failed:
                    target["nextCleanupAt"] = 0
                targets[target_key] = store_target(root, target)
                save(state)
            if failed:
                return deleted, failed_count


def release_replaced_publication(
    upload,
    plan,
    *,
    dry_run=False,
    planned_keys=(),
    ledger_keys=None,
    known_collections=None,
):
    """Explicit full-site cleanup releases replaced generations after commit.

    A preview projects that successful replacement without changing authority.
    Current scopes and real unfinished transfers remain deletion protections.
    """
    from publication.publication_retention import accept
    from publication.publication_state import journal_contents, open_target, store_target

    configs = upload._FROZEN_PUBLICATION["collections"]
    if known_collections is not None:
        known_collections.update(configs)
        known_collections.update(plan.get("retainedCatalogCollections", []))
    file = ledger_file(upload)
    if not file.exists():
        if dry_run:
            return set()
        raise ValueError("full-site cleanup requires a successful publication")
    identity, _ = destination(upload)
    selected = set(plan["scopes"])

    def replaced(scope, proof):
        if scope in selected or (scope == "portal" and not upload._PUBLISH["portal"]):
            return True
        if scope.startswith("collection:"):
            name = scope.removeprefix("collection:")
            preview_eligible = plan.get("retainedCatalogCollections")
            return (
                proof.get("incomplete") or name not in preview_eligible
                if preview_eligible is not None
                else not collection_publishable(configs.get(name, {}))
            )
        if scope.startswith(("batch:", "batch-docs:")):
            pages = {
                key
                for field in ("current", "previous")
                for key in proof.get(field, {})
                if wire.reader_html(key)
            }
            return bool(pages) and pages.issubset(planned_keys)
        return False

    with open(str(file) + ".publication.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(file.read_bytes())
        root = Path(state["artifactRoot"])
        targets = state.get("publish", {}).get(upload._REMOTE_PREFIX, {}).get("objectsByTarget", {})
        target = open_target(targets.get(identity, {}), root=root)
        if known_collections is not None:
            known_collections.update(
                scope.removeprefix("collection:")
                for scope in target["scopes"]
                if scope.startswith("collection:")
            )
        replaced_scopes = {scope for scope, proof in target["scopes"].items() if replaced(scope, proof)}
        if ledger_keys is not None:
            ledger_keys.update(target.get("delivered", {}))
            ledger_keys.update(target.get("pendingCleanup", {}))
            claim = target.get("cleanupClaim", {})
            if claim.get("mode") != "explicit":
                ledger_keys.update(claim.get("keys", []))
            for scope, proof in target["scopes"].items():
                if scope in replaced_scopes:
                    ledger_keys.update(proof.get("current", {}))
                    ledger_keys.update(proof.get("previous", {}))
        if not dry_run:
            policy = target.get("projectionPolicy")
            for scope, value in plan["scopeInputs"].items():
                proof = target["scopes"].get(scope, {})
                if proof.get("incomplete") or proof.get("input") != sha(canonical([value, policy])):
                    raise ValueError("full-site cleanup publication changed: " + scope)
            for scope, proof in list(target["scopes"].items()):
                if scope in selected:
                    target["scopes"][scope] = {
                        **proof,
                        "previous": {},
                        "sourcesPrevious": {},
                        "previousRetirements": {},
                    }
                elif scope in replaced_scopes:
                    del target["scopes"][scope]
            targets[identity] = store_target(root, target)
            accept(root, file, state)
        keep = {
            key
            for scope, proof in target["scopes"].items()
            if not dry_run or scope not in replaced_scopes
            for field in ("current", "previous")
            for key in proof.get(field, {})
        }
        return (
            keep
            | journal_contents(target.get("inflight", {}))[1]
            | (
                set(target["cleanupClaim"]["keys"])
                if target.get("cleanupClaim", {}).get("mode") == "explicit"
                else set()
            )
        )


def immutable_staging_plan(upload, plan):
    """Project ready byte-addressed resources without selecting a publication."""
    rows = []
    for row in plan["objects"]:
        basename = row["key"].rsplit("/", 1)[-1].removeprefix("search-release-")
        if (
            row.get("immutable") is True
            and row["phase"] == 0
            and upload._content_addressed(row["key"])
            and basename.split(".", 1)[0] == row["sha256"]
            and not row.get("rewrite")
        ):
            rows.append(row)
    return {
        "generation": plan["generation"],
        "objects": rows,
        "scopes": sorted({scope for row in rows for scope in [row["scope"], *row.get("alsoScopes", [])]}),
        "capturedInputs": True,
        "legacyStamp": plan.get("legacyStamp", {}),
        **({"artifactRoot": plan["artifactRoot"]} if "artifactRoot" in plan else {}),
    }


def stage_immutable(upload, client, plan, **options):
    """Producer handoff: upload ready CAS resources without committing a scope.

    A final transfer(plan) reuses these in-flight proofs, waits for all resources,
    then exposes mutable entries. Cancellation leaves recoverable in-flight roots.
    This function does not authorize publishing; the caller supplies its client.
    """
    shared = Path(upload._PROJECT_ROOT) / upload._CFG["site"]["buildCacheDir"] / "compiler" / "shared"
    if any("file" in row and Path(row["file"]).is_relative_to(shared / "blobs") for row in plan["objects"]):
        output = Path(upload._DIST_DIR).resolve()
        state_file = shared.parent / sha(str(output).encode())[:16] / "state.json"
        pin_file = (
            Path(upload._PROJECT_ROOT)
            / ".cache/command-inputs/output-pins"
            / (sha(str(output).encode()) + ".json")
        )
        registered = False
        for file in (state_file, pin_file):
            try:
                value = json.loads(file.read_bytes())
            except FileNotFoundError:
                continue
            registered |= value.get(
                "outputRoot", value.get("commandInputs", {}).get("output", value.get("output"))
            ) == str(output)
        if not registered:
            raise ValueError("register captured output inputs before staging shared CAS objects")
    for row in plan["objects"]:
        basename = row["key"].rsplit("/", 1)[-1].removeprefix("search-release-")
        if (
            row.get("immutable") is not True
            or row["phase"] != 0
            or not upload._content_addressed(row["key"])
            or basename.split(".", 1)[0] != row["sha256"]
            or row.get("rewrite")
        ):
            raise ValueError("staging accepts only byte-addressed immutable resources")
    return transfer(upload, client, plan, commit=False, **options)
