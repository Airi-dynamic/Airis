"""Repository command supervisor with the configured Node and network environment."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

from network_relay import git_environment
from node_runtime import identify_node_runtime
from task_runtime import supervise


def execution_environment(node_executable=None):
    env = git_environment(os.environ.copy())
    # Make prepends its installed Node directory. Select the supervised runtime
    # here too so recursive commands and process.execPath children keep it.
    identify_node_runtime(env, node_executable)
    # Identify this build before Node starts loading modules. Host task rules
    # may classify generic `node` as background CPU/I/O work; Chrome inherits
    # that policy. Preserve an explicitly selected title, including in children.
    node_options = env.get("NODE_OPTIONS", "")
    if "--title" not in node_options:
        env["NODE_OPTIONS"] = (node_options + " --title=airi-docs").strip()
    if "UV_THREADPOOL_SIZE" in env:
        return env
    bridge = Path(__file__).resolve().parents[2] / "srcs/scripts/config/hardware-environment.mjs"
    node = shutil.which("node", path=env.get("PATH"))
    if node and bridge.is_file():
        try:
            import json

            result = subprocess.run(
                [node, str(bridge)], env=env, capture_output=True, text=True, check=True, timeout=10
            )
            env.update(json.loads(result.stdout))
            return env
        except (subprocess.SubprocessError, OSError, ValueError):
            pass
    available = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
    env["UV_THREADPOOL_SIZE"] = str(max(1, min(1024, available * 2)))
    return env


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    node_executable = None
    if argv[:1] == ["--node-runtime"] and len(argv) >= 3:
        node_executable = argv[1]
        del argv[:2]
    env = execution_environment(node_executable)
    if node_executable and sys.platform == "linux" and "--" in argv:
        command_at = argv.index("--") + 1
        if command_at < len(argv) and argv[command_at] == node_executable:
            # process.execPath is absolute: PATH alone cannot route it through
            # the selected runtime's priority-restoring launcher.
            argv[command_at] = str(Path(env["AIRI_DOCS_NODE_BIN"]) / "node")
    return supervise(argv, environment=lambda: env)


if __name__ == "__main__":
    raise SystemExit(main())
