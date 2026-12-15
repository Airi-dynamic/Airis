"""Resolve the primary checkout from a linked Git worktree."""

from __future__ import annotations

import subprocess
from pathlib import Path


def primary_checkout(root: Path) -> Path | None:
    if not (root / ".git").is_file():
        return None
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--git-common-dir"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=2,
            check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    common = (root / result.stdout.strip()).resolve()
    if common.name == ".git" and common.is_dir() and common.parent != root:
        return common.parent
    return None
