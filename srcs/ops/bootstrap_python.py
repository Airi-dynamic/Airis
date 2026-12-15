"""Use the same pinned CPython archive as the native collectors before Node exists."""

import fcntl
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from network_relay import urlopen


def prepare(root):
    recipe = json.loads((root / "config/python-runtime.json").read_bytes())
    arch = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "x64"}.get(platform.machine())
    host = f"{platform.system().lower()}-{arch}"
    if host not in recipe["targets"]:
        raise RuntimeError(f"没有 {host} 的便携 Python 配方，请安装 Python 3.10 或更新版本")
    target, expected = recipe["targets"][host]
    version, release = recipe["version"], recipe["release"]
    name = f"cpython-{version}+{release}-{target}-install_only_stripped.tar.gz"
    url = f"https://github.com/astral-sh/python-build-standalone/releases/download/{release}/{name}"
    identity = hashlib.sha256(json.dumps([url, expected, 1], separators=(",", ":")).encode()).hexdigest()
    runtime = Path.home() / ".local/share/airi-docs/bootstrap/python" / identity
    if (runtime / "bin/python3").is_file():
        return runtime / "bin"
    # Host scripts may generate .pyc files. Keep their interpreter outside the
    # read-only runtime inventories used by the native collectors.
    runtime.parent.mkdir(parents=True, exist_ok=True)
    with (runtime.parent / (identity + ".bootstrap.lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (runtime / "bin/python3").is_file():
            return runtime / "bin"
        with tempfile.TemporaryDirectory(prefix=identity + ".install-", dir=runtime.parent) as folder:
            stage = Path(folder)
            archive = root / ".cache/native-sources" / name
            if not archive.is_file():
                print(f"==> 准备便携 Python {version}...", file=sys.stderr, flush=True)
                archive = stage / name
                with urlopen(url, timeout=60) as response, archive.open("wb") as output:
                    shutil.copyfileobj(response, output)
            with archive.open("rb") as stream:
                digest = hashlib.sha256()
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
            if digest.hexdigest() != expected:
                raise RuntimeError(f"便携 Python 下载校验失败：{name}")
            extracted = stage / "runtime"
            extracted.mkdir()
            subprocess.run(["tar", "-xzf", archive, "--strip-components=1", "-C", extracted], check=True)
            subprocess.run(
                [
                    extracted / "bin/python3",
                    "-B",
                    "-c",
                    "import sys; assert sys.version.split()[0] == sys.argv[1]",
                    version,
                ],
                check=True,
            )
            if runtime.exists():
                shutil.rmtree(runtime)
            os.rename(extracted, runtime)
    return runtime / "bin"


if __name__ == "__main__":
    try:
        print(prepare(Path(__file__).resolve().parents[2]))
    except Exception as error:
        raise SystemExit(f"Python 环境准备失败：{error}") from error
