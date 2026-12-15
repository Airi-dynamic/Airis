"""Portable source identity for a selected collection in a registered compiler view."""

import hashlib
import json
import os
from pathlib import Path

import registered_site as sites


def digest(value):
    raw = (
        value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False, sort_keys=True).encode()
    )
    return hashlib.sha256(raw).hexdigest()


def git_source(root, commit):
    tree = sites.git(root, "ls-tree", "-r", commit).decode()
    return {
        "commit": commit,
        "tree": sites.git(root, "rev-parse", commit + "^{tree}").decode().strip(),
        "gitlinks": [row for row in tree.splitlines() if row.startswith("160000 commit ")],
    }


def collection_identity(view: Path, collection, config, repositories, targets):
    """Read compiled names, not the editor's docs symlink or paths on a different host.

    Re-read the registered owners as well. A long running command deliberately
    sees a frozen view, so looking only at that view would hide a later edit.
    """
    site = Path(json.loads((view / ".registered-site.json").read_bytes())["site"])
    manifest = sites.read_site(site)
    protected = os.environ.get("AIRI_DOCS_SITE_EVIDENCE")
    inputs = dict(sites.authored_documents(site))
    inputs.update(sites.site_inputs(site, manifest, Path(protected) if protected else None))
    config = {key: value for key, value in config.items() if key != "_sourceMounts"}
    authored = f"docs/{collection}/"
    locks = f"config/source-locks/{collection}/"
    # Local projects have no Git tree witness. Compare the registered files
    # under their declared roots as well, including mixed Git/local sites.
    roots = (authored, locks) + tuple(
        sites.relative(source["path"].rstrip("/")) + "/"
        for source in config.get("projectSources", [])
        if source.get("kind") == "local"
    )

    def included(name):
        settings = (config.get("documentSettings") or {}).get(name) or {}
        return settings.get("mode", config.get("mode")) != "off"

    def selected(name):
        if name.startswith(authored) and name.endswith(".md"):
            return included(Path(name).name)
        if name.startswith(locks) and name.endswith(".yaml"):
            return included(Path(name).stem + ".md")
        return name.startswith(roots) or name == "project.yaml"

    paths = {name for name in inputs if selected(name)}
    frozen = {
        p.relative_to(view).as_posix() for folder in roots for p in (view / folder).rglob("*") if p.is_file()
    }
    if paths != {name for name in frozen if selected(name)} | {"project.yaml"}:
        raise ValueError("selected collection file list changed during the command")
    resources = {
        f"config/resources/sources/{s['id']}.yaml" for s in config.get("projectSources", []) if s.get("id")
    }
    files = {"@collection": digest(config)}
    for name in sorted(paths | resources):
        if name not in inputs and not (view / name).is_file():
            continue
        data = (view / name).read_bytes()
        if name not in inputs or data != b"".join(p.read_bytes() for p in inputs[name]):
            raise ValueError(f"selected collection changed during the command: {name}")
        if name in paths:
            files[name] = digest(data)
    documents = sorted(p for p in paths if p.startswith(authored) and p.endswith(".md"))
    if not documents:
        raise ValueError(f"empty {collection} input inventory")

    def symbols(lock, policy):
        binding = lock.get("collections", {}).get(collection)
        if binding and "documents" in binding:
            binding = {
                **binding,
                "documents": {name: row for name, row in binding["documents"].items() if included(name)},
            }
        projects = lock.get("projects", {})
        used = set()

        def visit(value):
            if isinstance(value, dict):
                for child in value.values():
                    visit(child)
            elif isinstance(value, list):
                for child in value:
                    visit(child)
            elif isinstance(value, str) and value in projects:
                used.add(value)

        visit(binding)
        result = {"@symbols": digest([lock.get("version"), binding, {key: projects[key] for key in used}])}
        if policy:
            rules = json.loads(policy).get("redactions", [])
            result["@source-safety"] = digest([rule for rule in rules if rule.get("project") in used])
        return result

    policy = "config/source-safety.json"
    lock = sites.read_symbol_lock(site, manifest)
    if lock is None:
        lock = json.loads(inputs["symbols.lock.json"][0].read_bytes())
    current = symbols(lock, inputs[policy][0].read_bytes() if policy in inputs else None)
    frozen = symbols(json.loads((view / "symbols.lock.json").read_bytes()), sites.file_bytes(view / policy))
    if current != frozen:
        raise ValueError("selected collection bindings changed during the command")
    files.update(current)
    value = {
        "files": files,
        "documents": documents,
        "collection": collection,
        "targets": targets,
        "sources": {key: git_source(repositories[key]["root"], commit) for key, commit in targets.items()},
    }
    return {**value, "digest": digest(value)}
