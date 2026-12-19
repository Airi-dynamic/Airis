#!/usr/bin/env python3
"""Run the existing Make entry points with a registered site's frozen file layout."""

from __future__ import annotations

import argparse
import base64
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from contextlib import ExitStack, contextmanager
from pathlib import Path, PurePosixPath

FRAMEWORK_FILES = {
    ".editorconfig",
    ".gitignore",
    "Makefile",
    "README.md",
    "THIRD_PARTY_NOTICES.md",
    "ruff.toml",
}
FRAMEWORK_DIRS = ("srcs/", "make/", "licenses/", "config/public/")
FRAMEWORK_CONFIGS = {
    "config/bootstrap.json",
    "config/version.yaml",
    "config/python-runtime.json",
    "config/publication-wheels.json",
    "config/website-origin-wheels.json",
    "config/ruff-wheels.json",
}
SITE_FILES = {
    "project.yaml",
    "symbols.lock.json",
    "symbols.acceptance.json",
}
SITE_DIRS = ("docs/", "assets/", "config/", "reports/")
SOURCE_PACK = re.compile(r"config/source-objects/[a-f0-9]{2}\.jsonl")
SOURCE_LOCK_REFERENCE = re.compile(rb"""(?m)^ +\$?object: ["']?([a-f0-9]{64})["']?[ \r]*$""")
SOURCE_OBJECT_CHILD = re.compile(rb'"\$object"\s*:\s*"([a-f0-9]{64})"')


def git(root: Path, *args: str) -> bytes:
    return subprocess.check_output(["git", "-C", str(root), *args])


def relative(name: str) -> str:
    if (
        not isinstance(name, str)
        or "\\" in name
        or any(part in {"", ".", "..", ".git", ".cache", "node_modules"} for part in name.split("/"))
    ):
        raise ValueError(f"unsafe workspace path: {name!r}")
    return name


def regular_file(root: Path, name: str) -> Path:
    location = root
    for part in PurePosixPath(relative(name)).parts:
        location /= part
        if location.is_symlink():
            raise ValueError(f"symbolic link in workspace input: {location}")
    if not location.is_file():
        raise ValueError(f"missing workspace input: {location}")
    return location


def framework_inputs(root: Path) -> dict[str, tuple[Path, ...]]:
    # Tracked modules can already import a newly authored sibling before
    # git add. Apply the existing framework roots and Git exclusions to both.
    listed = git(
        root,
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        *FRAMEWORK_DIRS,
        *FRAMEWORK_FILES,
        *FRAMEWORK_CONFIGS,
    )
    names = (os.fsdecode(name) for name in listed.split(b"\0") if name)
    deleted = {os.fsdecode(name) for name in git(root, "ls-files", "--deleted", "-z").split(b"\0") if name}
    return {
        name: (regular_file(root, name),)
        for name in names
        if name not in deleted
        and (name in FRAMEWORK_FILES or name in FRAMEWORK_CONFIGS or name.startswith(FRAMEWORK_DIRS))
    }


def read_site(root: Path) -> dict:
    manifest = json.loads(regular_file(root, "site-layout.json").read_text())
    if manifest.get("version") != 1 or not isinstance(manifest.get("files"), dict):
        raise ValueError("site-layout.json must declare version 1 and a files mapping")
    return manifest


def authored_documents(site: Path):
    root = site / "docs"
    if not root.is_dir():
        return
    for directory, names, files in os.walk(root):
        names[:] = [
            name for name in names if name not in {"assets", "coverage", "evidence", "resources", "media"}
        ]
        directory = Path(directory)
        for name in files:
            if name.endswith(".md") or name == "collection.yaml":
                relative_name = (directory / name).relative_to(site).as_posix()
                yield relative_name, (regular_file(site, relative_name),)
        if "collection.yaml" in files and (directory / "media").is_dir():
            for file in (directory / "media").rglob("*"):
                if file.is_file():
                    relative_name = file.relative_to(site).as_posix()
                    yield relative_name, (regular_file(site, relative_name),)


def site_inputs(site: Path, manifest: dict, evidence: Path | None):
    for target, value in manifest["files"].items():
        relative(target)
        if target not in SITE_FILES and not target.startswith(SITE_DIRS):
            raise ValueError(f"unsupported site input destination: {target}")
        if target in FRAMEWORK_CONFIGS or target == "config/version.local.json":
            raise ValueError(f"site data cannot replace framework bootstrap or generated version: {target}")
        if isinstance(value, str):
            candidates = (regular_file(site, value),)
        elif isinstance(value, list) and value and SOURCE_PACK.fullmatch(target):
            candidates = tuple(regular_file(site, item) for item in value)
        else:
            raise ValueError(f"invalid site input mapping: {target}")
        yield target, candidates

    def external_input(item):
        source = regular_file(evidence, item["file"])
        checksum = hashlib.sha256()
        with source.open("rb") as incoming:
            for block in iter(lambda: incoming.read(1024 * 1024), b""):
                checksum.update(block)
        if checksum.hexdigest() != item["sha256"]:
            raise ValueError(f"external evidence checksum differs: {item['file']}")
        return source

    protected = manifest.get("externalEvidence", {})
    protected_files = manifest.get("externalFiles", {})
    if not isinstance(protected, dict) or not isinstance(protected_files, dict):
        raise ValueError("externalEvidence and externalFiles must be mappings")
    if (protected or protected_files) and evidence is None:
        raise ValueError("this site needs AIRI_DOCS_SITE_EVIDENCE to restore protected source evidence")
    for target, item in protected.items():
        if not SOURCE_PACK.fullmatch(target) or target not in manifest["files"]:
            raise ValueError(f"invalid external evidence destination: {target}")
        configured = manifest["files"][target]
        files = configured if isinstance(configured, list) else [configured]
        yield target, tuple(regular_file(site, name) for name in files) + (external_input(item),)
    for target, item in protected_files.items():
        if not relative(target).startswith("docs/"):
            raise ValueError(f"invalid protected doc destination: {target}")
        yield target, (external_input(item),)


def read_symbol_lock(site: Path, manifest: dict, capture=None):
    parts = manifest.get("symbolLock")
    if not parts:
        return None

    def read(file):
        path = regular_file(site, file)
        data = path.read_bytes()
        if capture is not None:
            capture[path] = data
        return json.loads(data)

    common = read(parts["projects"])
    common["collections"] = {identifier: read(file) for identifier, file in parts["collections"].items()}
    return common


def materialize_symbol_lock(site: Path, output: Path, manifest: dict, *, check_only=False):
    common = read_symbol_lock(site, manifest)
    if common is None:
        return True
    target = output / "symbols.lock.json"
    content = (json.dumps(common, ensure_ascii=False, indent=2) + "\n").encode()
    if target.is_file() and target.read_bytes() == content:
        return True
    if check_only:
        return False
    with tempfile.NamedTemporaryFile(dir=output, delete=False) as temporary:
        temporary.write(content)
        temporary.flush()
        os.replace(temporary.name, target)
    return True


def file_stamp(file: Path) -> list:
    info = file.stat()
    return [
        str(file),
        info.st_dev,
        info.st_ino,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns,
        stat.S_IMODE(info.st_mode),
    ]


def replace(target: Path, sources: tuple[Path, ...]):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temporary:
        try:
            for source in sources:
                with source.open("rb") as incoming:
                    shutil.copyfileobj(incoming, temporary, length=1024 * 1024)
            temporary.flush()
            os.chmod(temporary.name, file_stamp(sources[0])[-1])
            os.replace(temporary.name, target)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


def workspace_for(framework: Path, site: Path) -> Path:
    key = hashlib.sha256(os.fsencode(site)).hexdigest()[:24]
    return framework / ".cache" / "registered-sites" / key


def registration(framework: Path, site: Path) -> str:
    # An example can be nested in the framework repository. Only a separate
    # Git checkout contributes a document revision.
    top = Path(os.fsdecode(git(site, "rev-parse", "--show-toplevel")).strip()).resolve()
    document_state = {}
    if top == site:
        document_state = {
            "site": str(site),
            "siteHead": git(site, "rev-parse", "HEAD").decode().strip(),
            "siteDirty": bool(git(site, "status", "--porcelain", "--untracked-files=normal")),
        }
    return (
        json.dumps(
            {
                "framework": str(framework),
                "frameworkHead": git(framework, "rev-parse", "HEAD").decode().strip(),
                "frameworkDirty": bool(git(framework, "status", "--porcelain", "--untracked-files=normal")),
                **document_state,
            }
        )
        + "\n"
    )


def write_registration(content: str, output: Path, *, check_only=False):
    marker = output / ".registered-site.json"
    if marker.is_file() and marker.read_text() == content:
        return True
    if check_only:
        return False
    with tempfile.NamedTemporaryFile(dir=output, mode="w", delete=False) as temporary:
        temporary.write(content)
        temporary.flush()
        os.replace(temporary.name, marker)
    return True


def workspace_inputs(framework, site, evidence, *, original=None):
    with stable_sources(framework, site, original or workspace_for(framework, site)):
        return survey_inputs(framework, site, evidence)


def survey_inputs(framework, site, evidence):
    revision = registration(framework, site)
    manifest = read_site(site)
    files = framework_inputs(framework)
    files.update(authored_documents(site))
    files.update(site_inputs(site, manifest, evidence))
    stamps = {name: [file_stamp(source) for source in sources] for name, sources in files.items()}
    return revision, manifest, files, stamps


def sync_workspace(
    framework: Path, site: Path, output: Path, evidence: Path | None, *, check_only=False, survey=None
):
    revision, manifest, files, stamps = survey or workspace_inputs(framework, site, evidence)
    # Private authoring can advance rename history while an older shared
    # projection is still running. Install the hints only with its successor.
    pending = output / ".site-authoring-state.json"
    if check_only and pending.exists():
        return None
    receipt = output / ".site-inputs.json"
    previous = json.loads(receipt.read_text()) if receipt.exists() else {}
    old_sources = previous.get("sources", previous)
    # Uncommitted paths left by an interrupted authoring operation are local
    # projection artifacts. A fresh assembly only admits actual site inputs.
    for name, _ in projected_author_files(output):
        if name not in files and not name.startswith("docs/playground/"):
            if check_only:
                return None
            (output / name).unlink()
    old_outputs = previous.get("outputs", {})
    for target in old_sources.keys() - stamps.keys():
        if check_only:
            return None
        output.joinpath(relative(target)).unlink(missing_ok=True)
    for target, sources in files.items():
        location = output.joinpath(target)
        if (
            old_sources.get(target) != stamps[target]
            or not location.is_file()
            or location.is_symlink()
            or old_outputs.get(target) != file_stamp(location)
        ):
            if check_only:
                return None
            replace(location, sources)
    if check_only:
        if not materialize_symbol_lock(site, output, manifest, check_only=True):
            return None
        if not write_registration(revision, output, check_only=True):
            return None
        return files, stamps, old_outputs
    outputs = {name: file_stamp(output / name) for name in files}
    with tempfile.NamedTemporaryFile(dir=output, mode="w", delete=False) as temporary:
        json.dump({"sources": stamps, "outputs": outputs}, temporary)
        temporary.flush()
        os.replace(temporary.name, receipt)
    materialize_symbol_lock(site, output, manifest)
    write_registration(revision, output)
    if pending.exists():
        history = output / ".cache/site/authoring-state.json"
        history.parent.mkdir(parents=True, exist_ok=True)
        os.replace(pending, history)
    return files, stamps, outputs


def projection_lock(lock, mode, reason):
    try:
        fcntl.flock(lock, mode | fcntl.LOCK_NB)
    except BlockingIOError:
        started = time.monotonic()
        print(f"[docs] 等待登记站点{reason}，尚未进入命令执行阶段", file=sys.stderr, flush=True)
        fcntl.flock(lock, mode)
        elapsed = time.monotonic() - started
        print(f"[docs] 登记站点等待结束，耗时 {elapsed:.3f} 秒", file=sys.stderr, flush=True)


def acquire_projection(lock, framework, site, output, evidence, *, shared, isolate=False):
    if not shared:
        projection_lock(lock, fcntl.LOCK_EX, "释放独占操作所需的目录")
        return sync_workspace(framework, site, output, evidence), None
    args = framework, site, output, evidence
    projection_lock(lock, fcntl.LOCK_SH, "完成输入同步")
    survey = workspace_inputs(framework, site, evidence)
    current = sync_workspace(*args, check_only=True, survey=survey)
    if current is not None:
        return current, None
    # The upgrade mutex only orders short refreshes. Never hold it while
    # waiting on a different version's publication or maintenance operation.
    with (output / ".site-sync-lock").open("a") as upgrade:
        if isolate:
            try:
                fcntl.flock(upgrade, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                # We still own the original shared lease and can freeze the
                # surveyed version directly while another invocation refreshes.
                return None, survey
        fcntl.flock(lock, fcntl.LOCK_UN)
        if not isolate:
            projection_lock(upgrade, fcntl.LOCK_EX, "完成前一个输入切换")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            projection_lock(lock, fcntl.LOCK_SH, "完成输入同步")
            # Another command may have installed exactly our inputs.
            survey = workspace_inputs(framework, site, evidence)
            current = sync_workspace(*args, check_only=True, survey=survey)
            if current is not None or isolate:
                return current, None if current is not None else survey
        else:
            sync_workspace(*args)
            # flock conversion can lose ownership. Observe both sides again.
            projection_lock(lock, fcntl.LOCK_SH, "完成输入同步")
            survey = workspace_inputs(framework, site, evidence)
            current = sync_workspace(*args, check_only=True, survey=survey)
            if current is not None or isolate:
                return current, None if current is not None else survey
    fcntl.flock(lock, fcntl.LOCK_UN)
    projection_lock(lock, fcntl.LOCK_EX, "切换输入版本")
    return sync_workspace(*args), None


def publication_turn(framework, output, environment, stack):
    """Reserve overlapping publication destinations in arrival order.

    Snapshot before waiting. Each ticket waits on all earlier live owners,
    so cancellation of an intermediate waiter cannot let a successor pass.
    Make inherits the lease even when its launcher is interrupted.
    """
    pre = environment.get("PRE", "").strip()
    preview = pre in {"1", "true", "yes", "on"}
    both = (
        environment.get("SCOPE", "").strip() == "all"
        and not preview
        and pre not in {"0", "false", "off", "no"}
        and environment.get("WEBSITE") != "1"
    )

    def key(path):
        return hashlib.sha256(os.fsencode((output / path).resolve())).hexdigest()[:24]

    # Local destinations and output writers are separate resources. Two
    # loopback publications with different reports do not touch the bucket,
    # but a custom output may still alias another command's live generation.
    cache = json.loads((framework / "config/bootstrap.json").read_bytes())["site"]["buildCacheDir"]
    custom = environment.get("AIRI_COMPILER_OUTPUT_ROOT")
    zones = {"pre", "production"} if both else {"pre" if preview else "production"}
    targets = {
        "output" + key(custom or Path(cache) / ("publication-pre" if zone == "pre" else "publication"))
        for zone in zones
    }
    simulation = environment.get("AIRI_LOCAL_PUBLICATION_SIMULATION")
    if simulation:
        targets.add("local" + key(simulation))
    elif environment.get("DRY_RUN", "").strip() not in {"1", "true", "yes", "on"}:
        targets.update({"website"} if environment.get("WEBSITE") == "1" else zones)
    return reserve_turn(output, targets, stack)


def reserve_turn(output, targets, stack):
    directory = output / ".cache/publication-turns"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    earlier = []
    with (directory / ".order").open("a") as order:
        fcntl.flock(order, fcntl.LOCK_EX)
        for name in directory.glob("*.turn"):
            try:
                prior = stack.enter_context(name.open("rb"))
            except FileNotFoundError:
                continue
            try:
                fcntl.flock(prior, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                if targets.intersection(name.name.split(".")[0].split("-")):
                    earlier.append(prior)
                else:
                    prior.close()
            else:
                name.unlink(missing_ok=True)
                prior.close()
        ticket = stack.enter_context(
            tempfile.NamedTemporaryFile(
                dir=directory, prefix="-".join(sorted(targets)) + ".", suffix=".turn", delete=False
            )
        )
        fcntl.flock(ticket, fcntl.LOCK_EX)
    return (ticket.fileno(),), earlier


def run_projected(command, environment, descriptors, earlier):
    for prior in earlier:
        projection_lock(prior, fcntl.LOCK_SH, "同一目标的前序发布结束（本次输入已冻结）")
    return subprocess.call(command, env=environment, pass_fds=descriptors)


def run_author(
    framework,
    site,
    output,
    physical,
    command,
    environment,
    descriptors,
    projection,
    write_codes,
    *,
    expected=None,
):
    layout = (site / "site-layout.json").read_bytes()
    manifest = json.loads(layout)
    if expected is not None and manifest != expected:
        raise ValueError("冻结时站点布局发生变化，作者命令尚未执行，请在保存完成后重试")
    symbols = {}
    assembled = read_symbol_lock(site, manifest, symbols)
    if assembled is not None and assembled != json.loads((output / "symbols.lock.json").read_bytes()):
        raise ValueError("冻结时来源锁发生变化，作者命令尚未执行，请在保存完成后重试")
    history = output / ".command-authoring/authoring-state.json"
    before = file_bytes(history) if physical != output else None
    result = run_projected(command, environment, descriptors, ())
    if result in write_codes:
        write_back(framework, site, output, *projection, layout, symbols, physical=physical)
        if physical != output:
            try:
                after = file_bytes(history)
                if after and after != before:
                    write_bytes(physical / ".site-authoring-state.json", after)
            except OSError as error:
                print(f"[docs] 作者写回已提交，未能保存改名线索：{error}", file=sys.stderr, flush=True)
    return result


def serves_shared_output(output, environment):
    # A custom source directory or a profile inside the assembled site
    # still needs its complete projection. Published outputs do not.
    for name in ("DIR", "AIRI_COMPILER_OUTPUT_ROOT", "NETWORK_PROFILE"):
        if environment.get(name):
            file = Path(os.path.abspath(output / environment[name]))
            if file.is_relative_to(output) and not any(
                file.is_relative_to(output / root) for root in (".cache", "dist")
            ):
                return False
    return True


def run_preview(framework, output, environment, command):
    # A detached preview keeps its mount namespace until the last tab
    # goes idle. Freeze only the framework, never the documents, media
    # or an npm installation. The cache and dist mounts remain live.
    from command_projection import enter_view

    def inputs():
        return {name: file_stamp(file) for name, (file,) in framework_inputs(framework).items()}

    with ExitStack() as stack:
        enter_view(output, stack)
        stamps = inputs()
        for name in stamps:
            target = output / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(framework / name, target)
        if stamps != inputs():
            raise ValueError("preview framework changed during capture, retry the command")
        environment["AIRI_DOCS_PRIVATE_PROJECTION"] = "1"
        environment["AIRI_DOCS_SPACE_SENTINEL"] = "0"
        return subprocess.call(command, env=environment)


def run_isolated(
    framework, site, output, evidence, environment, command, descriptors, earlier, survey, *, writer=None
):
    # Only Make and its children should inherit the private mounts. A host
    # maintenance worker must still see the next checkout and Git boundary
    # after a publication has finished, including during a long grace period.
    child = os.fork()
    if child == 0:
        try:
            result = execute_isolated(
                framework, site, output, evidence, environment, command, descriptors, earlier, survey, writer
            )
            os._exit(result if result >= 0 else 128 - result)
        except KeyboardInterrupt:
            os._exit(130)
        except Exception as error:
            print(f"registered site: {error}", file=sys.stderr, flush=True)
            os._exit(1)
    try:
        _, status = os.waitpid(child, 0)
    except KeyboardInterrupt:
        os.waitpid(child, 0)
        raise
    # A first isolated playground can run before any shared projection exists.
    if writer or not (output / "srcs/tools/resource-maintenance-worker.mjs").is_file():
        return os.waitstatus_to_exitcode(status)
    bootstrap = json.loads((output / "config/bootstrap.json").read_bytes())
    from ensure_node import runtime_directory

    node = runtime_directory(bootstrap["nodeVersion"]) / "bin/node"
    if node.is_file():
        # Older projections have no --wake switch and may drain the queue
        # themselves. Their lifetime must never become the caller's wait.
        subprocess.Popen(
            [node, "srcs/tools/resource-maintenance-worker.mjs", "--wake"],
            cwd=output,
            env=environment,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    return os.waitstatus_to_exitcode(status)


def execute_isolated(
    framework, site, output, evidence, environment, command, descriptors, earlier, survey, writer
):
    from command_projection import bind_read_only, dependency_lease, enter_view, watch_projection

    started = time.monotonic()
    revision, manifest, files, stamps = survey
    live = environment.get("AIRI_DOCS_LIVE_PROJECTION") == "1"
    # Only the asset tree is passive throughout preparation. Documents,
    # config and generated framework sources require their own writable copy.
    receipt = output / ".site-inputs.json"
    previous = json.loads(receipt.read_bytes()) if receipt.is_file() else {}
    # Example formatting owns writable files under assets. Large locked
    # dependency bundles may still be borrowed on a matching projection.
    asset_root = "assets/symbol-dependencies" if writer else "assets"
    prefix = asset_root + "/"
    assets = {k: v for k, v in stamps.items() if k.startswith(prefix)}
    borrow = (
        not live
        and assets
        and not (output / "assets").is_symlink()
        and not (output / asset_root).is_symlink()
        and assets == {k: v for k, v in previous.get("sources", {}).items() if k.startswith(prefix)}
        and set(assets)
        == {
            file.relative_to(output).as_posix()
            for file in (output / asset_root).rglob("*")
            if file.is_symlink() or not file.is_dir()
        }
        and all(
            not (output / name).is_symlink()
            and (output / name).is_file()
            and file_stamp(output / name) == previous.get("outputs", {}).get(name)
            for name in assets
        )
    )
    with ExitStack() as stack:
        try:
            original, mount = enter_view(output, stack)
        except OSError as error:
            if not writer or error.filename != "unshare":
                raise
            # A restricted Linux host can still use the original exclusive
            # path. No command or mount has started at this point.
            fcntl.flock(descriptors[0], fcntl.LOCK_UN)
            projection, _ = acquire_projection(
                descriptors[0], framework, site, output, evidence, shared=False
            )
            return run_author(
                framework, site, output, output, command, environment, descriptors, projection, writer
            )
        # Carry over rename hints, never pending authoring transactions.
        # Each private projection owns its writable Markdown and journals.
        authoring = output / ".command-authoring"
        authoring.mkdir()
        for name in ("authoring-state.json", "authoring-mirrors-v2.json"):
            try:
                pending = original / ".site-authoring-state.json"
                previous = (
                    pending
                    if name == "authoring-state.json" and pending.is_file()
                    else output / ".cache/site" / name
                )
                shutil.copyfile(previous, authoring / name)
            except FileNotFoundError:
                pass
        if borrow:
            (output / asset_root).parent.mkdir(exist_ok=True)
            bind_read_only(mount, original / asset_root, output / asset_root)
        for name, sources in files.items():
            if borrow and name in assets:
                continue
            target = output / name
            if len(sources) == 1:
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(sources[0], target)
            else:
                replace(target, sources)

        def symbol_stamps(layout):
            return {name: file_stamp(file) for name, file in lock_parts(site, layout).items()}

        symbols = symbol_stamps(manifest) if live else None
        materialize_symbol_lock(site, output, manifest)
        # A commit can move HEAD and clear the dirty bit without changing a
        # single projected file. In that case confirm a second complete survey
        # under the new registration before sealing it. Never carry changed
        # files into this command or repeat Make, uploads or author actions.
        candidate = revision
        while True:
            current, layout, _, final = workspace_inputs(framework, site, evidence, original=original)
            if layout != manifest:
                raise ValueError("冻结时站点布局发生变化，命令尚未执行，请在保存完成后重试")
            if final != stamps:
                changed = next(
                    name
                    for name in sorted(final.keys() | stamps.keys())
                    if final.get(name) != stamps.get(name)
                )
                raise ValueError(f"冻结时输入发生变化（{changed}），命令尚未执行，请在保存完成后重试")
            if not materialize_symbol_lock(site, output, manifest, check_only=True):
                raise ValueError("冻结时来源锁发生变化，命令尚未执行，请在保存完成后重试")
            if current == candidate:
                break
            if candidate != revision:
                raise ValueError("冻结期间 Git 版本连续变化，命令尚未执行，请在提交完成后重试")
            candidate = current
        if candidate != revision:
            print(
                "[docs] Git 登记已更新，两次复核的输入与冻结副本一致，继续执行", file=sys.stderr, flush=True
            )
        write_registration(candidate, output)
        if "format" in command[3:]:
            # The native formatter needs the frozen path set, not a second
            # ls-files against a checkout that may have moved since capture.
            receipt.write_text(json.dumps({"sources": stamps}))
        lease = dependency_lease(original, output, stack, mount, live=live)
        dependencies = (
            "只读复用" if lease else "独立副本" if (output / "srcs/node_modules").is_dir() else "待准备"
        )
        print(
            f"[docs] 已隔离并发版本，依赖{dependencies}，耗时 {time.monotonic() - started:.3f} 秒",
            file=sys.stderr,
            flush=True,
        )
        # A resident coordinator would retain its old mount table. Launch
        # this invocation's coordinator directly, including its publisher.
        environment["AIRI_COMPILER_DAEMON"] = "0"
        environment["AIRI_DOCS_PRIVATE_PROJECTION"] = "1"
        environment["AIRI_DOCS_SPACE_SENTINEL"] = "0"
        environment.setdefault(
            "AIRI_COMPILER_DIAGNOSTIC_DIR", str(output / ".cache/site/diagnostics/compiler")
        )
        if lease:
            descriptors += (lease.fileno(),)
        if live:
            # The private view now owns every mutable input. Only a short
            # refresh needs to exclude registered authoring write-back.
            fcntl.flock(descriptors[0], fcntl.LOCK_UN)
            descriptors = descriptors[1:]

            def directories(inputs, layout):
                watched = {framework, site}
                for sources in inputs.values():
                    watched.update(file.parent for file in sources)
                watched.update(file.parent for file in lock_parts(site, layout).values())
                for base in (framework, site):
                    for directory in tuple(watched):
                        if directory.is_relative_to(base):
                            while directory != base:
                                watched.add(directory)
                                directory = directory.parent
                return watched

            def refresh():
                nonlocal stamps, symbols
                with (original / ".site-lock").open("a") as lock, ExitStack() as refresh_stack:
                    projection_lock(lock, fcntl.LOCK_SH, "完成输入同步")
                    refresh_stack.enter_context(stable_sources(framework, site, original))
                    head, layout, inputs, observed = survey_inputs(framework, site, evidence)
                    for name, sources in inputs.items():
                        if observed[name] != stamps.get(name):
                            replace(output / name, sources)
                    for name in stamps.keys() - observed.keys():
                        (output / name).unlink(missing_ok=True)
                    # Playground generation appends its own source bindings.
                    # Refresh the assembled lock only when an upstream part changes.
                    next_symbols = symbol_stamps(layout)
                    if symbols != next_symbols:
                        materialize_symbol_lock(site, output, layout)
                        symbols = next_symbols
                    write_registration(head, output)
                    stamps = observed
                    return directories(inputs, layout)

            watch_projection(directories(files, manifest), refresh)
        if writer:
            # Stay in the private namespace until the command's diff has
            # been read. Only the resulting transaction reaches the checkout.
            outputs = {name: file_stamp(output / name) for name in files}
            return run_author(
                framework,
                site,
                output,
                original,
                command,
                environment,
                descriptors,
                (files, stamps, outputs),
                writer,
                expected=manifest,
            )
        for prior in earlier:
            projection_lock(prior, fcntl.LOCK_SH, "同一目标的前序发布结束（本次输入已冻结）")
        for fd in descriptors:
            os.set_inheritable(fd, True)
        os.execvpe(command[0], command, environment)


def projected_author_files(root: Path):
    yield from authored_documents(root)
    for pattern in ("config/source-locks/**/*.yaml", "config/source-objects/*.jsonl"):
        for file in root.glob(pattern):
            yield file.relative_to(root).as_posix(), (file,)


def file_bytes(file: Path):
    if file.is_file() and not file.is_symlink():
        return file.read_bytes()
    if file.exists() or file.is_symlink():
        raise ValueError(f"invalid authoring output: {file}")
    return None


def write_bytes(file: Path, data: bytes | None, mode=None):
    if data is None:
        file.unlink(missing_ok=True)
        return
    file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as temporary:
        try:
            temporary.write(data)
            temporary.flush()
            if mode is not None:
                os.chmod(temporary.name, mode)
            elif file.is_file():
                os.chmod(temporary.name, stat.S_IMODE(file.stat().st_mode))
            os.replace(temporary.name, file)
        finally:
            Path(temporary.name).unlink(missing_ok=True)


def lock_parts(site: Path, manifest: dict):
    sections = manifest.get("symbolLock")
    return (
        {name: site / relative(file) for name, file in sections["collections"].items()}
        | {"": site / relative(sections["projects"])}
        if sections
        else {}
    )


def source_owner(site: Path, lock: Path) -> Path:
    owner = lock.parent.as_posix().removeprefix("retired-locks/")
    directory = Path("docs") / owner
    return (
        directory / "evidence"
        if (site / directory / "collection.yaml").is_file()
        else Path("shared/evidence")
    )


def appended_source_rows(output: Path, files, stamps, outputs):
    rows = {}
    for pack in sorted((output / "config/source-objects").glob("*.jsonl")):
        name = pack.relative_to(output).as_posix()
        if not SOURCE_PACK.fullmatch(name) or file_stamp(pack) == outputs.get(name):
            continue
        with pack.open("rb") as projected:
            # Packs are immutable apart from appends. Previously projected rows
            # include protected evidence and must never be copied back to Git.
            for source, before in zip(files.get(name, ()), stamps.get(name, ()), strict=True):
                if file_stamp(source) != before:
                    raise ValueError(f"concurrent source pack edit: {source}")
                with source.open("rb") as original:
                    for block in iter(lambda: original.read(1024 * 1024), b""):
                        if projected.read(len(block)) != block:
                            raise ValueError(f"source object pack was rewritten: {pack}")
            for line in projected:
                if not line.strip():
                    continue
                key, _ = json.loads(line)
                if not re.fullmatch(r"[a-f0-9]{64}", key) or key[:2] != pack.stem:
                    raise ValueError(f"invalid appended source object in {pack}")
                rows[key.encode()] = line
    return rows


def source_pack_updates(site, output, manifest, source_locks, files, stamps, outputs):
    if not source_locks:
        return {}
    rows = appended_source_rows(output, files, stamps, outputs)
    by_owner = defaultdict(set)
    for name, text in source_locks.items():
        owner = source_owner(site, Path(name).relative_to("config/source-locks"))
        pending = SOURCE_LOCK_REFERENCE.findall(text)
        while pending:
            key = pending.pop()
            if key in rows and key not in by_owner[owner]:
                by_owner[owner].add(key)
                pending.extend(SOURCE_OBJECT_CHILD.findall(rows[key]))

    changes = {}
    for owner, keys in by_owner.items():
        additions = defaultdict(list)
        for key in sorted(keys):
            additions[key[:2].decode() + ".jsonl"].append(rows[key])
        for pack, lines in additions.items():
            name = (owner / "source-objects" / pack).as_posix()
            before = file_bytes(site / name)
            changes[site / name] = (before, (before or b"") + b"\n" + b"".join(lines))
            logical = f"config/source-objects/{pack}"
            parts = manifest["files"].get(logical, [])
            if isinstance(parts, str):
                parts = [parts]
            if name not in parts:
                manifest["files"][logical] = sorted([*parts, name])
    return changes


def content_id(data):
    return None if data is None else hashlib.sha256(data).hexdigest()


def undo_write_back(framework, site, journal, entries):
    for entry in reversed(entries):
        root = site if entry["site"] else framework
        file = root / relative(entry["path"])
        if file.parent.resolve() != file.parent:
            raise ValueError(f"redirected authoring destination: {file}")
        if content_id(file_bytes(file)) != entry["after"]:
            continue  # Unwritten or edited again by the author.
        saved = entry["before"]
        before = None if saved is None else base64.b64decode(saved, validate=True)
        write_bytes(file, before, entry["mode"])
    journal.unlink()


@contextmanager
def stable_sources(framework, site, output, *, writing=False):
    # Frozen readers can outlive many edits. Only source capture and the
    # journaled switch need to exclude each other. An interrupted switch
    # leaves the journal beside the physical lock, outside any private view.
    journal = output / ".site-writeback.json"
    with (output / ".site-recovery-lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if writing else fcntl.LOCK_SH)
        if not writing and journal.exists():
            fcntl.flock(lock, fcntl.LOCK_EX)
        if journal.exists():
            entries = json.loads(file_bytes(journal))
            undo_write_back(framework, site, journal, entries)
            print("[docs] 已回滚上次中断的作者写回，保留后续编辑", file=sys.stderr, flush=True)
        yield


def commit_write_back(framework, site, output, changes):
    if not changes:
        return
    # Install new documents and evidence before switching references. Remove
    # old names last, so rollback also restores them before removing new ones.
    files = sorted(changes, key=lambda f: 2 if changes[f][1] is None else int(changes[f][0] is not None))
    entries = []
    for file in files:
        before, after = changes[file]
        root = site if file.is_relative_to(site) else framework
        # Never journal a pre-existing destination as an undoable creation.
        if file_bytes(file) != before:
            raise ValueError(f"concurrent edit to {file}. 已保留并发编辑，未提交作者写回。")
        entries.append(
            {
                "site": root == site,
                "path": relative(file.relative_to(root).as_posix()),
                "before": None if before is None else base64.b64encode(before).decode("ascii"),
                "mode": None if before is None else stat.S_IMODE(file.stat().st_mode),
                "after": content_id(after),
            }
        )
    journal = output / ".site-writeback.json"
    write_bytes(journal, json.dumps(entries, ensure_ascii=False).encode())
    written = 0
    try:
        for file in files:
            before, after = changes[file]
            if file_bytes(file) != before:
                raise ValueError(f"concurrent edit to {file}. 已保留并发编辑，未提交作者写回。")
            write_bytes(file, after)
            written += 1
        journal.unlink()
    except (OSError, ValueError):
        undo_write_back(framework, site, journal, entries[:written])
        raise


def write_back(
    framework: Path,
    site: Path,
    output: Path,
    files,
    stamps,
    outputs,
    original_manifest,
    symbol_inputs,
    *,
    physical,
):
    manifest = json.loads(original_manifest)
    changes = {}
    source_locks = {}

    def record(target, before, after):
        if before != after:
            changes[target] = (before, after)

    for name, sources in files.items():
        target = output / name
        if target.is_file() and not target.is_symlink() and file_stamp(target) == outputs[name]:
            continue
        if SOURCE_PACK.fullmatch(name):
            continue
        result = file_bytes(target)
        if (
            len(sources) != 1
            or name.startswith("config/source-objects/")
            or name in manifest.get("externalFiles", {})
        ):
            raise ValueError(f"authoring changed a combined evidence input: {target}")
        source = sources[0]
        if not source.is_relative_to(site) and not source.is_relative_to(framework):
            raise ValueError(f"authoring changed protected local evidence: {target}")
        before = file_bytes(source)
        if before is None or file_stamp(source) != stamps[name][0]:
            raise ValueError(f"concurrent edit to {source}. 已保留并发编辑，未提交作者写回。")
        if before == result:
            continue
        record(source, before, result)
        if result is None and source.is_relative_to(site):
            manifest["files"].pop(name, None)
        if result is not None and name.startswith("config/source-locks/"):
            source_locks[name] = result

    new_docs = {name: target[0] for name, target in authored_documents(output) if name not in files}
    new_locks = (output / "config/source-locks").rglob("*.yaml")
    for lock in new_locks:
        name = lock.relative_to(output).as_posix()
        if name in files:
            continue
        relative_lock = lock.relative_to(output / "config/source-locks")
        destination = source_owner(site, relative_lock) / "source-locks" / relative_lock.name
        if relative_lock.parts[0] == "retired-locks":
            destination = destination.parent / "retired-locks" / destination.name
        manifest["files"][name] = destination.as_posix()
        source_locks[name] = lock.read_bytes()
        record(site / destination, None, source_locks[name])
    for name, target in new_docs.items():
        if name.startswith("docs/playground/"):
            continue
        record(site / relative(name), None, target.read_bytes())

    if symbol_inputs:
        lock = json.loads((output / "symbols.lock.json").read_bytes())
        collections = lock.pop("collections")
        parts = lock_parts(site, manifest)
        for name, value in (collections | {"": lock}).items():
            if name not in parts:
                relative_part = f"docs/{relative(name)}/evidence/symbols.lock.json"
                parts[name] = site / relative_part
                manifest["symbolLock"]["collections"][name] = relative_part
            before = symbol_inputs.get(parts[name])
            if before is None or json.loads(before) != value:
                after = (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()
                record(parts[name], before, after)
        for name in parts.keys() - collections.keys() - {""}:
            record(parts[name], symbol_inputs[parts[name]], None)
            del manifest["symbolLock"]["collections"][name]

    source_pack_changes = source_pack_updates(site, output, manifest, source_locks, files, stamps, outputs)
    if manifest != json.loads(original_manifest):
        updated = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode()
        record(site / "site-layout.json", original_manifest, updated)

    if source_pack_changes or changes:
        with stable_sources(framework, site, physical, writing=True):
            if file_bytes(site / "site-layout.json") != original_manifest:
                raise ValueError("站点布局在执行期间发生变化，未提交作者写回。")
            commit_write_back(framework, site, physical, source_pack_changes | changes)


def local_setting(framework: Path, key: str) -> str:
    result = subprocess.run(
        ["git", "-C", str(framework), "config", "--local", "--get", key],
        stdout=subprocess.PIPE,
        check=False,
        text=True,
    )
    return result.stdout.strip()


def registered_site(framework: Path) -> Path:
    selected = os.environ.get("SITE") or local_setting(framework, "airi.site")
    if not selected:
        raise ValueError("run make site ACTION=register SITE=/path/to/site or set SITE")
    return (framework / selected).resolve(strict=True)


RUNTIME_OPTIONS = {
    "evidence": "AIRI_DOCS_SITE_EVIDENCE",
    "indexInstallation": "AIRI_DOCS_INDEX_INSTALLATION",
    "privateGoProxy": "AIRI_DOCS_PRIVATE_GO_PROXY",
    "goPrivate": "GOPRIVATE",
    "goNoSumDb": "GONOSUMDB",
    "credentialsFile": "AIRI_DOCS_S3_CREDENTIALS_FILE",
    "blogMirrorDirectory": "AIRI_DOCS_BLOG_LOCAL_MIRROR",
}


def runtime_environment(profile: Path) -> dict[str, str]:
    config = json.loads(profile.read_text())
    if not isinstance(config, dict) or config.keys() - RUNTIME_OPTIONS.keys():
        raise ValueError("invalid registered site runtime profile")
    environment = {}
    for name, value in config.items():
        if not isinstance(value, str) or not value:
            raise ValueError(f"invalid runtime option {name}")
        if name in {"evidence", "indexInstallation", "credentialsFile", "blogMirrorDirectory"}:
            value = str((profile.parent / value).resolve(strict=True))
        environment[RUNTIME_OPTIONS[name]] = value
    return environment


def expose_output(framework: Path, output: Path):
    target = output / "dist"
    alias = framework / "dist"
    if alias.is_symlink():
        previous = alias.resolve()
        if previous == target:
            return
        registered = framework / ".cache" / "registered-sites"
        if (
            previous.parent.parent != registered
            or previous.name != "dist"
            or not re.fullmatch(r"[a-f0-9]{24}", previous.parent.name)
        ):
            return
    elif alias.exists():
        return
    cache = framework / ".cache"
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="dist-link-", dir=cache) as temporary:
        link = Path(temporary) / "dist"
        link.symlink_to(os.path.relpath(target, framework), target_is_directory=True)
        os.replace(link, alias)


def command_environment(framework, site):
    registered = local_setting(framework, "airi.site")
    profile = local_setting(framework, "airi.siteRuntime")
    environment = runtime_environment(Path(profile)) if profile and registered == str(site) else {}
    environment.update(os.environ)
    protected = environment.get("AIRI_DOCS_SITE_EVIDENCE")
    evidence = Path(protected).resolve(strict=True) if protected else None
    environment["AIRI_DOCS_ASSEMBLED_SITE"] = "1"
    environment["AIRI_DOCS_CALLER_ROOT"] = str(framework)
    environment["AIRI_DOCS_SITE_ROOT"] = str(site)
    environment.pop("AIRI_DOCS_LIVE_PROJECTION", None)
    return environment, evidence


def run_reader(framework: Path, site: Path, command: list[str]) -> int:
    """Lease the compiler's input view for native tools run outside Make.

    Keep the caller's cwd and stdin. A reader can use its own project ledger
    while resolving source bindings and invoking Make in AIRI_DOCS_RUNTIME.
    """
    environment, evidence = command_environment(framework, site)
    output = workspace_for(framework, site)
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    environment["AIRI_DOCS_RUNTIME"] = str(output)
    with (output / ".site-lock").open("a") as lock:
        projection, survey = acquire_projection(
            lock, framework, site, output, evidence, shared=True, isolate=sys.platform == "linux"
        )
        descriptors = (lock.fileno(),)
        if projection is None:
            return run_isolated(
                framework, site, output, evidence, environment, command, descriptors, (), survey
            )
        return run_projected(command, environment, descriptors, ())


def main():
    framework = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["register", "status", "path", "sync", "make"])
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.action == "register":
        if len(args.arguments) not in (1, 2) or not args.arguments[0]:
            parser.error("register requires a site checkout path and optionally a runtime profile")
        site = Path(args.arguments[0]).resolve(strict=True)
        read_site(site)
        profile = Path(args.arguments[1]).resolve(strict=True) if len(args.arguments) == 2 else None
        if profile:
            runtime_environment(profile)
        previous = local_setting(framework, "airi.site")
        git(framework, "config", "--local", "airi.site", str(site))
        if profile:
            git(framework, "config", "--local", "airi.siteRuntime", str(profile))
        elif previous != str(site) and local_setting(framework, "airi.siteRuntime"):
            git(framework, "config", "--local", "--unset-all", "airi.siteRuntime")
        expose_output(framework, workspace_for(framework, site))
        return 0

    if args.action == "status":
        selected = local_setting(framework, "airi.site")
        if not selected:
            print("尚未登记站点。make build SCOPE=all 可构建框架附带的示例。")
            return 0
        selected = Path(selected).resolve(strict=True)
        print(f"站点 {selected}")
        output = workspace_for(framework, selected) / "dist"
        alias = framework / "dist"
        print(f"构建产物 {alias if alias.is_symlink() and alias.resolve() == output else output}")
        return 0

    site = registered_site(framework)
    if site == framework:
        raise ValueError("site checkout must be separate from the framework")
    output = workspace_for(framework, site)
    if args.action == "path":
        print(output)
        return 0

    environment, evidence = command_environment(framework, site)
    if (framework / ".s3env").is_file():
        environment.setdefault("AIRI_DOCS_S3_CREDENTIALS_FILE", str(framework / ".s3env"))
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    make_command = environment.get("AIRI_DOCS_MAKE") or "make"
    command = [make_command, "-C", str(output), *args.arguments]
    private_views = sys.platform == "linux" and args.action == "make"
    if private_views and args.arguments == ["preview"] and serves_shared_output(output, environment):
        try:
            return run_preview(framework, output, environment, command)
        except PermissionError as error:
            if error.filename != "unshare":
                raise
            # Restricted hosts can still serve the ordinary shared projection.
            private_views = False
    with (output / ".site-lock").open("a") as lock, ExitStack() as stack:
        action = os.environ.get("ACTION", "").strip()
        check_only = (
            args.arguments == ["author"]
            and action in ("", "maintain", "rename")
            and environment.get("DRY_RUN", "").strip() in {"1", "yes", "true", "on"}
        ) or (
            args.arguments == ["format"]
            and environment.get("CHECK", "").strip() in {"1", "yes", "true", "on"}
        )
        writeback = not check_only and (
            ("author" in args.arguments and action != "playground")
            or "format" in args.arguments
            or (
                "sources" in args.arguments and action in {"import", "maintain", "resolve", "repair-comments"}
            )
            or ("examples" in args.arguments and action in {"format", "snapshot"})
        )
        write_codes = (0, 1) if "sources" in args.arguments and action == "repair-comments" else (0,)
        private_author = private_views and writeback and len(args.arguments) == 1
        if private_author:
            # Each writer must start with the previous writer's committed
            # documents. Readers never enter this queue.
            author_lock = stack.enter_context((output / ".site-author-lock").open("a"))
            projection_lock(author_lock, fcntl.LOCK_EX, "完成前一条作者命令")
        playground = (
            private_views
            and args.arguments == ["author"]
            and action == "playground"
            and environment.get("GENERATE", "").strip() not in {"1", "true", "yes", "on"}
        )
        live = private_views and (
            (args.arguments == ["build"] and action == "dev")
            or (playground and environment.get("WATCH", "").strip() in {"1", "true", "yes", "on"})
        )
        if live:
            environment["AIRI_DOCS_LIVE_PROJECTION"] = "1"
        # Preview leases and the coordinator socket live on the shared
        # mounts. Only the service itself needs to drain its own active work.
        service_control = (args.arguments == ["build"] and action in ("status", "stop")) or (
            args.arguments == ["preview"] and action in (None, "", "start", "status", "touch", "stop")
        )
        observation = args.arguments == ["space"] and (
            action in ("find", "history")
            or (action in (None, "", "status") and "1" not in environment.get("APPLY", "").split())
            or (action == "output" and environment.get("OUTPUT_GC_ARGS", "").strip() in ("", "--full"))
        )
        # Blog composes its own project from the external author directory.
        # It never writes back a registered Docs input. Draft and public
        # previews have distinct roots. Author operations move posts between
        # both roots and therefore participate in both queues.
        blog_action = None
        if args.arguments == ["blog"]:
            blog_action = action or "build"
        elif len(args.arguments) == 1 and args.arguments[0].startswith("blog-"):
            blog_action = args.arguments[0].removeprefix("blog-")
        blog_writer = blog_action in ("new", "ready", "withdraw", "archive")
        blog = private_views and (blog_writer or blog_action in ("build", "preview", "publish", "republish"))
        shared = args.action == "make" and (
            service_control
            or observation
            or blog
            or check_only
            or args.arguments in (["inspect"], ["verify"])
            or (args.arguments == ["projects"] and action in ("", "versions", "verify"))
            or (args.arguments == ["resources"] and action in ("", "status", "scope"))
            or (args.arguments == ["symbols"] and action in ("", "check"))
            or (args.arguments == ["build"] and action in (None, "", "run"))
            or (args.arguments == ["examples"] and action in (None, "", "check"))
            or (
                args.arguments == ["sources"]
                and action in ("", "status", "scan", "verify", "reconcile", "next", "plan-transition")
            )
            # These have their own cache gates and never write back site
            # inputs. Keep unrelated cleanup and migrations exclusive.
            or (
                args.arguments == ["space"]
                and (
                    action == "disk"
                    or (
                        action == "cache"
                        and (
                            environment.get("PROOFS") in {"pack", "legacy"}
                            or environment.get("SYMBOLS") == "1"
                            or environment.get("COMPILER_ONLY") == "1"
                        )
                    )
                )
            )
            or (
                args.arguments == ["publish"]
                and action in (None, "", "deploy")
                and not environment.get("SEMANTIC_BATCH")
                and not environment.get("DOCUMENT_OUTPUT")
            )
        )
        isolate = shared and (observation or args.arguments != ["space"]) and private_views
        if blog:
            drafts = blog_action in ("build", "preview") and environment.get("DRAFTS", "").strip() in {
                "1",
                "true",
                "yes",
                "on",
            }
            targets = (
                {"blogpreview", "blogpublic"} if blog_writer else {"blogpreview" if drafts else "blogpublic"}
            )
            tickets, earlier = reserve_turn(output, targets, stack)
        elif isolate and args.arguments == ["publish"]:
            tickets, earlier = publication_turn(framework, output, environment, stack)
        else:
            tickets, earlier = (), []
        if playground or live or private_author:
            # Even identical framework inputs can generate different source
            # trees for different sizes or map modes. Only compiled variants
            # belong in shared storage. Generate-only leaves editable files.
            projection_lock(lock, fcntl.LOCK_SH, "完成输入同步")
            projection, survey = None, workspace_inputs(framework, site, evidence)
        else:
            projection, survey = acquire_projection(
                lock,
                framework,
                site,
                output,
                evidence,
                shared=shared,
                isolate=isolate,
            )
        if args.action == "sync":
            print(output)
            return 0
        descriptors = (lock.fileno(), *tickets)
        if private_author:
            descriptors += (author_lock.fileno(),)
        if projection is None:
            result = run_isolated(
                framework,
                site,
                output,
                evidence,
                environment,
                command,
                descriptors,
                earlier,
                survey,
                writer=write_codes if private_author else None,
            )
        elif writeback:
            result = run_author(
                framework, site, output, output, command, environment, descriptors, projection, write_codes
            )
        else:
            result = run_projected(command, environment, descriptors, earlier)
        if result == 0:
            if "build" in args.arguments and (output / "dist").is_dir():
                current = local_setting(framework, "airi.site")
                if current == str(site) or (not current and site == framework / "examples/minimal-site"):
                    expose_output(framework, output)
        return result


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"registered site: {error}")
