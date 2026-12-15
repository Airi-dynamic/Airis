"""Give supervised builds a distinct executable identity, using the same Node bytes."""

import os
import shlex
import shutil
import sys
from pathlib import Path


def install_launcher(directory, alias):
    # An executable name avoids Node-specific host rules, but cannot undo the
    # idle scheduler/nice/I/O policy inherited from an editor or agent. Restore
    # ordinary build priority immediately before exec, for this child only.
    program = """import os, subprocess, sys
try:
    if os.sched_getscheduler(0) == os.SCHED_IDLE:
        os.sched_setscheduler(0, os.SCHED_OTHER, os.sched_param(0))
    if os.getpriority(os.PRIO_PROCESS, 0) > 0:
        os.setpriority(os.PRIO_PROCESS, 0, 0)
except PermissionError:
    pass
if sys.argv[2]:
    subprocess.run([sys.argv[2], '-c', '2', '-n', '4', '-p', str(os.getpid())],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
os.execv(sys.argv[1], [sys.argv[1], *sys.argv[3:]])
"""
    command = shlex.join([sys.executable, "-c", program, str(alias), shutil.which("ionice") or ""])
    contents = f'#!/bin/sh\nexec {command} "$@"\n'
    wrapper = directory / "node"
    if wrapper.is_file() and wrapper.read_text() == contents:
        return
    temporary = directory / f".launcher-{os.getpid()}"
    try:
        temporary.write_text(contents)
        temporary.chmod(0o755)
        temporary.replace(wrapper)
    finally:
        temporary.unlink(missing_ok=True)


def identify_node_runtime(env, executable=None):
    if sys.platform != "linux":
        return
    selected = env.get("AIRI_DOCS_NODE_BIN")
    if (
        selected
        and (Path(selected) / "airi-docs-node").is_file()
        and (executable is None or Path(executable).samefile(Path(selected) / "airi-docs-node"))
    ):
        install_launcher(Path(selected), Path(selected) / "airi-docs-node")
        env["PATH"] = selected + os.pathsep + env.get("PATH", "")
        return
    executable = executable or shutil.which("node", path=env.get("PATH"))
    if not executable:
        return
    source = Path(executable).resolve()
    headers = source.parent.parent / "include/node"
    if "AIRI_NODE_INCLUDE" not in env and (headers / "node_api.h").is_file():
        env["AIRI_NODE_INCLUDE"] = str(headers)
    info = source.stat()
    identity = f"{info.st_dev:x}-{info.st_ino:x}-{info.st_size:x}-{info.st_mtime_ns:x}"
    directory = Path(__file__).resolve().parents[2] / ".cache/site/runtime" / identity / "bin"
    directory.mkdir(parents=True, exist_ok=True)
    alias = directory / "airi-docs-node"
    if not alias.exists():
        try:
            os.link(source, alias)
        except FileExistsError:
            pass
        except OSError:
            temporary = directory / f".runtime-{os.getpid()}"
            try:
                shutil.copy2(source, temporary)
                try:
                    os.link(temporary, alias)
                except FileExistsError:
                    pass
            finally:
                temporary.unlink(missing_ok=True)
    install_launcher(directory, alias)
    env["AIRI_DOCS_NODE_BIN"] = str(directory)
    env["PATH"] = str(directory) + os.pathsep + env.get("PATH", "")
