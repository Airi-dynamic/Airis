"""Extract selected original header directories from a pinned Debian SDK package."""

import argparse
import io
import shutil
import tarfile
from pathlib import Path, PurePosixPath


def unpack(archive: Path, output: Path, directories: list[str]) -> None:
    with archive.open("rb") as package:
        if package.read(8) != b"!<arch>\n":
            raise ValueError("SDK package is not a Debian ar archive")
        while header := package.read(60):
            name = header[:16].decode().strip().rstrip("/")
            size = int(header[48:58])
            if name.startswith("data.tar."):
                with tarfile.open(fileobj=io.BytesIO(package.read(size))) as source:
                    for entry in source:
                        relative = PurePosixPath(entry.name).as_posix().removeprefix("./")
                        if not any(relative.startswith(directory + "/") for directory in directories):
                            continue
                        if ".." in PurePosixPath(relative).parts or relative.startswith("/"):
                            raise ValueError("SDK archive has an invalid header path")
                        if entry.isdir():
                            continue
                        if not entry.isfile():
                            raise ValueError("SDK header inventory contains a non-file: " + relative)
                        target = output / relative
                        target.parent.mkdir(parents=True, exist_ok=True)
                        with source.extractfile(entry) as content, target.open("wb") as destination:
                            shutil.copyfileobj(content, destination)
                return
            package.seek(size + size % 2, 1)
    raise ValueError("SDK package has no data archive")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("directories", nargs="+")
    args = parser.parse_args()
    unpack(args.archive, args.output, args.directories)
