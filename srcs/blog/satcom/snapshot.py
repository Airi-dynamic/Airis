"""Prepare an optional site-owned orbit catalog.

python snapshot.py catalog.tle 2026-11-28T16:57:32Z source-url > orbits.json
"""

import json
import sys
from pathlib import Path


def snapshot(path, epoch, source):
    lines = Path(path).read_text().splitlines()
    records = [
        [name.strip(), a, b]
        for name, a, b in zip(lines[::3], lines[1::3], lines[2::3], strict=True)
        if name.strip().startswith("STARLINK-") and a.startswith("1 ") and b.startswith("2 ")
    ]
    count = min(768, len(records))
    return dict(
        epoch=epoch, source=source, refreshUrl="", records=[records[i * len(records) // count] for i in range(count)]
    )


if __name__ == "__main__":
    print(json.dumps(snapshot(*sys.argv[1:]), separators=(",", ":")))
