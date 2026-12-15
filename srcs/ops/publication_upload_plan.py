"""Exact PRE transfer inventory derived from sealed, accepted build artifacts.

No directory discovery, credentials, network, live configuration or templates.
The caller authenticates this module's output before transport.
"""

import argparse
import base64
import hashlib
import json
import re
from pathlib import Path


def sha(data):
    return hashlib.sha256(data).hexdigest()


def relative(name):
    if (
        not isinstance(name, str)
        or not name
        or "\\" in name
        or any(part in ("", ".", "..") for part in name.split("/"))
    ):
        raise ValueError("invalid publication object path")
    return name


def contained(root, name):
    file = root / relative(name)
    if file.resolve() != file or not file.is_file():
        raise ValueError("redirected or missing publication file: " + name)
    return file


def checked(root, name, expected):
    data = contained(root, name).read_bytes()
    if sha(data) != expected:
        raise ValueError("publication input changed: " + name)
    return data


def create_plan(manifest_file, manifest_sha):
    manifest_file = Path(manifest_file).resolve(strict=True)
    directory = manifest_file.parent
    encoded = manifest_file.read_bytes()
    if sha(encoded) != manifest_sha:
        raise ValueError("accepted manifest changed")
    manifest = json.loads(encoded)
    if manifest.get("schema") != "ReleaseManifest/1" or manifest.get("target") != "pre":
        raise ValueError("expected sealed PRE artifacts")
    objects = manifest["objects"]
    for name in objects:
        relative(name)
    frozen_file = Path(manifest["inputs"]["manifest"])
    if not frozen_file.is_absolute() or frozen_file.resolve() != frozen_file:
        raise ValueError("redirected frozen inventory")
    inventory_data = frozen_file.read_bytes()
    if sha(inventory_data) != manifest["inputs"]["manifestHash"]:
        raise ValueError("frozen inventory changed")
    inventory = json.loads(inventory_data)
    if inventory.get("identity") != manifest["inputs"]["snapshot"]:
        raise ValueError("different input snapshot")
    inputs = {}
    for row in inventory["files"]:
        name = relative(row["name"])
        if "hash" in row:
            inputs[name] = row["hash"]
        elif not isinstance(row.get("link"), str):
            raise ValueError("frozen input has neither bytes nor link identity: " + name)
        # Link inventory entries intentionally have no byte hash. They are not
        # renderer inputs: checked() still requires regular, digest-bound files.
    policy = json.loads(
        checked(directory, "artifacts/.publication.json", objects[".publication.json"]["hash"])
    )
    if policy.get("version") != 1:
        raise ValueError("missing frozen publication policy")
    cfg = policy["config"]
    if cfg["s3"]["bucket"] != manifest["delivery"]["bucket"]:
        raise ValueError("publication bucket changed")
    public = sorted(name for name, row in policy["collections"].items() if row.get("publish"))
    if any(name not in manifest["collections"] for name in public):
        raise ValueError("published collection lacks committed artifacts")
    roots = (
        "_assets/",
        "content-shards/",
        "search-seeds/",
        "search-assets/",
        "symbol-assets/",
        "symbol-packs/",
        "symbol-records/",
        "reading-map/",
    )
    portal = cfg["site"]["portal"]
    portals = {
        portal["output"],
        cfg["site"]["indexFile"],
        cfg["site"]["releaseFile"],
    }
    if cfg["site"]["indexFile"] + ".js" in objects:
        portals.add(cfg["site"]["indexFile"] + ".js")
    if "intro" in portal:
        portals.add(portal["intro"]["output"])
    rows = {}
    batch = policy.get("documentBatch")
    scope = manifest["build"]["receipt"].get("documentScope")
    selected_pages = set()
    batch_metadata = set()
    batch_navigation = {}
    if batch is not None or scope is not None:
        if (
            not isinstance(batch, dict)
            or not isinstance(scope, dict)
            or batch.get("schema") != "DocumentReleaseResources/1"
            or scope.get("schema") != "DocumentBuildScope/1"
        ):
            raise ValueError("document publication requires isolated metadata")
        identity = batch.get("identity", "")
        if len(identity) != 64 or any(c not in "0123456789abcdef" for c in identity):
            raise ValueError("invalid document metadata identity")
        documents = scope.get("documents", [])
        if (
            not documents
            or batch.get("documents") != documents
            or batch.get("collections") != scope.get("collections")
            or sorted(set(scope["collections"])) != public
            or sorted(manifest["collections"]) != public
        ):
            raise ValueError("document publication scope differs from public artifact inventory")
        for name in documents:
            relative(name)
            if not name.endswith(".md") or str(Path(name).parent) not in public:
                raise ValueError("invalid document publication path")
            selected_pages.add(name[:-3] + ".html")
        if len(selected_pages) != len(documents):
            raise ValueError("duplicate document publication path")
        for field in ("indexFile", "releaseFile"):
            original = Path(relative(cfg["site"][field]))
            expected = str(original.with_name(original.stem + ".batch-" + identity + original.suffix))
            if batch.get(field) != expected:
                raise ValueError("batch metadata would overwrite shared site files")
            batch_metadata.add(expected)
        batch_metadata.update(collection + "/" + batch["indexFile"] for collection in public)
        batch_metadata.update(
            name + ".js"
            for name in list(batch_metadata)
            if name.endswith(batch["indexFile"]) and name + ".js" in objects
        )
        # Both controls address this exact batch. Pages must never consume the
        # mutable ordinary collection registry when publishing selected docs.
        batch_navigation = {
            collection + "/symbol-resources." + extension: collection
            + "/symbol-resources.batch-"
            + identity
            + "."
            + extension
            for collection in public
            for extension in ("json", "js")
        }
        if not (selected_pages | batch_metadata).issubset(objects):
            raise ValueError("missing batch HTML/search/version outputs")

    def add(key, source_name=None, body=None, phase=0):
        relative(key)
        if key in rows or any(part.startswith(".") for part in key.split("/")):
            raise ValueError("duplicate/private remote object: " + key)
        row = {"key": key, "phase": phase}
        if source_name is not None:
            obj = objects[source_name]
            row.update(file="artifacts/" + source_name, sha256=obj["hash"], bytes=obj["bytes"])
        else:
            row.update(body=base64.b64encode(body).decode("ascii"), sha256=sha(body), bytes=len(body))
        rows[key] = row

    for name in sorted(objects):
        if any(part.startswith(".") for part in name.split("/")):
            continue
        if name.startswith(roots) or any(
            name.startswith(collection + "/" + prefix) for collection in public for prefix in roots
        ):
            if re.search(r"(?:^|/)search-assets/[a-f0-9]{64}\.bin\.js$", name):
                source_name = name[:-3]
                source_hash = source_name.rsplit("/", 1)[-1].split(".", 1)[0]
                if objects.get(source_name, {}).get("hash") != source_hash:
                    raise ValueError("search mirror lacks its byte-addressed source")
                source_bytes = checked(directory, "artifacts/" + source_name, source_hash)
                mirror_bytes = checked(directory, "artifacts/" + name, objects[name]["hash"])
                if mirror_bytes != b'airiPayload("' + base64.b64encode(source_bytes) + b'")\n':
                    raise ValueError("search mirror differs from its authenticated source")
                add(name, name, phase=1)
                continue
            reading_prefixes = ["reading-map/"] + [collection + "/reading-map/" for collection in public]
            for prefix in reading_prefixes:
                if name.startswith(prefix) and re.fullmatch(r"native-[a-f0-9]{64}\.js", name[len(prefix) :]):
                    # A demand locator may change for an exact-page capture.
                    # Its bytes are sealed by the plan; it is never immutable.
                    add(name, name, phase=1)
                    break
                if name.startswith(prefix) and name[len(prefix) :] != objects[name]["hash"] + ".bin":
                    raise ValueError("invalid reading-map immutable resource key/hash or format")
            if name in rows:
                continue
            if name.rsplit("/", 1)[-1].split(".", 1)[0] != objects[name]["hash"]:
                raise ValueError("immutable resource key/hash differs")
            add(name, name, phase=0)
        elif batch is not None:
            if name in batch_metadata:
                add(name, name, phase=0)
            elif name in batch_navigation.values():
                # New builds seal the exact batch control names, so local and
                # uploaded pages use the same registry before any remapping.
                add(name, name, phase=2)
            elif name in batch_navigation:
                # Self-contained JSON/JS controls share the catalog barrier;
                # unrelated pages retain their own ordinary collection registry.
                add(batch_navigation[name], name, phase=2)
            elif name in selected_pages:
                add(name, name, phase=1)
            elif name not in portals:
                raise ValueError("unselected object in document publication: " + name)
        elif any(name.startswith(collection + "/") for collection in public):
            control = re.search(r"/symbol-resources(?:\.batch-[a-f0-9]{64})?\.(?:json|js)$", name)
            add(
                name,
                name,
                phase=2
                if name.endswith(("/" + cfg["site"]["indexFile"], "/" + cfg["site"]["indexFile"] + ".js"))
                or control
                else 1,
            )
        elif name in portals:
            if cfg["site"]["publish"]["portal"]:
                add(name, name, phase=3)
        elif not any(name.startswith(collection + "/") for collection in manifest["collections"]):
            raise ValueError("unclassified committed publication object: " + name)
    if batch is not None:
        return {
            "schema": "PublicationUploadPlan/1",
            "target": "pre",
            "manifest": str(manifest_file),
            "manifestSha256": manifest_sha,
            "release": manifest["identity"],
            "generation": manifest["build"]["receipt"]["generation"],
            "bucket": cfg["s3"]["bucket"],
            "endpoint": cfg["s3"]["endpoint"],
            "collections": public,
            "documentBatch": batch,
            "navigationManifests": batch_navigation,
            "rendererInputs": {},
            "objects": sorted(rows.values(), key=lambda row: (row["phase"], row["key"])),
        }
    if cfg["site"]["publish"]["portal"] and not portals.issubset(rows):
        raise ValueError("missing committed portal outputs")
    return {
        "schema": "PublicationUploadPlan/1",
        "target": "pre",
        "manifest": str(manifest_file),
        "manifestSha256": manifest_sha,
        "release": manifest["identity"],
        "generation": manifest["build"]["receipt"]["generation"],
        "bucket": cfg["s3"]["bucket"],
        "endpoint": cfg["s3"]["endpoint"],
        "collections": public,
        "rendererInputs": {},
        "objects": sorted(rows.values(), key=lambda row: (row["phase"], row["key"])),
    }


def load_plan(filename, expected):
    data = Path(filename).read_bytes()
    if sha(data) != expected:
        raise ValueError("accepted upload plan changed")
    plan = json.loads(data)
    if plan != create_plan(plan["manifest"], plan["manifestSha256"]):
        raise ValueError("upload plan differs from frozen derivations")
    return plan


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest")
    parser.add_argument("--manifest-sha256")
    parser.add_argument("--output")
    parser.add_argument("--check")
    parser.add_argument("--sha256")
    args = parser.parse_args()
    if args.check:
        load_plan(args.check, args.sha256)
    else:
        plan = create_plan(args.manifest, args.manifest_sha256)
        with open(args.output, "x", encoding="utf-8") as output:
            json.dump(plan, output, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            output.write("\n")


if __name__ == "__main__":
    main()
