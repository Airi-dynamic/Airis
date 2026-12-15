"""Restore the immutable Maven artifacts and exact Java source inventories a provider declares."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import tarfile
import uuid
import zipfile
from pathlib import Path

from network_relay import urlopen
from task_progress import Task, ensure_progress


def sha(file: Path) -> str | None:
    try:
        with file.open("rb") as stream:
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(256 * 1024), b""):
                digest.update(chunk)
            return digest.hexdigest()
    except FileNotFoundError:
        return None


def acquire(url: str, target: Path, expected: str) -> None:
    if sha(target) == expected:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    staging = target.with_name(target.name + ".download-" + uuid.uuid4().hex)
    try:
        with urlopen(url, timeout=60) as source, staging.open("wb") as output:
            while chunk := source.read(256 * 1024):
                output.write(chunk)
        if sha(staging) != expected:
            raise ValueError(f"Java artifact differs from the frozen inventory: {url}")
        staging.replace(target)
    finally:
        staging.unlink(missing_ok=True)


def extract_inventory(archive: Path, inventory: dict, output: Path) -> None:
    with zipfile.ZipFile(archive) as source:
        for entry in inventory["files"]:
            name = entry["path"]
            target = output / name
            if sha(target) == entry["sha256"]:
                continue
            content = source.read(name)
            if hashlib.sha256(content).hexdigest() != entry["sha256"]:
                raise ValueError(f"Java source differs from the frozen inventory: {archive}!{name}")
            target.parent.mkdir(parents=True, exist_ok=True)
            temporary = target.with_name(target.name + ".restore-" + uuid.uuid4().hex)
            try:
                temporary.write_bytes(content)
                temporary.replace(target)
            finally:
                temporary.unlink(missing_ok=True)


def restore(manifest: dict, jdk_archive: Path, output: Path) -> dict:
    roots = {row["root"]: row for row in manifest["roots"]}
    replacements = []
    maven = manifest.get("mavenSourcePreparation")
    if maven:
        old_runtime = str(Path(maven["repository"]).parent)
        inventory = roots[old_runtime]
        runtime = output / "runtime"
        artifacts = [row for row in inventory["files"] if row["path"].endswith((".jar", ".pom"))]
        central = maven["sourceAcquisition"].rstrip("/") + "/"
        with Task("恢复冻结 Maven 依赖", total=len(artifacts), unit="文件") as progress:
            with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 1)) as pool:
                pending = {
                    pool.submit(
                        acquire,
                        central + row["path"].removeprefix("repository/"),
                        runtime / row["path"],
                        row["sha256"],
                    ): row["path"]
                    for row in artifacts
                }
                for completed, future in enumerate(concurrent.futures.as_completed(pending), 1):
                    future.result()
                    progress.update(completed=completed, object=pending[future])
        directories: dict[Path, list[str]] = {}
        for row in artifacts:
            file = runtime / row["path"]
            directories.setdefault(file.parent, []).append(file.name)
        for directory, names in directories.items():
            (directory / "_remote.repositories").write_text(
                "# Frozen artifacts restored by docs\n"
                + "".join(f"{name}>central=\n" for name in sorted(names)),
                encoding="utf-8",
            )
        replacements.append({"from": old_runtime, "to": str(runtime)})
        for artifact in maven["artifacts"]:
            suffix = "/sources/" + artifact["prefix"]
            old = next((name for name in roots if name.endswith(suffix)), None)
            if old is None:
                continue
            target = output / "sources/maven" / artifact["prefix"]
            source = runtime / "repository" / artifact["source"]
            if sha(source) != artifact["sourceSha256"]:
                acquire(artifact["sourceUrl"], source, artifact["sourceSha256"])
            extract_inventory(source, roots[old], target)
            replacements.append({"from": old, "to": str(target)})
    extraction = manifest.get("sourceExtraction")
    if extraction:
        source_zip = output / "jdk-src.zip"
        if sha(source_zip) != extraction["from"]["sha256"]:
            output.mkdir(parents=True, exist_ok=True)
            with tarfile.open(jdk_archive) as archive:
                entry = next(row for row in archive if row.name.endswith("/lib/src.zip"))
                with archive.extractfile(entry) as source, source_zip.open("wb") as target:
                    while chunk := source.read(256 * 1024):
                        target.write(chunk)
            if sha(source_zip) != extraction["from"]["sha256"]:
                raise ValueError("JDK source archive differs from the declared source extraction")
        target = output / "sources/jdk"
        extract_inventory(source_zip, roots[extraction["root"]], target)
        replacements.append({"from": extraction["root"], "to": str(target)})
    return {"replacements": replacements}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, type=Path)
    parser.add_argument("--jdk-archive", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    result = restore(manifest, args.jdk_archive, output)
    (output / "restored.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    ensure_progress("恢复 Java 阅读依赖")
    main()
