"""Validate Node or restore the configured portable Linux/macOS runtime."""

import argparse
import fcntl
import os
import platform
import shutil
import subprocess
import tempfile
from pathlib import Path

from network_relay import urlopen
from task_progress import Task, ensure_progress


def version(executable):
    result = subprocess.run(
        [str(executable), "-p", "process.versions.node"], check=True, capture_output=True, text=True
    )
    return tuple(int(part) for part in result.stdout.strip().split("."))


def runtime_directory(required):
    """Reuse a matching legacy installation without ever upgrading it in place."""
    base = Path.home() / ".local"
    exact = base / f"node-v{required}"
    legacy = base / f"node-v{required.split('.')[0]}"
    if (
        not exact.exists()
        and (legacy / "lib/node_modules/npm/bin/npm-cli.js").is_file()
        and (legacy / "bin/npm").is_file()
    ):
        try:
            if version(legacy / "bin/node") == tuple(map(int, required.split("."))):
                return legacy
        except (OSError, ValueError, subprocess.CalledProcessError):
            pass
    return exact


def ensure_node(required_version, directory, *, managed=False):
    directory.parent.mkdir(parents=True, exist_ok=True)
    with (directory.parent / f".{directory.name}.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return prepare_node(required_version, directory, managed=managed)


def prepare_node(required_version, directory, *, managed=False):
    required = tuple(int(part) for part in required_version.split("."))
    candidates = (directory / "bin/node",) if managed else (shutil.which("node"), directory / "bin/node")
    for executable in candidates:
        if not executable:
            continue
        try:
            # The dependency installer needs npm on the selected Node's PATH.
            # A standalone Node must not hide an available portable pair.
            npm_path = str(Path(executable).parent)
            if not managed:
                npm_path += os.pathsep + os.environ.get("PATH", "")
            complete = shutil.which("npm", path=npm_path) and (
                not managed or (directory / "lib/node_modules/npm/bin/npm-cli.js").is_file()
            )
            if complete:
                detected = version(executable)
                if detected == required or (not managed and detected >= required):
                    return str(executable), detected
        except (OSError, ValueError, subprocess.CalledProcessError):
            pass
    system = {"Linux": "linux", "Darwin": "darwin"}.get(platform.system())
    architecture = {"x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    if system is None or architecture is None:
        raise RuntimeError(f"没有当前平台的便携版 Node.js 配方：{platform.system()} {platform.machine()}")
    suffix = "tar.gz" if system == "darwin" else "tar.xz"
    url = (
        f"https://npmmirror.com/mirrors/node/v{required_version}/"
        f"node-v{required_version}-{system}-{architecture}.{suffix}"
    )
    print(f"==> 下载便携版 Node.js v{required_version}...", flush=True)
    # Download, extract and verify before replacing an existing runtime.
    with tempfile.TemporaryDirectory(prefix="docs-node-", dir=directory.parent) as temporary:
        temporary = Path(temporary)
        archive = temporary / ("node." + suffix)
        with urlopen(url, timeout=60) as response, archive.open("wb") as output:
            length = response.headers.get("Content-Length")
            with Task("下载 Node.js", total=int(length) if length else None, unit="字节") as progress:
                received = 0
                while True:
                    chunk = response.read(256 * 1024)
                    if not chunk:
                        break
                    output.write(chunk)
                    received += len(chunk)
                    progress.update(
                        completed=received, bytes=received, totalBytes=int(length) if length else None
                    )
        extracted = temporary / "runtime"
        extracted.mkdir()
        subprocess.run(
            [
                "tar",
                "-xzf" if suffix == "tar.gz" else "-xJf",
                str(archive),
                "--strip-components=1",
                "-C",
                str(extracted),
            ],
            check=True,
        )
        detected = version(extracted / "bin/node")
        if detected != required:
            raise RuntimeError("下载的 Node.js 版本与配置不符")
        # Publish a complete runtime. In-place copies also overwrite any
        # hard-linked supervisor executable belonging to an older command.
        if not directory.exists():
            extracted.rename(directory)
        else:
            # An explicitly supplied directory may contain other tools.
            # Repair only package-owned files and preserve unrelated paths.
            for source in extracted.rglob("*"):
                target = directory / source.relative_to(extracted)
                if source.is_symlink() or source.is_file():
                    target.parent.mkdir(parents=True, exist_ok=True)
                    source.replace(target)
    return str(directory / "bin/node"), detected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--required", required=True)
    parser.add_argument("--directory", type=Path)
    parser.add_argument(
        "--managed", action="store_true", help="restore the complete runtime in the requested directory"
    )
    args = parser.parse_args()
    directory = args.directory or runtime_directory(args.required)
    ensure_node(args.required, directory, managed=args.managed)
    if not args.directory:
        print(directory)


if __name__ == "__main__":
    ensure_progress("准备 Node.js")
    try:
        main()
    except Exception as error:
        raise SystemExit(f"Node.js 环境准备失败：{error}") from error
