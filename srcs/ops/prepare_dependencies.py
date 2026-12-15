"""Install locked site dependencies on demand before loading the compiler."""

import argparse
import fcntl
import hashlib
import json
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path

from ensure_node import ensure_node, runtime_directory
from git_worktree import primary_checkout
from task_progress import Task, ensure_progress

INSTALL_SCRIPTS = (
    "preinstall",
    "install",
    "postinstall",
    "prepublish",
    "preprepare",
    "prepare",
    "postprepare",
)


def read_receipt(file):
    try:
        return json.loads(file.read_bytes())
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def reuse_installation(root, cache, modules, installed_state):
    primary = primary_checkout(root)
    if primary and copy_installation(primary, cache, modules, installed_state):
        return True
    # A private command may be running a newer framework than the long-lived
    # site's projection. Other registrations of this framework can already
    # have that exact install. Copy under a short lease so the command doesn't
    # hold up dependency changes in a second site.
    if not os.environ.get("AIRI_DOCS_ASSEMBLED_SITE") or root.parent.name != "registered-sites":
        return False
    for sibling in root.parent.iterdir():
        if sibling == root or sibling.is_symlink() or not (sibling / ".site-inputs.json").is_file():
            continue
        if copy_installation(sibling, cache, modules, installed_state):
            return True
    return False


def copy_installation(primary, cache, modules, installed_state):
    state = primary / cache / "dependencies"
    donor = primary / "srcs/node_modules"
    try:
        with (state / "install.lock").open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            witness = installed_state(donor)
            if witness is None or witness != read_receipt(state / "installed.json"):
                return False
            with tempfile.TemporaryDirectory(prefix=".node-modules-", dir=modules.parent) as staging:
                candidate = Path(staging) / "node_modules"
                with Task("复用锁定的站点依赖", unit="文件", object=str(donor)) as progress:
                    copied = 0

                    def copy_module(source, target):
                        nonlocal copied
                        result = shutil.copy2(source, target)
                        copied += 1
                        if copied % 256 == 0:
                            progress.update(completed=copied, object=str(source))
                        return result

                    shutil.copytree(donor, candidate, symlinks=True, copy_function=copy_module)
                    progress.update(completed=copied)
                if installed_state(candidate) != witness or installed_state(donor) != witness:
                    return False
                candidate.rename(modules)
    except (OSError, shutil.Error):
        return False
    return True


def migrate_cache_dependencies(root, cache, modules):
    link = root / cache / "node_modules"
    legacy = os.path.relpath(root / "site/node_modules", link.parent)
    if not link.is_symlink() or os.readlink(link) != legacy:
        return
    with tempfile.TemporaryDirectory(prefix=".node-modules-", dir=link.parent) as staging:
        replacement = Path(staging) / "node_modules"
        replacement.symlink_to(os.path.relpath(modules, link.parent), target_is_directory=True)
        replacement.replace(link)


def installation_witness(site, node_version):
    # npm's hidden lock records its installed tree. Include its stat so a
    # manual npm install cannot leave our preparation receipt looking current.
    package = json.loads((site / "package.json").read_bytes())
    inputs = hashlib.sha256()
    # Commands for building or linting the site do not change the npm
    # tree. Root lifecycle scripts still belong to the install identity.
    install_package = {key: value for key, value in package.items() if key not in {"description", "scripts"}}
    install_package["scripts"] = {
        key: package["scripts"][key] for key in INSTALL_SCRIPTS if key in package.get("scripts", {})
    }
    inputs.update(json.dumps(install_package, sort_keys=True, separators=(",", ":")).encode())
    for name in ("package-lock.json", ".npmrc", "binding.gyp"):
        file = site / name
        inputs.update(name.encode() + b"\0" + (file.read_bytes() if file.exists() else b""))
    inputs.update(json.dumps([node_version, platform.system(), platform.machine()]).encode())
    identity = inputs.hexdigest()
    patch = hashlib.sha256((site / "scripts/markdown/patch-vfile-location.mjs").read_bytes()).hexdigest()

    def installed_state(modules):
        installed_lock = modules / ".package-lock.json"
        if modules.is_symlink() or not installed_lock.is_file():
            return None
        for name in package.get("dependencies", {}) | package.get("devDependencies", {}):
            if not (modules / name / "package.json").is_file():
                return None
        stat = installed_lock.stat()
        return {"inputs": identity, "lockSize": stat.st_size, "lockMtime": stat.st_mtime_ns, "patch": patch}

    return installed_state


def prepare(root, *, force=False):
    bootstrap = json.loads((root / "config/bootstrap.json").read_bytes())
    required = bootstrap["nodeVersion"]
    directory = runtime_directory(required)
    node, node_version = ensure_node(required, directory, managed=True)
    env = {**os.environ, "PATH": str(Path(node).parent) + os.pathsep + os.environ.get("PATH", "")}
    # Use the locked Sharp/libvips packages instead of compiling against an
    # unrelated system libvips merely because pkg-config can discover it.
    env.setdefault("SHARP_IGNORE_GLOBAL_LIBVIPS", "1")
    npm = shutil.which("npm", path=env["PATH"])
    if not npm:
        raise RuntimeError("Node.js 环境缺少 npm")
    site = root / "srcs"
    cache = bootstrap["site"]["buildCacheDir"]
    state = root / cache / "dependencies"
    state.mkdir(parents=True, exist_ok=True)
    with (state / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        modules = site / "node_modules"
        receipt = state / "installed.json"
        installed_state = installation_witness(site, node_version)
        previous = read_receipt(receipt)
        current = installed_state(modules)
        if not force and current is not None and current == previous:
            migrate_cache_dependencies(root, cache, modules)
            return
        fcntl.flock(lock, fcntl.LOCK_UN)
        fcntl.flock(lock, fcntl.LOCK_EX)
        current = installed_state(modules)
        previous = read_receipt(receipt)
        if not force and current is not None and current == previous:
            migrate_cache_dependencies(root, cache, modules)
            return
        receipt.unlink(missing_ok=True)
        # A frozen build needs checkout-local dependency bytes. Unlink the view
        # only; npm must never prune another checkout's installation through it.
        if modules.is_symlink():
            modules.unlink()
        # Older receipts predate the patch identity. Finish their preparation
        # under the install lock before exposing a read-only tree to borrowers.
        legacy = current and {k: v for k, v in current.items() if k != "patch"} == previous
        if not force and not modules.exists() and reuse_installation(root, cache, modules, installed_state):
            print("==> 已复用同一框架中与当前输入一致的站点依赖。", flush=True)
        elif force or not legacy:
            print("==> 按 package-lock.json 准备站点依赖...", flush=True)
            with Task(
                "安装站点依赖",
                capability="opaque",
                reason="npm ci 不提供统一的结构化完成量",
                object=str(site),
            ):
                # The renderer acquires a shared browser under its own lock.
                subprocess.run(
                    [npm, "ci", "--include=dev", "--include=optional"],
                    cwd=site,
                    env={**env, "PUPPETEER_SKIP_DOWNLOAD": "1"},
                    check=True,
                )
        subprocess.run(
            [node, site / "scripts/markdown/patch-vfile-location.mjs"], cwd=site, env=env, check=True
        )
        current = installed_state(modules)
        if current is None:
            raise RuntimeError("未准备完整的站点依赖")
        temporary = receipt.with_suffix(".tmp")
        temporary.write_text(json.dumps(current) + "\n")
        temporary.replace(receipt)
        migrate_cache_dependencies(root, cache, modules)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--force", action="store_true", help="reinstall even when the lock is unchanged")
    options = parser.parse_args()
    prepare(options.root.resolve(), force=options.force)


if __name__ == "__main__":
    ensure_progress("准备站点依赖")
    try:
        main()
    except Exception as error:
        raise SystemExit(f"站点依赖准备失败：{error}") from error
