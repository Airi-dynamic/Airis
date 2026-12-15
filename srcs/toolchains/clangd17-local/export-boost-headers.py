"""Export unchanged original Boost headers, never a host installation.

The full upstream source archive is verified where it is accessible. Only
source headers and their license cross the migration boundary.
"""

import copy
import gzip
import hashlib
import json
import pathlib
import sys
import tarfile

UPSTREAM_SHA256 = "83bfc1507731a0906e387fc28b7ef5417d591429e51e788417fe9ff025e116b1"
PREFIX = "boost_1_74_0"


def export(archive, output):
    with open(archive, "rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
        if digest.hexdigest() != UPSTREAM_SHA256:
            raise ValueError("original Boost source archive differs")
    count = size = 0
    with tarfile.open(archive, "r|bz2") as source:
        with gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w|", format=tarfile.PAX_FORMAT) as target:
                for member in source:
                    parts = pathlib.PurePosixPath(member.name).parts
                    if not parts or parts[0] != PREFIX or ".." in parts:
                        raise ValueError("unsafe Boost archive member")
                    selected = len(parts) > 1 and (parts[1] == "boost" or parts[1] == "LICENSE_1_0.txt")
                    if not selected:
                        continue
                    if member.issym() or member.islnk():
                        raise ValueError("redirected Boost source header")
                    if not member.isfile():
                        continue
                    record = copy.copy(member)
                    record.uid = record.gid = 0
                    record.uname = record.gname = ""
                    record.pax_headers = {}
                    target.addfile(record, source.extractfile(member))
                    count += 1
                    size += member.size
    print(json.dumps({"upstreamSha256": UPSTREAM_SHA256, "files": count, "bytes": size}), file=sys.stderr)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("archive")
    parser.add_argument("--output")
    arguments = parser.parse_args()
    if arguments.output:
        with open(arguments.output, "wb") as output:
            export(arguments.archive, output)
    else:
        export(arguments.archive, sys.stdout.buffer)
