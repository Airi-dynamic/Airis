"""Run a conflicting registered command at its usual absolute paths on Linux.

Only the caller and its children see the mount table. Keep the host uid, pid
namespace and cache paths: output leases, input pins, native workers and disk
accounting must still identify each other across versions.
"""

from __future__ import annotations

import ctypes
import fcntl
import json
import os
import select
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

CLONE_NEWUSER = 0x10000000
CLONE_NEWNS = 0x20000
MS_PRIVATE = 1 << 18
MS_BIND = 4096
MS_REC = 16384
MS_REMOUNT = 32
MS_RDONLY = 1
MS_RELATIME = 1 << 21


def private_mounts():
    libc = ctypes.CDLL(None, use_errno=True)

    def check(result, name):
        if result:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(name))

    def mount(source, target, flags):
        check(
            libc.mount(os.fsencode(source) if source else None, os.fsencode(target), None, flags, None),
            target,
        )

    uid, gid = os.getuid(), os.getgid()
    check(libc.unshare(CLONE_NEWUSER | CLONE_NEWNS), "unshare")
    Path("/proc/self/setgroups").write_text("deny")
    Path("/proc/self/uid_map").write_text(f"{uid} {uid} 1\n")
    Path("/proc/self/gid_map").write_text(f"{gid} {gid} 1\n")
    mount(None, "/", MS_REC | MS_PRIVATE)
    return mount, libc, check


def dependency_lease(original, view, stack, mount, *, live=False):
    """Borrow only an already prepared install, with its original file stamps."""
    from ensure_node import runtime_directory, version
    from prepare_dependencies import installation_witness, read_receipt

    bootstrap = json.loads((view / "config/bootstrap.json").read_bytes())
    cache = bootstrap["site"]["buildCacheDir"]
    if not cache.startswith(".cache/") or ".." in Path(cache).parts:
        raise ValueError("invalid registered build cache")
    state = view / cache / "dependencies"
    state.mkdir(parents=True, exist_ok=True)
    private = view / ".dependencies"
    private.mkdir()
    modules = original / "srcs/node_modules"
    node = runtime_directory(bootstrap["nodeVersion"]) / "bin/node"
    if not node.is_file():
        mount(private, state, MS_BIND)
        return None
    lock = stack.enter_context((state / "install.lock").open("a"))
    try:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        mount(private, state, MS_BIND)
        return None
    witness = installation_witness(view / "srcs", version(node))(modules)
    if not witness or witness != read_receipt(state / "installed.json"):
        lock.close()
        mount(private, state, MS_BIND)
        return None
    (private / "installed.json").write_text(json.dumps(witness))
    mount(private, state, MS_BIND)
    if live:
        # A development server can stay open for days. Never pin a shared
        # npm installation for the lifetime of that process.
        shutil.copytree(modules, view / "srcs/node_modules", symlinks=True)
        lock.close()
        return None
    bind_read_only(mount, modules, view / "srcs/node_modules")
    return lock


def bind_read_only(mount, source, target):
    if source.is_dir():
        target.mkdir()
    mount(source, target, MS_BIND)
    # A nested mount namespace must preserve inherited restrictions, even
    # when the new view is stricter about writes. ST_RELATIME and MS_RELATIME
    # use different bits in Linux statvfs and mount.
    flags = os.statvfs(target).f_flag
    keep = flags & (os.ST_NOSUID | os.ST_NODEV | os.ST_NOEXEC | os.ST_NOATIME | os.ST_NODIRATIME)
    if flags & os.ST_RELATIME:
        keep |= MS_RELATIME
    mount(None, target, MS_REMOUNT | MS_BIND | MS_RDONLY | keep)


def ssh_includes():
    # After unshare only the caller's uid is mapped. OpenSSH refuses a
    # system Include owned by the overflow uid. Inspect the owner and mode
    # on the host, before losing that distinction. Never promote a user file
    # or a group/world-writable include to a trusted configuration.
    includes = {}
    for candidate in Path("/etc/ssh/ssh_config.d").glob("*.conf"):
        try:
            file = candidate.resolve(strict=True)
            with file.open("rb") as stream:
                info = os.fstat(stream.fileno())
                if info.st_uid == 0 and stat.S_ISREG(info.st_mode) and not info.st_mode & 0o022:
                    includes[file] = stream.read()
        except OSError:
            continue  # Leave missing or unreadable includes to OpenSSH.
    return includes


def enter_view(root, stack):
    # A mount namespace, unlike a temporary directory, outlives a killed
    # wrapper when the compiler, preview or maintenance worker is still using
    # it. The last process to exit also reclaims private npm installations.
    includes = ssh_includes()
    mount, libc, check = private_mounts()
    fd = os.open(root, os.O_DIRECTORY | os.O_RDONLY)
    stack.callback(os.close, fd)
    original = Path(f"/proc/self/fd/{fd}")
    check(libc.mount(b"tmpfs", os.fsencode(root), b"tmpfs", os.ST_NOSUID | os.ST_NODEV, b"mode=0700"), root)
    for index, (target, contents) in enumerate(includes.items()):
        # Preserve the original Include paths, order, bytes, host policies
        # and default ssh invocation in the command's private mount table.
        copy = root / f".ssh-include-{index}"
        copy.write_bytes(contents)
        copy.chmod(0o400)
        bind_read_only(mount, copy, target)
        copy.unlink()
    for name in (".cache", "dist", "PROJECTS"):
        live = original / name
        live.mkdir(exist_ok=True)
        if live.is_symlink():
            raise ValueError(f"redirected shared directory: {live}")
        (root / name).mkdir()
        mount(live, root / name, MS_BIND)
    return original, mount


def watch_projection(directories, refresh):
    """Follow saves into a private dev mount for exactly the lifetime of Make."""
    libc = ctypes.CDLL(None, use_errno=True)
    events = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if events < 0:
        raise OSError(ctypes.get_errno(), "inotify_init1")

    # CLOSE_WRITE, MOVED_FROM/TO, CREATE, DELETE, DELETE_SELF, MOVE_SELF.
    # Watching directories also catches atomic editor saves and new files.
    def subscribe(paths):
        for path in paths:
            if libc.inotify_add_watch(events, os.fsencode(path), 0xFC8) < 0 and path.is_dir():
                raise OSError(ctypes.get_errno(), "inotify_add_watch", path)

    subscribe(directories)
    parent = os.pidfd_open(os.getpid())
    if os.fork():
        os.close(events)
        os.close(parent)
        return
    try:
        # Reconcile after subscribing, including edits during initial copying.
        while True:
            try:
                subscribe(refresh())
            except (OSError, ValueError, subprocess.CalledProcessError) as error:
                print(f"[docs] 暂未同步开发输入：{error}", file=sys.stderr, flush=True)
            ready, _, _ = select.select([events, parent], [], [], 30)
            if parent in ready:
                break
            if events in ready:
                time.sleep(0.05)
                try:
                    while os.read(events, 65536):
                        pass
                except BlockingIOError:
                    pass
    except KeyboardInterrupt:
        pass
    finally:
        os._exit(0)
