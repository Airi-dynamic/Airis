"""Export only original LLVM 17 sources needed by the existing clangd recipe.

This may run where the original upstream archive is available. It reads no
build directory, object, executable, index or cache receipt. Output is a stable
gzip/tar stream of unchanged upstream files; extraction/build happen locally.
"""

import copy
import gzip
import hashlib
import pathlib
import sys
import tarfile

UPSTREAM_SHA256 = "7a118101891964893a34796aa00489c5c8fb3bb15a1427d51bc5017842675648"
PREFIX = "llvm-project-888437e1b60011b8a375dd30928ec925b448da57"
PROJECTS = {"llvm", "clang", "clang-tools-extra", "cmake", "third-party"}
UNUSED = {"test", "tests", "unittests", "docs", "examples", "benchmarks"}


def selected(parts):
    if not parts or parts[0] not in PROJECTS:
        return False
    # Their parent CMake files enter these small target declarations even when
    # examples/benchmarks are excluded from the default build.
    required = parts[:2] == ("clang", "examples") or parts[:3] == (
        "clang-tools-extra",
        "pseudo",
        "benchmarks",
    )
    if not required and any(p in UNUSED for p in parts):
        return False
    # Clang's common target parser generates architecture tables even when only
    # the X86 code generator is built. Retain every TableGen description.
    if (
        len(parts) > 4
        and parts[:3] == ("llvm", "lib", "Target")
        and parts[3] != "X86"
        and not parts[-1].endswith(".td")
    ):
        return False
    return True


def export(archive, output):
    with open(archive, "rb") as original:
        h = hashlib.sha256()
        for chunk in iter(lambda: original.read(1024 * 1024), b""):
            h.update(chunk)
        if h.hexdigest() != UPSTREAM_SHA256:
            raise ValueError("original upstream source archive differs")
    count = size = 0
    with tarfile.open(archive, "r|gz") as source:
        with gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as packed:
            with tarfile.open(fileobj=packed, mode="w|", format=tarfile.PAX_FORMAT) as target:
                for member in source:
                    parts = pathlib.PurePosixPath(member.name).parts
                    if not parts or parts[0] != PREFIX or ".." in parts:
                        raise ValueError("unexpected upstream source path")
                    if not member.isfile() or not selected(parts[1:]):
                        continue
                    row = copy.copy(member)
                    row.name = "/".join(parts[1:])
                    row.uid = row.gid = 0
                    row.uname = row.gname = ""
                    row.pax_headers = {}
                    target.addfile(row, source.extractfile(member))
                    count += 1
                    size += row.size
    print("original source files=%d bytes=%d" % (count, size), file=sys.stderr)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive")
    parser.add_argument("--output", type=pathlib.Path, help="write the filtered archive to this file")
    parser.add_argument(
        "--lexical", action="store_true", help="export the pinned libclang 17.0.6 original source recipe"
    )
    args = parser.parse_args()
    if args.lexical:
        UPSTREAM_SHA256 = "1b0dd2e445ebe7406f4982cb39de02f8c07f19e6ef2182e49164d9e6421dc9ec"
        PREFIX = "llvm-project-6009708b4367171ccdbf4b5905cb6a803753fe18"
        PROJECTS = {"llvm", "clang", "cmake", "third-party"}
    if args.output:
        with args.output.open("wb") as output:
            export(args.archive, output)
    else:
        export(args.archive, sys.stdout.buffer)
