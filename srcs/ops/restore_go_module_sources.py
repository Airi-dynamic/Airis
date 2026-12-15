"""Restore declared Go modules into a real Go cache, preserving their frozen h1 inventories."""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import hashlib
import json
import os
import subprocess
from pathlib import Path

from host_config import internal_host
from network_relay import git_environment, urlopen
from task_progress import Task, ensure_progress


def checksum(files: dict[str, str], prefix: str) -> str:
    rows = "".join(f"{value}  {prefix}/{name}\n" for name, value in sorted(files.items()))
    return "h1:" + base64.b64encode(hashlib.sha256(rows.encode()).digest()).decode()


def inventory(directory: Path) -> dict[str, str]:
    files = {}
    for file in directory.rglob("*"):
        if file.is_file():
            digest = hashlib.sha256()
            with file.open("rb") as stream:
                for chunk in iter(lambda: stream.read(256 * 1024), b""):
                    digest.update(chunk)
            files[file.relative_to(directory).as_posix()] = digest.hexdigest()
    return files


def escape(value: str) -> str:
    return "".join("!" + char.lower() if char.isupper() else char for char in value)


def restore(row: dict, expected: dict[str, str] | None, go: str, cache: str, cwd: Path) -> None:
    module = row["module"] + "@" + row["version"]
    private = internal_host(row["module"].partition("/")[0])
    private_proxy = os.environ.get("AIRI_DOCS_PRIVATE_GO_PROXY")
    proxy = os.environ.get("GOPROXY")
    if not proxy and private and private_proxy:
        # Go owns its cache format. The existing HTTP relay only transports
        # declared originals into a temporary file proxy when needed.
        proxy_root = cwd / "proxy"
        relative = escape(row["module"]) + "/@v/" + escape(row["version"])
        cached = Path(cache) / "cache/download" / relative
        if not all(
            cached.with_name(cached.name + suffix).is_file()
            for suffix in (".mod", ".info", ".zip", ".ziphash")
        ):
            for suffix in (".mod", ".info", ".zip"):
                file = proxy_root / (relative + suffix)
                file.parent.mkdir(parents=True, exist_ok=True)
                with (
                    urlopen(private_proxy.rstrip("/") + "/" + relative + suffix) as source,
                    file.open("wb") as output,
                ):
                    while chunk := source.read(256 * 1024):
                        output.write(chunk)
        proxy = proxy_root.as_uri()
    environment = git_environment(
        {
            **os.environ,
            "GOROOT": str(Path(go).parent.parent),
            "GOMODCACHE": cache,
            "GOENV": "off",
            "GOWORK": "off",
            "GOFLAGS": "",
            "GOTOOLCHAIN": "local",
            "GOPROXY": proxy or "https://goproxy.cn|https://proxy.golang.org|direct",
            "GOSUMDB": "sum.golang.org",
            "GONOSUMDB": os.environ.get("GONOSUMDB", ""),
            "GONOPROXY": "",
        }
    )
    process = subprocess.run(
        [go, "mod", "download", "-json", module],
        cwd=cwd,
        env=environment,
        text=True,
        capture_output=True,
    )
    if process.returncode:
        raise RuntimeError(f"Go source acquisition failed for {module}: {process.stdout} {process.stderr}")
    result = json.loads(process.stdout)
    if result.get("Sum") != row["sum"] or (row.get("goModSum") and result.get("GoModSum") != row["goModSum"]):
        raise ValueError(f"module differs from its frozen checksums: {module}")
    if Path(result["Dir"]).resolve() != Path(row["target"]).resolve():
        raise ValueError(f"Go returned an unexpected module source directory: {module}")
    actual = inventory(Path(result["Dir"]))
    if (expected is not None and actual != expected) or checksum(actual, module) != row["sum"]:
        raise ValueError(f"module source differs from its frozen h1/inventory: {module}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("request", type=Path)
    args = parser.parse_args()
    request = json.loads(args.request.read_text())
    selected = {item["root"] for item in request["modules"]}
    roots = json.loads(Path(request["manifest"]).read_text())["roots"] if selected else []
    inventories = {
        row["root"]: {file["path"]: file["sha256"] for file in row["files"]}
        for row in roots
        if row["root"] in selected
    }
    unique = {}
    for row in request["modules"]:
        expected = inventories[row["root"]]
        if checksum(expected, row["module"] + "@" + row["version"]) != row["sum"]:
            raise ValueError("frozen module inventory differs from its declared h1: " + row["root"])
        previous = unique.get(row["target"])
        if previous and inventories[previous["root"]] != expected:
            raise ValueError("frozen module roots disagree about the same source: " + row["module"])
        unique[row["target"]] = row
    jobs = [(row, inventories[row["root"]], request["cache"]) for row in unique.values()]
    # Diagnostics need selected transitive modules even when their files never
    # enter source delivery. Authenticate their contents against the pinned h1.
    jobs.extend((row, None, row["cache"]) for row in request.get("diagnostics", []))
    with Task("恢复冻结 Go 模块源码", total=len(jobs), unit="模块") as progress:
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            pending = {
                pool.submit(restore, row, expected, request["go"], cache, args.request.parent): row
                for row, expected, cache in jobs
            }
            for completed, future in enumerate(concurrent.futures.as_completed(pending), 1):
                future.result()
                row = pending[future]
                progress.update(completed=completed, object=row["module"] + "@" + row["version"])


if __name__ == "__main__":
    ensure_progress("恢复 Go 阅读源码")
    main()
