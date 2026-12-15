#!/usr/bin/env python3
"""Clean only the configured, compiler-owned output directories.

The project source cache intentionally survives ordinary ``make space ACTION=clean``.  A
purge requires an explicit switch and the cache path must still match the
compiler-owned location; a malformed config can never turn into ``rm -rf /``.
"""

from __future__ import annotations

import argparse
import shutil
from pathlib import Path

from task_progress import Task


def owned_path(root: Path, value: object, expected: str) -> Path:
    if not isinstance(value, str) or value != expected:
        raise ValueError(f"refusing to clean unexpected path {value!r}; expected {expected!r}")
    # Refuse a symlink at any level, including the leaf. rmtree does not
    # follow a leaf symlink, but resolving each ancestor makes the invariant
    # independent of platform and future removal implementations.
    current = root
    for part in Path(expected).parts:
        current = current / part
        if current.is_symlink():
            raise ValueError(f"refusing to clean through symlink: {current}")
    return current


def clean(root: Path, site: dict, *, purge_cache: bool) -> list[Path]:
    if not isinstance(site, dict) or not isinstance(site.get("cacheDir"), dict):
        raise ValueError("site and site.cacheDir must be configured objects")
    targets = [
        owned_path(root, site.get("distRoot"), "dist"),
        owned_path(root, site["cacheDir"].get("prod"), "srcs/node_modules/.astro"),
        owned_path(root, site["cacheDir"].get("dev"), "srcs/node_modules/.astro-dev"),
    ]
    cache = owned_path(root, site.get("buildCacheDir"), ".cache/site")
    if purge_cache:
        targets.append(cache)
    # Validate every target before removing the first one. An invalid later
    # cache entry must not leave an otherwise rejected clean partly applied.
    existing = []
    for target in targets:
        if target.exists():
            if not target.is_dir():
                raise ValueError(f"refusing to clean non-directory: {target}")
            existing.append(target)
    with Task("清理已验证输出目录", total=len(existing), unit="目录", object=str(root)) as progress:
        completed = 0
        for target in existing:
            with progress.phase(
                "删除已验证目录",
                object=str(target),
                action="删除已验证目录",
                capability="opaque",
                reason="shutil.rmtree 不提供结构化内部删除计数",
            ):
                shutil.rmtree(target)
            completed += 1
            progress.update(completed=completed, object=str(target))
    return targets


def main() -> None:
    import config

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--all", action="store_true", required=True, help="显式清理整个本地产物目录")
    parser.add_argument("--purge-cache", choices=("", "1"), default="")
    args = parser.parse_args()
    targets = clean(config.project_root(), config.load_config()["site"], purge_cache=args.purge_cache == "1")
    for target in targets:
        print(f"cleaned owned output: {target}")
    if not args.purge_cache:
        print("preserved .cache/site (use PURGE_CACHE=1 for an explicit purge)")


if __name__ == "__main__":
    main()
