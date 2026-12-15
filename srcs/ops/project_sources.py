#!/usr/bin/env python3
"""Materialize configured historical Git sources without rebuilding Git bundles.

Collection configs own clone URLs, pinned commits, checkout provenance and
recursive index-only dependencies. Existing worktrees are moved, never reset.
"""

from __future__ import annotations

import argparse
import functools
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from git_worktree import primary_checkout
from network_relay import git_environment
from task_progress import Task, ensure_progress

from config import configured_cache_dir, load_collections, load_project_sources

ROOT = Path(__file__).resolve().parents[2]
COMMIT = re.compile(r"[0-9a-f]{40}\Z")
URL = re.compile(r"(?:git@[^\s/:]+:[^\s]+|https://[^\s]+|file://[^\s]+)\Z")


def safe_path(value: str, *, prefix: str | None = None) -> str:
    if not isinstance(value, str) or not value or "\\" in value or "\0" in value:
        raise ValueError(f"unsafe repository path: {value!r}")
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise ValueError(f"unsafe repository path: {value!r}")
    if prefix and not value.startswith(prefix + "/"):
        raise ValueError(f"index dependency must live under {prefix}/: {value}")
    return value


def commit(value: str) -> str:
    if not isinstance(value, str) or not COMMIT.fullmatch(value):
        raise ValueError(f"repository revision must be a full immutable SHA: {value!r}")
    return value


def git(
    args: list[str],
    *,
    cwd: Path | None = None,
    check: bool = True,
    timeout: int = 300,
    transport: bool = False,
) -> str:
    progress = Task(
        "执行 Git 操作",
        action="执行 Git " + (args[0] if args else "查询"),
        object=str(cwd or Path.cwd()),
        capability="opaque",
        reason="Git 未提供统一的结构化实时完成量",
    )
    try:
        env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
        if transport:
            env = git_environment(env)
        else:
            # Metadata checks inspect available objects. Explicit recovery owns
            # transport discovery, including lazy reads during a partial checkout.
            env["GIT_NO_LAZY_FETCH"] = "1"
        process = subprocess.run(
            ["git", *args],
            cwd=cwd,
            text=True,
            capture_output=True,
            env=env,
            timeout=timeout,
        )
    except BaseException:
        progress.end("failed")
        raise
    progress.end("success" if process.returncode == 0 else "failed")
    if check and process.returncode:
        raise RuntimeError(f"git {' '.join(args)} failed in {cwd}: {process.stderr.strip()}")
    return process.stdout.strip()


def configured_origin(path: Path) -> str | None:
    # `remote get-url` expands transport rewrites such as url.*.insteadOf.
    urls = git(["config", "--get-all", "remote.origin.url"], cwd=path, check=False).splitlines()
    return urls[0] if urls else None


# A pinned transfer that timed out or dropped mid-stream carries no information
# about the source; the revision is verified afterwards, so retrying the same
# remote transfer cannot admit different content. Protocol refusals and missing
# objects stay fatal on the first attempt.
TRANSIENT_TRANSFER = re.compile(
    r"failed to connect|could not resolve host|connection timed out|connection reset"
    r"|the remote end hung up|unexpected disconnect|early eof|rpc failed"
    r"|gnutls recv error|error reading section header|http 5\d\d"
    r"|temporary failure in name resolution",
    re.IGNORECASE,
)
# A large registry can legitimately spend minutes transferring; only a transfer
# that stalls below this rate is abandoned, so the wall-clock limit is a guard
# against a wedged process rather than an estimate of how long source may take.
TRANSFER_TIMEOUT = 3600
STALL = ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"]
# Transport failures arrive in bursts: a route that drops the first connection
# usually drops the next few as well, and each attempt already spends its own
# connect timeout before giving up. Retries therefore outlast a burst for a
# couple of minutes instead of measuring a handful of attempts a few seconds apart.
TRANSFER_ATTEMPTS = 6
TRANSFER_BACKOFF_CAP = 60


def transfer(args: list[str], *, cwd: Path, attempts: int = TRANSFER_ATTEMPTS, reset=None) -> str:
    """Run a remote Git transfer, retrying only transport failures."""
    for attempt in range(1, attempts + 1):
        try:
            return git([*STALL, *args], cwd=cwd, timeout=TRANSFER_TIMEOUT, transport=True)
        except subprocess.TimeoutExpired:
            if attempt == attempts:
                raise
            print(f"retry ({attempt}/{attempts - 1}) after Git transfer stalled")
        except RuntimeError as error:
            if attempt == attempts or not TRANSIENT_TRANSFER.search(str(error)):
                raise
            print(f"retry ({attempt}/{attempts - 1}) after transient Git transfer failure")
        if reset is not None:
            reset()
        time.sleep(min(2**attempt, TRANSFER_BACKOFF_CAP))
    raise AssertionError("unreachable")


def sources(
    root: Path,
    collections: set[str] | None = None,
    projects: set[str] | None = None,
    dependencies: set[str] | None = None,
    *,
    records: list[dict] | None = None,
    input_root: Path | None = None,
    configured_index: bool = False,
    source_only: bool = False,
) -> dict[str, dict]:
    core: dict[str, dict] = {}
    dependency: dict[str, dict] = {}
    ownership: dict[str, set[str]] = {}
    module_bindings: dict[str, dict[str, str]] = {}
    found = set()
    declarations_root = input_root or root
    if records is None:
        records = load_collections(declarations_root, collections=collections, metadata=True)
    for record in records:
        directory = root / Path(record["directory"]).relative_to(declarations_root)
        collection = record["id"]
        # The shared loader resolves directory prefixes and default exclusions.
        # Explicit project-source operations still require exact collection IDs.
        if collections and collection not in collections:
            continue
        found.add(collection)
        config = record["config"]
        declarations = config.get("projectSources", [])
        if config.get("sourceRoot") and not declarations:
            raise ValueError(f"{collection}: source-backed collection lacks projectSources")
        if not isinstance(declarations, list):
            raise ValueError(f"{collection}: projectSources must be an array")
        for item in declarations:
            path = safe_path(item.get("path"))
            kind = item.get("kind", "git")
            if kind == "local":
                local = (root / path).resolve()
                root_path = root.resolve()
                if local != root_path and root_path not in local.parents:
                    raise ValueError(f"{collection}/{path}: local source escaped the project root")
                if not local.is_dir():
                    raise ValueError(f"{collection}/{path}: local source directory is missing")
            elif kind == "git":
                if "/" in path or path in ("bundles", "index-resources"):
                    raise ValueError(
                        f"{collection}: core repository must be directly under PROJECTS/: {path}"
                    )
                if not URL.fullmatch(item.get("url", "")):
                    raise ValueError(f"{collection}/{path}: missing remote Git URL")
                if (
                    not isinstance(item.get("branch"), str)
                    or not item["branch"]
                    or any(ch.isspace() for ch in item["branch"])
                ):
                    raise ValueError(f"{collection}/{path}: branch provenance is missing")
                checkout = commit(item.get("checkout"))
                revisions = item.get("commits")
                if not isinstance(revisions, list) or not revisions:
                    raise ValueError(f"{collection}/{path}: commits must be a nonempty array")
                required = {commit(value) for value in revisions}
                required.add(checkout)
                for rule in config.get("documentSettings", {}).values():
                    override = rule.get("preSourceRevisions", {}).get(item["id"])
                    if override:
                        required.add(commit(override))
                identity = {
                    "path": path,
                    "url": item["url"],
                    "branch": item["branch"],
                    "checkout": checkout,
                    "bundle": item.get("bundle"),
                }
                if identity["bundle"] is not None:
                    bundle = identity["bundle"]
                    name = safe_path(bundle.get("path"), prefix="assets/source-bundles")
                    physical = (root / name).resolve(strict=True)
                    if root.resolve() not in physical.parents or not physical.is_file():
                        raise ValueError(f"{path}: source bundle escapes the project root")
                    if hashlib.sha256(physical.read_bytes()).hexdigest() != bundle.get("sha256"):
                        raise ValueError(f"{path}: source bundle digest mismatch")
                prior = core.get(path)
                if prior and any(prior[key] != identity[key] for key in identity):
                    raise ValueError(f"conflicting projectSources for {path}")
                if not prior:
                    core[path] = {**identity, "commits": set(), "collections": set()}
                    if identity["bundle"]:
                        core[path]["bundleSource"] = str(physical)
                core[path]["commits"].update(required)
                core[path]["collections"].add(collection)
            else:
                raise ValueError(f"{collection}/{path}: unsupported source kind {kind!r}")

            declared_paths: set[str] = set()

            def add_dependencies(
                items: list[dict], parent: str, declared_paths: set[str], owner: str = collection
            ) -> None:
                if not isinstance(items, list):
                    raise ValueError(f"{owner}/{parent}: dependencies must be an array")
                for dep in items:
                    dep_path = safe_path(dep.get("path"), prefix="index-resources")
                    declared_paths.add(dep_path)
                    if not URL.fullmatch(dep.get("url", "")):
                        raise ValueError(f"{owner}/{dep_path}: missing dependency Git URL")
                    revision = commit(dep.get("revision"))
                    mount = dep.get("mount")
                    if mount is not None:
                        safe_path(mount)
                        if not mount.startswith(parent + "/"):
                            raise ValueError(f"{dep_path}: mount must be inside parent {parent}")
                        commit(dep.get("gitlink"))
                    if dep.get("historicallyEquivalent") is False and not dep.get("reason"):
                        raise ValueError(f"{dep_path}: public substitute needs an explicit reason")
                    sparse_paths = dep.get("sparsePaths")
                    if sparse_paths is not None:
                        if (
                            not isinstance(sparse_paths, list)
                            or not sparse_paths
                            or any(not isinstance(value, str) for value in sparse_paths)
                        ):
                            raise ValueError(f"{dep_path}: sparsePaths must be nonempty directory paths")
                        sparse_paths = [safe_path(value) for value in sparse_paths]
                        if any(value.startswith("-") for value in sparse_paths) or len(
                            set(sparse_paths)
                        ) != len(sparse_paths):
                            raise ValueError(f"{dep_path}: invalid or duplicate sparsePaths")
                        sparse_paths.sort()
                    identity = {
                        "path": dep_path,
                        "url": dep["url"],
                        "revision": revision,
                        "mount": mount,
                        "gitlink": dep.get("gitlink"),
                        "historicallyEquivalent": dep.get("historicallyEquivalent", True),
                        "reason": dep.get("reason"),
                        "sparsePaths": sparse_paths,
                    }
                    previous = dependency.get(dep_path)
                    if previous and any(
                        previous[key] != identity[key] for key in identity if key != "reason"
                    ):
                        raise ValueError(f"conflicting index resource: {dep_path}")
                    if previous:
                        # A shared physical checkout may serve several parents for
                        # different audited reasons. Keep the provenance union
                        # deterministic without cloning or overwriting either source.
                        reasons = {reason for reason in (previous["reason"], identity["reason"]) if reason}
                        identity["reason"] = " | ".join(sorted(reasons)) if reasons else None
                    dependency[dep_path] = identity
                    add_dependencies(dep.get("dependencies", []), dep_path, declared_paths)

            add_dependencies(item.get("dependencies", []), path, declared_paths)
            ownership.setdefault(path, set()).update(declared_paths)
            bindings = item.get("moduleBindings", {})
            if not isinstance(bindings, dict):
                raise ValueError(f"{collection}/{path}: moduleBindings must map exact module versions")
            for module_version, dep_path in bindings.items():
                module, separator, version = module_version.rpartition("@")
                if (
                    not separator
                    or not module
                    or safe_path(module) != module
                    or not re.fullmatch(r"v[0-9][A-Za-z0-9.+-]*", version)
                    or not isinstance(dep_path, str)
                    or dep_path not in declared_paths
                ):
                    raise ValueError(
                        f"{collection}/{path}: invalid module binding {module_version} -> {dep_path}"
                    )
            module_bindings.setdefault(path, {}).update(bindings)

        # Existing revision semantics remain authoritative; projectSources may
        # add checkout commits, but may not omit a document's frozen baseline.
        source_root_path = Path(os.path.abspath(directory / config.get("sourceRoot", "")))
        projects_path = Path(os.path.abspath(root / "PROJECTS"))
        git_declarations = [item for item in declarations if item.get("kind", "git") == "git"]
        if (
            config.get("sourceRoot")
            and git_declarations
            and not (source_root_path == projects_path or source_root_path.parent == projects_path)
        ):
            raise ValueError(f"{collection}: sourceRoot escaped PROJECTS")
        if config.get("repositories"):
            for repo in config["repositories"]:
                entry = core.get(repo["path"])
                if not entry or commit(repo["commit"]) not in entry["commits"]:
                    raise ValueError(
                        f"{collection}: {repo['path']} historical commit missing from projectSources"
                    )
        elif config.get("sourceRoot") and git_declarations:
            name = source_root_path.name
            entry = core.get(name)
            if not entry:
                raise ValueError(f"{collection}: {name} missing from projectSources")
            for revision in config.get("revisions", []):
                if commit(revision["commit"]) not in entry["commits"]:
                    raise ValueError(f"{collection}: historical commit missing from projectSources")
    if collections and collections - found:
        raise ValueError(f"unknown collection(s): {sorted(collections - found)}")
    if projects:
        # Validate the declarations first. Selection limits materialization,
        # not historical identity validation or recursive dependency ownership.
        lock_file = declarations_root / "symbols.lock.json"
        locked = (
            json.loads(lock_file.read_text(encoding="utf-8")).get("projects", {})
            if lock_file.exists()
            else {}
        )
        selected_paths = set()
        selected_revisions: dict[str, set[str]] = {}
        all_revisions = set()
        for selector in sorted(projects):
            entry = locked.get(selector)
            if entry is not None:
                source = safe_path(entry.get("root"))
                if entry.get("kind", "git") == "git":
                    if not source.startswith("PROJECTS/"):
                        raise ValueError(f"{selector}: locked Git source must be inside PROJECTS")
                    source = source.removeprefix("PROJECTS/")
            else:
                source = selector
            if source not in ownership:
                raise ValueError(f"unknown or unselected source project: {selector}")
            selected_paths.add(source)
            if source in core:
                if entry is None:
                    all_revisions.add(source)
                else:
                    required = commit(entry.get("revision"))
                    if required not in core[source]["commits"]:
                        raise ValueError(f"{selector}: locked revision is absent from projectSources")
                    selected_revisions.setdefault(source, set()).add(required)
        needed = set().union(*(ownership[source] for source in selected_paths))
        core = {name: item for name, item in core.items() if name in selected_paths}
        for name, item in core.items():
            if name not in all_revisions:
                # A different document's historical commit must not block this
                # exact locked context. Retain checkout for branch provenance.
                item["commits"] = selected_revisions[name] | {item["checkout"]}
        dependency = {name: item for name, item in dependency.items() if name in needed}
        if configured_index:
            (selector,) = projects
            if selector not in locked:
                raise ValueError(f"configured index requires a locked project: {selector}")
            dependency = configured_index_dependencies(
                locked[selector], dependency, module_bindings.get(next(iter(selected_paths)), {})
            )
    if dependencies:
        # A directly named mounted resource still needs its parent's pinned
        # Git object and physical view. Recover that chain from the same
        # declarations used for project preparation.
        selected = set()
        for selector in sorted(dependencies):
            name = safe_path(selector, prefix="index-resources")
            if name not in dependency:
                raise ValueError(f"unknown index resource: {selector}")
            selected.add(name)
        selected = mounted_resource_closure(core, dependency, selected)
        core = {name: item for name, item in core.items() if name in selected}
        dependency = {name: item for name, item in dependency.items() if name in selected}
    if source_only:
        # Source readers follow Gitlinks but do not consume unrelated index
        # SDKs or module mirrors. Keep every physical parent of those mounts.
        selected = mounted_resource_closure(
            core, dependency, {name for name, item in dependency.items() if item["mount"]}
        )
        dependency = {name: item for name, item in dependency.items() if name in selected}
    return {"core": core, "dependencies": dependency}


def mounted_resource_closure(
    core: dict[str, dict], dependencies: dict[str, dict], selected: set[str]
) -> set[str]:
    selected = set(selected)
    pending = list(selected)
    while pending:
        item = dependencies.get(pending.pop())
        if not item or not item["mount"]:
            continue
        matches = [name for name in (*core, *dependencies) if item["mount"].startswith(name + "/")]
        if not matches:
            raise ValueError(f"mount parent is not configured: {item['mount']}")
        parent = max(matches, key=len)
        if parent not in selected:
            selected.add(parent)
            pending.append(parent)
    return selected


def configured_index_dependencies(
    project: dict, dependencies: dict[str, dict], module_bindings: dict[str, str]
) -> dict[str, dict]:
    """A frozen Go provider already owns its module archives. Retain Git
    inputs named separately by the index and all actual Gitlink mounts."""
    configuration = project.get("configuration", {})
    providers = configuration.get("providers", []) + configuration.get("partialProviders", [])
    modules = set()
    for provider in providers:
        if provider.get("backend") != "go":
            continue
        variants = provider.get("variants", {})
        for context in variants.values() if variants else [provider]:
            if not context.get("moduleLock") or not context.get("server", {}).get("sourceAsset"):
                continue
            for source in context["server"].get("sourceInputs", []):
                match = re.search(r"/go-modules/[^/]+/[^/]+/(.+@v[^/]+)$", source["root"])
                if match:
                    modules.add(re.sub(r"!([a-z])", lambda part: part[1].upper(), match[1]))
    if not modules:
        return dependencies
    module_repositories = {
        "/".join(module.split("@", 1)[0].split("/")[:3]).lower()
        for module in modules
        if module.startswith("github.com/")
    }
    bound = {name for module, name in module_bindings.items() if module in modules}
    explicit = json.dumps(configuration)
    return {
        name: item
        for name, item in dependencies.items()
        if item["mount"]
        or any((other["mount"] or "").startswith(name + "/") for other in dependencies.values())
        or name in explicit
        or (
            name not in bound
            and item["url"].removeprefix("https://").removesuffix(".git").lower() not in module_repositories
        )
    }


def existing_repository(path: Path) -> bool:
    return path.is_dir() and (path / ".git").exists()


def verify_repository(path: Path, commits: set[str] | list[str]) -> None:
    if not existing_repository(path):
        raise ValueError(f"missing Git repository: {path}")
    if Path(git(["rev-parse", "--show-toplevel"], cwd=path)).resolve() != path.resolve():
        raise ValueError(f"nested or unrelated Git repository: {path}")
    for revision in sorted(commits):
        if git(["cat-file", "-t", revision], cwd=path) != "commit":
            raise ValueError(f"{path}: missing pinned commit {revision}")


def verify_sparse_paths(path: Path, item: dict) -> None:
    expected = item.get("sparsePaths")
    if not expected:
        return
    revision = item["revision"]
    if git(["rev-parse", "HEAD"], cwd=path) != revision:
        raise ValueError(f"{item['path']}: sparse checkout differs from pinned revision")
    actual = git(["sparse-checkout", "list"], cwd=path).splitlines()
    if sorted(actual) != expected:
        raise ValueError(f"{item['path']}: sparse checkout paths differ from collection config")
    for relative in expected:
        if git(["cat-file", "-t", f"{revision}:{relative}"], cwd=path) != "tree":
            raise ValueError(f"{item['path']}: sparse path is not a frozen Git directory: {relative}")
        selected = path / relative
        if not selected.is_dir() or not selected.resolve().is_relative_to(path.resolve()):
            raise ValueError(f"{item['path']}: sparse source directory is missing or unsafe: {relative}")


def verify_branch_provenance(path: Path, item: dict) -> None:
    branch = item["branch"]
    if git(["check-ref-format", "--branch", branch], cwd=path, check=False) != branch:
        raise ValueError(f"{item['path']}: invalid configured branch provenance: {branch}")
    refs = (f"refs/heads/{branch}", f"refs/remotes/origin/{branch}")
    available = [name for name in refs if git(["rev-parse", "--verify", name], cwd=path, check=False)]
    if not available:
        raise ValueError(f"{item['path']}: configured branch is absent from cached repository: {branch}")
    for ref in available:
        try:
            git(["merge-base", "--is-ancestor", item["checkout"], ref], cwd=path)
            return
        except RuntimeError:
            pass
    raise ValueError(f"{item['path']}: checkout is not on configured branch {branch}")


def import_bundle(target: Path, item: dict) -> None:
    if not item.get("bundleSource"):
        return
    git(["bundle", "verify", item["bundleSource"]], cwd=target)
    if git(["check-ref-format", "--branch", item["branch"]], cwd=target, check=False) != item["branch"]:
        raise ValueError(f"{item['path']}: invalid bundle branch")
    git(
        [
            "fetch",
            "--no-tags",
            item["bundleSource"],
            f"refs/heads/{item['branch']}:refs/remotes/origin/{item['branch']}",
        ],
        cwd=target,
        transport=True,
    )


def cached_branch_ref(repository: Path, item: dict) -> str | None:
    branch = item["branch"]
    for ref in (f"refs/remotes/origin/{branch}", f"refs/heads/{branch}"):
        if not git(["rev-parse", "--verify", ref], cwd=repository, check=False):
            continue
        try:
            git(["merge-base", "--is-ancestor", item["checkout"], ref], cwd=repository)
        except RuntimeError:
            continue
        return ref
    return None


def restore_objects(target: Path, item: dict, *, root: Path) -> None:
    """Restore and verify pinned objects without touching HEAD, index or working files."""
    verify_repository(target, [])
    required = item.get("commits", {item.get("revision")})
    missing = [
        revision
        for revision in sorted(required)
        if git(["cat-file", "-t", revision], cwd=target, check=False) != "commit"
    ]
    local = cached_source(root, item, target) if missing else None
    for revision in missing:
        if local is not None and git(["cat-file", "-t", revision], cwd=local, check=False) == "commit":
            git(["fetch", "--no-tags", str(local), revision], cwd=target, transport=True)
        else:
            transfer(
                [
                    "fetch",
                    "--no-tags",
                    *([] if "branch" in item else ["--depth=1"]),
                    *(["--filter=blob:none"] if item.get("sparsePaths") else []),
                    item["url"],
                    revision,
                ],
                cwd=target,
            )
    if missing:
        verify_repository(target, missing)
    if "branch" in item:
        try:
            verify_branch_provenance(target, item)
        except ValueError:
            branch = item["branch"]
            if git(["check-ref-format", "--branch", branch], cwd=target, check=False) != branch:
                raise
            local = local or cached_source(root, item, target)
            local_ref = cached_branch_ref(local, item) if local is not None else None
            source = str(local) if local_ref else item["url"]
            transfer(
                [
                    "fetch",
                    "--no-tags",
                    source,
                    f"{local_ref or f'refs/heads/{branch}'}:refs/remotes/origin/{branch}",
                ],
                cwd=target,
            )
            verify_branch_provenance(target, item)


def move_existing(view: Path, target: Path, *, dry_run: bool, allow_empty_mount: bool = False) -> None:
    if target.exists():
        if view.exists() and not view.is_symlink() and view.resolve() != target.resolve():
            if allow_empty_mount and view.is_dir() and not any(view.iterdir()):
                return  # link_view replaces this empty Gitlink placeholder later.
            raise ValueError(f"both cache and legacy repository exist: {view}, {target}")
        return
    if not view.exists() or view.is_symlink():
        return
    if not existing_repository(view):
        if allow_empty_mount and view.is_dir() and not any(view.iterdir()):
            return  # An uninitialized Gitlink has no clone to migrate.
        raise ValueError(f"legacy path is not a Git repository: {view}")
    print(f"move {view} -> {target}")
    if not dry_run:
        target.parent.mkdir(parents=True, exist_ok=True)
        view.rename(target)


@functools.lru_cache(maxsize=8)
def installed_source_repositories(root: Path) -> dict:
    explicit = os.environ.get("AIRI_DOCS_INDEX_INSTALLATION")
    candidates = (
        [Path(explicit)]
        if explicit
        else [
            root / ".cache/index-installation.json",
            Path.home() / ".local/share/docs-symbol-tools/index-installation.json",
        ]
    )
    if not explicit:
        primary = primary_checkout(root)
        if primary is not None:
            candidates.append(primary / ".cache/index-installation.json")
    repositories = {}
    for file in reversed(dict.fromkeys(candidates)):
        if file.is_file():
            try:
                installation = json.loads(file.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                if explicit:
                    raise
                continue
            if isinstance(installation, dict) and installation.get("schema") == "index-installation/1":
                repositories.update(installation.get("sourceRepositories", {}))
            elif explicit:
                raise ValueError(f"invalid explicit index installation configuration: {file}")
    return repositories


def cached_source(root: Path, item: dict, target: Path) -> Path | None:
    installed = installed_source_repositories(root).get(item["path"])
    if isinstance(installed, str):
        local = Path(installed)
        if local.resolve() != target.resolve() and existing_repository(local):
            return local
    required = item.get("commits", {item.get("revision")})
    # A self-explaining collection can pin a local commit that is already
    # synchronized to this checkout but has not reached the public remote.
    if (
        required
        and root.resolve() != target.resolve()
        and existing_repository(root)
        and all(git(["cat-file", "-t", rev], cwd=root, check=False) == "commit" for rev in required)
    ):
        return root
    primary = primary_checkout(root)
    if primary is None:
        return None
    local = configured_cache_dir(primary) / "projects" / ("core" if "branch" in item else "") / item["path"]
    if not existing_repository(local) or configured_origin(local) != item["url"]:
        return None
    if all(git(["cat-file", "-t", rev], cwd=local, check=False) == "commit" for rev in required):
        return local
    return None


def clone_missing(target: Path, item: dict, *, root: Path, dry_run: bool) -> None:
    if target.exists():
        return
    print(f"clone {item['url']} -> {target}")
    if dry_run:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    # An interrupted clone must never look like a usable cache entry on the
    # next invocation. Only a verified checkout is installed at the final
    # path; TemporaryDirectory owns and removes only this attempt's staging.
    with tempfile.TemporaryDirectory(prefix=f".{target.name}.clone-", dir=target.parent) as staging:
        candidate = Path(staging) / "repository"
        required = item.get("commits", {item.get("revision")})
        local = cached_source(root, item, target)
        if "branch" in item or local is not None:
            # Core checkouts need complete branch ancestry for provenance checks.
            # Installed Git mirrors supply the same pinned objects without a
            # network transfer. Normal commit/sparse/provenance checks below
            # remain authoritative; the original URL remains the remote.
            source = str(local) if local is not None else item.get("bundleSource", item["url"])
            # A partial sparse mirror deliberately lacks unrelated blobs. A
            # normal local clone repacks its reachable tree and asks the
            # promisor remote for those irrelevant bytes. Preserve its Git
            # object inventory instead; the configured checkout/sparse paths
            # below still have to prove all actually consumed source bytes.
            git_directory = local / ".git" if local is not None else None
            partial = (
                git_directory is not None
                and git_directory.is_dir()
                and any((git_directory / "objects" / "pack").glob("*.promisor"))
            )
            if partial and not (git_directory / "objects" / "info" / "alternates").exists():
                candidate.mkdir()
                shutil.copytree(git_directory, candidate / ".git", symlinks=True)
                # Build the new working tree from the pinned checkout, not the
                # installed mirror's index stat cache or staged worktree state.
                (candidate / ".git" / "index").unlink(missing_ok=True)
                # A portable object inventory must not retain a worktree
                # locator that could redirect checkout to the installed mirror.
                for name in ("config", "config.worktree"):
                    config_file = candidate / ".git" / name
                    if config_file.is_file() and re.search(
                        r"^\s*worktree\s*=", config_file.read_text(), re.MULTILINE | re.IGNORECASE
                    ):
                        git(
                            ["config", "--file", str(config_file), "--unset-all", "core.worktree"],
                            check=False,
                        )
            else:
                transfer(
                    ["clone", "--no-checkout", "--no-hardlinks", source, str(candidate)],
                    cwd=Path.cwd(),
                    reset=lambda: shutil.rmtree(candidate, ignore_errors=True),
                )
            if local is not None or item.get("bundleSource"):
                git(["remote", "set-url", "origin", item["url"]], cwd=candidate)
            if local is not None and "branch" in item:
                # Acquired checkouts may be detached with only origin refs.
                # A local clone does not copy those remote-tracking refs.
                ref = cached_branch_ref(local, item)
                if ref:
                    git(
                        ["fetch", "--no-tags", str(local), f"+{ref}:refs/remotes/origin/{item['branch']}"],
                        cwd=candidate,
                        transport=True,
                    )
        else:
            # Index resources are immutable single-commit inputs. Fetching one
            # shallow commit avoids downloading unrelated repository history.
            git(["init", "-q", str(candidate)])
            git(["remote", "add", "origin", item["url"]], cwd=candidate)
        restore_objects(candidate, item, root=root)
        if item.get("sparsePaths"):
            git(["sparse-checkout", "init", "--cone"], cwd=candidate, transport=True)
            git(["sparse-checkout", "set", *item["sparsePaths"]], cwd=candidate, transport=True)
        git(
            ["checkout", "--detach", item.get("checkout", item.get("revision"))],
            cwd=candidate,
            transport=True,
        )
        verify_repository(candidate, required)
        verify_sparse_paths(candidate, item)
        if "branch" in item:
            verify_branch_provenance(candidate, item)
        if target.exists() or target.is_symlink():
            raise ValueError(f"cache target appeared during clone: {target}")
        candidate.rename(target)


def link_view(view: Path, target: Path, *, dry_run: bool) -> None:
    if view.is_symlink():
        if view.resolve() != target.resolve():
            raise ValueError(f"project view points to unexpected target: {view}")
        return
    if dry_run:
        print(f"link {view} -> {target}")
        return
    # A fresh checkout of a Git tree containing a gitlink may leave an empty
    # mount directory behind. It has no user data and cannot be a valid
    # repository; remove only that exact empty directory before linking the
    # separately cached dependency. Nonempty paths still fail closed.
    if view.is_dir() and not view.is_symlink() and not any(view.iterdir()):
        view.rmdir()
    if view.exists():
        raise ValueError(f"project view was not moved: {view}")
    print(f"link {view} -> {target}")
    view.parent.mkdir(parents=True, exist_ok=True)
    view.symlink_to(os.path.relpath(target.resolve(), view.parent.resolve()), target_is_directory=True)


def run(
    root: Path,
    selected: set[str] | None,
    *,
    dry_run: bool,
    verify_only: bool,
    migrate_legacy: bool,
    project_ids: set[str] | None = None,
    dependency_ids: set[str] | None = None,
    direct_only: bool = False,
    configured_index: bool = False,
    source_only: bool = False,
    input_root: Path | None = None,
    report: bool = True,
    included_collections: set[str] | None = None,
) -> dict | None:
    if direct_only and (not project_ids or migrate_legacy or dependency_ids):
        raise ValueError(
            "direct-only requires explicit projects and cannot migrate legacy views or select index resources"
        )
    if configured_index and (len(project_ids or ()) != 1 or dependency_ids or direct_only or migrate_legacy):
        raise ValueError("configured index preparation requires one locked project")
    if source_only and (
        not (project_ids or selected) or dependency_ids or direct_only or configured_index or migrate_legacy
    ):
        raise ValueError("source-only preparation requires explicit projects or collections")
    configuration = load_project_sources(
        root,
        input_root or root,
        collections=selected,
        included=included_collections,
        projects=project_ids,
        dependencies=dependency_ids,
    )
    catalog = sources(
        root,
        selected,
        project_ids,
        dependency_ids,
        records=configuration["collections"],
        input_root=input_root,
        configured_index=configured_index,
        source_only=source_only,
    )
    omitted = []
    if direct_only:
        # Validate the complete declarations above, but do not restore legacy
        # index-only Git dependencies when an adapter uses its own frozen
        # module inventory. This is NOT a dependency or index acceptance.
        omitted = sorted(catalog["dependencies"])
        catalog = {**catalog, "dependencies": {}}
    projects = root / "PROJECTS"
    cache = root / configuration["buildCacheDir"] / "projects"
    if projects.is_symlink():
        raise ValueError("PROJECTS itself must be a real directory; generated entries are checked symlinks")
    if not dry_run and not verify_only:
        projects.mkdir(exist_ok=True)
    elif not projects.is_dir():
        raise ValueError("PROJECTS directory does not exist")

    def mount_owner(mount: str) -> str:
        parents = [*catalog["core"], *catalog["dependencies"]]
        matches = [name for name in parents if mount.startswith(name + "/")]
        if not matches:
            raise ValueError(f"mount parent is not configured: {mount}")
        return max(matches, key=len)

    def legacy_location(item: dict) -> Path:
        mount = item["mount"]
        if not mount:
            return projects / item["path"].split("/", 1)[1]
        parent = mount_owner(mount)
        if parent in catalog["core"]:
            cached = cache / "core" / parent
            base = cached if existing_repository(cached) else projects / parent
        else:
            cached = cache / parent
            base = cached if existing_repository(cached) else legacy_location(catalog["dependencies"][parent])
        return base / mount[len(parent) + 1 :]

    # Check all existing sources and exact gitlinks before the first rename.
    # A cache repository already verified here is not moved or cloned below.
    # Only real synchronization reuses these facts; verify/dry-run retain their
    # independent observations, and repositories migrated into the cache are
    # still checked at their final location.
    reuse_verified = not dry_run and not verify_only
    verified_cache_paths: set[Path] = set()
    for item in catalog["core"].values():
        legacy = projects / item["path"]
        candidate = cache / "core" / item["path"]
        if existing_repository(candidate):
            if not verify_only and not dry_run:
                import_bundle(candidate, item)
                restore_objects(candidate, item, root=root)
            else:
                verify_repository(candidate, item["commits"])
                verify_branch_provenance(candidate, item)
            if reuse_verified and not item.get("bundleSource"):
                # The later bundle import can update provenance refs.
                verified_cache_paths.add(candidate.resolve())
        elif existing_repository(legacy):
            if not verify_only and not dry_run:
                import_bundle(legacy, item)
                restore_objects(legacy, item, root=root)
            else:
                verify_repository(legacy, item["commits"])
                verify_branch_provenance(legacy, item)
    for item in catalog["dependencies"].values():
        legacy = legacy_location(item)
        candidate = cache / item["path"]
        if existing_repository(candidate):
            if not verify_only and not dry_run:
                restore_objects(candidate, item, root=root)
            else:
                verify_repository(candidate, [item["revision"]])
            if reuse_verified:
                verified_cache_paths.add(candidate.resolve())
        elif existing_repository(legacy):
            if not verify_only and not dry_run:
                restore_objects(legacy, item, root=root)
            else:
                verify_repository(legacy, [item["revision"]])

    verified_gitlinks: set[tuple[Path, str, str, str]] = set()

    def verify_gitlinks() -> None:
        for item in catalog["dependencies"].values():
            if not item["mount"]:
                continue
            parent = mount_owner(item["mount"])
            nested = item["mount"][len(parent) + 1 :]
            owner = catalog["core"].get(parent) or catalog["dependencies"][parent]
            revisions = owner.get("commits", {owner.get("revision")})
            repository = cache / ("core" if parent in catalog["core"] else "") / parent
            if not existing_repository(repository):
                repository = projects / parent if parent in catalog["core"] else legacy_location(owner)
            if not existing_repository(repository):
                if verify_only:
                    raise ValueError(f"{item['path']}: mount parent repository is missing: {parent}")
                continue  # A first-time clone is verified after materialization.
            for revision in sorted(revisions):
                expected = f"160000 commit {item['gitlink']}\t{nested}"
                identity = (repository.resolve(), revision, nested, expected)
                if reuse_verified and identity in verified_gitlinks:
                    continue
                record = git(["ls-tree", revision, nested], cwd=repository)
                if record != expected:
                    raise ValueError(f"{parent}@{revision}: frozen gitlink differs for {nested}")
                if reuse_verified:
                    verified_gitlinks.add(identity)

    verify_gitlinks()
    if migrate_legacy and not dry_run and not verify_only:
        receipt = cache / "migration-before.json"
        if not receipt.exists():
            rows = []
            for item in catalog["core"].values():
                location = projects / item["path"]
                if existing_repository(location):
                    rows.append(
                        {
                            "path": item["path"],
                            "head": git(["rev-parse", "HEAD"], cwd=location),
                            "branch": git(["branch", "--show-current"], cwd=location),
                            "origin": configured_origin(location) or "",
                            "status": git(
                                ["status", "--porcelain", "--ignore-submodules=dirty"], cwd=location
                            ),
                        }
                    )
            receipt.parent.mkdir(parents=True, exist_ok=True)
            temporary = receipt.with_suffix(".json.tmp")
            temporary.write_text(json.dumps(rows, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            temporary.replace(receipt)
    # Nested clones are moved first so moving their parent does not hide them.
    # Preserve nested legacy gitlinks before moving their parent repositories.
    with Task(
        "验证与恢复冻结项目", total=len(catalog["dependencies"]) + len(catalog["core"]), unit="项目"
    ) as progress:
        completed = 0
        for item in sorted(
            catalog["dependencies"].values(), key=lambda x: (-(x["mount"] or x["path"]).count("/"), x["path"])
        ):
            target = cache / item["path"]
            legacy = legacy_location(item)
            if not verify_only:
                move_existing(legacy, target, dry_run=dry_run, allow_empty_mount=bool(item["mount"]))
                if not (dry_run and legacy.exists() and not legacy.is_symlink()):
                    clone_missing(target, item, root=root, dry_run=dry_run)
            if not dry_run:
                if target.resolve() not in verified_cache_paths:
                    verify_repository(target, [item["revision"]])
                verify_sparse_paths(target, item)
            completed += 1
            progress.update(completed=completed, object=item["path"])
        for item in sorted(catalog["core"].values(), key=lambda x: x["path"]):
            target = cache / "core" / item["path"]
            legacy = projects / item["path"]
            if not verify_only:
                move_existing(legacy, target, dry_run=dry_run)
                if not (dry_run and legacy.exists() and not legacy.is_symlink()):
                    clone_missing(target, item, root=root, dry_run=dry_run)
                if not dry_run and item.get("bundleSource"):
                    # Import immutable Git objects and provenance, never alter HEAD or
                    # the user's working tree. The bundle bytes were checked above.
                    import_bundle(target, item)
            if not dry_run:
                if target.resolve() not in verified_cache_paths:
                    verify_repository(target, item["commits"])
                    verify_branch_provenance(target, item)
            completed += 1
            progress.update(completed=completed, object=item["path"])
    if not dry_run:
        verify_gitlinks()
    if verify_only:
        for item in catalog["core"].values():
            view = projects / item["path"]
            if not view.is_symlink() or view.resolve() != (cache / "core" / item["path"]).resolve():
                raise ValueError(f"generated core project view is missing or stale: {view}")
        for item in catalog["dependencies"].values():
            target = cache / item["path"]
            for view in [projects / item["path"], *([projects / item["mount"]] if item["mount"] else [])]:
                if not view.is_symlink() or view.resolve() != target.resolve():
                    raise ValueError(f"generated index-resource project view is missing or stale: {view}")
    origin_changes = []
    for kind, entries in (("core", catalog["core"]), ("index-resource", catalog["dependencies"])):
        for item in entries.values():
            directory = cache / ("core" if kind == "core" else "") / item["path"]
            if dry_run and not existing_repository(directory):
                directory = projects / item["path"] if kind == "core" else legacy_location(item)
                if not existing_repository(directory):
                    continue
            previous = configured_origin(directory)
            if previous == item["url"]:
                continue
            if verify_only:
                raise ValueError(f"{item['path']}: origin differs from collection projectSources")
            status = subprocess.run(
                ["git", "status", "--porcelain", "--ignore-submodules=dirty"],
                cwd=directory,
                capture_output=True,
                text=True,
                timeout=300,
            )
            origin_changes.append(
                {
                    "path": item["path"],
                    "kind": kind,
                    "previous": previous,
                    "configured": item["url"],
                    "head": git(["rev-parse", "HEAD"], cwd=directory),
                    "branch": git(["branch", "--show-current"], cwd=directory),
                    "status": status.stdout.strip() if status.returncode == 0 else None,
                    **({"statusError": status.stderr.strip()} if status.returncode else {}),
                }
            )
    if origin_changes:
        for change in origin_changes:
            print(f"origin {change['path']}: {change['previous']} -> {change['configured']}")
        if not dry_run:
            receipt = cache / "origin-rewrites.json"
            history = json.loads(receipt.read_text(encoding="utf-8")) if receipt.exists() else []
            for change in origin_changes:
                if change not in history:
                    history.append(change)
            temporary = receipt.with_suffix(".json.tmp")
            temporary.write_text(json.dumps(history, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            temporary.replace(receipt)
            for change in origin_changes:
                directory = cache / ("core" if change["kind"] == "core" else "") / change["path"]
                operation = "set-url" if change["previous"] is not None else "add"
                git(["remote", operation, "origin", change["configured"]], cwd=directory)
    if not verify_only:
        for item in sorted(catalog["core"].values(), key=lambda x: x["path"]):
            link_view(projects / item["path"], cache / "core" / item["path"], dry_run=dry_run)
        for item in sorted(
            catalog["dependencies"].values(), key=lambda x: ((x["mount"] or x["path"]).count("/"), x["path"])
        ):
            target = cache / item["path"]
            link_view(projects / item["path"], target, dry_run=dry_run)
            if item["mount"]:
                link_view(projects / item["mount"], target, dry_run=dry_run)
    if migrate_legacy and not verify_only and not project_ids:
        for name in ("bundles", "caster-static", "._element-ui"):
            old = projects / name
            if not old.exists() or old.is_symlink():
                continue
            target = cache / "legacy" / name
            if target.exists():
                raise ValueError(f"legacy cache target already exists: {target}")
            print(f"preserve legacy {old} -> {target}")
            if not dry_run:
                target.parent.mkdir(parents=True, exist_ok=True)
                old.rename(target)

    if not report:
        return None

    def cache_state(item: dict, *, core_repository: bool) -> dict | None:
        """Report checkout drift without modifying historical Git objects or worktrees."""
        directory = cache / ("core" if core_repository else "") / item["path"]
        if not existing_repository(directory):
            return None  # A dry run may describe sources that have not been cloned yet.
        head = git(["rev-parse", "HEAD"], cwd=directory)
        branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd=directory, check=False)
        pinned = item["checkout" if core_repository else "revision"]
        return {"head": head, "branch": branch or None, "matchesPinnedRevision": head == pinned}

    result = {
        "core": [
            {
                **{k: v for k, v in item.items() if k not in ("commits", "collections")},
                "commits": sorted(item["commits"]),
                "collections": sorted(item["collections"]),
                "cacheState": cache_state(item, core_repository=True),
            }
            for item in sorted(catalog["core"].values(), key=lambda x: x["path"])
        ],
        "indexResources": [
            {**item, "cacheState": cache_state(item, core_repository=False)}
            for item in sorted(catalog["dependencies"].values(), key=lambda x: x["path"])
        ],
    }
    if direct_only:
        result["scope"] = {
            "mode": "direct-only",
            "omittedIndexResources": omitted,
            "dependenciesVerified": False,
            "indexAccepted": False,
        }
    elif source_only:
        result["scope"] = {"mode": "source-only", "indexAccepted": False}
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("sync", "verify"))
    parser.add_argument("--collection", action="append", default=[])
    parser.add_argument("--include-collection", action="append", default=[], help=argparse.SUPPRESS)
    parser.add_argument(
        "--project",
        action="append",
        default=[],
        help="exact symbol-lock project ID or configured source name; includes its recursive dependencies",
    )
    parser.add_argument(
        "--direct-only",
        action="store_true",
        help="restore only explicitly selected main repositories; dependencies and semantic acceptance remain unverified",
    )
    parser.add_argument(
        "--source-only",
        action="store_true",
        help="restore selected source repositories and their Gitlink mount chains without unrelated index inputs",
    )
    parser.add_argument(
        "--dependency",
        action="append",
        default=[],
        help="exact index-resources/ path whose pinned repository a consumer names directly",
    )
    parser.add_argument(
        "--configured-index", action="store_true", help="restore the Git inputs of one locked index"
    )
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--migrate-legacy", action="store_true")
    parser.add_argument("--no-report", action="store_true", help="skip checkout details after preparation")
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument(
        "--input-root", type=Path, help="frozen source declarations; storage remains under --root"
    )
    options = parser.parse_args()
    with Task("项目源码同步与验证"):
        result = run(
            options.root.resolve(),
            set(options.collection) or None,
            dry_run=options.dry_run,
            verify_only=options.mode == "verify",
            migrate_legacy=options.migrate_legacy,
            project_ids=set(options.project) or None,
            dependency_ids=set(options.dependency) or None,
            direct_only=options.direct_only,
            configured_index=options.configured_index,
            source_only=options.source_only,
            input_root=options.input_root.resolve() if options.input_root else None,
            report=not options.no_report,
            included_collections=set(options.include_collection) or None,
        )
    if result is not None:
        print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    ensure_progress("项目源码同步与验证")
    try:
        main()
    except Exception as error:
        print(f"project source generation failed: {error}", file=sys.stderr)
        sys.exit(1)
